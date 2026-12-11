// C221：启动后自动「Cookie 预热」——把 tools/cookie_warmup 从「要手动跑的脚本」
// 变成「启动环境就自动执行的一环」，并在完成后给出可视回执（浏览器内结果页 + 前端 Toast）。
//
// 为什么执行体仍是外部 Python 进程，而不是在 Node 里重写一遍：
//   预热 = 拟人化浏览（贝塞尔鼠标轨迹、滚轮分轮、跨 frame 的 CMP 处理、站内链接聚类过滤）。
//   这套行为在 Python 侧已经调通并有真实数据（54→195 条 Cookie / 18→67 域名 / 重启后仍在）。
//   在 Node 里重写等于把行为逻辑与维护面翻倍，收益为 0。本模块只做四件事：
//   挑端口 → 起进程 → 收尾解析 → 把结构化结果交回产品（页面 / 接口）。
//
// 三条硬约束（都是踩过的）：
//   ① 子进程必须 --keep-open：预热结束绝不能关掉用户刚启动的浏览器（Cookie 由 Chromium
//      异步 flush 落盘，且用户可能马上要接着用这个窗口）。
//   ② 子进程自己也会 POST launch（要拿 CDP 端点），必须带 noAutoWarmup=true，
//      否则就是「启动 → 预热 → 启动 → 预热」的无限递归。本模块另有「同 profile 只跑一个」
//      的锁作为第二道防线（第一道在路由层，第二道在这里）。
//   ③ 子进程输出不能无界累积：只保留尾部 N 行。结果页要的是结论，不是全量日志；
//      日志全量已在 tools/cookie_warmup/logs/*.json 里。
//
// 边界（如实登记）：
//   · 依赖系统 Python + playwright/requests。缺失时状态为 skipped 并带原因，
//     **不会**影响环境启动本身（启动成功就是成功，预热是增强项）。
//   · 结果只在本进程内存态，服务重启后回到 idle；历史明细看 logs 目录。
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const REPO_ROOT = path.resolve(__dirname, '..');
const TOOL_DIR = path.join(REPO_ROOT, 'tools', 'cookie_warmup');
const MAIN_PY = path.join(TOOL_DIR, 'main.py');

// C223：自动「养 Cookie」的全局开关（系统设置里可关）。默认开 —— C221 的语义就是
// 「启动环境就自动养」；关掉后 launch 既不预热、也**不再为该环境白开 CDP 调试端口**
// （端口只为接管服务，不接管就没必要开，攻击面也更小）。
// 优先级：FPB_WARMUP_AUTO=0（运维逃生阀，UI 不可覆盖）> 设置里保存的开关 > 默认开。
// 落盘跟 dataRoot 走（FPB_DATA_DIR 会把回归隔离开，绝不污染产品数据根）；判定只在 getAuto 一处。
const { dataRoot } = require('./dataRoot');
const PREFS_FILE = process.env.FPB_WARMUP_PREFS_FILE
  ? path.resolve(process.env.FPB_WARMUP_PREFS_FILE)
  : path.join(dataRoot(), 'warmup_prefs.json');

function readPrefs() {
  try {
    if (!fs.existsSync(PREFS_FILE)) return {};
    const obj = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8'));
    return obj && typeof obj === 'object' ? obj : {};
  } catch (e) {
    // 读坏按「未设置」处理（与 settings.readAll 的 fail-soft 展示面一致）；
    // 写路径是 tmp+rename 原子写，正常不会读坏。
    return {};
  }
}

function writePrefs(obj) {
  fs.mkdirSync(path.dirname(PREFS_FILE), { recursive: true });
  const tmp = PREFS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, PREFS_FILE);
}

// 开关的唯一判定点。saved=null 表示「从未设置过」，UI 据此区分「默认开」与「显式开」。
function getAuto() {
  const envRaw = String(process.env.FPB_WARMUP_AUTO || '').trim();
  const envOff = envRaw === '0' || /^(false|off|no)$/i.test(envRaw);
  const envOn = envRaw === '1' || /^(true|on|yes)$/i.test(envRaw);
  const envOverride = envOff || envOn;
  const prefs = readPrefs();
  const saved = prefs.auto === undefined || prefs.auto === null ? null : prefs.auto === true;
  // C224：默认 **关**。这个功能会在启动后自动开若干个站点浏览 30~60 秒，
  // 是「主动替用户做事」，不能因为「没配置过」就默认替他决定 —— 只点了「启动」
  // 的人会莫名看到浏览器自己乱逛。要嘛在系统设置里显式打开，要嘛在该环境手动点「养 Cookie」。
  const auto = envOff ? false : (envOn ? true : (saved === null ? false : saved));
  return {
    auto,
    source: envOverride ? 'env' : (saved === null ? 'default' : 'settings'),
    envOverride,
    env: envOverride ? envRaw : null,
    saved,
    updatedAt: prefs.updatedAt || null,
    file: PREFS_FILE,
  };
}

function setAuto(v) {
  if (typeof v !== 'boolean') throw new Error('auto 必须是布尔值');
  const prefs = readPrefs();
  prefs.auto = v;
  prefs.updatedAt = new Date().toISOString();
  writePrefs(prefs);
  return getAuto();
}

// CDP 端口挑选的起点（只绑 127.0.0.1）。为什么需要它：
// 预热脚本必须 connect_over_cdp 接管**产品启动的那个实例**，而端口是启动参数、
// 无法热加 —— 所以端口必须在 launch 之前就定下来，再交给脚本。
//
// ★ C262 真实缺陷（2026-12-12，用户报「同样一条代理其他指纹浏览器很稳，我们这里
//   报 launchPersistentContext: Failed to launch the browser process」）：
//   起点**曾是 9333**，而 9333 正落在 Windows 的**保留端口段 9333–9432** 里
//   （本机实测 `netsh int ipv4 show excludedportrange protocol=tcp`：
//     1059-1258 / 9079-9278 / **9333-9432** / 9453-9552 / 9553-9652 / 9653-9752 / 50000-50059；
//     Hyper-V / WinNAT 动态保留，**会随系统重启或网络配置漂移**）。
//   绑定保留段端口恒回 `EACCES: permission denied` ⇒ Chrome 开不了 debug 端口 ⇒
//   「CDP 端点 9333 在限定时间内未就绪」⇒ 回退 Playwright 时又与尚未退出的实例抢
//   同一 user-data-dir ⇒ 用户看到的那条 launch 失败。
//   起点挪到 12000（**远离**上述各段）只是降低撞段概率；真正的判据是 canBind()，
//   所以宿主再漂移也不需要改代码。
const CDP_PORT_BASE = 12000;
const CDP_PORT_SPAN = 120;

// 单次预热的最长容忍时间。3 站实测 3~5 分钟；给到 25 分钟是为了容纳站点慢 +
// 跨 frame CMP 重试 + 代理抖动，超过视为卡死并杀掉（不让它无限挂着占端口）。
const DEFAULT_TIMEOUT_MS = 25 * 60 * 1000;
const MAX_TAIL_LINES = 150;

// profileId -> 状态机
//   { status: 'running'|'done'|'failed'|'skipped'|'cancelled', startedAt, finishedAt,
//     cdpPort, sites, reason, result, tail, child }
const runners = new Map();
// 排队中的预热（全局并发=1 的等待队列）：[{ profileId, profile, opts }]
const queue = [];
// profileId -> 已分配 CDP 端口（同一 profile 复用，避免每次启动端口漂移）
const profilePorts = new Map();
// 刚分配、浏览器可能还没开始监听的端口（防并发启动把同一端口发给两个 profile）
const pendingPorts = new Set();

let _runtime = null;

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

// ---------------------------------------------------------------------------
// 端口挑选
// ---------------------------------------------------------------------------
// ★ C262：这里有两个**语义完全不同**的探测，不能混用（旧实现混用了，见下）。
//
// ① isPortBusy(port) —— connect 探活，只回答「**此刻有没有人在监听**」。
//    ECONNREFUSED = 没人监听。它的正当用途只有一个：判断「浏览器是否已经在这个端口
//    上监听」以便复用，见 ensureCdpPort。
//
// ② canBind(port) —— bind 探活，回答「**本机是否允许绑定**」。这是挑 CDP 端口的
//    唯一可靠判据。实测（2026-12-12）：bind 9333 回 EACCES，而 connect 9333 回
//    busy=false —— 即 connect **无法区分「空闲」与「系统禁止绑定」**，用它挑端口
//    必然选中保留段，Chrome 随后 bind 失败。旧实现正是用 connect 挑端口，所以
//    CDP_PORT_BASE=9333 时**每一次**预热都注定失败（SPAN=60 也全落在保留段内）。
function isPortBusy(port) {
  return new Promise((resolve) => {
    let done = false;
    let sock;
    const finish = (busy) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) {}
      resolve(busy);
    };
    try {
      sock = net.connect({ host: '127.0.0.1', port });
    } catch (e) {
      return resolve(false);
    }
    sock.setTimeout(700);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    // 除 ECONNREFUSED 之外的错误按「未占用」处理 —— 对 ① 的语义（有没有监听者）成立。
    sock.once('error', () => finish(false));
  });
}

// 能否**绑定**该端口：{ ok, code }。ok=true 表示本进程此刻能 bind（探测后立即 close，
// 不常驻占用 —— listen socket 关闭不产生 TIME_WAIT，所以紧接着 Chrome 再绑不受影响）。
// EACCES = 系统保留段（WinNAT/Hyper-V），EADDRINUSE = 被别人占了 —— 两者都必须跳过。
function canBind(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    let done = false;
    const finish = (ok, code) => {
      if (done) return;
      done = true;
      try { srv.close(); } catch (e) {}
      resolve({ ok, code: code || null });
    };
    srv.once('error', (e) => finish(false, (e && e.code) || 'ERROR'));
    srv.listen(port, '127.0.0.1', () => finish(true, null));
  });
}

async function pickFreePort() {
  const skipped = [];
  for (let i = 0; i < CDP_PORT_SPAN; i++) {
    const port = CDP_PORT_BASE + i;
    if (pendingPorts.has(port)) continue;
    const b = await canBind(port);
    if (!b.ok) {
      skipped.push(port + ':' + b.code);
      continue;
    }
    pendingPorts.add(port);
    // 启动窗口过后放开预约标记：此后端口是否可用由「真的有人在监听吗」决定。
    const t = setTimeout(() => pendingPorts.delete(port), 20000);
    if (t.unref) t.unref();
    return port;
  }
  // 整段都绑不上极不正常（保留段漂移/端口规划冲突）⇒ 必须留痕，不能静默返回 null
  // 让上层以为是「拿不到端口」而非「这段端口全被系统禁了」。
  console.warn('[warmup] 挑不到可绑定的 CDP 端口（起始 ' + CDP_PORT_BASE + '，跨度 '
    + CDP_PORT_SPAN + '）: ' + skipped.slice(0, 8).join(', ')
    + (skipped.length > 8 ? ' … 共 ' + skipped.length + ' 个' : ''));
  return null;
}

// 给 profile 一个 CDP 端口（幂等）。浏览器已在该端口监听 ⇒ 直接复用，
// 这样「先启动、再次启动」不会因为端口变化导致会话被重建。
async function ensureCdpPort(profileId) {
  const cur = profilePorts.get(profileId);
  if (cur) {
    if (pendingPorts.has(cur)) return cur;
    if (await isPortBusy(cur)) return cur;
  }
  const port = await pickFreePort();
  if (port) {
    profilePorts.set(profileId, port);
  }
  return port;
}

// 浏览器关闭时释放该 profile 的端口记录（下一次启动重新挑，避免记着一个已废弃的端口）。
function release(profileId) {
  const port = profilePorts.get(profileId);
  profilePorts.delete(profileId);
  if (port) pendingPorts.delete(port);
}

function portOf(profileId) {
  return profilePorts.get(profileId) || null;
}

// ---------------------------------------------------------------------------
// Python 运行时探测
// ---------------------------------------------------------------------------
// 探一次就缓存：启动路径上不能每次都花 20 秒去 import playwright。
// 只有「手动重跑预热」时才会 resetProbe() 重探（用户可能刚 pip install 完）。
function probeRuntime() {
  if (_runtime) return _runtime;
  if (!fs.existsSync(MAIN_PY)) {
    _runtime = { ok: false, python: null, reason: '未找到 tools/cookie_warmup/main.py（工具目录不完整）' };
    return _runtime;
  }
  const cands = [];
  if (process.env.FPB_PYTHON) cands.push(process.env.FPB_PYTHON);
  cands.push('python', 'py', 'python3');
  for (const p of fallbackPythonPaths()) if (cands.indexOf(p) < 0) cands.push(p);
  const tried = [];
  for (const exe of cands) {
    let r;
    try {
      r = spawnSync(exe, ['-c', 'import sys, playwright, requests; print("ok", sys.version.split()[0])'], {
        cwd: TOOL_DIR,
        encoding: 'utf8',
        timeout: 25000,
        windowsHide: true,
      });
    } catch (e) {
      tried.push(exe + ': ' + e.message);
      continue;
    }
    if (r && r.status === 0 && /ok/.test(String(r.stdout || ''))) {
      _runtime = {
        ok: true,
        python: exe,
        version: String(r.stdout).trim().replace(/^ok\s*/, ''),
        reason: null,
      };
      return _runtime;
    }
    const why = r && r.error ? r.error.code || r.error.message : 'exit ' + (r ? r.status : '?');
    tried.push(exe + ': ' + why);
  }
  _runtime = {
    ok: false,
    python: null,
    reason: 'Python 或依赖不可用，跳过自动预热（' + tried.join('; ') + '）',
  };
  return _runtime;
}

function resetProbe() {
  _runtime = null;
}

// 兜底候选：本机存在「不在系统 PATH 上」的 Python 时也要能找到。
// 场景很具体：服务由 explorer 派发启动，继承的是用户登录环境，而不是当前终端里
// 被额外注入过 PATH 的环境 —— 于是终端里 `which python` 有、服务里 `python` 没有。
// 这里补两个常见落点（WorkBuddy 自带 runtime / Windows 官方安装目录），
// 仍然优先用 PATH 上的 python（那是用户自己的选择）。
function fallbackPythonPaths() {
  const out = [];
  const push = (p) => { try { if (p && fs.existsSync(p)) out.push(p); } catch (e) {} };
  const exe = process.platform === 'win32' ? 'python.exe' : 'bin/python3';
  try {
    const base = path.join(os.homedir(), '.workbuddy', 'binaries', 'python', 'versions');
    if (fs.existsSync(base)) {
      for (const d of fs.readdirSync(base).sort().reverse()) push(path.join(base, d, exe));
    }
  } catch (e) {}
  if (process.platform === 'win32') {
    for (const v of ['Python313', 'Python312', 'Python311', 'Python310']) {
      push(path.join('C:/', v, 'python.exe'));
      push(path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', v, 'python.exe'));
    }
  }
  return out;
}

function runtimeInfo() {
  const rt = probeRuntime();
  return { ok: rt.ok, python: rt.python, version: rt.version || null, reason: rt.reason || null };
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
function publicState(profileId) {
  const s = runners.get(profileId);
  if (!s) return { status: 'idle', running: false };
  const running = s.status === 'running';
  const durationMs = s.startedAt
    ? (s.finishedAt || Date.now()) - s.startedAt
    : null;
  return {
    status: s.status,
    running,
    // C222：skipped 的两种含义要分开 —— 'mature' 是「环境已经够成熟，跳过是好事」，
    // 其他 skipped 是「跑不了」（缺依赖 / 被关闭）。前端配色与文案依赖这个字段。
    // C223：新增 'auto_off'（自动开关关闭导致未执行），前端走中性色提示，不按失败报红。
    skipKind: s.skipKind || null,
    // C223：本次是「开关关着但用户手动触发」，结果页据此标注来源。
    autoOffManualOverride: s.autoOffManualOverride === true,
    // C224：auto_off 的来源（default/settings/env），前端可区分「默认未开启」与「被关掉」。
    autoOffSource: s.autoOffSource || null,
    startedAt: s.startedAt || null,
    finishedAt: s.finishedAt || null,
    durationMs,
    cdpPort: s.cdpPort || null,
    requestedSites: s.sites || null,
    // C244：进行中的站点进度（供卡片显示「2/3 站」）
    doneSites: typeof s.doneSites === 'number' ? s.doneSites : null,
    totalSites: typeof s.totalSites === 'number' ? s.totalSites : null,
    reason: s.reason || null,
    result: s.result || null,
    // 尾部日志只给最后 12 行：前端「进行中」展示的是进度感，不是调试面板。
    tail: (s.tail || []).slice(-12),
  };
}

function isRunning(profileId) {
  const s = runners.get(profileId);
  return !!(s && s.status === 'running');
}

function anyRunning() {
  for (const s of runners.values()) if (s && s.status === 'running') return true;
  return false;
}

// 排除自己：start 里已经把自己的状态置为 running，判断「有没有别人在跑」必须跳过自己。
function anyRunningExcept(profileId) {
  for (const [k, s] of runners.entries()) {
    if (k === profileId) continue;
    if (s && s.status === 'running') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 结果归一化
// ---------------------------------------------------------------------------
// 只挑产品要展示的字段。原始报告（含指纹快照、每个 cookie 名）留在 logs 里，
// 不进内存态、不回传前端——体积大且没有展示价值。
function normalizeResult(report) {
  if (!report || typeof report !== 'object') return null;
  const sites = Array.isArray(report.sites) ? report.sites : [];
  const ck = report.cookies || {};
  const fp = report.fingerprint || {};
  const env = report.env || {};
  const summary = env.launchSummary || null;
  return {
    okSites: sites.filter((s) => s && s.ok).length,
    totalSites: sites.length,
    cookiesBefore: num(ck.before),
    cookiesAfter: num(ck.after),
    cookieDelta: num(ck.after) - num(ck.before),
    domainsBefore: num(ck.domainsBefore),
    domainsAfter: num(ck.domainsAfter),
    newDomains: Array.isArray(ck.newDomains) ? ck.newDomains.slice(0, 30) : [],
    fingerprintOk: !fp.drift || Object.keys(fp.drift).length === 0,
    fingerprintDrift: fp.drift || null,
    // C222：脚本判定「环境已成熟，本次不访问任何站点」—— 这既不是失败也不是「0 站成功」，
    // 必须单独成一种终态，否则产品侧会把正常的跳过报成 failed。
    skippedMature: report.skippedMature === true,
    matureCheck: report.matureCheck || null,
    // C240：结束时的成熟度判定 + 批次 + 饱和标记。旧实现把「跑完配额」和「真的养到位了」
    // 都写成「预热完成」，用户看到「3/3 站成功」却只有 36 条 cookie 时无法判断问题在哪。
    matureAfter: report.matureAfter || null,
    batches: Number(report.batches) || 0,
    saturated: report.saturated === true,
    country: report.country || null,
    countryRequested: report.countryRequested || null,
    exit: summary
      ? {
          ip: summary.ip || null,
          ipType: summary.ipType || null,
          isp: summary.isp || null,
          country: summary.country || null,
          countryCode: summary.countryCode || null,
          city: summary.city || null,
        }
      : null,
    sites: sites.map((s) => ({
      name: s.name || '?',
      url: s.url || '',
      ok: !!s.ok,
      reason: s.reason || '',
      seconds: num(s.seconds),
      consent: !!s.consent,
      httpStatus: num(s.http_status),
      cookies: Array.isArray(s.cookies) ? [num(s.cookies[0]), num(s.cookies[1])] : [0, 0],
      newDomains: Array.isArray(s.new_domains) ? s.new_domains.slice(0, 8) : [],
      notes: Array.isArray(s.notes) ? s.notes.slice(0, 6) : [],
    })),
  };
}

// ---------------------------------------------------------------------------
// 结果页（浏览器内）
// ---------------------------------------------------------------------------
function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const IP_TYPE_LABEL = {
  residential: '住宅宽带',
  mobile: '移动网络',
  datacenter: '数据中心/机房',
  proxy: '代理/VPN',
  unknown: '未知',
};

function fmtDuration(ms) {
  if (!ms || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? m + ' 分 ' + (s % 60) + ' 秒' : s + ' 秒';
}

function resultHtml(profileId, state) {
  const r = state.result || null;
  const ok = state.status === 'done';
  // C222：「已成熟 ⇒ 跳过」既不是完成也不是失败，标题与摘要要单独写，
  // 否则用户看到一个「完成 0/0 站」的页面会以为坏了。
  const matureSkip = state.skipKind === 'mature' || !!(r && r.skippedMature);
  // C223：自动开关关闭导致的跳过 —— 也不是失败，标题直说「开关关着」，
  // 免得用户以为是预热坏了、跑去查日志。
  const autoOff = state.skipKind === 'auto_off';
  const autoOffDefault = autoOff && state.autoOffSource === 'default';
  const title = autoOff
    ? (autoOffDefault ? '⏸ 自动养 Cookie 未开启 · 本次未执行' : '⏸ 自动养 Cookie 已关闭 · 本次未执行')
    : (matureSkip
        ? '✅ 环境已成熟 · 无需重复预热'
        : (ok
            ? (r && r.okSites === r.totalSites ? '✅ Cookie 预热完成' : '✅ Cookie 预热完成（部分站点跳过）')
            : '⚠️ Cookie 预热未完成'));
  // C240：跑完配额 ≠ 养到位了。未达标时标题必须说清楚，否则用户看到「3/3 站成功」
  // 却只有 36 条 cookie 时，会以为是自己操作有问题（真实反馈原话：「预热也没达标就结束了」）。
  const ma = r && r.matureAfter ? r.matureAfter : null;
  const th = (ma && ma.threshold) || (r && r.matureCheck && r.matureCheck.threshold) || { cookies: 100, domains: 30 };
  const reached = ma ? ma.mature === true : true;
  const titleReached = reached ? title : (ok ? '⚠️ Cookie 预热完成（尚未达标）' : title);
  const headline = autoOff
    ? (autoOffDefault
        ? '该功能默认关闭 · 需要时可在「系统设置 → Cookie 养成」开启，或在此环境手动点「养 Cookie」'
        : '启动环境时不再自动执行 · 需要时可在该环境手动点「养 Cookie」')
    : ((matureSkip && r)
        ? '已有 Cookie ' + r.cookiesBefore + ' 条 / 域名 ' + r.domainsBefore + ' 个 · 用时 '
          + fmtDuration((state.finishedAt || Date.now()) - state.startedAt)
        : (r
            ? r.okSites + '/' + r.totalSites + ' 站成功 · 用时 ' + fmtDuration((state.finishedAt || Date.now()) - state.startedAt)
            : fmtDuration((state.finishedAt || Date.now()) - state.startedAt)));

  // C239：快照时间 —— 这张页面是「某一次预热的结果」的静态快照（setContent 一次写入，
  // 没有 URL、没有刷新入口）。不标时间的话，旧快照会被用户当成当前状态
  // （真实事故：用户盯着上一次预热的 24→47，而实际早已 272/92）。
  const snap = new Date(state.finishedAt || Date.now());
  const sp = (n) => String(n).padStart(2, '0');
  const snapTime = snap.getFullYear() + '-' + sp(snap.getMonth() + 1) + '-' + sp(snap.getDate())
    + ' ' + sp(snap.getHours()) + ':' + sp(snap.getMinutes()) + ':' + sp(snap.getSeconds());

  const exit = r && r.exit;
  const exitLine = exit
    ? [
        exit.ip || '?',
        IP_TYPE_LABEL[exit.ipType] || exit.ipType || '未知接入',
        exit.isp,
        [exit.city, exit.country].filter(Boolean).join(' / '),
      ].filter(Boolean).join(' · ')
    : '本次未拿到出口信息';

  const siteRows = r && r.sites && r.sites.length
    ? r.sites.map((s) => {
        const delta = s.cookies[1] - s.cookies[0];
        const status = s.ok
          ? '<span class="ok">成功</span>'
          : '<span class="bad">跳过</span>';
        // 说明列取「对人有意义的一条」：点击了哪个链接 > 同意弹窗处理结果 > 失败原因。
        // 不把 notes 全量塞进来——里面混着调试语句（如「未发现同意弹窗/点击: <正文片段>」），
        // 一条就能把表格撑歪，而且用户看不出重点。
        const clickNote = (s.notes || []).filter((n) => /^点击:/.test(n))[0] || '';
        let why = s.ok
          ? (clickNote
              ? clickNote.replace(/^点击:\s*/, '点开 ')
              : (s.consent ? '已点同意 Cookie 弹窗' : '无同意弹窗，直接浏览'))
          : (s.reason || '');
        const full = why;
        if (why && why.length > 40) why = why.slice(0, 40) + '…';
        return '<tr><td class="nm">' + esc(s.name) + '</td><td>' + status + '</td>'
          + '<td class="num">' + (s.seconds ? s.seconds.toFixed(0) + 's' : '—') + '</td>'
          + '<td class="num">' + (delta >= 0 ? '+' : '') + delta + '</td>'
          + '<td class="why" title="' + esc(full) + '">' + esc(why) + '</td></tr>';
      }).join('')
    : '';

  const newDomains = r && r.newDomains && r.newDomains.length
    ? '<div class="row"><span class="k">新增域名</span><span class="v">' + esc(r.newDomains.slice(0, 12).join('、')) + '</span></div>'
    : '';

  const fpLine = r
    ? (r.fingerprintOk
        ? '<div class="row"><span class="k">指纹自检</span><span class="v ok">接管前后一致（UA / 语言 / 时区 / platform 未漂移）</span></div>'
        : '<div class="row"><span class="k">指纹自检</span><span class="v bad">检测到漂移：' + esc(Object.keys(r.fingerprintDrift || {}).join('、')) + '</span></div>')
    : '';

  // C240：成熟度进度行 —— 「离达标还差多少」必须一眼可见。
  // 旧实现只显示「Cookie 总量 0 → 36」，用户要自己拿 100/30 这个阈值去比，
  // 于是把「还没养够」误当成「产品坏了 / 我操作有问题」。
  const progressRow = (ma && !matureSkip)
    ? '<div class="row"><span class="k">成熟度</span><span class="v' + (reached ? ' ok' : ' bad') + '">'
      + (ma.cookies || 0) + '/' + th.cookies + ' cookie · ' + (ma.domains || 0) + '/' + th.domains + ' 域名 · '
      + (reached
        ? '已达标 ✓'
        : '还差 ' + Math.max(0, th.cookies - (ma.cookies || 0)) + ' 条 cookie / '
          + Math.max(0, th.domains - (ma.domains || 0)) + ' 个域名')
      + (r && r.batches > 1 ? '（跑了 ' + r.batches + ' 批）' : '')
      + (r && r.saturated ? '（该站点池已接近饱和，继续跑也难涨）' : '')
      + '</span></div>'
    : '';

  const reasonLine = state.reason
    ? '<div class="warn">' + esc(state.reason) + '</div>'
    : '';
  // C223：开关关着、这次却是手动触发的 ⇒ 明确标注来源，避免事后误判「开关没生效」。
  const manualNote = (state.autoOffManualOverride && state.status !== 'skipped')
    ? '<div class="row"><span class="k">本次来源</span><span class="v">手动触发（自动开关当前为关闭）</span></div>'
    : '';

  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<title>Cookie 预热结果</title><style>'
    + 'body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f172a;color:#e2e8f0;'
    + 'display:flex;align-items:flex-start;justify-content:center;min-height:100vh;margin:0;padding:34px 16px;box-sizing:border-box}'
    + '.card{background:#1e293b;padding:28px 34px 22px;border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.45);max-width:760px;width:100%}'
    + 'h1{margin:0 0 6px;font-size:22px;color:#38bdf8}'
    + '.sub{color:#94a3b8;font-size:13px;margin-bottom:20px}'
    + '.stats{display:flex;gap:12px;margin:0 0 20px}'
    + '.stat{flex:1;background:#0f172a;border:1px solid #334155;border-radius:12px;padding:12px 14px}'
    + '.stat b{display:block;font-size:22px;color:#e2e8f0;line-height:1.25}'
    + '.stat span{font-size:12px;color:#94a3b8}'
    + '.row{display:flex;justify-content:space-between;gap:16px;padding:7px 0;border-bottom:1px solid #334155;font-size:13px}'
    + '.k{color:#94a3b8;white-space:nowrap}.v{color:#e2e8f0;font-weight:600;text-align:right;word-break:break-all}'
    + '.ok{color:#4ade80}.bad{color:#f87171}'
    + 'table{width:100%;border-collapse:collapse;margin:14px 0 4px;font-size:13px}'
    + 'th{text-align:left;color:#94a3b8;font-weight:500;font-size:12px;padding:6px 8px;border-bottom:1px solid #475569}'
    + 'td{padding:7px 8px;border-bottom:1px solid #273549;vertical-align:top}'
    + 'td.nm{font-weight:600;white-space:nowrap}td.num{text-align:right;white-space:nowrap}'
    + 'td.why{color:#94a3b8;font-size:12px;max-width:210px}'
    + '.warn{margin-top:14px;padding:10px 12px;background:#422006;border:1px solid #92400e;border-radius:10px;'
    + 'color:#fbbf24;font-size:12.5px;line-height:1.6}'
    + '.tip{margin-top:16px;font-size:12px;color:#64748b;line-height:1.6}'
    + '</style></head><body><div class="card">'
    + '<h1>' + titleReached + '</h1><div class="sub">环境 ' + esc(profileId) + ' · ' + esc(headline) + ' · 出口 ' + esc(exitLine) + '</div>'
    + '<div class="row"><span class="k">快照时间</span><span class="v">' + esc(snapTime) + '</span></div>'
    + progressRow
    + (r && !matureSkip
        ? '<div class="stats">'
          + '<div class="stat"><b class="' + (r.cookieDelta > 0 ? 'ok' : '') + '">' + (r.cookieDelta >= 0 ? '+' : '') + r.cookieDelta + '</b><span>Cookie 净增</span></div>'
          + '<div class="stat"><b class="' + (r.newDomains.length ? 'ok' : '') + '">+' + r.newDomains.length + '</b><span>新增域名</span></div>'
          + '<div class="stat"><b>' + r.okSites + '/' + r.totalSites + '</b><span>站点成功</span></div>'
          + '</div>'
        : '')
    + (r && !matureSkip ? '<div class="row"><span class="k">Cookie 总量</span><span class="v">' + r.cookiesBefore + ' → ' + r.cookiesAfter + '</span></div>' : '')
    + (r && !matureSkip ? '<div class="row"><span class="k">域名总数</span><span class="v">' + r.domainsBefore + ' → ' + r.domainsAfter + '</span></div>' : '')
    + (matureSkip && r && r.matureCheck
        ? '<div class="row"><span class="k">成熟阈值</span><span class="v">Cookie ≥ '
          + (r.matureCheck.threshold || {}).cookies + ' 且 域名 ≥ ' + (r.matureCheck.threshold || {}).domains + '</span></div>'
        : '')
    + (r && r.country ? '<div class="row"><span class="k">站点池</span><span class="v">' + esc(r.country) + '</span></div>' : '')
    + newDomains
    + fpLine
    + (siteRows && !matureSkip ? '<table><thead><tr><th>站点</th><th>结果</th><th>用时</th><th>Cookie</th><th>说明</th></tr></thead><tbody>' + siteRows + '</tbody></table>' : '')
    + manualNote
    + reasonLine
    + (autoOff
        ? '<div class="tip">自动养 Cookie 的开关在「系统设置 → Cookie 养成」里；打开后下次启动环境会自动执行。'
          + '本次是启动环境时被开关拦下的，没有访问任何站点、也没有写 Cookie。</div>'
        : (matureSkip
            ? '<div class="tip">本次没有访问任何站点 —— 重复预热既浪费代理流量，也会因为「同一环境反复访问同一批站」形成机械规律。'
              + '需要强制补一轮（环境重置 / 长期闲置唤醒）：命令行加 <code>--force</code>，或在控制台点该环境的「养 Cookie」。'
              + '同一环境再次预热后，本页会<b>原地更新</b>为最新结果。</div>'
            : '<div class="tip">Cookie 已写入该环境的 profile 目录（浏览器是持久化上下文），关闭窗口不会丢；'
              + '本页是<b>本次预热结果的快照</b>，本身不会自动刷新 —— 同一环境再次预热后本页会<b>原地更新</b>为最新结果'
              + '（旧快照页会被自动收起，不会堆在浏览器里冒充当前状态）。详细报告在 tools/cookie_warmup/logs/。</div>'))
    + '</div></body></html>';
}

// 在已启动的浏览器里新开一个 tab 展示结果。
// 浏览器已关闭（用户手动关 / --close-after）⇒ 返回 false，只保留前端 Toast，
// **不**为了展示结果而重新拉起浏览器（那会打断用户）。
async function showResultPage(profileId, state) {
  let bm;
  try { bm = require('./browserManager'); } catch (e) { return false; }
  const s = bm && typeof bm.getSession === 'function' ? bm.getSession(profileId) : null;
  if (!s || !s.context) return false;
  try {
    // C239：复用同一张结果页，不再每次预热都 newPage()。
    // 旧实现每次预热都新开一个 tab，旧 tab 留在浏览器里继续显示**上一次**的过期快照，
    // 用户盯着旧页以为「预热没生效」（真实事故：用户看到 24→47，实际早已 272/92）。
    // 现在：保留最新创建的那张结果页并原地更新，更早的旧结果页直接关掉。
    const TITLE = 'Cookie 预热结果';
    let page = null;
    let old = [];
    try {
      for (const p of s.context.pages()) {
        try { if ((await p.title()) === TITLE) old.push(p); } catch (e) { /* 页面已被关掉 */ }
      }
    } catch (e) { old = []; }
    if (old.length) {
      page = old[old.length - 1];   // 最新创建的那张（用户多半正看着它）
      for (let i = 0; i < old.length - 1; i++) {
        try { await old[i].close(); } catch (e) { /* 关不掉不影响本次展示 */ }
      }
    }
    if (!page) page = await s.context.newPage();
    await page.setContent(resultHtml(profileId, state), { waitUntil: 'domcontentloaded', timeout: 15000 });
    try { await page.bringToFront(); } catch (e) {}
    return true;
  } catch (e) {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 启动 / 取消
// ---------------------------------------------------------------------------
function apiBase() {
  // 服务自身端口：产品在 8787（env PORT 可覆盖）。脚本用同一个本地 API，
  // 因此不需要额外配置。
  const port = process.env.PORT || 8787;
  return 'http://127.0.0.1:' + port;
}

function readReport(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return JSON.parse(raw);
  } catch (e) {
    return null;
  } finally {
    try { fs.unlinkSync(file); } catch (e) {}
  }
}

function finish(profileId, state, code, extra) {
  if (state._finished) return;
  state._finished = true;
  if (state._timer) { clearTimeout(state._timer); state._timer = null; }
  state.finishedAt = Date.now();
  const report = readReport(state.jsonOut);
  const result = normalizeResult(report);
  state.result = result;

  const okSites = result ? result.okSites : 0;
  if (code === 0 && result && result.skippedMature) {
    // C222：脚本接管后先数了一遍，判定「已经够成熟」⇒ 一个站都没访问。
    // 这是**成功**（省了流量、也没制造机械规律），单独成 skipped/mature 终态。
    const mc = result.matureCheck || {};
    state.status = 'skipped';
    state.skipKind = 'mature';
    state.reason = '环境已成熟（Cookie ' + num(mc.cookies) + ' 条 / 域名 ' + num(mc.domains)
      + ' 个，阈值 ' + num((mc.threshold || {}).cookies) + '/' + num((mc.threshold || {}).domains) + '），已跳过预热';
  } else if (code === 0 && result && okSites > 0) {
    state.status = 'done';
    state.reason = null;
  } else if (state._cancelled) {
    state.status = 'cancelled';
    state.reason = state.reason || '已手动取消';
  } else {
    state.status = 'failed';
    // 失败原因要有信息量：优先用报告里的站点失败原因，其次用 stderr 尾部。
    const siteReasons = result && result.sites
      ? result.sites.filter((s) => !s.ok && s.reason).map((s) => s.name + '：' + s.reason).slice(0, 3).join('；')
      : '';
    if (!state.reason) {
      state.reason = siteReasons
        || (result
            ? '所有站点均未成功（' + result.totalSites + ' 站）'
            : '预热进程异常退出（exit ' + code + '）' + (extra && extra.stderr ? '：' + String(extra.stderr).slice(-300) : ''));
    }
  }
  // 结果页只在浏览器还活着时展示；失败也给页（用户要能看到为什么失败）。
  showResultPage(profileId, state).catch(() => {});
  // 接上排队的下一个（全局并发=1 的推进点）
  pump();
}

// C223：「本次不自动养」的可观察终态。文案在这里生成（唯一事实源），start() 与 launch 路由共用 ——
// 否则「开关关着」这件事在两条路径上会长出两套说法，排障时会互相矛盾。
//   · 总开关/逃生阀关 ⇒ 文案指向「系统设置」或 FPB_WARMUP_AUTO（全局原因）
//   · 总开关开着但单环境关 ⇒ 文案指向该环境的开关（局部原因）；两者排障方向完全不同
function autoOffReason(profileAutoWarmup) {
  const autoState = getAuto();
  if (!autoState.auto) {
    if (autoState.source === 'env') return '自动养 Cookie 已通过环境变量 FPB_WARMUP_AUTO=0 关闭';
    // C224：默认关 —— 不要写成「已在系统设置中关闭」，那会让没操作过的人以为自己关过。
    if (autoState.source === 'default') {
      return '自动养 Cookie 未开启（默认关闭）。需要时可在「系统设置 → Cookie 养成」打开，或在该环境手动点「养 Cookie」';
    }
    return '自动养 Cookie 已在「系统设置」中关闭（启动环境时不再自动执行；需要时可在该环境上手动点「养 Cookie」）';
  }
  if (profileAutoWarmup === false) {
    return '该环境的「启动后自动养 Cookie」已关闭（可在环境「编辑 → 启动时行为」中打开；需要时也可手动点「养 Cookie」）';
  }
  return '自动养 Cookie 当前为关闭状态';
}

// 写入 auto_off 终态（不 spawn、不探测依赖、不开端口）。
// ★ 绝不覆盖正在跑的预热：那是另一个进程的活，覆盖状态会让它结束后把结果写丢。
function setAutoOff(profileId, reason) {
  if (isRunning(profileId)) return publicState(profileId);
  runners.set(profileId, {
    status: 'skipped',
    skipKind: 'auto_off',
    // C224：记录「为什么是关的」——「默认未开启」和「用户主动关闭」在结果页上是两句不同的话，
    // 混成一句会让默认态被误读成「我是不是不小心关过」。
    autoOffSource: getAuto().source,
    reason: reason || autoOffReason(null),
    startedAt: Date.now(),
    finishedAt: Date.now(),
  });
  return publicState(profileId);
}

async function start(profile, opts = {}) {
  const id = profile && profile.id;
  if (!id) throw new Error('warmup.start 需要 profile');
  const cur = runners.get(id);
  // 幂等：已在跑就直接返回当前状态（这就是「防递归」的第二道防线）
  if (cur && cur.status === 'running') return publicState(id);

  // C223：自动开关的唯一拦截点。
  //   手动（source='manual'，即用户点「养 Cookie」或调 POST /warmup）是显式意图 ⇒ 开关关着也照跑，
  //   只在状态里标注「本次为手动覆盖」；自动路径（launch 触发）关着就直接 skipped，一个站都不访问。
  //   opts.autoWarmup === false 表示「调用方已判定本次不该自动养」（总开关关 或 该环境单开关关），
  //   由 launch 路由传入 —— 判定仍在路由一处，这里只负责落状态。
  const autoState = getAuto();
  const manual = opts.source === 'manual' || opts.manual === true;
  if (!manual && (opts.autoWarmup === false || !autoState.auto)) {
    setAutoOff(id, autoOffReason(opts.autoWarmup === false ? false : null));
    pump(); // 本次没跑起来（被开关停用），队列里后面的必须继续 —— 否则永久卡住
    return publicState(id);
  }

  const rt = probeRuntime();
  if (!rt.ok) {
    runners.set(id, { status: 'skipped', reason: rt.reason, startedAt: Date.now(), finishedAt: Date.now() });
    pump(); // 依赖缺失属环境性问题，队列继续推进（否则一个坏环境会挡住后面所有环境）
    return publicState(id);
  }

  const sites = Math.max(1, Math.min(8, num(opts.sites) || 3));
  const cdpPort = num(opts.cdpPort) || portOf(id) || null;
  const state = {
    status: 'running',
    startedAt: Date.now(),
    finishedAt: null,
    cdpPort,
    sites,
    reason: null,
    result: null,
    tail: [],
    child: null,
    jsonOut: path.join(os.tmpdir(), 'fpb_warmup_' + id + '_' + Date.now() + '.json'),
    _finished: false,
    _cancelled: false,
    _timer: null,
    // C223：能走到这里而开关是关的，只可能是手动触发（自动路径已在上面直接 skipped）⇒
    // 标注「本次是手动覆盖」，结果页/回执据此说明，避免事后误判「开关没生效」。
    autoOffManualOverride: !autoState.auto,
  };
  runners.set(id, state);

  // 全局并发 = 1。每个预热都会真开标签页、真走代理；多个同时跑只会互相抢带宽，
  // 结果每一站都更容易超时 —— 反而整体更慢、失败更多。已在跑就排队，前一个结束后自动接上。
  // 必须放在 runners.set 之后判断：并发两次 start 时，先到者已置 running，后到者才看得见。
  if (anyRunningExcept(id)) {
    state.status = 'queued';
    state.reason = '前面还有环境正在预热，完成后会自动开始';
    queue.push({ profileId: id, profile, opts });
    console.log('[warmup] profile=' + id + ' 已排队（当前有环境在预热）');
    return publicState(id);
  }

  const args = [
    MAIN_PY,
    '--adapter', 'identra',
    '--api-url', apiBase(),
    '--profile', id,
    '--sites', String(sites),
    '--keep-open',              // 硬约束①：绝不关用户的浏览器
    '--json-out', state.jsonOut,
  ];
  if (cdpPort) args.push('--cdp-port', String(cdpPort));
  // C240：把该环境「对外应当呈现的时区」告诉预热脚本。
  // 根因：预热脚本接管时，Playwright 会对新建页面发一次 Emulation.setTimezoneOverride，
  // 取的是**宿主系统时区**（Asia/Shanghai），把产品按出口 IP 设好的 Europe/Berlin 覆盖掉
  // ⇒ 预热期间页面时区=上海、出口 IP=德国，站点一眼看出矛盾；
  // 且「接管前后指纹自检」必然报 timezone 漂移（before 采在初始文档=上海，after 采在导航后=柏林）。
  // 脚本拿到正确值后会在采样/浏览前用 CDP 覆写回去（后发覆盖 Playwright 那次）。
  const profileTz = profile && profile.fingerprint && profile.fingerprint.timezone;
  if (profileTz) args.push('--timezone', String(profileTz));
  // C240：达标续跑的批数上限（1 = 只跑一批）。自动预热传 3；手动「养 Cookie」不传（默认 1）。
  const maxBatches = Math.max(1, Math.min(3, num(opts.maxBatches) || 1));
  args.push('--max-batches', String(maxBatches));
  // C222：--force 跳过「环境已成熟」检查（环境重置 / 长期闲置唤醒 / 手动补一轮）。
  // 默认不带 —— 自动预热的第一原则是「没必要时不要动」。
  if (opts.force) args.push('--force');

  let child;
  try {
    child = spawn(rt.python, args, {
      cwd: TOOL_DIR,
      // PYTHONUNBUFFERED：不设的话管道里的 print 会被块缓冲，进度看不到（也不影响结果，
      // 但「进行中」的 tail 会一片空白，用户会以为卡死）。
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', CW_API_URL: apiBase() },
      // 显式声明 stdio：Windows 下继承父进程 stdin 在部分沙箱里会 EBUSY(170)。
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
  } catch (e) {
    state.status = 'failed';
    state.finishedAt = Date.now();
    state.reason = '预热进程启动失败：' + e.message;
    pump(); // 本次没跑起来，也要让排队的继续（否则队列永久卡住）
    return publicState(id);
  }
  state.child = child;

  const push = (buf) => {
    const text = String(buf);
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      state.tail.push(t);
      if (state.tail.length > MAX_TAIL_LINES) state.tail.shift();
      // C244：顺手把「已访问站点数」数出来 ⇒ 前端卡片能显示「养 Cookie 进行中 · 2/3 站」。
      // 判据用脚本自己的批次/站点标记：`(第1批 2/3)` 或 `(2/3)`。
      // 只数「站点行」不算批次数，所以只匹配带站点序号的行。
      const m = t.match(/^\(\s*(?:第\d+批\s*)?(\d+)\/(\d+)\s*\)/);
      if (m) {
        const done = Number(m[1]);
        const total = Number(m[2]);
        if (Number.isFinite(done) && Number.isFinite(total) && total > 0) {
          state.doneSites = done;
          state.totalSites = total;
        }
      }
    }
  };
  if (child.stdout) child.stdout.on('data', push);
  if (child.stderr) child.stderr.on('data', push);

  let stderrBuf = '';
  if (child.stderr) child.stderr.on('data', (b) => { stderrBuf = (stderrBuf + String(b)).slice(-2000); });

  child.once('error', (e) => {
    state.reason = '预热进程错误：' + e.message;
    finish(id, state, -1, { stderr: stderrBuf });
  });
  child.once('close', (code) => {
    finish(id, state, typeof code === 'number' ? code : -1, { stderr: stderrBuf });
  });

  state._timer = setTimeout(() => {
    state.reason = '预热超时（超过 ' + Math.round(DEFAULT_TIMEOUT_MS / 60000) + ' 分钟），已终止';
    cancel(id);
  }, opts.timeoutMs || DEFAULT_TIMEOUT_MS);
  if (state._timer.unref) state._timer.unref();

  console.log('[warmup] 已启动预热 profile=' + id + ' sites=' + sites + ' cdp=' + (cdpPort || '无')
    + (opts.force ? ' --force' : ''));
  return publicState(id);
}

// 队列泵：一个预热结束后接上排队的下一个。
// 直接复用 start() 而不是另写一份 spawn —— 排队时状态对象会被 start 重建，路径只有一条，
// 不会出现「队列里跑的和直接跑的行为不一样」这种最难查的偏差。
function pump() {
  if (anyRunning()) return;
  while (queue.length) {
    const job = queue.shift();
    const st = runners.get(job.profileId);
    // 排队期间被取消（浏览器已关）/ 被重新触发 ⇒ 跳过，绝不为了跑预热去重新拉起浏览器
    if (!st || st.status !== 'queued') continue;
    start(job.profile, job.opts).catch((e) => console.warn('[warmup] 队列启动失败:', e && e.message));
    return;
  }
}

function cancel(profileId) {
  const s = runners.get(profileId);
  if (!s) return false;
  // 排队中被取消：直接出队，不能留给 pump —— 否则浏览器都关了，排队结束还会把环境重新拉起来
  if (s.status === 'queued') {
    s.status = 'cancelled';
    s.finishedAt = Date.now();
    s.reason = '排队中被取消';
    return true;
  }
  if (s.status !== 'running') return false;
  s._cancelled = true;
  try {
    if (s.child) s.child.kill();
  } catch (e) {}
  // 给进程 3 秒优雅退出；还不退就强杀（Windows 上 Python 有时不响应 SIGTERM 语义）
  const t = setTimeout(() => {
    try { if (s.child && !s.child.killed) s.child.kill('SIGKILL'); } catch (e) {}
  }, 3000);
  if (t.unref) t.unref();
  return true;
}

// 浏览器被关闭（stop）时：取消进行中的预热，并释放端口记录。
// 不取消的话，脚本会在一个已经消失的浏览器上继续跑，直到 30 秒超时 × N 站。
function onBrowserStopped(profileId) {
  cancel(profileId);
  release(profileId);
}

module.exports = {
  start,
  cancel,
  release,
  isRunning,
  anyRunning,
  status: publicState,
  ensureCdpPort,
  portOf,
  probeRuntime,
  resetProbe,
  runtimeInfo,
  onBrowserStopped,
  normalizeResult,
  resultHtml,
  // C239：结果页展示（导出以便守护真跑 tab 复用/旧页清理，而不是只能静态断言）
  showResultPage,
  // C223：自动养 Cookie 的全局开关（设置面板读写；判定唯一入口）
  getAuto,
  setAuto,
  // C223：「本次不自动养」的文案与终态（start 与 launch 路由共用，避免两套说法）
  autoOffReason,
  setAutoOff,
  PREFS_FILE,
};
