'use strict';
// C271：启动环境后的「自动浏览任务链接池」。
//
// 业务规则（用户 2026-12-20）：
//   环境启动成功后，从每个参与的任务分组（A/B/C…）各自动抽 1 条 enabled 的链接，
//   分组内按 visitCount 最小（同次数取 lastVisitedAt 最早；再相同随机）均衡抽取；
//   抽到的 N 条随机洗牌后，在同一个标签页里依次打开、停留 30~60s（期间每 4~8s 平滑随机滚动），
//   每条完整停留结束后原子 +1；全部完成后若配置「仅首次打开环境时执行」则把 hasExecuted 置 true。
//   全程绝不关闭浏览器窗口；用户手动关闭浏览器时不崩溃、静默退出。
//
// 设计边界：
//   · 浏览器连接直接用 browserManager 的现有 session（Playwright launchPersistentContext 的 context）。
//     每条链接 context.newPage() 开一个独立标签页：访问完不关闭，下一个网址另开新标签页（2026-12-20 用户要求），
//     整轮结束后这些标签页保持打开（留给用户查看），本模块只清运行态、绝不 close context/浏览器。
//     （Playwright 下不存在「断开自动化连接」这一步：连接生命期属于 browserManager，未调用 close 即未关闭窗口。）
//   · 本模块把所有可变依赖做成可注入（getLinks/getSession/incrementVisit/markExecuted/timing），
//     生产默认走 db + browserManager；守护测试注入假 page 即可离线跑完整流程（不需要真 Chromium）。

const db = require('./db');

const DEFAULT_MIN_SECONDS = 30;
const DEFAULT_MAX_SECONDS = 60;
const DEFAULT_FREQUENCY = 'always';
const VALID_FREQUENCIES = ['always', 'firstOnly'];
const PAGE_LOAD_TIMEOUT_MS = 30000;
const SCROLL_MIN_MS = 4000;
const SCROLL_MAX_MS = 8000;

// ---------------------------------------------------------------------------
// 纯函数：URL / 配置 / 抽取 / 洗牌
// ---------------------------------------------------------------------------
function isHttpUrl(s) {
  if (typeof s !== 'string') return false;
  const t = s.trim();
  if (!/^https?:\/\//i.test(t)) return false;
  try {
    const u = new URL(t);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
  } catch (e) {
    return false;
  }
}

// 批量导入的多行文本 → { urls, errors }（自动过滤空行、校验 http/https）
function parseImportUrls(input) {
  const lines = Array.isArray(input) ? input.map((x) => String(x)) : String(input == null ? '' : input).split(/\r?\n/);
  const urls = [];
  const errors = [];
  for (const raw of lines) {
    const line = String(raw == null ? '' : raw).trim();
    if (!line) continue;
    if (!isHttpUrl(line)) { errors.push(line.slice(0, 200)); continue; }
    urls.push(line);
  }
  return { urls, errors };
}

function toInt(v, fallback, min) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const r = Math.round(n);
  return r >= min ? r : fallback;
}

// 配置归一（存储/运行期容错；非法入参的拒绝在 validateConfig / API 层）。
//   groups: null / undefined = 「默认全部活跃分组」；数组 = 明确指定的分组（[] = 不选任何组 → 不执行）。
function normalizeConfig(raw) {
  const r = (raw && typeof raw === 'object') ? raw : {};
  let groups = null;
  if (Array.isArray(r.groups)) {
    const seen = [];
    for (const g of r.groups) {
      const s = String(g == null ? '' : g).trim();
      if (s && seen.indexOf(s) < 0) seen.push(s);
    }
    groups = seen;
  }
  const minSeconds = toInt(r.minSeconds, DEFAULT_MIN_SECONDS, 1);
  const maxSecondsRaw = toInt(r.maxSeconds, DEFAULT_MAX_SECONDS, 1);
  const frequency = VALID_FREQUENCIES.indexOf(r.frequency) >= 0 ? r.frequency : DEFAULT_FREQUENCY;
  return {
    enabled: r.enabled === true,
    groups,
    minSeconds,
    maxSeconds: Math.max(minSeconds, maxSecondsRaw),
    frequency,
  };
}

// API 入参校验：返回错误文案数组（空数组 = 合法）。
function validateConfig(raw) {
  const errs = [];
  if (raw === undefined || raw === null) return errs;
  if (typeof raw !== 'object' || Array.isArray(raw)) return ['autoBrowse 必须是对象'];
  if (raw.groups !== undefined && raw.groups !== null) {
    if (!Array.isArray(raw.groups)) errs.push('groups 必须是字符串数组');
    else if (raw.groups.some((g) => typeof g !== 'string')) errs.push('groups 只能包含字符串');
  }
  if (raw.minSeconds !== undefined) {
    const n = Number(raw.minSeconds);
    if (!Number.isFinite(n) || n < 1) errs.push('停留时间下限必须是 ≥ 1 的数字（秒）');
  }
  if (raw.maxSeconds !== undefined) {
    const n = Number(raw.maxSeconds);
    if (!Number.isFinite(n) || n < 1) errs.push('停留时间上限必须是 ≥ 1 的数字（秒）');
  }
  const mn = raw.minSeconds === undefined ? DEFAULT_MIN_SECONDS : Number(raw.minSeconds);
  const mx = raw.maxSeconds === undefined ? DEFAULT_MAX_SECONDS : Number(raw.maxSeconds);
  if (Number.isFinite(mn) && Number.isFinite(mx) && mx < mn) errs.push('停留时间上限不能小于下限');
  if (raw.frequency !== undefined && VALID_FREQUENCIES.indexOf(raw.frequency) < 0) {
    errs.push('frequency 只能是 always 或 firstOnly');
  }
  return errs;
}

function lastVisitedTs(link) {
  if (!link || !link.lastVisitedAt) return 0;
  const t = Date.parse(link.lastVisitedAt);
  return Number.isFinite(t) ? t : 0;
}

// 分组内均衡抽取：enabled === true 且 visitCount 最小；同次数取 lastVisitedAt 最早；再相同随机。
// 返回 null 表示该组没有可用链接。
function pickBalanced(links, group) {
  const cand = (Array.isArray(links) ? links : []).filter(
    (l) => l && l.enabled !== false && String(l.taskGroup) === String(group)
  );
  if (!cand.length) return null;
  let minCount = Infinity;
  for (const l of cand) {
    const c = Number(l.visitCount) || 0;
    if (c < minCount) minCount = c;
  }
  const low = cand.filter((l) => (Number(l.visitCount) || 0) === minCount);
  let minLast = Infinity;
  for (const l of low) {
    const t = lastVisitedTs(l);
    if (t < minLast) minLast = t;
  }
  const tie = low.filter((l) => lastVisitedTs(l) === minLast);
  return tie[Math.floor(Math.random() * tie.length)];
}

// Fisher–Yates 洗牌（返回新数组，不改输入）
function shuffle(arr) {
  const a = Array.isArray(arr) ? arr.slice() : [];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

// 参与本次执行的分组：config.groups === null → 全部活跃分组（池子中出现过的分组）；
// 否则只保留指定分组（仍限制在池子里存在的分组）。
function resolveGroups(config, links) {
  const avail = [];
  for (const l of Array.isArray(links) ? links : []) {
    const g = String((l && l.taskGroup) || '');
    if (g && avail.indexOf(g) < 0) avail.push(g);
  }
  const cfgGroups = config && Array.isArray(config.groups) ? config.groups : null;
  if (cfgGroups === null) return avail;
  return cfgGroups.filter((g) => avail.indexOf(g) >= 0);
}

// 抽取：每分组 1 条 → { picked, missing, groups }
function selectLinks(config, links) {
  const groups = resolveGroups(config, links);
  const picked = [];
  const missing = [];
  for (const g of groups) {
    const link = pickBalanced(links, g);
    if (link) picked.push(link);
    else missing.push(g);
  }
  return { picked, missing, groups };
}

// 分组汇总（列表 UI 用）
function summarizeGroups(links) {
  const map = new Map();
  for (const l of Array.isArray(links) ? links : []) {
    const g = String((l && l.taskGroup) || '');
    if (!g) continue;
    if (!map.has(g)) map.set(g, { name: g, total: 0, enabled: 0, visits: 0 });
    const s = map.get(g);
    s.total += 1;
    if (l.enabled !== false) s.enabled += 1;
    s.visits += Number(l.visitCount) || 0;
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function makeLinkId() {
  return 'abl_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function newLink(group, url, now) {
  return {
    id: makeLinkId(),
    taskGroup: String(group),
    url: String(url),
    visitCount: 0,
    lastVisitedAt: null,
    enabled: true,
    createdAt: now || new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// 执行器
// ---------------------------------------------------------------------------
const running = new Map(); // profileId -> state
const lastRuns = new Map(); // profileId -> 最近一次跑完的摘要（前端轮询它来弹「已完成」）
let runSeq = 0;

function getBrowserSession(profileId) {
  try {
    // 延迟 require：本模块的纯函数/守护测试不需要加载 browserManager（及其重依赖）
    const bm = require('./browserManager');
    return bm && typeof bm.getSession === 'function' ? bm.getSession(profileId) : null;
  } catch (e) {
    return null;
  }
}

function defaultTiming() {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    random: () => Math.random(),
  };
}

function defaultDeps() {
  return {
    getLinks: () => db.getAutoBrowseLinks(),
    getSession: getBrowserSession,
    incrementVisit: (id) => db.incrementAutoBrowseVisit(id),
    markExecuted: (profileId) => {
      const cur = db.getProfile(profileId);
      if (cur) { cur.hasExecuted = true; db.upsertProfile(cur); }
    },
    timing: null,
  };
}

function shortErr(e) {
  return String((e && e.message) || e || '').slice(0, 160);
}

// 停留 + 平滑滚动：停留 stayMs 毫秒，期间每隔 4~8 秒执行一次 window.scrollBy（平滑随机位移）。
// 返回 true = 完整停留结束；false = 页面/浏览器被关闭（evaluate 抛错）。
async function dwellWithScroll(tab, stayMs, timing) {
  const t = timing || defaultTiming();
  const end = t.now() + Math.max(0, stayMs);
  while (true) {
    const left = end - t.now();
    if (left <= 0) return true;
    const span = SCROLL_MIN_MS + t.random() * (SCROLL_MAX_MS - SCROLL_MIN_MS);
    await t.sleep(Math.min(left, span));
    if (t.now() >= end) return true;
    try {
      const dy = Math.round((t.random() * 2 - 0.5) * 300);
      await tab.evaluate((y) => {
        // 平滑随机滚动：统计代码（如 IntersectionObserver / scroll depth）需要看到滚动事件
        window.scrollBy({ top: y, behavior: 'smooth' });
      }, dy);
    } catch (e) {
      return false;
    }
  }
}

async function execute(profile, deps) {
  const id = profile && profile.id;
  if (!id) return { skipped: 'no_profile' };
  const cfg = normalizeConfig(profile.autoBrowse);
  if (!cfg.enabled) return { skipped: 'disabled' };
  if (cfg.frequency === 'firstOnly' && profile.hasExecuted === true) return { skipped: 'already_executed' };
  if (running.has(id)) return { skipped: 'running' };

  const D = Object.assign(defaultDeps(), deps || {});
  const timing = D.timing || defaultTiming();

  let links;
  try { links = D.getLinks() || []; } catch (e) { return { error: shortErr(e) }; }
  const { picked, missing, groups } = selectLinks(cfg, links);
  if (!picked.length) return { skipped: 'no_links', groups, missing };

  const ordered = shuffle(picked);

  let session = null;
  try { session = D.getSession(id); } catch (e) { session = null; }
  if (!session || !session.context) return { skipped: 'no_session' };

  const state = {
    profileId: id,
    runId: 'ab_' + (++runSeq) + '_' + Date.now().toString(36),
    startedAt: Date.now(),
    total: ordered.length,
    done: 0,
    current: null,
    phase: 'starting',
    results: [],
    error: null,
  };
  running.set(id, state);

  let completedAll = false;
  try {
    let interrupted = false;
    for (const link of ordered) {
      state.current = link.url;
      // 用户要求（2026-12-20）：每个网址单独开一个新标签页，访问完不关闭（留给用户看）；
      // 下一个网址再开新标签页。整轮结束后这些标签页保持打开，只清运行态。
      state.phase = 'opening';
      let tab = null;
      try {
        tab = await session.context.newPage();
      } catch (e) {
        // 浏览器/窗口已被关掉：无法再开新标签页 ⇒ 静默停止后续
        state.error = state.error || shortErr(e);
        interrupted = true;
        break;
      }
      state.phase = 'loading';
      try {
        await tab.goto(link.url, { timeout: PAGE_LOAD_TIMEOUT_MS, waitUntil: 'domcontentloaded' });
      } catch (e) {
        // 单页 30s 超时或报错：跳过并继续下一个（不计入 visitCount）；已开的标签页保持打开不关闭
        state.results.push({ id: link.id, taskGroup: link.taskGroup, url: link.url, ok: false, error: shortErr(e) });
        continue;
      }
      state.phase = 'dwelling';
      const stayMs = Math.round((cfg.minSeconds + timing.random() * (cfg.maxSeconds - cfg.minSeconds)) * 1000);
      const dwelled = await dwellWithScroll(tab, stayMs, timing);
      if (!dwelled) {
        // 停留中被关页/关浏览器：本轮不计数，停止后续
        state.results.push({ id: link.id, taskGroup: link.taskGroup, url: link.url, ok: false, error: 'tab_closed' });
        interrupted = true;
        break;
      }
      // 完整停留结束 → 原子 +1
      try { D.incrementVisit(link.id); } catch (e) { /* 计数失败不中断后续访问 */ }
      state.done += 1;
      state.results.push({ id: link.id, taskGroup: link.taskGroup, url: link.url, ok: true });
      // 注意：此处不关闭 tab —— 标签页保留；下一条链接在下一轮循环里 newPage()。
    }
    completedAll = !interrupted;
  } catch (e) {
    // 用户手动关闭 Chromium / context 销毁 / 其它异常 → 静默退出，绝不向外抛
    state.error = shortErr(e);
  } finally {
    state.phase = 'idle';
    running.delete(id);
    // 记录最近一次结束摘要：前端轮询 status 时据此弹「自动浏览已完成」提示（含 completedAll 区分中断）。
    lastRuns.set(id, {
      profileId: id,
      runId: state.runId,
      startedAt: state.startedAt,
      finishedAt: Date.now(),
      total: state.total,
      done: state.done,
      failed: state.results.filter((r) => !r.ok).length,
      completedAll,
      error: state.error || null,
    });
  }

  // 仅首次执行：全部链接访问完毕后置 hasExecuted = true
  if (completedAll && cfg.frequency === 'firstOnly') {
    try { D.markExecuted(id); } catch (e) { /* 标记失败不影响访问结果 */ }
  }

  return { ok: true, runId: state.runId, done: state.done, total: state.total, completed: completedAll, results: state.results, error: state.error };
}

// 启动环境成功后调用：不 await（fire-and-forget）。内部已吞掉所有异常，绝不产生 unhandledRejection。
function maybeStart(profile) {
  try {
    return execute(profile).catch((e) => ({ error: shortErr(e) }));
  } catch (e) {
    return Promise.resolve({ error: shortErr(e) });
  }
}

function status(profileId) {
  const lastRun = lastRuns.get(profileId) || null;
  const s = running.get(profileId);
  if (!s) return { running: false, lastRun };
  return {
    running: true,
    runId: s.runId,
    startedAt: s.startedAt,
    total: s.total,
    done: s.done,
    current: s.current,
    phase: s.phase,
    results: s.results.slice(),
    error: s.error || null,
    lastRun,
  };
}

function isRunning(profileId) {
  return running.has(profileId);
}

module.exports = {
  DEFAULT_MIN_SECONDS, DEFAULT_MAX_SECONDS, DEFAULT_FREQUENCY, VALID_FREQUENCIES,
  PAGE_LOAD_TIMEOUT_MS, SCROLL_MIN_MS, SCROLL_MAX_MS,
  isHttpUrl, parseImportUrls, normalizeConfig, validateConfig,
  pickBalanced, shuffle, resolveGroups, selectLinks, summarizeGroups, newLink, makeLinkId,
  execute, maybeStart, status, isRunning, dwellWithScroll,
};
