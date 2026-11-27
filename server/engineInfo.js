'use strict';
// C194：浏览器内核（本机 Google Chrome / Chromium）版本检测与更新。
//
// 背景（2026-10-30 用户提问）：产品此前**完全没有内核版本概念** —— 只用硬编码路径的本机 Chrome，
// 既不知道当前内核版本相对官方稳定版是否落后，也没有任何更新入口。
// 内核版本落后的代价不是"功能少"，而是**指纹自相矛盾**：
//   · UA / Sec-CH-UA / navigator.userAgentData 被对齐到本机引擎版本（C30/C194），
//     引擎旧 ⇒ UA 也旧 ⇒ 与真实流量分布脱节（旧版本 Chrome 占比过低本身就是特征）；
//   · 站点侧新特性探测（新 API 存在性、Codec 支持）与旧引擎对不上；
//   · 反检测厂商会用「引擎补丁号 vs TLS/JA3 特征」交叉验证。
//
// 设计要点：
//   ① 真相源唯一：当前版本只从 browserManager.getChromeVersion() 取（同一条 UA 对齐链路），
//      本模块不另起一套 powershell/PE 解析。
//   ② 最新版本只查官方数据源（Chrome for Testing last-known-good / Chromium Dash），
//      绝不下载、绝不执行第三方二进制。
//   ③ 定期检测：进程内定时器（默认 24h）+ 状态文件 TTL（12h），启动 30s 后首检；
//      检测失败**不缓存失败**为"最新"，只记录 error 供 UI 显示，避免把网络故障伪装成"已最新"。
//   ④ 更新的可执行动作：调用系统自带的 Google Update（官方更新器），不自行下载安装包。

const fs = require('fs');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');
const { dataRoot } = require('./dataRoot');

const CHECK_INTERVAL_MS = Number(process.env.FPB_ENGINE_CHECK_INTERVAL_MS) || 24 * 60 * 60 * 1000;
const STATE_TTL_MS = Number(process.env.FPB_ENGINE_STATE_TTL_MS) || 12 * 60 * 60 * 1000;

// 官方数据源（按顺序回退）。两者都是 Google 官方发布物：
// chrome-for-testing 是 CfT 文档站（快、稳定）；chromiumdash 是 Chromium 官方发布看板（偶尔慢）。
const SOURCES = [
  {
    name: 'chrome-for-testing',
    url: 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions.json',
    pick: (d) => (d && d.channels && d.channels.Stable && d.channels.Stable.version) || null,
  },
  {
    name: 'chromiumdash',
    url: 'https://chromiumdash.appspot.com/fetch_releases?channel=Stable&platform=Windows&num=1',
    pick: (d) => (Array.isArray(d) && d[0] && d[0].version) || null,
  },
];

// Windows 官方更新器候选路径（存在即用，绝不下载）
const GOOGLE_UPDATE_CANDIDATES = [
  'C:/Program Files (x86)/Google/Update/GoogleUpdate.exe',
  'C:/Program Files/Google/Update/GoogleUpdate.exe',
];

// Windows 上 Google 为「全机安装」的产品注册的更新任务（以 SYSTEM 身份运行）。
// 普通用户直接跑 GoogleUpdate.exe /ua 更新全机安装的 Chrome 会被拒（见下 GU_EXIT_REASONS[75009]），
// 但**触发这个计划任务**是官方设计的代劳通道：任务本身是 SYSTEM 身份，联网与落盘都在它有权限的上下文里做。
// 顺序：UA（Update All）优先，Core 兜底。
const GU_TASKS = ['GoogleUpdateTaskMachineUA', 'GoogleUpdateTaskMachineCore'];

// C226：代劳通道（schtasks）**默认不自动执行**，只在用户显式要求时走。
//
// 背景（2026-11-27 真机事故）：C225 的「直接调用被拒 ⇒ 自动改走 schtasks 全机更新任务」
// 在受管/受限环境里会踩到进程创建层的策略拦截：拦截不是返回一个错误码给父进程，
// 而是**把整个服务进程树一起带走**。用户点一次「触发更新」，后端直接消失 ——
// 界面上既没有失败提示，也没有任何解释（比"更新失败"糟得多，属于把可用性一起赔进去）。
// 而且这本身违反 C224 的同一条原则：产品不得自己去做用户没让它做的事。
// 现在：默认只回报 canRetryViaTask=true，由用户在界面上单独点一次「改用系统更新任务」才执行；
// FPB_ENGINE_UPDATE_TASK=1 可作为逃生阀改回自动（自担风险，见 README）。
const TASK_CHANNEL_ENV = 'FPB_ENGINE_UPDATE_TASK';

function taskChannelEnabled() {
  return /^(1|true|on|yes)$/i.test(String(process.env[TASK_CHANNEL_ENV] || '').trim());
}

// 只做存在性预检（fs.existsSync），**绝不以任何方式启动它** —— 启动就可能触发策略拦截。
function findSchtasks() {
  const cands = [];
  if (process.env.SystemRoot) cands.push(path.join(process.env.SystemRoot, 'System32', 'schtasks.exe'));
  cands.push('C:/Windows/System32/schtasks.exe');
  for (const p of cands) { try { if (fs.existsSync(p)) return p; } catch (e) {} }
  return null;
}

// Google Update 官方退出码 → 人话。只列**已确认**的码，其余走通用兜底（绝不臆造含义）。
//   75009 = GOOPDATE_E_NON_ADMIN_USER：本次用户实际命中。
//     Chrome 装在 C:\Program Files ⇒ system-level install ⇒ 更新需要管理员/SYSTEM；
//     普通权限运行会在 100ms 内直接失败（实测 103ms，不是网络问题）。
//   75001/75002/75003 = 取/建更新锁失败：通常是另一个更新进程正在跑。
const GU_EXIT_REASONS = {
  75001: { reason: 'locked', hint: '另一个 Google 更新进程正在运行，等几分钟再试。' },
  75002: { reason: 'locked', hint: '另一个 Google 更新进程正在运行，等几分钟再试。' },
  75003: { reason: 'locked', hint: '另一个 Google 更新进程正在运行，等几分钟再试。' },
  75009: {
    reason: 'non_admin',
    hint: 'Chrome 是装在 Program Files 的全机版本，当前服务是普通权限，无法直接更新它。'
      + '最省事：在 Chrome 里打开 chrome://settings/help 让它自己检查更新（系统更新服务会代劳）；'
      + '或者「以管理员身份运行」本服务后再点一次「触发更新」。',
  },
};

// 全机安装判定：路径在 Program Files 下 ⇒ system-level（更新需管理员）。
// 用户级安装（%LOCALAPPDATA%\Google\Chrome）则可直接更新。
function detectSystemInstall(chromePath) {
  const p = String(chromePath || '').replace(/\//g, '\\').toLowerCase();
  return /^[a-z]:\\program files( \(x86\))?\\google\\chrome\\/.test(p);
}

// 从 Google Updater 的 stderr 里挑**与更新结果有关**的行。
// 背景：它把内部调试日志（VERBOSE1/2）全部写到 stderr，一次调用 40+ 行，
// 原实现整坨塞进 err.message 再截 200 字 —— 用户看到的是一句被切断的
// "Failed to write security d..."（那是它自己写 event_history 日志失败，与更新成败无关）。
// 这里只保留 ERROR/FATAL 且剔除非结果性噪音，去重、限条数、限长。
function pickUpdaterDiagnostics(stderr, maxLines, maxLen) {
  const lines = String(stderr || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const noise = /crash_client|crashpad|event_history|updater_history|logging not initialized|crash_reporter|usage_stats/i;
  const seen = new Set();
  const out = [];
  for (const raw of lines) {
    if (/VERBOSE\d?/i.test(raw)) continue;      // 内部调试噪音（含写日志失败）
    if (noise.test(raw)) continue;
    if (!/ERROR|FATAL/i.test(raw)) continue;
    // 去掉 "[pid:tid:date/time:SEVERITY:file:line] " 前缀，只留信息本体
    const msg = raw.replace(/^\[[^\]]*\]\s*/, '').trim();
    if (!msg || seen.has(msg)) continue;
    seen.add(msg);
    out.push(msg);
    if (out.length >= (maxLines || 3)) break;
  }
  let s = out.join(' | ');
  if (s.length > (maxLen || 240)) s = s.slice(0, maxLen || 240) + '…';
  return s;
}

function runSchtasksTask(name) {
  return new Promise((resolve) => {
    execFile('schtasks.exe', ['/Run', '/TN', name], { timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        const detail = pickUpdaterDiagnostics(stderr, 2, 160) || String(stdout || '').trim().slice(0, 120);
        return resolve({ ok: false, task: name, code: (err && err.code) || null, detail: detail || null });
      }
      resolve({ ok: true, task: name, code: 0, detail: null });
    });
  });
}

function fetchJsonUrl(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs || 8000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      let body = '';
      res.on('data', (c) => { body += c; if (body.length > 512 * 1024) { req.destroy(new Error('response too large')); } });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(new Error('invalid json')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

// C225：触发内核更新。失败不再把 Google Updater 的原始 stderr 抛给用户，而是给出
// 「为什么失败 + 现在该做什么」；并在直接调用被拒时自动走全机更新的代劳通道。
//
// 返回结构（全部可选字段都有明确语义，UI 据此分档展示）：
//   ok:true  + pending:true      ⇒ 更新已在后台进行（计划任务），几分钟后重新检测才看得见结果
//   ok:true  + pending:false     ⇒ 更新器已受理，同样需重启 Chrome/服务才生效
//   ok:false + reason            ⇒ 'non_admin' | 'locked' | 'not_found' | 'unknown'
//   ok:false + hint              ⇒ 直接可读的处置建议（人话，不是 stderr）
//   ok:false + elevateCmd        ⇒ 需要提权时给出可复制的命令
//   ok:false + canRetryViaTask   ⇒ 还能走系统更新任务（schtasks），由用户再点一次才执行（C226 默认不自动跑）
async function runGoogleUpdate(opts) {
  const o = opts || {};
  const exe = GOOGLE_UPDATE_CANDIDATES.find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } });
  if (!exe) {
    return {
      ok: false,
      error: '未找到 Google Update（GoogleUpdate.exe）。',
      hint: '请在 Chrome 地址栏打开 chrome://settings/help 检查更新；若 Chromium 是自行下载的，请手动替换内核目录。',
      reason: 'not_found',
      via: null,
      pending: false,
      canRetryViaTask: false,
      viaTask: false,
    };
  }

  // 是否为全机安装（决定「permission denied 是否等于 non_admin」）
  let systemInstall = false;
  try { systemInstall = detectSystemInstall(deps.chromePath()); } catch (e) {}

  const primary = await new Promise((resolve) => {
    // /ua = update all（官方更新器参数），/installsource scheduler = 走计划任务来源
    deps.execFile(exe, ['/ua', '/installsource', 'scheduler'], { timeout: 30000, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve({ ok: true, code: 0 });
      resolve({
        ok: false,
        code: (err && typeof err.code === 'number') ? err.code : null,
        killed: !!(err && err.killed),
        detail: pickUpdaterDiagnostics(stderr, 3, 240),
      });
    });
  });

  if (primary.ok) {
    return { ok: true, error: null, via: exe, pending: false, reason: null, hint: null, canRetryViaTask: false, viaTask: false };
  }

  // 归因：优先用退出码；退出码未知时，只有在「全机安装 + 明确拒绝访问」的情况下才判定 non_admin。
  const known = primary.code !== null ? GU_EXIT_REASONS[primary.code] : null;
  let reason = known ? known.reason : 'unknown';
  let hint = known ? known.hint : null;
  if (!known && systemInstall && /拒绝访问|access is denied|0x5\b/i.test(primary.detail || '')) {
    reason = 'non_admin';
    hint = GU_EXIT_REASONS[75009].hint;
  }

  // 代劳通道：全机安装的更新本来就该由 SYSTEM 身份的计划任务做。
  // 普通用户「触发任务」通常是允许的（任务注册时授予了 Users 执行权），且不需要 UAC 弹窗。
  //
  // C226：**默认不自动走**。三种状态严格区分：
  //   · 用户显式点了「改用系统更新任务」（viaTask=true）  ⇒ 执行
  //   · 逃生阀 FPB_ENGINE_UPDATE_TASK=1                  ⇒ 执行
  //   · 其余（默认）                                      ⇒ 只回报 canRetryViaTask，交给 UI 让用户决定
  // 另加存在性预检：本机没有 schtasks.exe 就不试（试了也只会失败，风险却一样）。
  // 注意 fail-soft：这条路径不可用时**不谎报成功**，只把原因记进 fallback 供排障。
  let fallback = null;
  const attempts = [];
  let viaTask = false;
  let canRetryViaTask = false;
  const fallbackable = reason === 'non_admin' || reason === 'locked' || reason === 'unknown';
  const wantTask = o.viaTask === true || taskChannelEnabled();
  if (fallbackable) {
    const schtasks = (deps.findSchtasks || findSchtasks)();
    if (!wantTask) {
      // 默认分支：不动手，只告诉 UI「还有这条路，要不要试你自己决定」
      canRetryViaTask = !!schtasks;
    } else if (!schtasks) {
      fallback = [{ task: GU_TASKS[0], code: null, detail: '本机未找到 schtasks.exe，代劳通道不可用' }];
    } else {
      for (const task of GU_TASKS) {
        let r;
        try {
          r = await deps.runTask(task);
        } catch (e) {
          r = { ok: false, task, code: null, detail: String(e && e.message || e).slice(0, 160) };
        }
        if (r && r.ok) {
          return {
            ok: true,
            error: null,
            via: 'schtasks:' + task,
            pending: true,           // 任务已启动，更新在 SYSTEM 上下文里异步进行
            needsRecheck: true,
            reason: null,
            hint: '已交给系统更新任务在后台执行，通常几分钟内完成；完成后再点「检查更新」，并重启服务与新开环境才会用上新内核。',
            systemInstall,
            canRetryViaTask: false,
            viaTask: true,
          };
        }
        attempts.push({ task, code: (r && r.code) || null, detail: (r && r.detail) || null });
      }
      // 保留全部尝试过的任务（只留最后一个会掩盖第一个失败的真实原因）
      fallback = attempts.length ? attempts : null;
      viaTask = true;
    }
  }

  const codeText = primary.code !== null ? ('退出码 ' + primary.code) : (primary.killed ? '调用超时' : '调用失败');
  return {
    ok: false,
    // error 只放技术摘要（码 + 过滤后的诊断行）；人话在 hint。绝不放 40 行 VERBOSE 日志。
    error: codeText + (primary.detail ? '；' + primary.detail : ''),
    hint: hint || '未能自动更新内核。可在 Chrome 打开 chrome://settings/help 手动检查更新，或手动替换内核目录。',
    reason,
    code: primary.code,
    detail: primary.detail || null,
    via: exe,
    pending: false,
    needsRecheck: false,
    systemInstall,
    fallback,
    // C226：默认只回报「还能走代劳通道」，是否执行由用户单独点一次决定
    canRetryViaTask,
    viaTask,
    elevateCmd: systemInstall
      ? 'powershell -NoProfile -Command "Start-Process -FilePath \'' + exe.replace(/'/g, "''")
        + '\' -ArgumentList \'/ua\',\'/installsource\',\'scheduler\' -Verb RunAs"'
      : null,
  };
}

let deps = {
  getCurrentVersion: () => require('./browserManager').getChromeVersion(),
  chromePath: () => require('./browserManager').SYSTEM_CHROME,
  invalidateVersionCache: () => require('./browserManager').invalidateChromeVersionCache(),
  fetchJson: fetchJsonUrl,
  runUpdate: runGoogleUpdate,
  runTask: runSchtasksTask,   // C225：全机更新计划任务（代劳通道），测试可 mock
  // C226：代劳通道的存在性预检也可注入 —— 否则「本机没有 schtasks.exe」这条 fail-soft
  // 分支只能靠一台没装该程序的机器复现，而它恰恰是「不执行的正确理由」。
  findSchtasks: findSchtasks,
  // C225：主路径的底层调用也纳入注入 —— 否则「退出码归因」这类分支只能靠真机复现，
  // 而真机上普通权限永远只能拿到 75009 一种情况，其余码全部无法覆盖。
  execFile: (file, args, opts, cb) => execFile(file, args, opts, cb),
};

function __setDepsForTest(d) { deps = Object.assign({}, deps, d || {}); }
function __resetDepsForTest() {
  deps = {
    getCurrentVersion: () => require('./browserManager').getChromeVersion(),
    chromePath: () => require('./browserManager').SYSTEM_CHROME,
    invalidateVersionCache: () => require('./browserManager').invalidateChromeVersionCache(),
    fetchJson: fetchJsonUrl,
    runUpdate: runGoogleUpdate,
    runTask: runSchtasksTask,
    findSchtasks: findSchtasks,
    execFile: (file, args, opts, cb) => execFile(file, args, opts, cb),
  };
}

function stateFile() { return path.join(dataRoot(), 'engine-status.json'); }

function readState() {
  try {
    const p = stateFile();
    if (!fs.existsSync(p)) return null;
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    return d && typeof d === 'object' ? d : null;
  } catch (e) { return null; }
}

function writeState(state) {
  try {
    const p = stateFile();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, p);
    return true;
  } catch (e) {
    console.warn('[engine] 状态写入失败(忽略):', e.message);
    return false;
  }
}

function parseVer(v) {
  const m = String(v || '').trim().match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

// 版本落差分级：patch（补丁，安全修复）< build（构建号，通常等同一次小版本）< major（大版本，功能+检测面变化）
function compareVersions(current, latest) {
  const a = parseVer(current);
  const b = parseVer(latest);
  if (!a || !b) return { level: 'unknown', outdated: null, behind: null };
  if (a[0] === b[0] && a[2] === b[2] && a[3] === b[3]) {
    return { level: 'up-to-date', outdated: false, behind: { major: 0, build: 0, patch: 0 } };
  }
  let level;
  if (a[0] !== b[0]) level = 'major';
  else if (a[2] !== b[2]) level = 'build';
  else level = 'patch';
  return {
    level,
    outdated: true,
    behind: {
      major: Math.max(0, b[0] - a[0]),
      build: a[0] === b[0] ? Math.max(0, b[2] - a[2]) : null,
      patch: Math.max(0, b[3] - a[3]),
    },
  };
}

async function fetchLatest() {
  let lastErr = null;
  for (const s of SOURCES) {
    try {
      const data = await deps.fetchJson(s.url, 8000);
      const v = s.pick(data);
      if (v && parseVer(v)) return { version: v, source: s.name };
      lastErr = new Error(s.name + ' 返回内容无版本号');
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('所有内核版本数据源均不可达');
}

function buildStatus(state) {
  const cur = (() => { try { return deps.getCurrentVersion(); } catch (e) { return null; } })();
  const latest = (state && state.latest) || null;
  const cmp = compareVersions(cur, latest);
  const chromePath = (() => { try { return deps.chromePath(); } catch (e) { return null; } })();
  return {
    current: cur,
    chromePath,
    chromeExists: chromePath ? (() => { try { return fs.existsSync(chromePath); } catch (e) { return false; } })() : false,
    // C225：全机安装（Program Files）⇒ 更新需要管理员，UI 据此提前说明，别等失败才发现
    systemInstall: detectSystemInstall(chromePath),
    latest,
    source: (state && state.source) || null,
    checkedAt: (state && state.checkedAt) || null,
    level: cmp.level,
    outdated: cmp.outdated,
    behind: cmp.behind,
    error: (state && state.error) || null,
    update: (state && state.update) || null,
    checkIntervalMs: CHECK_INTERVAL_MS,
  };
}

// 强制联网检测并落盘。失败**不覆盖**上次的 latest（避免一次网络抖动把"最新版"清空），
// 只记录 error，让 UI 能区分「不知道」与「已是最新」。
async function checkNow() {
  const prev = readState() || {};
  const cur = (() => { try { return deps.getCurrentVersion(); } catch (e) { return null; } })();
  let latest = null; let source = null; let error = null;
  try {
    const r = await fetchLatest();
    latest = r.version; source = r.source;
  } catch (e) {
    error = String(e.message || e).slice(0, 200);
    latest = prev.latest || null;
    source = prev.source || null;
  }
  const state = {
    latest,
    source,
    error,
    checkedAt: error ? (prev.checkedAt || null) : Date.now(),
    lastAttemptAt: Date.now(),
    currentAtCheck: cur,
    update: prev.update || null,
  };
  writeState(state);
  return buildStatus(state);
}

// 读缓存优先（避免每次打开设置页都打网络）；force=true 强制检测。
async function getStatus(opts) {
  const o = opts || {};
  const state = readState();
  const fresh = !!(state && state.checkedAt && (Date.now() - state.checkedAt) < STATE_TTL_MS);
  if (!o.force && fresh) return buildStatus(state);
  return checkNow();
}

async function triggerUpdate(opts) {
  const o = opts || {};
  const state = readState() || {};
  // C226：viaTask 只能由用户显式触发（路由层从 body 取），默认 false ⇒ 绝不自己开计划任务
  const r = await deps.runUpdate({ viaTask: o.viaTask === true });
  const rec = {
    lastAttemptAt: Date.now(),
    ok: !!r.ok,
    error: r.error || null,
    via: r.via || null,
    // C225：分档字段（UI 据此显示「为什么失败 / 该做什么 / 是否还在后台跑」）
    reason: r.reason || null,
    hint: r.hint || null,
    pending: !!r.pending,
    needsRecheck: !!r.needsRecheck,
    code: r.code === undefined ? null : r.code,
    detail: r.detail || null,
    systemInstall: !!r.systemInstall,
    elevateCmd: r.elevateCmd || null,
    fallback: r.fallback || null,
    // C226：把「还可以显式走代劳通道」落盘，刷新页面后按钮仍在
    canRetryViaTask: !!r.canRetryViaTask,
    viaTask: !!r.viaTask,
  };
  writeState(Object.assign({}, state, { update: rec }));
  // pending 表示更新还没落地（后台任务在跑），此时失效缓存没意义但也无害；
  // 真正的版本变化由 getChromeVersion 的 mtime 戳自动感知，无需人工失效。
  if (rec.ok && !rec.pending) {
    try { deps.invalidateVersionCache(); } catch (e) {}
  }
  return rec;
}

// 定期检测：启动 30s 后首检（不与启动链抢资源），随后按间隔循环。
// 定时器 unref ⇒ 绝不阻止进程退出（避免"关了服务进程还挂着"）。
let timer = null;
let firstTimer = null;
function startScheduler() {
  if (process.env.FPB_DISABLE_ENGINE_CHECK === '1') return false;
  if (firstTimer || timer) return true;
  firstTimer = setTimeout(() => {
    firstTimer = null;
    checkNow().catch((e) => console.warn('[engine] 定期检测失败(忽略):', String(e.message || e).slice(0, 160)));
  }, 30000);
  if (firstTimer.unref) firstTimer.unref();
  timer = setInterval(() => {
    checkNow().catch((e) => console.warn('[engine] 定期检测失败(忽略):', String(e.message || e).slice(0, 160)));
  }, CHECK_INTERVAL_MS);
  if (timer.unref) timer.unref();
  return true;
}

function stopScheduler() {
  if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = {
  getStatus,
  checkNow,
  triggerUpdate,
  startScheduler,
  stopScheduler,
  compareVersions,
  parseVer,
  __setDepsForTest,
  __resetDepsForTest,
  SOURCES,
  GOOGLE_UPDATE_CANDIDATES,
  // C225：更新失败归因与诊断（供守护断言，不对外暴露为 API）
  GU_EXIT_REASONS,
  GU_TASKS,
  // C226：代劳通道默认关（opt-in），这两个只供守护断言，不对外暴露为 API
  TASK_CHANNEL_ENV,
  taskChannelEnabled,
  findSchtasks,
  detectSystemInstall,
  pickUpdaterDiagnostics,
};
