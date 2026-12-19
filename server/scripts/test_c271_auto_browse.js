'use strict';
/**
 * C271 守护：自动浏览任务链接池
 *
 * 覆盖：
 *   1. 纯函数：URL 校验/多行解析/配置归一与校验/均衡抽取（visitCount 最少 → lastVisitedAt 最早 → 随机）/
 *      Fisher-Yates 洗牌/分组解析/summarizeGroups
 *   2. db 层（隔离临时数据根）：链接池 CRUD、incrementAutoBrowseVisit 原子 +1（并发调用不丢更新）、
 *      resetAutoBrowseCounts
 *   3. execute 执行器（注入假 page/session/timing，离线跑完整流程，不需要真 Chromium）：
 *      · 每组各抽 1 条 → 3 条；每条链接各 newPage() 一个新标签页，访问完不关闭（全部保留），context 也不关闭；
 *      · 单页反复超时/报错才跳过且不计数（该标签页同样保留）；每次完整停留后 increment 一次；
 *      · 停留期间按 4~8s 间隔调用 evaluate 做 window.scrollBy 平滑滚动；
 *      · 仅首次（firstOnly）全部访问完毕后 markExecuted；再次执行被 skipped；
 *      · 中途页面/浏览器关闭（evaluate 抛错）→ 不抛异常、不计数、静默结束（lastRun.completedAll=false）；
 *      · 结束后 status().lastRun 记录摘要（completedAll / done / total / failed）供前端弹「已完成」；
 *      · disabled → skipped。
 *   4. C273 慢网容忍：90s 加载超时、超时/报错先看页面是否已有正文、否则等 4s 重试 1 次；
 *      goto 成功后等 load + 白屏复查（最多 15s），一直白屏也照常进入停留不判失败。
 */
const os = require('os');
const path = require('path');
const fs = require('fs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fpb_c271_'));
// 必须在 require db / autoBrowse 之前设好隔离数据根（dataRoot 在 require 期解析）
process.env.FPB_DATA_DIR = tmpRoot;

const ab = require('../autoBrowse');
const db = require('../db');

let pass = 0;
const reds = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { reds.push(name + (extra ? '  [' + extra + ']' : '')); console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeTiming() {
  let now = 0;
  return {
    now: () => now,
    sleep: async (ms) => { now += ms; },
    random: () => 0.5,
  };
}

function makeSession(opts = {}) {
  const log = { gotos: [], evals: 0, closed: false, htmls: [], waitStates: 0 };
  const pages = []; // 每次 newPage 建一个独立假标签页（记录各自的 goto/evaluate/setContent/close）
  const stats = { newPageCalls: 0, contextClosed: false };
  const context = {
    async newPage() {
      stats.newPageCalls++;
      const pl = { gotos: [], evals: 0, closed: false, html: null, probes: 0, lastUrl: '', waitStates: 0 };
      const failOnceLeft = new Map();
      const page = {
        async goto(url) {
          log.gotos.push(url); pl.gotos.push(url); pl.lastUrl = String(url);
          if (opts.failUrls && opts.failUrls.some((x) => url.includes(x))) {
            throw new Error('page.goto: Timeout ' + ab.PAGE_LOAD_TIMEOUT_MS + 'ms exceeded.');
          }
          if (opts.failOnceUrls && opts.failOnceUrls.some((x) => url.includes(x)) && !failOnceLeft.get(url)) {
            failOnceLeft.set(url, 1);
            throw new Error('page.goto: Timeout ' + ab.PAGE_LOAD_TIMEOUT_MS + 'ms exceeded.');
          }
          return null;
        },
        async setContent(html) {
          pl.html = String(html); log.htmls.push(String(html));
        },
        async evaluate(...args) {
          log.evals++; pl.evals++;
          if (opts.throwOnEval) throw new Error('Target page, context or browser has been closed');
          if (args.length <= 1) {
            // probeContent 调用（单参：探测函数）；滚动调用会额外传 dy（两参）
            pl.probes++;
            if (typeof opts.probe === 'function') {
              const r = opts.probe(pl.probes, pl);
              if (r instanceof Error) throw r;
              return r;
            }
            return null; // 未指定 → 探测不到，不进入白屏等待（旧行为）
          }
          return null; // 普通滚动调用（window.scrollBy）
        },
        isClosed: () => pl.closed,
        async close() { pl.closed = true; log.closed = true; },
      };
      if (opts.withWaitForLoadState) {
        page.waitForLoadState = async (state, o) => {
          log.waitStates++; pl.waitStates++;
          if (opts.waitForLoadStateThrows) throw new Error('page.waitForLoadState: Timeout ' + ((o && o.timeout) || 0) + 'ms exceeded.');
          return null;
        };
      }
      pages.push({ page, log: pl });
      return page;
    },
    async close() { stats.contextClosed = true; },
  };
  return { session: { context }, log, stats, pages };
}

// C273：settleAfterLoad 用的最小假 tab —— evaluate 按序列依次返回探测结果（Error 实例则抛出）
function fakeProbeTab(seq, opts = {}) {
  let i = 0;
  const counts = { probes: 0, waitStates: 0 };
  const tab = {
    async evaluate() {
      const r = seq[Math.min(i, seq.length - 1)];
      i++; counts.probes++;
      if (r instanceof Error) throw r;
      return r;
    },
  };
  if (opts.waitForLoadState) {
    tab.waitForLoadState = async () => {
      counts.waitStates++;
      if (opts.throwOnWait) throw new Error('page.waitForLoadState: Timeout exceeded.');
      return null;
    };
  }
  return { tab, counts };
}

function mkProfile(over = {}) {
  return {
    id: 'p_test',
    autoBrowse: { enabled: true, groups: null, minSeconds: 1, maxSeconds: 1, frequency: 'always' },
    hasExecuted: false,
    ...over,
  };
}

function mkDeps({ links, session, timing, increments, marked }) {
  return {
    getLinks: () => links,
    getSession: () => session,
    incrementVisit: (id) => { (increments || []).push(id); return null; },
    markExecuted: (id) => { (marked || []).push(id); },
    timing: timing || fakeTiming(),
  };
}

(async () => {
  // -------------------------------------------------------------------------
  // 1. 纯函数
  // -------------------------------------------------------------------------
  console.log('== 1. 纯函数 ==');
  const d1 = ab.normalizeConfig(null);
  ok('normalizeConfig(null) 默认关闭 / groups=null / 30~60 / always',
    d1.enabled === false && d1.groups === null && d1.minSeconds === 30 && d1.maxSeconds === 60 && d1.frequency === 'always',
    JSON.stringify(d1));

  const d2 = ab.normalizeConfig({ enabled: true, groups: ['A', 'A', ' B ', ''], minSeconds: 20, maxSeconds: 40, frequency: 'firstOnly' });
  ok('normalizeConfig 去重修剪 groups 并保留 firstOnly',
    d2.enabled === true && JSON.stringify(d2.groups) === JSON.stringify(['A', 'B']) && d2.minSeconds === 20 && d2.maxSeconds === 40 && d2.frequency === 'firstOnly',
    JSON.stringify(d2));

  const d3 = ab.normalizeConfig({ groups: [] });
  ok('normalizeConfig 显式空数组保留为 []（≠ 默认全选）', Array.isArray(d3.groups) && d3.groups.length === 0);

  ok('validateConfig max<min 报错', ab.validateConfig({ minSeconds: 60, maxSeconds: 30 }).some((e) => /上限不能小于下限/.test(e)));
  ok('validateConfig 30/60 合法', ab.validateConfig({ minSeconds: 30, maxSeconds: 60 }).length === 0);
  ok('validateConfig frequency 非法报错', ab.validateConfig({ frequency: 'weekly' }).length > 0);
  ok('validateConfig groups 非数组报错', ab.validateConfig({ groups: 'A' }).length > 0);
  ok('validateConfig minSeconds=0 报错', ab.validateConfig({ minSeconds: 0 }).length > 0);
  ok('validateConfig undefined 合法（未配置）', ab.validateConfig(undefined).length === 0);

  ok('isHttpUrl: http/https 通过，其它拒绝',
    ab.isHttpUrl('https://a.com/x') === true && ab.isHttpUrl('http://b.cn') === true
    && ab.isHttpUrl('ftp://x') === false && ab.isHttpUrl('a.com') === false && ab.isHttpUrl('') === false);

  const parsed = ab.parseImportUrls('\n  https://a.com/1 \n\n not-a-url \n http://b.com/2 \n');
  ok('parseImportUrls 过滤空行、校验 URL、保留顺序',
    JSON.stringify(parsed.urls) === JSON.stringify(['https://a.com/1', 'http://b.com/2']) && parsed.errors.length === 1,
    JSON.stringify(parsed));

  // ---- pickBalanced ----
  const links = [
    { id: 'a1', taskGroup: 'A', url: 'u-a1', visitCount: 2, lastVisitedAt: '2026-12-01T00:00:00.000Z', enabled: true },
    { id: 'a2', taskGroup: 'A', url: 'u-a2', visitCount: 1, lastVisitedAt: '2026-12-02T00:00:00.000Z', enabled: true },
    { id: 'a3', taskGroup: 'A', url: 'u-a3', visitCount: 1, lastVisitedAt: null, enabled: true },
    { id: 'a4', taskGroup: 'A', url: 'u-a4', visitCount: 0, lastVisitedAt: null, enabled: false }, // 停用 → 不参与
    { id: 'b1', taskGroup: 'B', url: 'u-b1', visitCount: 5, lastVisitedAt: null, enabled: true },
  ];
  const p1 = ab.pickBalanced(links, 'A');
  ok('pickBalanced: visitCount 最小优先（且忽略 enabled=false 的 0 次链接）', p1 && p1.id === 'a3', p1 && p1.id);

  // 同 visitCount 时 lastVisitedAt 最早（null 视为最早）胜出
  const ties = [
    { id: 't1', taskGroup: 'G', url: 'u1', visitCount: 3, lastVisitedAt: '2026-12-05T00:00:00.000Z', enabled: true },
    { id: 't2', taskGroup: 'G', url: 'u2', visitCount: 3, lastVisitedAt: '2026-12-01T00:00:00.000Z', enabled: true },
    { id: 't3', taskGroup: 'G', url: 'u3', visitCount: 3, lastVisitedAt: '2026-12-03T00:00:00.000Z', enabled: true },
  ];
  ok('pickBalanced: 同次数取 lastVisitedAt 最早', ab.pickBalanced(ties, 'G').id === 't2');

  // 同 visitCount 且 lastVisitedAt 均为 null → 随机，但必在候选集合内；多轮应出现不同结果
  const same = [
    { id: 's1', taskGroup: 'G', url: 'u1', visitCount: 1, lastVisitedAt: null, enabled: true },
    { id: 's2', taskGroup: 'G', url: 'u2', visitCount: 1, lastVisitedAt: null, enabled: true },
  ];
  const seen = new Set();
  for (let i = 0; i < 40; i++) seen.add(ab.pickBalanced(same, 'G').id);
  ok('pickBalanced: 次数与时间都相同 → 随机且只在候选内',
    [...seen].every((id) => id === 's1' || id === 's2') && seen.size === 2, [...seen].join(','));

  ok('pickBalanced: 指定分组不存在/全停用 → null',
    ab.pickBalanced(links, 'Z') === null && ab.pickBalanced([{ id: 'x', taskGroup: 'A', enabled: false, visitCount: 0 }], 'A') === null);

  // ---- shuffle ----
  const orig = [1, 2, 3, 4, 5, 6, 7, 8];
  let sameOrder = 0;
  for (let i = 0; i < 40; i++) {
    const s = ab.shuffle(orig);
    if (JSON.stringify(s) === JSON.stringify(orig)) sameOrder++;
    if (JSON.stringify(s.slice().sort((a, b) => a - b)) !== JSON.stringify(orig)) { sameOrder = -999; break; }
  }
  ok('shuffle 保持元素集合不变', sameOrder !== -999);
  ok('shuffle 不恒等于原序（40 次中至少 1 次不同）', sameOrder < 40, 'sameOrder=' + sameOrder);
  ok('shuffle 不修改原数组', JSON.stringify(orig) === JSON.stringify([1, 2, 3, 4, 5, 6, 7, 8]));

  // ---- resolveGroups / selectLinks ----
  const pool = [
    { id: 'x1', taskGroup: 'A', enabled: true, visitCount: 0, url: 'a1' },
    { id: 'x2', taskGroup: 'A', enabled: true, visitCount: 5, url: 'a2' },
    { id: 'x3', taskGroup: 'B', enabled: true, visitCount: 0, url: 'b1' },
    { id: 'x4', taskGroup: 'C', enabled: true, visitCount: 0, url: 'c1' },
    { id: 'x5', taskGroup: 'D', enabled: true, visitCount: 0, url: 'd1' },
  ];
  ok('resolveGroups(groups=null) → 全部活跃分组 A/B/C/D',
    JSON.stringify(ab.resolveGroups({ groups: null }, pool)) === JSON.stringify(['A', 'B', 'C', 'D']));
  ok('resolveGroups([A,B]) → 仅 A/B',
    JSON.stringify(ab.resolveGroups({ groups: ['A', 'B'] }, pool)) === JSON.stringify(['A', 'B']));
  ok('resolveGroups([Z]) → 不存在则不参与', JSON.stringify(ab.resolveGroups({ groups: ['Z'] }, pool)) === JSON.stringify([]));

  const sel = ab.selectLinks({ groups: ['A', 'B', 'C'] }, pool);
  ok('selectLinks 每组各抽 1 条（3 组 → 3 条）', sel.picked.length === 3
    && sel.picked.map((x) => x.taskGroup).sort().join(',') === 'A,B,C', JSON.stringify(sel.picked.map((x) => x.id)));
  ok('selectLinks 组内按最小 visitCount 抽取（A 组抽到 0 次的 x1）', sel.picked.find((x) => x.taskGroup === 'A').id === 'x1');

  const sel2 = ab.selectLinks({ groups: ['A', 'B', 'C'] }, [
    { id: 'm1', taskGroup: 'A', enabled: true, visitCount: 0, url: 'a' },
    { id: 'm2', taskGroup: 'B', enabled: false, visitCount: 0, url: 'b' },
    { id: 'm3', taskGroup: 'C', enabled: false, visitCount: 2, url: 'c' },
  ]);
  ok('某组无可用链接 → missing 记录、不报错', sel2.picked.length === 1 && JSON.stringify(sel2.missing) === JSON.stringify(['B', 'C']));
  // 池中从未出现过的分组名（如配置里残留的旧组名）：按「活跃分组＝池中出现过的分组」语义忽略，不进 missing、也不报错。
  const sel2b = ab.selectLinks({ groups: ['A', 'Z'] }, [
    { id: 'm1', taskGroup: 'A', enabled: true, visitCount: 0, url: 'a' },
  ]);
  ok('配置里但池中不存在的分组 → 忽略（既不抽取也不进 missing）', sel2b.picked.length === 1 && JSON.stringify(sel2b.missing) === JSON.stringify([]));

  const sums = ab.summarizeGroups(pool);
  ok('summarizeGroups 汇总数量/启用/累计访问', sums.length === 4 && sums[0].name === 'A' && sums[0].total === 2 && sums[0].visits === 5);

  // C272：完成提示页 HTML（纯函数）
  const noticeHtml = ab.buildNoticeHtml({
    profileName: '<b>环境</b>',
    total: 2,
    done: 1,
    startedAt: 1000,
    finishedAt: 66000,
    results: [
      { taskGroup: 'A', url: 'https://a.example/1?x=1&y=2', ok: true },
      { taskGroup: 'B', url: 'https://b.example/2', ok: false },
    ],
  });
  ok('buildNoticeHtml：含完成标题 / 成功访问 1 / 2 条 / 失败计数 / 用时 1 分 5 秒',
    /<title>自动浏览已完成<\/title>/.test(noticeHtml) && /自动浏览已完成/.test(noticeHtml)
    && /成功访问 1 \/ 2 条（1 条加载失败已跳过）/.test(noticeHtml) && /用时 1 分 5 秒/.test(noticeHtml));
  ok('buildNoticeHtml：结果行区分已访问 / 加载失败 · 已跳过',
    /已访问/.test(noticeHtml) && /加载失败 · 已跳过/.test(noticeHtml) && noticeHtml.includes('https://a.example/1?x=1&amp;y=2'));
  ok('buildNoticeHtml：对分组/环境名/URL 做 HTML 转义（不注入标签）',
    noticeHtml.includes('&lt;b&gt;环境&lt;/b&gt;') && !noticeHtml.includes('<b>环境</b>'));
  ok('buildNoticeHtml：不含外部资源引用（img/script/link 外链全无）',
    !/<(script|img|link)\b/i.test(noticeHtml) && !/https?:\/\/[^"'<>]*\.(js|css|png|jpg)/i.test(noticeHtml.replace(/<a [^>]*>/g, '')));

  // -------------------------------------------------------------------------
  // 2. db 层（临时数据根）
  // -------------------------------------------------------------------------
  console.log('== 2. db 层（隔离临时数据根） ==');
  ok('数据根已隔离到临时目录', String(db.getAutoBrowseLinks()).length >= 0 && process.env.FPB_DATA_DIR === tmpRoot);

  const l1 = ab.newLink('A', 'https://a.example/1', '2026-12-20T00:00:00.000Z');
  const l2 = ab.newLink('A', 'https://a.example/2', '2026-12-20T00:00:00.000Z');
  const l3 = ab.newLink('B', 'https://b.example/1', '2026-12-20T00:00:00.000Z');
  db.saveAutoBrowseLinks([l1, l2, l3]);
  ok('saveAutoBrowseLinks/getAutoBrowseLinks 回读一致', db.getAutoBrowseLinks().length === 3 && db.getAutoBrowseLink(l1.id).url === 'https://a.example/1');
  ok('新链接默认 visitCount=0 / lastVisitedAt=null / enabled=true',
    l1.visitCount === 0 && l1.lastVisitedAt === null && l1.enabled === true);

  const inc1 = db.incrementAutoBrowseVisit(l1.id);
  ok('incrementAutoBrowseVisit: +1 且写入 lastVisitedAt',
    inc1.visitCount === 1 && typeof inc1.lastVisitedAt === 'string' && db.getAutoBrowseLink(l1.id).visitCount === 1);

  // 并发：20 次「同时」+1（Promise.all 微任务交错）→ 不丢更新
  await Promise.all(Array.from({ length: 20 }, () => Promise.resolve().then(() => db.incrementAutoBrowseVisit(l1.id))));
  ok('incrementAutoBrowseVisit 20 次并发 +1 无丢更新（=21）', db.getAutoBrowseLink(l1.id).visitCount === 21,
    'got ' + db.getAutoBrowseLink(l1.id).visitCount);

  ok('incrementAutoBrowseVisit 不存在的 id → null', db.incrementAutoBrowseVisit('nope') === null);

  const upd = db.updateAutoBrowseLink(l2.id, { enabled: false });
  ok('updateAutoBrowseLink: enabled=false 生效', upd.enabled === false && db.getAutoBrowseLink(l2.id).enabled === false);

  const changed = db.resetAutoBrowseCounts({ group: 'A' });
  ok('resetAutoBrowseCounts(group=A) 只重置 A 组', changed === 2 && db.getAutoBrowseLink(l1.id).visitCount === 0
    && db.getAutoBrowseLink(l1.id).lastVisitedAt === null && db.getAutoBrowseLink(l3.id).visitCount === 0);

  ok('deleteAutoBrowseLink 删除一条', db.deleteAutoBrowseLink(l2.id) === 1 && db.getAutoBrowseLinks().length === 2);
  db.saveAutoBrowseLinks([]);

  // -------------------------------------------------------------------------
  // 3. execute 执行器（注入假 page/session/timing）
  // -------------------------------------------------------------------------
  console.log('== 3. execute 执行器 ==');

  const poolLinks = () => [
    { id: 'A1', taskGroup: 'A', url: 'https://a.example/1', visitCount: 0, lastVisitedAt: null, enabled: true },
    { id: 'A2', taskGroup: 'A', url: 'https://a.example/2', visitCount: 5, lastVisitedAt: null, enabled: true },
    { id: 'B1', taskGroup: 'B', url: 'https://b.example/1', visitCount: 0, lastVisitedAt: null, enabled: true },
    { id: 'C1', taskGroup: 'C', url: 'https://c.example/1', visitCount: 0, lastVisitedAt: null, enabled: true },
  ];

  // 3a：正常流程（3 组 → 3 条，全部成功 → increment 3 次；每条链一个新标签页，访问完不关闭）
  {
    const increments = [];
    const marked = [];
    const { session, log, stats, pages } = makeSession();
    const p = mkProfile({ name: '测试环境', autoBrowse: { enabled: true, groups: null, minSeconds: 1, maxSeconds: 1, frequency: 'always' } });
    const r = await ab.execute(p, mkDeps({ links: poolLinks(), session, increments, marked }));
    ok('execute 正常：3 组各抽 1 条 → done=3 total=3', r.ok === true && r.done === 3 && r.total === 3, JSON.stringify(r));
    ok('execute 正常：每条链接各开一个新标签页 + 完成后另开 1 个提示页（newPage 4 次）', stats.newPageCalls === 4, 'calls=' + stats.newPageCalls);
    const linkPages = pages.filter((x) => x.log.gotos.length > 0);
    ok('execute 正常：每个网址标签页各自加载 1 条链接（3 个 page 各 1 次 goto）',
      linkPages.length === 3 && linkPages.every((x) => x.log.gotos.length === 1) && log.gotos.length === 3,
      JSON.stringify(pages.map((x) => x.log.gotos)));
    ok('execute 正常：完整停留后每条约 increment 1 次（共 3 次、id 等于所抽 3 条）',
      increments.length === 3 && new Set(increments).size === 3 && increments.includes('A1') && increments.includes('B1') && increments.includes('C1'),
      JSON.stringify(increments));
    ok('execute 正常：always 不写 hasExecuted 标记', marked.length === 0);
    ok('execute 正常：全部标签页均未关闭（保留给用户），context 也未关闭（浏览器保持开启）',
      pages.every((x) => x.log.closed === false) && log.closed === false && stats.contextClosed === false);
    // C272：完成后新开一个标签页显示「自动浏览已完成」摘要（不走导航，setContent 渲染）
    const noticePages = pages.filter((x) => typeof x.log.html === 'string');
    const noticeHtml = noticePages.length === 1 ? noticePages[0].log.html : '';
    ok('execute 正常：新开 1 个提示标签页（第 4 个 page，无 goto，setContent 完成页）',
      pages.length === 4 && noticePages.length === 1 && noticePages[0] === pages[3] && noticePages[0].log.gotos.length === 0,
      JSON.stringify(pages.map((x) => ({ g: x.log.gotos.length, h: typeof x.log.html }))));
    ok('execute 正常：提示页内容含「自动浏览已完成」/「成功访问 3 / 3 条」/ 3 条链接 / 环境名 / 保留标签页说明',
      /自动浏览已完成/.test(noticeHtml) && /成功访问 3 \/ 3 条/.test(noticeHtml)
      && noticeHtml.includes('https://a.example/1') && noticeHtml.includes('https://b.example/1') && noticeHtml.includes('https://c.example/1')
      && noticeHtml.includes('测试环境') && /独立标签页中保持打开/.test(noticeHtml)
      && /<title>自动浏览已完成<\/title>/.test(noticeHtml), noticeHtml.slice(0, 200));
    ok('execute 正常：返回 noticeOpened=true 且 lastRun 记录 noticeOpened=true', r.noticeOpened === true);
    ok('execute 正常：结束后状态已清理（isRunning=false）', ab.isRunning('p_test') === false);
    const st = ab.status('p_test');
    ok('execute 正常：status().lastRun 记录完成摘要（completedAll=true / done=3 / total=3 / failed=0 / noticeOpened=true）',
      st.running === false && !!st.lastRun && st.lastRun.completedAll === true && st.lastRun.done === 3 && st.lastRun.total === 3 && st.lastRun.failed === 0 && st.lastRun.noticeOpened === true,
      JSON.stringify(st));
  }

  // 3b：单页超时/报错 → 跳过并继续下一个、不计数（已开的标签页保持打开不关闭）
  {
    const increments = [];
    const marked = [];
    const { session, log, stats, pages } = makeSession({ failUrls: ['a.example/1'] });
    const p = mkProfile({ id: 'p_timeout', autoBrowse: { enabled: true, groups: null, minSeconds: 1, maxSeconds: 1, frequency: 'always' } });
    const r = await ab.execute(p, mkDeps({ links: poolLinks(), session, increments, marked }));
    const a1Page = pages.find((x) => x.log.gotos.some((u) => u.includes('a.example/1')));
    ok('execute 超时：失败那条重试 1 次后仍失败才跳过（A1×2 + 其余各 1 次 = goto 4 次）',
      log.gotos.length === 4 && a1Page && a1Page.log.gotos.length === 2, JSON.stringify(log.gotos));
    ok('execute 超时：失败那条不计数，其余 2 条计数（done=2）', r.done === 2 && increments.length === 2
      && !increments.includes('A1') && increments.includes('B1') && increments.includes('C1'), JSON.stringify({ r, increments }));
    ok('execute 超时：结果里明确 ok=false', r.results.some((x) => x.id === 'A1' && x.ok === false));
    ok('execute 超时：超时的标签页也不关闭（4 个 page 均未 close）',
      stats.newPageCalls === 4 && pages.every((x) => x.log.closed === false) && stats.contextClosed === false);
    ok('execute 超时：仍有完成提示页，且如实写「成功访问 2 / 3 条（1 条加载失败已跳过）」+ 该条标「加载失败」',
      pages.length === 4 && typeof pages[3].log.html === 'string'
      && /成功访问 2 \/ 3 条（1 条加载失败已跳过）/.test(pages[3].log.html)
      && /加载失败 · 已跳过/.test(pages[3].log.html), (pages[3] && pages[3].log.html || '').slice(0, 160));
    ok('execute 超时：lastRun 记 failed=1 / completedAll=true', ab.status('p_timeout').lastRun && ab.status('p_timeout').lastRun.failed === 1
      && ab.status('p_timeout').lastRun.completedAll === true);
  }

  // 3c：停留期间滚动（10 秒停留 + 固定 random=0.5 → 4~8s 间隔的 evaluate 调用 ≥1 次）
  {
    const increments = [];
    const { session, log } = makeSession();
    const p = mkProfile({
      id: 'p_scroll',
      autoBrowse: { enabled: true, groups: ['B'], minSeconds: 10, maxSeconds: 10, frequency: 'always' },
    });
    const r = await ab.execute(p, mkDeps({ links: poolLinks(), session, increments, marked: [] }));
    ok('execute 滚动：停留 10s 内调用 evaluate（window.scrollBy）≥ 1 次', log.evals >= 1, 'evals=' + log.evals);
    ok('execute 滚动：完整停留仍只计 1 次', r.done === 1 && increments.length === 1 && increments[0] === 'B1');
  }

  // 3d：仅首次执行（firstOnly）→ 全部访问完毕后 markExecuted；再次执行被跳过
  {
    const increments = [];
    const marked = [];
    const { session, stats } = makeSession();
    const p = mkProfile({ id: 'p_first', hasExecuted: false, autoBrowse: { enabled: true, groups: null, minSeconds: 1, maxSeconds: 1, frequency: 'firstOnly' } });
    const r1 = await ab.execute(p, mkDeps({ links: poolLinks(), session, increments, marked }));
    ok('firstOnly 首次执行完成后 markExecuted 调用 1 次', r1.ok === true && marked.length === 1 && marked[0] === 'p_first', JSON.stringify(marked));

    const p2 = { ...p, hasExecuted: true };
    const r2 = await ab.execute(p2, mkDeps({ links: poolLinks(), session, increments, marked }));
    ok('firstOnly 已执行后再次启动 → skipped=already_executed（不建新页，也不开提示页）', r2.skipped === 'already_executed' && stats.newPageCalls === 4,
      JSON.stringify(r2) + ' calls=' + stats.newPageCalls);
  }

  // 3e：停留过程中窗口关闭（evaluate 抛错）→ 不抛异常、当次不计数、中断后续
  {
    const increments = [];
    const marked = [];
    const { session, pages: closedPages } = makeSession({ throwOnEval: true });
    // 用 10s 停留确保会走到 evaluate；random=0.5 → 6000ms 后第一次 evaluate 抛错
    const p = mkProfile({ id: 'p_closed', autoBrowse: { enabled: true, groups: null, minSeconds: 10, maxSeconds: 10, frequency: 'firstOnly' } });
    let threw = false;
    let r;
    try { r = await ab.execute(p, mkDeps({ links: poolLinks(), session, increments, marked })); } catch (e) { threw = true; }
    ok('窗口关闭：execute 不向外抛异常', threw === false);
    ok('窗口关闭：未完整停留 → 不计入 visitCount', increments.length === 0, JSON.stringify(increments));
    ok('窗口关闭：未全部访问完毕 → 不写 hasExecuted', marked.length === 0);
    ok('窗口关闭：中断时不新开完成提示页（不弹「已完成」）',
      closedPages.every((x) => x.log.html === null) && r.noticeOpened === false, JSON.stringify(r));
    ok('窗口关闭：运行态已清理（不会卡死后续调度）', ab.isRunning('p_closed') === false);
    const stClosed = ab.status('p_closed');
    ok('窗口关闭：lastRun 记 completedAll=false（前端据此不弹「已完成」）',
      !!stClosed.lastRun && stClosed.lastRun.completedAll === false && stClosed.lastRun.done === 0, JSON.stringify(stClosed));
  }

  // 3f：disabled / 无 session / 无链接
  {
    const rDisabled = await ab.execute(mkProfile({ autoBrowse: { enabled: false } }), mkDeps({ links: poolLinks(), session: makeSession().session }));
    ok('disabled → skipped=disabled', rDisabled.skipped === 'disabled');

    const rNoSession = await ab.execute(mkProfile(), mkDeps({ links: poolLinks(), session: null }));
    ok('浏览器未运行（无 session）→ skipped=no_session', rNoSession.skipped === 'no_session');

    const rNoLinks = await ab.execute(mkProfile(), mkDeps({ links: [], session: makeSession().session }));
    ok('池子为空 → skipped=no_links', rNoLinks.skipped === 'no_links');

    const rNoGroups = await ab.execute(mkProfile({ autoBrowse: { enabled: true, groups: [], minSeconds: 1, maxSeconds: 1, frequency: 'always' } }),
      mkDeps({ links: poolLinks(), session: makeSession().session }));
    ok('指定空分组数组 → 无链接可抽（skipped=no_links）', rNoGroups.skipped === 'no_links');
  }

  // 3g：maybeStart 永不 reject（fire-and-forget 安全）
  {
    let rejected = false;
    try {
      await ab.maybeStart({ id: 'p_ms', autoBrowse: { enabled: true, groups: null, minSeconds: 1, maxSeconds: 1, frequency: 'always' }, hasExecuted: false });
    } catch (e) { rejected = true; }
    ok('maybeStart 在无浏览器 session 时不 reject（返回 skipped）', rejected === false);
    ok('被跳过（无 session）不写 lastRun（避免前端误弹旧的「已完成」）', ab.status('p_ms').lastRun == null);
  }

  // -------------------------------------------------------------------------
  // 4. C273：慢网容忍（90s 超时 + 失败重试 + 白屏/未渲染等待）
  // -------------------------------------------------------------------------
  console.log('== 4. C273 慢网容忍 ==');

  ok('C273 常量：加载超时放宽到 90s、最多 2 次尝试、重试间隔 4s、白屏复查上限 15s、load 等待上限 20s',
    ab.PAGE_LOAD_TIMEOUT_MS === 90000 && ab.PAGE_LOAD_MAX_ATTEMPTS === 2 && ab.PAGE_LOAD_RETRY_DELAY_MS === 4000
    && ab.BLANK_SETTLE_MAX_MS === 15000 && ab.LOAD_SETTLE_TIMEOUT_MS === 20000 && ab.BLANK_POLL_MS === 1500);

  // ---- settleAfterLoad ----
  {
    const content = { href: 'https://x.example/', ready: 'complete', textLen: 120 };
    const blank = { href: 'https://x.example/', ready: 'interactive', textLen: 0 };

    const a = fakeProbeTab([content], { waitForLoadState: true });
    const t1 = fakeTiming();
    const r1 = await ab.settleAfterLoad(a.tab, t1);
    ok('settleAfterLoad：已有正文 → 不额外等待（waitedMs=0, blank=false），且等过 load 状态',
      r1.waitedMs === 0 && r1.blank === false && a.counts.probes === 1 && a.counts.waitStates === 1, JSON.stringify({ r1, c: a.counts }));

    const b = fakeProbeTab([content], { waitForLoadState: true, throwOnWait: true });
    let settleThrew = false;
    let r2 = null;
    try { r2 = await ab.settleAfterLoad(b.tab, fakeTiming()); } catch (e) { settleThrew = true; }
    ok('settleAfterLoad：waitForLoadState 超时/抛错被吞掉，不影响流程', settleThrew === false && r2 && r2.blank === false);

    const c = fakeProbeTab([blank, blank, blank, content]);
    const t3 = fakeTiming();
    const r3 = await ab.settleAfterLoad(c.tab, t3);
    ok('settleAfterLoad：白屏 3 次后出现正文 → 等 4.5s 后返回 blank=false（探测 4 次）',
      r3.waitedMs === 4500 && r3.blank === false && c.counts.probes === 4 && t3.now() === 4500, JSON.stringify({ r3, c: c.counts, now: t3.now() }));

    const d = fakeProbeTab([blank]);
    const t4 = fakeTiming();
    const r4 = await ab.settleAfterLoad(d.tab, t4);
    ok('settleAfterLoad：一直白屏 → 最多等满 15s 就放行（不判失败、不无限等）',
      r4.waitedMs === 15000 && r4.blank === true && t4.now() === 15000 && d.counts.probes >= 10, JSON.stringify({ r4, now: t4.now(), probes: d.counts.probes }));

    const e = fakeProbeTab([new Error('Target page, context or browser has been closed'), content]);
    const t5 = fakeTiming();
    const r5 = await ab.settleAfterLoad(e.tab, t5);
    ok('settleAfterLoad：探测抛错（页面被关/无法执行）→ 立即返回，不等满 15s',
      r5.waitedMs === 0 && r5.blank === null && t5.now() === 0, JSON.stringify(r5));

    const f = fakeProbeTab([null]);
    const r6 = await ab.settleAfterLoad(f.tab, fakeTiming());
    ok('settleAfterLoad：探测返回 null（假页面）→ 不等、blank=null', r6.waitedMs === 0 && r6.blank === null, JSON.stringify(r6));
  }

  // ---- loadWithRetry ----
  {
    // 首次超时 → 等 4s 重试成功
    let calls = 0;
    const t = fakeTiming();
    const tab = {
      async goto() {
        calls++;
        if (calls === 1) throw new Error('page.goto: Timeout 90000ms exceeded.');
        return null;
      },
      async evaluate() { return { href: 'about:blank', ready: 'loading', textLen: 0 }; },
    };
    const r = await ab.loadWithRetry(tab, 'https://slow.example/', t);
    ok('loadWithRetry：首次超时 → 等 4s 重试成功（attempts=2, loaded=true）',
      r.loaded === true && r.attempts === 2 && calls === 2 && t.now() === 4000 && r.error === null, JSON.stringify({ r, calls, now: t.now() }));

    // 两次都超时 → 失败，总重试等待 4s
    let calls2 = 0;
    const t2 = fakeTiming();
    const tab2 = {
      async goto() { calls2++; throw new Error('page.goto: Timeout 90000ms exceeded.'); },
      async evaluate() { return { href: 'about:blank', ready: 'loading', textLen: 0 }; },
    };
    const r2 = await ab.loadWithRetry(tab2, 'https://dead.example/', t2);
    ok('loadWithRetry：两次都超时 → loaded=false、attempts=2、带 error（由调用方跳过不计数）',
      r2.loaded === false && r2.attempts === 2 && calls2 === 2 && /Timeout/.test(r2.error || '') && t2.now() === 4000, JSON.stringify({ r2, calls2 }));

    // 超时但页面其实已经有正文 → 不再重试，直接算加载成功
    let calls3 = 0;
    const t3 = fakeTiming();
    const tab3 = {
      async goto() { calls3++; throw new Error('page.goto: Timeout 90000ms exceeded.'); },
      async evaluate() { return { href: 'https://slow.example/landed', ready: 'interactive', textLen: 180 }; },
    };
    const r3 = await ab.loadWithRetry(tab3, 'https://slow.example/', t3);
    ok('loadWithRetry：goto 超时但页面已有正文 → 视为加载成功（不重试、不等待）',
      r3.loaded === true && r3.attempts === 1 && r3.viaContent === true && calls3 === 1 && t3.now() === 0, JSON.stringify({ r3, calls3 }));
  }

  // ---- execute 集成：慢网重试成功 ----
  {
    const increments = [];
    const { session, pages } = makeSession({ failOnceUrls: ['a.example/1'] });
    const p = mkProfile({ id: 'p_slow', autoBrowse: { enabled: true, groups: ['A'], minSeconds: 1, maxSeconds: 1, frequency: 'always' } });
    const r = await ab.execute(p, mkDeps({ links: poolLinks(), session, increments }));
    const a1Page = pages.find((x) => x.log.gotos.length > 0);
    ok('execute 慢网重试：首次超时、重试成功 → 该条算已访问并计数（done=1, increments=[A1]）',
      r.done === 1 && r.total === 1 && increments.join(',') === 'A1' && r.results[0].ok === true, JSON.stringify({ r, increments }));
    ok('execute 慢网重试：该标签页 goto 2 次（重试 1 次），标签页仍不关闭',
      a1Page && a1Page.log.gotos.length === 2 && a1Page.log.closed === false, JSON.stringify(a1Page && a1Page.log.gotos));
  }

  // ---- execute 集成：goto 超时但页面已有正文 → 当成功 ----
  {
    const increments = [];
    const probe = () => ({ href: 'https://webflow.com/landed', ready: 'interactive', textLen: 300 });
    const { session, pages } = makeSession({ failUrls: ['b.example/1'], probe });
    const p = mkProfile({ id: 'p_landed', autoBrowse: { enabled: true, groups: ['B'], minSeconds: 1, maxSeconds: 1, frequency: 'always' } });
    const r = await ab.execute(p, mkDeps({ links: poolLinks(), session, increments }));
    const bPage = pages.find((x) => x.log.gotos.length > 0);
    ok('execute 已出内容：goto 超时但页面已有正文 → 不判失败、不重试（goto 1 次），照常停留并计数',
      r.done === 1 && increments.join(',') === 'B1' && bPage && bPage.log.gotos.length === 1, JSON.stringify({ r, increments, gotos: bPage && bPage.log.gotos }));
  }

  // ---- execute 集成：白屏多等一会再开始停留 ----
  {
    const increments = [];
    const probe = (n) => ({ href: 'https://c.example/1', ready: n >= 3 ? 'complete' : 'interactive', textLen: n >= 3 ? 80 : 0 });
    const { session, pages } = makeSession({ probe });
    const p = mkProfile({ id: 'p_blank', autoBrowse: { enabled: true, groups: ['C'], minSeconds: 1, maxSeconds: 1, frequency: 'always' } });
    const t = fakeTiming();
    const r = await ab.execute(p, mkDeps({ links: poolLinks(), session, increments, timing: t }));
    const cPage = pages.find((x) => x.log.gotos.length > 0);
    ok('execute 白屏等待：前 2 次探测白屏、第 3 次有正文 → 先等 3s 再停留，最终照常计数',
      r.done === 1 && increments.join(',') === 'C1' && cPage && cPage.log.probes === 3 && t.now() === 4000,
      JSON.stringify({ done: r.done, probes: cPage && cPage.log.probes, now: t.now(), increments }));
  }

  // ---- execute 集成：一直白屏也不判失败、不卡死 ----
  {
    const increments = [];
    const probe = () => ({ href: 'https://a.example/1', ready: 'loading', textLen: 0 });
    const { session, pages } = makeSession({ probe });
    const p = mkProfile({ id: 'p_blank_forever', autoBrowse: { enabled: true, groups: ['A'], minSeconds: 1, maxSeconds: 1, frequency: 'always' } });
    const t = fakeTiming();
    const r = await ab.execute(p, mkDeps({ links: poolLinks(), session, increments, timing: t }));
    const aPage = pages.find((x) => x.log.gotos.length > 0);
    ok('execute 一直白屏：最多等 15s 后仍进入停留并计数（不判失败、不无限等）',
      r.done === 1 && increments.join(',') === 'A1' && aPage && aPage.log.probes >= 10 && t.now() === 16000,
      JSON.stringify({ done: r.done, probes: aPage && aPage.log.probes, now: t.now() }));
  }

  // -------------------------------------------------------------------------
  console.log('\n结果：' + pass + ' 通过 / ' + reds.length + ' 失败');
  if (reds.length) { console.log('失败项：'); reds.forEach((r) => console.log('  - ' + r)); }
  process.exit(reds.length ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
