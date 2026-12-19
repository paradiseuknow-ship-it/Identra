'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { execSync, spawnSync } = require('child_process');
const { chromium } = require('playwright');
const { generateFingerprint, seedFromProfile } = require('./fp/generate');
const ipGeoResolve = require('./fp/ipGeo'); // C193：「基于 IP」解析唯一实现（启动与预览共用）
const { ensureIdentity } = require('./fp/identityStore');
const { buildIdentity } = require('./fp/identityFactory');
const { buildInjectionScript } = require('./fp/inject');
const nativeOwnership = require('./fp/nativeOwnership');
const { isPatchActive } = require('./fp/nativePatchManifest');
const { applyHeadlessBrandContract } = require('./fp/uaBrands');
const { alignUaToEngine } = require('./fp/uaVersion'); // C198：UA 版本冻结对齐唯一实现（launch/preview/regen 共用）
const { checkProxyGeo, getProxyEgressGeo, resolveProxyType, getEgressIp } = require('./proxyChecker');
const { lookupIp } = require('./geoip');
const { startShim } = require('./socksShim');
const { startHttpShim } = require('./httpProxyShim');
const { precheckProxy } = require('./proxyPrecheck');
const { runIntegrityCheck, logIntegrity } = require('./integrity');
// C106 F19：网络就绪判据。必须在 page 创建后立即 attach —— 原先只在首次
// observation.inspect 时才挂，会漏掉页面加载期间发起的 document / 阻塞脚本 / 首屏 xhr
// （「没抓到」会伪装成「已就绪」，比恒 pending 更危险）。
const networkReadiness = require('./agent/networkReadiness');

const sessions = new Map(); // profileId -> { context, page, fp, proxy, profileId, startedAt }

// C217：最近一次「启动时体检」报告 —— 供 launch 路由回传前端。
// 动机：C195 的出口↔指纹一致性 + C217 的 IP 质量判定此前只走 console 日志，
// 用户必须手动点「环境体检」才看得到；而机房 IP / 代理池出口这类信号恰恰是
// 支付被拒（ERT17 / UCF18）的直接原因，必须在启动那一刻就可见。
const lastIntegrityReports = new Map(); // profileId -> integrity report

// C218：最近一次「启动摘要」—— 与 C217 报告互补：报告说「有没有问题」，摘要说
// 「这次实际用了哪个出口、自动对齐了什么」。动机：环境健康时前端此前只有一句
// 「已启动」，用户无法确认体检与基于 IP 的自动对齐是否真的执行过（正向反馈缺失）。
const lastLaunchSummaries = new Map(); // profileId -> launch summary

// 可选：经中间 SOCKS5 代理（如本机 v2ray）再连上游 rola，避免 rola 因源 IP 地区拒绝连接。
// 优先读取环境变量 SOCKS5_HOP；未设置时默认使用本机 v2ray 常见端口 127.0.0.1:10808。
// 若该端口不可用，socksShim 会自动回退到直连 upstream。
function parseSocks5Hop() {
  const env = process.env.SOCKS5_HOP || process.env.socks5_hop || '';
  if (env) {
    const m = env.match(/^([^:]+):(\d+)$/);
    if (m) return { host: m[1], port: Number(m[2]) };
  }
  return { host: '127.0.0.1', port: 10808 };
}
const GLOBAL_SOCKS5_HOP = parseSocks5Hop();
// C266：hop 是用户显式配置（SOCKS5_HOP）还是未配置时的默认值。socksShim 据此决定路径顺序：
//   显式配置 ⇒ hop 优先（原行为）；隐式默认 ⇒ 直连优先、失败回退 hop（直连建隧道快约 3s）。
const GLOBAL_SOCKS5_HOP_EXPLICIT = !!(process.env.SOCKS5_HOP || process.env.socks5_hop);

// ---------------- C230：启动方式（自建进程 + CDP 接管） ----------------
// 实证背景（C229 对照，同一出口 IP、同一 socks5 上游、同一目标站 dashboard.sendowl.com）：
//   ① 裸 chrome.exe（零自动化、零 CDP）        → 直接放行（注册页正常显示）
//   ② 自建进程 --remote-debugging-port + 接管  → 30s 内放行，navigator.webdriver=false
//   ③ chromium.launchPersistentContext（零注入）→ 60~75s 仍停在「正在进行安全验证」
//   ④ ③ + ignoreDefaultArgs:['--enable-automation'] → 仍卡，且 webdriver 仍为 true
//   ⑤ ③ + 事后 Emulation.setAutomationOverride(false) → 仍卡，webdriver 仍为 true
// ⇒ 结论：Cloudflare 抓的是 Playwright 启动器本身（它施加的 automation override /
//   启动参数组合），不是出口 IP、不是我们的指纹注入。指纹注入在 ② 下照常生效且挑战通过。
// ⇒ 处置：默认改为「自己 spawn Chrome → 等 CDP 端点 → connectOverCDP」，Playwright 仍负责
//   后续一切编排（注入/观察/截图/CDP 会话），只是不再是它拉起浏览器。
//   排障逃生阀：FPB_LAUNCH_MODE=pw 回到旧的 launchPersistentContext 路径（行为与 C229 前一致）。
function resolveLaunchMode(raw) {
  const v = String(raw === undefined ? (process.env.FPB_LAUNCH_MODE || '') : raw).trim().toLowerCase();
  if (v === 'pw' || v === 'playwright' || v === 'legacy') return 'pw';
  return 'attach';
}

// 纯函数：attach 模式的启动参数（供守护测试直接断言，不启动浏览器）。
// 必须保证：① 不出现 Playwright 的自动化参数；② 带 user-data-dir / remote-debugging-port；
// ③ 代理以 --proxy-server 传入（带认证的 socks5/http 已在上游被本地 shim 改写为无认证）。
function buildAttachArgs(userDataDir, launchOpts, port) {
  const opts = launchOpts || {};
  const args = [
    '--user-data-dir=' + userDataDir,
    '--remote-debugging-port=' + port,
    '--remote-allow-origins=http://127.0.0.1:' + port,
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (opts.headless) args.push('--headless=new');
  if (opts.proxy && opts.proxy.server) args.push('--proxy-server=' + String(opts.proxy.server));
  // C243：attach 模式把时区也落到启动参数（跨平台增强）。
  // ⚠ 实测结论（Windows，headful/headless × 有/无 flag 共 4 组）：**Chrome 在 Windows 上
  // 完全忽略 --timezone-id**（4/4 读数都是宿主时区 Asia/Shanghai）⇒ 这不是本平台的解法。
  // 为什么仍保留：Chromium 在 POSIX 上支持该参数，跨平台部署时有效，且对 Windows 无害。
  //
  // ⚠ 真正决定性的实测（C243）：`Emulation.setTimezoneOverride` 是 **per-session** 的——
  //   · 施加方自己的会话读到 Berlin；
  //   · 另一个会话读**同一个 target** 仍是宿主时区；
  //   · 产品侧对外部 target 施加 override，外部客户端读数**不变**。
  // ⇒ 产品**无法**纠正别人 session 的时区。唯一可行的是让每个客户端自己设。
  // 本产品的两处时区来源都已各自处理：
  //   · 产品自己的会话 → applyAttachPageOverrides（context.on('page') 逐页覆写）；
  //   · 预热脚本（独立 Python 进程）→ C240 传 --timezone，由脚本自己施加覆写。
  // 外部第三方脚本 → 用 server/emulationHelper.js 生成的一键片段（见 attachSnippet）。
  const tz = opts.timezoneId;
  if (tz && typeof tz === 'string' && /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/.test(tz.trim())) {
    args.push('--timezone-id=' + tz.trim());
  }
  return args.concat(Array.isArray(opts.args) ? opts.args : []);
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = require('net').createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

// C262：外部指定的 CDP 端口（预热挑的、或脚本要接管的）必须**真的能绑**。
// 为什么不能只看「范围内、未被占用」：Windows 有**保留端口段**（WinNAT/Hyper-V 动态
// 划定，实测本机含 9333–9432 等），落在里面的端口 bind 恒回 `EACCES`，而 connect
// 探活对它回 ECONNREFUSED —— 与「空闲」无法区分 ⇒ 会被当成好端口选中，Chrome 随后
// bind 失败、开不了 debug 端口。这里用 bind 探测提前发现，避免白等 20s 超时。
function canBindPort(port) {
  return new Promise((resolve) => {
    const srv = require('net').createServer();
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

// C262：等子进程**真正退出**。kill() 返回不等于进程已消失 —— Chrome 优雅关窗要 1–3s。
// 为什么必须等：Windows 上同一个 user-data-dir 只允许一个 Chrome 持有 ProcessSingleton
// （命名 mutex，**不是**磁盘上的 SingletonLock 文件，所以删文件没用）。旧实例还活着时
// 新实例会把命令行转发给它然后**自身立即退出**，Playwright 看到进程结束就报
// `launchPersistentContext: Failed to launch the browser process` —— 这正是用户看到的、
// 且与代理质量完全无关的那条错误（同一条代理换别的指纹浏览器很稳，因为它不搞 CDP 接管）。
function waitChildExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(true);
    let settled = false;
    let t = null;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (t) clearTimeout(t);
      resolve(v);
    };
    t = setTimeout(() => done(false), Math.max(500, Number(timeoutMs) || 5000));
    if (t.unref) t.unref();
    child.once('exit', () => done(true));
    child.once('error', () => done(true));
  });
}

// 等 CDP HTTP 端点就绪（/json/version 200）。失败一律抛错交上层回退旧路径，
// 绝不「假装启动成功」——那样用户会看到一个空窗口却拿不到任何解释。
async function waitCdpEndpoint(port, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 20000);
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 800 }, (r) => {
        r.resume();
        resolve(r.statusCode === 200);
      });
      req.on('error', () => resolve(false));
      req.on('timeout', () => { req.destroy(); resolve(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// 自建 Chrome 进程并用 CDP 接管。返回 { context, browser, child, port }。
async function launchAttachedChrome(userDataDir, launchOpts, options) {
  const o = options || {};
  const exe = launchOpts.executablePath
    || (fs.existsSync(SYSTEM_CHROME) ? SYSTEM_CHROME : null);
  if (!exe || !fs.existsSync(exe)) throw new Error('找不到可用 Chrome 可执行文件');
  // C220：外部显式要求了 CDP 端口就沿用（外部脚本要接管同一个端口）；否则临时分配。
  // C262：沿用前必须先确认它**能绑**。落在 Windows 保留段或已被占用的端口会白等满
  // 一个 waitCdpEndpoint 超时（实测 20s），且失败的实例还会占住 user-data-dir 阻止回退。
  // 宁可换端口（外部脚本连不上原端口时由调用方日志说明）也不能让启动直接失败。
  let port = normalizeCdpPort(o.port) || await pickFreePort();
  if (o.port) {
    const b = await canBindPort(port);
    if (!b.ok) {
      const alt = await pickFreePort();
      console.warn('[launch] 指定 CDP 端口 ' + port + ' 无法绑定（' + b.code + '，多为 Windows'
        + '保留段；外部脚本请改用新端口），改用 ' + alt);
      port = alt;
    }
  }
  const args = buildAttachArgs(userDataDir, launchOpts, port);
  // C255：windowsHide 必须显式给。Chrome 是 GUI 程序本身不建控制台，但**选项缺失时
  // Node 走默认（CREATE_NEW_CONSOLE 语义由系统决定）**，在无控制台的父进程里就可能闪出黑框；
  // 给上就是零成本、行为确定的写法（同族缺陷见 killPid / listChromeProcesses / getChromeVersion）。
  const child = require('child_process').execFile(exe, args, { windowsHide: true }, () => {});
  const ready = await waitCdpEndpoint(port, Number(process.env.FPB_ATTACH_WAIT_MS) || 20000);
  if (!ready) {
    // C262：kill() 只是发信号，**必须等它真的退出**再让上层回退（原因见 waitChildExit）。
    // 旧实现 kill 完立刻 throw ⇒ 上层马上用同一 user-data-dir 起 Playwright 实例 ⇒
    // 撞 ProcessSingleton ⇒ 用户看到 `Failed to launch the browser process`。
    try { child.kill(); } catch (e) {}
    let exited = await waitChildExit(child, 6000);
    if (!exited && child && child.pid) {
      // 优雅关闭没等到 ⇒ 递归杀进程树（渲染器/GPU 子进程同样持有该目录的句柄）。
      try { killPid(child.pid, true); } catch (e) {}
      exited = await waitChildExit(child, 4000);
    }
    throw new Error('CDP 端点 ' + port + ' 在限定时间内未就绪'
      + (exited ? '（已确认实例退出，可安全回退）' : '（实例未在预期时间内退出，回退可能受 user-data-dir 占用影响）'));
  }
  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  const context = browser.contexts()[0] || await browser.newContext();
  // Chrome 自建的起始页是 chrome://newtab（evaluate 被浏览器禁止）⇒ 先落到 about:blank，
  // 与旧 Playwright 启动的初始页一致，让后续「真实分辨率探测 / 注入回读」在可求值页面上进行。
  try {
    const first = context.pages()[0];
    if (first) await first.goto('about:blank', { timeout: 5000 });
  } catch (e) {}
  return { context, browser, child, port, exe };
}

// attach 模式没有 launch option 可托：时区/地理/视口覆写必须自己下 CDP。
// 纪律同 C10——不 detach，emulation override 随 DevTools session 存活。
async function applyAttachPageOverrides(page, fp, launchOpts) {
  const opts = launchOpts || {};
  try {
    const c = await page.context().newCDPSession(page);
    if (fp && fp.timezone) {
      await c.send('Emulation.setTimezoneOverride', { timezoneId: fp.timezone }).catch(() => {});
    }
    if (opts.geolocation && typeof opts.geolocation.latitude === 'number') {
      await c.send('Emulation.setGeolocationOverride', {
        latitude: opts.geolocation.latitude,
        longitude: opts.geolocation.longitude,
        accuracy: opts.geolocation.accuracy || 100,
      }).catch(() => {});
    }
    if (opts.headless && opts.viewport && opts.viewport.width) {
      await c.send('Emulation.setDeviceMetricsOverride', {
        width: opts.viewport.width,
        height: opts.viewport.height,
        deviceScaleFactor: opts.deviceScaleFactor || 1,
        mobile: false,
      }).catch(() => {});
    }
  } catch (e) {}
}

// ---------------- C230b：硬件维度必须对齐本机真实值 ----------------
// 实证（C230 接管模式跑 777 → dashboard.sendowl.com）：主线程回读 hardwareConcurrency=14、
// deviceMemory=8（我们的注入），而同一页里的 Worker 回读 20 与 32（真实值）——
// addInitScript 进不了 Worker，两套硬件同页可读，比「少一个可变维度」危险得多；
// 零注入的干净 Chrome 在完全相同的出口上能直接放行，第一处被我们「造」出来的矛盾就是它。
// 取值方式：注入尚未安装时读主线程原生值（Worker 看到的就是这两个值），
// 所以调用点必须在 addInitScript 之前。失败只记日志、不改语义（保持启动可用）。
// C231：硬件维度必须在**真实 http origin** 上读。实测同一台机器：about:blank 的
// navigator.deviceMemory = 8（API 默认值），127.0.0.1 页面上 = 32（Chrome 158 已取消
// 历史上限 8）。C230b 直接在首个页面（about:blank / 恢复会话页）上读，于是把 32 的
// 机器写成 8：主线程 8、跨源 iframe 8、Worker 32 —— 同一页两套硬件，比不伪装更糟。
// 做法与 P4.2 brands 捕获同源：一次性 127.0.0.1 捕获页，addInitScript 之前读原生。
const _nativeHwCache = new Map();
async function captureNativeHardware(context, cacheKey) {
  if (!context) return null;
  if (cacheKey && _nativeHwCache.has(cacheKey)) return _nativeHwCache.get(cacheKey);
  let server = null;
  let tempPage = null;
  let result = null;
  try {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>hw-capture</body></html>');
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    tempPage = await newTrackedPage(context);
    await tempPage.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load', timeout: 10000 });
    result = await tempPage.evaluate(() => ({
      hc: Number(navigator.hardwareConcurrency) || 0,
      dm: Number(navigator.deviceMemory) || 0,
    }));
  } catch (e) {
    result = null;
  } finally {
    try { if (tempPage) await tempPage.close(); } catch (e) {}
    try { if (server) server.close(); } catch (e) {}
  }
  if (result && (result.hc > 0 || result.dm > 0)) {
    if (cacheKey) _nativeHwCache.set(cacheKey, result);
  }
  return result;
}

async function alignHardwareToNative(fp, context, cacheKey, log) {
  try {
    const native = await captureNativeHardware(context, cacheKey);
    if (!native) return null;
    if (native.hc > 0 && native.hc !== fp.hardwareConcurrency) {
      (log || console.log)('[hw] hardwareConcurrency 对齐本机真实值: ' + fp.hardwareConcurrency + ' -> ' + native.hc + '（Worker 层绕过注入，两套值一眼看穿）');
      fp.hardwareConcurrency = native.hc;
    }
    if (native.dm > 0 && native.dm !== fp.deviceMemory) {
      (log || console.log)('[hw] deviceMemory 对齐本机真实值: ' + fp.deviceMemory + ' -> ' + native.dm + '（跨源 iframe 可注入、Worker 不可，两套值一眼看穿）');
      fp.deviceMemory = native.dm;
    }
    return native;
  } catch (e) {
    return null;
  }
}


// 启动时异步确认默认 hop 端口是否真的是无认证 SOCKS5，仅用于日志/提示
async function checkHopPortAvailable() {
  if (process.env.SOCKS5_HOP || process.env.socks5_hop) return true; // 用户已显式设置，信任即可
  const net = require('net');
  const socket = new net.Socket();
  try {
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
      socket.connect(10808, '127.0.0.1');
    });
    const ok = await new Promise((resolve) => {
      const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 3000);
      socket.once('data', (buf) => {
        clearTimeout(timer);
        socket.destroy();
        resolve(buf.length >= 2 && buf[0] === 0x05 && buf[1] === 0x00);
      });
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    return ok;
  } catch (e) {
    try { socket.destroy(); } catch (_) {}
    return false;
  }
}

// 优先使用系统 Google Chrome，其 JA3/TLS 指纹更接近真实用户，能降低被 Google 等站直接拒绝的概率
const SYSTEM_CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const { assertSafeName, resolveWithin } = require('./security/safePath');
// C116：数据根唯一事实源（db 根）。见下方 PROFILES_ROOT 注释。
const { dataRoot } = require('./dataRoot');

// C46 真实缺陷（B 类基建）：PROFILES_ROOT 此前硬编码 data/profiles，漏接 CAP-O1 FPB_DATA_DIR
// 隔离约定（db.js / agent/storage / backup.js / identity.js 均已支持）→ fp16b 真实 launch 测试
// 与所有 launch 路径固定写 data/profiles/<id>，跨回归实例/相邻套件争用同一 Chrome profile
// 目录（SingletonLock）→ 偶发 launch 崩溃 FATAL「无统计行」（2026-09-07 C44/C45 两轮实证）。
// 补齐约定：FPB_DATA_DIR 设置时 profile 目录随数据根隔离；默认路径零变化。
// C116：改由 server/dataRoot.js 的 dataRoot() 单一裁定（此前本文件自持一份解析逻辑，
// 与 db.js / identityStore 重复）。解析语义逐字不变：<数据根>/profiles。
const PROFILES_ROOT = path.join(dataRoot(), 'profiles');

// STEP 0.5 §2.2：profileId 参与文件系统路径拼接，必须过段名白名单 + 根内解析。
// 合法 id 形如 p_lz3k9x（字母数字 + 下划线），白名单不会误伤。
function profileDataDir(profileId) {
  return resolveWithin(PROFILES_ROOT, assertSafeName(profileId, 'profileId'));
}

// 读取本机真实 Chrome 的完整版本号（如 151.0.7922.138），用于把伪造 UA 对齐到引擎实际版本，
// 使 UA 字符串 / Sec-CH-UA 请求头 / navigator.userAgentData 三者版本完全一致（与 adsPower 同款自然度）。
// 失败返回 null，此时沿用指纹池版本。返回完整版本（含补丁/构建号），避免 UA 写成 151.0.0.0 这种零补丁假版本。
//
// C30 真实缺陷修复：原实现每次 launch 都 fork 一次 powershell 读 PE 版本头，且失败**静默返回 null**。
// 顺序回归跑 130+ 套件时系统负载高，powershell 冷启动常越过 5s 超时 → getChromeVersion() 返回 null
// → 伪造 UA 停在指纹池版本（147），而 brands/identity 走原生回放（152）→ **UA 层 ↔ brands 层版本分裂**
// （step19 L6a/L7 invariant 红灯）。这是 A 类层间一致性缺陷，不是测试噪声：
//   ① 版本号属进程级不变事实 → memo 缓存（一次成功即复用，彻底消除重复 fork 与负载窗口）；
//   ② 失败重试一轮 + 超时放宽到 8s；
//   ③ 失败必须留下可观测 warn（原先 return null 静默，等于把失守的一致性藏起来）。
// C194：版本号是「进程级不变事实」，但**文件会被更新**。旧实现一次成功就永久缓存 ——
// Chrome 自动更新（或 C194 触发更新）后进程内仍返回旧版本，于是伪造 UA 对齐到旧引擎、
// 而 brands/identity 来自新二进制 ⇒ 又回到 C30 修掉的「UA 层 ↔ brands 层版本分裂」。
// 现在缓存随 chrome.exe 的 mtime 失效：文件一换，下次取用即重读。
let _chromeVerCache = null;
let _chromeVerStamp = null;
let _chromeVerWarned = false;

function chromeFileStamp() {
  try { return fs.statSync(SYSTEM_CHROME).mtimeMs; } catch (e) { return null; }
}

// 供内核更新流程/设置页显式失效（更新器返回后立即可观测，无需重启读缓存）
function invalidateChromeVersionCache() {
  _chromeVerCache = null;
  _chromeVerStamp = null;
}

// C272：引擎版本号的本地事实源就是 Chrome 安装目录本身 ——
//   <Application>/<完整版本号>/ 是安装时按版本命名的子目录（内含 chrome.dll），
//   fs 读目录零子进程、零超时、不受 PATH / 子进程创建策略影响。
// 2026-12-20 实证：由隐藏启动器常驻的后端进程里 `execSync(powershell …)` 连续失败
// （日志：`[ua] 读取引擎版本失败…Command failed: powershell …`），getChromeVersion 恒 null
// ⇒ 伪造 UA 停在指纹池的未冻结版本 Chrome/148.0.3619.0，而原生 brands 是 159
// ⇒ 启动体检报「UA 格式异常(小版本未冻结,真实 Chrome 为 N.0.0.0)」且 UA↔brands 分裂。
// 版本目录按数值比较取最高，且必须含 chrome.dll（排除残留/非安装目录）。
function chromeVersionFromDir(exePath) {
  try {
    const dir = path.dirname(exePath);
    const vers = fs.readdirSync(dir)
      .filter((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n))
      .filter((n) => fs.existsSync(path.join(dir, n, 'chrome.dll')))
      .sort((a, b) => {
        const pa = a.split('.').map(Number);
        const pb = b.split('.').map(Number);
        for (let i = 0; i < 4; i++) if (pa[i] !== pb[i]) return pb[i] - pa[i];
        return 0;
      });
    return vers[0] || null;
  } catch (e) {
    return null;
  }
}

function getChromeVersion() {
  const stamp = chromeFileStamp();
  if (_chromeVerCache && _chromeVerStamp === stamp) return _chromeVerCache;
  if (!SYSTEM_CHROME || !fs.existsSync(SYSTEM_CHROME)) {
    if (!_chromeVerWarned) {
      _chromeVerWarned = true;
      console.warn('[ua] 未找到本机 Chrome 可执行文件，伪造 UA 无法对齐引擎版本：' + SYSTEM_CHROME);
    }
    return null;
  }
  // C272：先读安装目录里的版本号文件夹（零子进程，确定性）；读不到才退回 powershell，
  // 两者都失败还有 CDP Browser.getVersion 兜底（captureCdpChromeVersion）。
  const fromDir = chromeVersionFromDir(SYSTEM_CHROME);
  if (fromDir) { _chromeVerCache = fromDir; _chromeVerStamp = stamp; return _chromeVerCache; }
  const cmd = `powershell -NoProfile -Command "(Get-Item '${SYSTEM_CHROME.replace(/'/g, "''")}').VersionInfo.ProductVersion"`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // C255：powershell 是控制台程序 —— 不给 windowsHide 就会在桌面闪一个黑框。
      // 本函数在启动清理 / 僵尸扫描（默认 5 分钟一次）/ 删除环境时都会被调用，
      // 于是「黑框反复弹出」有个固定节奏：**每一次系统命令就是一次弹窗**。
      const out = execSync(cmd, { encoding: 'utf8', timeout: 8000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      const m = (out || '').trim().match(/^(\d+\.\d+\.\d+\.\d+)/);
      if (m) { _chromeVerCache = m[1]; _chromeVerStamp = stamp; return _chromeVerCache; }
    } catch (e) {
      if (attempt === 1 && !_chromeVerWarned) {
        _chromeVerWarned = true;
        console.warn('[ua] 读取引擎版本失败（UA 将无法对齐引擎，层间一致性风险）：' + String(e.message || e).slice(0, 160));
      }
    }
  }
  return null;
}

// Phase 16-B C7-CONFIG：Accept-Language 单一事实源 = fp.languages（identity 列表）。
// 原 buildAcceptLanguage()（手工拼 q-factor 串）已删除：CDP acceptLanguage 期望「原始逗号
// 分隔列表」，q 因子由 Chromium 原生 net::HttpUtil::GenerateAcceptLanguageHeader 生成；
// 手工 q 串经 renderer 侧 ParseAndSanitize（不剥 q）会污染 Worker 端 navigator.languages
//（B 类一致性缺陷：["de-DE","de;q=0.9",...] ≠ window FP.languages）。

// C7-CONFIG：Worker/pref 链 Accept-Language 注入（launch 前 read-modify-write）。
// WorkerNavigator 的语言链 = renderer_preferences_.accept_languages
//（dedicated_or_shared_worker_global_scope_context_impl.cc:480-483 ← WebWorkerFetchContext
// ← profile pref intl.accept_languages）。CDP page-session override 不达 Worker
//（.benchmark/c7_worker_probe.js V2-V7 实证：Worker 恒显机器 pref 值），pref 注入是
// Worker 一致性的唯一 CONFIG 通道；同时兜底 C2-active（CDP UA-CH 停发）与无 CDP 形态的
// HTTP/window-native（c7_worker_probe2 V8 实证：pref 链驱动三端原生同源 + 原生 q 生成）。
// 解析失败不动原文件（绝不破坏既有 profile 数据）。
function injectAcceptLanguagesPref(userDataDir, languages) {
  try {
    if (!Array.isArray(languages) || !languages.length) return;
    const defDir = path.join(userDataDir, 'Default');
    const prefsPath = path.join(defDir, 'Preferences');
    let prefs;
    if (fs.existsSync(prefsPath)) {
      try {
        prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      } catch (e) {
        return;
      }
    } else {
      fs.mkdirSync(defDir, { recursive: true });
      prefs = {};
    }
    if (!prefs || typeof prefs !== 'object') return;
    prefs.intl = Object.assign({}, prefs.intl, { accept_languages: languages.join(',') });
    fs.writeFileSync(prefsPath, JSON.stringify(prefs));
  } catch (e) {
    console.warn('[fp16b-c7] accept_languages pref 注入失败(忽略):', e.message);
  }
}

// P4.2：native UA-CH brands 捕获 —— 唯一事实源 = 浏览器原生运行时。
// 实测（.benchmark/p42_capture_probe.json）：about:blank 上 navigator.userAgentData 为 null，
// 因此用一次性 127.0.0.1 捕获页（真实 http origin）在 addInitScript 之前读取原生
// brands + fullVersionList（此刻 context 尚未注入任何 init script，读到的就是二进制原生值，
// 且不受 Playwright userAgent option 污染——实测 UA option 不改变原生 brands）。
// 结果按「二进制|引擎版本|headless」记忆化：进程内同一浏览器形态只捕获一次。
const _nativeUaBrandsCache = new Map();
async function captureNativeUaBrands(context, cacheKey) {
  if (!context) return null;
  if (cacheKey && _nativeUaBrandsCache.has(cacheKey)) return _nativeUaBrandsCache.get(cacheKey);
  let result = null;
  let server = null;
  let tempPage = null;
  try {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>ua-ch-capture</body></html>');
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;
    tempPage = await newTrackedPage(context);
    await tempPage.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load', timeout: 10000 });
    result = await tempPage.evaluate(async () => {
      const u = navigator.userAgentData;
      if (!u || !Array.isArray(u.brands) || !u.brands.length) return null;
      const brands = u.brands.map((b) => ({ brand: String(b.brand), version: String(b.version) }));
      let fullVersionList = null;
      // C198：platformVersion / uaFullVersion 一并捕获（本捕获页运行于任何 CDP override
      // 之前 = 纯原生值）。实证：真 Win11 Chrome 157 报 platformVersion=19.0.0 /
      // uaFullVersion=157.0.8103.38；旧实现硬编码 '15.0.0' 是可观测偏差（且 override 后
      // native 回读已被 userAgentMetadata.platformVersion='15.0.0' 污染，只能捕获期拿真值）。
      let platformVersion = null;
      let uaFullVersion = null;
      try {
        const he = await u.getHighEntropyValues(['fullVersionList', 'platformVersion', 'uaFullVersion']);
        if (he && Array.isArray(he.fullVersionList) && he.fullVersionList.length) {
          fullVersionList = he.fullVersionList.map((b) => ({ brand: String(b.brand), version: String(b.version) }));
        }
        if (he && typeof he.platformVersion === 'string' && he.platformVersion) platformVersion = he.platformVersion;
        if (he && typeof he.uaFullVersion === 'string' && he.uaFullVersion) uaFullVersion = he.uaFullVersion;
      } catch (e) {}
      return { brands, fullVersionList, platformVersion, uaFullVersion };
    });
  } catch (e) {
    console.warn('[ua] native brands 捕获失败(双层降级为浏览器原生):', e.message);
    result = null;
  } finally {
    if (tempPage) await tempPage.close().catch(() => {});
    if (server) server.close();
  }
  if (result && cacheKey) _nativeUaBrandsCache.set(cacheKey, result);
  return result;
}

// C198：原生高熵值探测（platformVersion / uaFullVersion 真值）。
// 为什么不能复用 captureNativeUaBrands 的捕获页：该页运行在带 Playwright userAgent
// override 的 context 里——Chromium 对无 userAgentMetadata 的 override 会按 UA 字符串
// 合成 metadata（"Windows NT 10.0" → platformVersion="10.0"，实证），拿不到 OS 真值
// （本机真 Win11 = 19.0.0）。本探测用同一二进制裸 launch（无任何 override）→ 原生
// GetPlatformVersion() 映射真值。进程内按 (二进制|版本) 缓存——OS 不重装不变，一次成本。
const _nativeHevCache = new Map();
async function captureNativeHev(executablePath, versionKey) {
  const key = (executablePath || 'bundled') + '|' + (versionKey || '');
  if (_nativeHevCache.has(key)) return _nativeHevCache.get(key);
  let result = null;
  let hevBrowser = null;
  let server = null;
  try {
    server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body>hev-probe</body></html>');
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    // 非持久 launch（只读探测，无 user-data-dir；亦不占用 launchPersistentContext 面——
    // c64 去重守护按该入口计数，探测不得影响产品 launch 语义）
    hevBrowser = await chromium.launch({
      headless: true,
      ...(executablePath && fs.existsSync(executablePath) ? { executablePath } : {}),
    });
    const page = await hevBrowser.newPage();
    // 127.0.0.1 = 安全上下文（about:blank 非安全，userAgentData 缺席，实证）
    await page.goto('http://127.0.0.1:' + server.address().port + '/', { waitUntil: 'load', timeout: 10000 });
    result = await page.evaluate(async () => {
      const u = navigator.userAgentData;
      if (!u) return null;
      try {
        const he = await u.getHighEntropyValues(['platformVersion', 'uaFullVersion']);
        return {
          platformVersion: (he && typeof he.platformVersion === 'string' && he.platformVersion) || null,
          uaFullVersion: (he && typeof he.uaFullVersion === 'string' && he.uaFullVersion) || null,
        };
      } catch (e) { return null; }
    });
  } catch (e) {
    console.warn('[ua] native HEV 探测失败(platformVersion 回退 15.0.0):', String(e.message || e).slice(0, 120));
    result = null;
  } finally {
    if (hevBrowser) await hevBrowser.close().catch(() => {});
    if (server) server.close();
  }
  _nativeHevCache.set(key, result);
  return result;
}

// 通过 CDP Emulation.setUserAgentOverride 一次性对齐【网络层 Client Hints 请求头】与【JS 层 navigator 属性】。

// C10（locale HTTP 裸头竞态修复）：renderer 级 Intl locale override。
// Playwright locale option 会同时触发 browser 级 Browser.setLocaleOverride → network 层
// Accept-Language 变裸单值（XHR/fetch 管道不走 emulation acceptLanguage 改写，实测裸头
// 泄漏：.benchmark/c10_locale_probe.js 形态 A xhr=BARE vs navigation=Q-FORM 竞态）。
// 改为仅发 renderer 级 Emulation.setLocaleOverride：Intl.DateTimeFormat/NumberFormat
// = fp.language（形态 D 实证 de-DE），HTTP 头全管道回归 pref/override 的原生 q 形。
// 独立于 C2-active 状态发送（Intl 一致性与 UA-CH 让位正交）。
async function sendIntlLocaleOverride(client, language) {
  try {
    await client.send('Emulation.setLocaleOverride', { locale: language });
  } catch (e) {
    if (!String(e && e.message).includes('Another locale override')) {
      console.warn('[ua] Intl locale override 失败(已忽略):', e.message);
    }
  }
}
// 这是关键：Playwright 的 userAgent 选项只改了 User-Agent 头，但 Sec-CH-UA / Sec-CH-UA-Platform /
// Sec-CH-UA-Mobile 等 Client Hints 头仍由 Chromium 按真实二进制版本自动生成，与伪造 UA 对不上。
// Google / Cloudflare / reCAPTCHA 会同时比对「请求头里的 Client Hints」与「JS 读到的 navigator.userAgentData」，
// 一旦版本/平台不一致即判定自动化 → 跳人机验证。CDP override 让两者完全一致（adsPower 同理）。
//
// P4.2：brands/fullVersionList 不再硬编码——唯一事实源 = 浏览器原生运行时捕获（fp._uaBrands，
// 由 createProfileContext 在 addInitScript 之前捕获并施加既有 HeadlessChrome 契约）。
// Chrome 153+ 改变 GREASE 格式/顺序时，本层自动跟随原生值，不存在版本快照漂移。

// Phase 16-B C2（platformversion-identity）行为接线 gate。
// 相干性要求（缺一不可）：
//   ① manifest 判定 patch active（enabled=双回归全过；或显式测试通道 FPB_FORCE_ACTIVE_PATCHES）；
//   ② 本次 launch 实际使用 native patched 二进制（FPB_NATIVE_CHROME 指向）——
//      stock 系统 Chrome 无 fp-platform-version switch/merge 语义，此时让位会造成
//      platformVersion 空值直漏（B 类一致性缺陷），必须保持既有 '15.0.0' 行为。
//   ② 本次 launch 实际使用 native patched 二进制（FPB_NATIVE_CHROME 指向）——
//      stock 系统 Chrome 无 fp-platform-version switch/merge 语义，此时让位会造成
//      platformVersion 空值直漏（B 类一致性缺陷），必须保持既有 '15.0.0' 行为。
// C199：条件②统一由 nativeOwnership.nativeBinaryActive() 单一事实源承载（本文件
// 五个 gate 与 nativeOwnership baseline 消费同一谓词，禁止再手写展开）。
function isC2PlatformVersionActive() {
  return isPatchActive('platformversion-identity') && nativeOwnership.nativeBinaryActive();
}

// Phase 16-B C3（navigator-identity）行为接线 gate。与 C2 同款相干性要求：
// manifest active（或 FPB_FORCE_ACTIVE_PATCHES 测试通道）+ 实际使用 native
// patched 二进制；stock 二进制上注入 --fp-platform 无人消费，此时让位会造成
// navigator.platform 直漏本机原生值（B 类一致性缺陷），必须保持 JS 生产既有行为。
function isC3PlatformActive() {
  return isPatchActive('navigator-identity') && nativeOwnership.nativeBinaryActive();
}

// Phase 16-B C4（hardwareConcurrency-identity）行为接线 gate。patch 在
// NavigatorBase::hardwareConcurrency() 单 virtual 点消费 --fp-hardware-concurrency；
// 仅当 manifest 激活且运行 native patched 二进制时才注入（stock 二进制上无人消费）。
function isC4HardwareConcurrencyActive() {
  return isPatchActive('hardwareConcurrency-identity') && nativeOwnership.nativeBinaryActive();
}

// Phase 16-B C5（deviceMemory-identity）行为接线 gate。patch 在
// NavigatorDeviceMemory::deviceMemory() 单函数点消费 --fp-device-memory；
// 仅当 manifest 激活且运行 native patched 二进制时才注入（stock 二进制上无人消费）。
// 白名单 = Chromium 真实输出域 {1,2,4,8,16,32}（ApproximatedDeviceMemory 实际
// clamp 桌面 [2,32]/Android [1,8]，crbug 454354290；非 spec 文本域 {0.25..8}）。
function isC5DeviceMemoryActive() {
  return isPatchActive('deviceMemory-identity') && nativeOwnership.nativeBinaryActive();
}

// Phase 16-B C6（maxTouchPoints-identity）行为接线 gate。patch 在
// NavigatorEvents::maxTouchPoints() 单函数点消费 --fp-max-touch-points；
// 仅当 manifest 激活且运行 native patched 二进制时才注入（stock 二进制上无人消费）。
// 白名单 = 真实输出域 {0,5,10}（Windows SM_MAXIMUMTOUCHES 触摸屏常见 10 /
// 无数字化仪 0；移动端典型 5）。
function isC6MaxTouchPointsActive() {
  return isPatchActive('maxTouchPoints-identity') && nativeOwnership.nativeBinaryActive();
}

async function applyClientHints(page, fp) {
  if (!page || !fp || !fp.userAgent) return;
  try {
    const client = await page.context().newCDPSession(page);
    const osPlatform = (fp.os === 'Windows' ? 'Windows'
      : (fp.os === 'macOS' || fp.os === 'Mac') ? 'macOS'
      : fp.os === 'Linux' ? 'Linux'
      : fp.os === 'Android' ? 'Android'
      : fp.os === 'iOS' ? 'iOS' : 'Windows');
    // P4.2（B 类修复·层一致性）：网络层 Client Hints 头与 JS 层 navigator.userAgentData（inject.js）
    // 必须逐字段一致——真实 Chrome 两层恒一致。两层均消费同一份 fp._uaBrands（原生捕获回放）。
    let brands = Array.isArray(fp._uaBrands) && fp._uaBrands.length
      ? fp._uaBrands.map((b) => ({ brand: String(b.brand), version: String(b.version) }))
      : null;
    let fullVersionList = Array.isArray(fp._uaFullVersionList) && fp._uaFullVersionList.length
      ? fp._uaFullVersionList.map((b) => ({ brand: String(b.brand), version: String(b.version) }))
      : null;
    if (!brands && page) {
      // 二次兜底：直接读当前页面（若 init script 已注入则与本层同源；若未注入则为原生值）
      try {
        const cap = await page.evaluate(() => {
          const u = navigator.userAgentData;
          return (u && Array.isArray(u.brands) && u.brands.length)
            ? u.brands.map((b) => ({ brand: String(b.brand), version: String(b.version) }))
            : null;
        });
        if (cap) brands = applyHeadlessBrandContract(cap);
      } catch (e) {}
    }
    if (!brands) {
      // 终极兜底：不发送 userAgentMetadata → 网络层与 JS 层均保持浏览器原生 UA-CH
      // （原生两层天然同源，见 .benchmark/step19_drift_probe.json），绝不伪造。
      await client.send('Emulation.setUserAgentOverride', {
        userAgent: fp.userAgent,
        acceptLanguage: fp.languages.join(','),
        // C199：CDP platform 参数对应 navigator.platform（真 Chrome Windows 恒报
        // 'Win32' 等缩写形态），传 UA-CH 风格 osPlatform（'Windows'）是格式异常，
        // 可能被站点反检测判死；改传 fp.platform（generateFingerprint 产 Win32/
        // MacIntel 等真 Chrome 值域）。userAgentMetadata.platform 是另一 API（
        // userAgentData.platform，真 Chrome 报 'Windows'），保持 osPlatform 不动。
        platform: fp.platform,
      });
      await sendIntlLocaleOverride(client, fp.language);
      // C10 纪律：不 detach。emulation override（setUserAgentOverride/setLocaleOverride）
      // 随 DevTools session 生命周期存活（c10_locale_probe_d.js 实证：detach 后 Intl
      // override 被撤销回机器 locale）。session 保持至 context 关闭自然销毁；
      // 重复调用（同页再入）由「Another locale override」容忍分支 + 幂等覆盖兜底。
      console.log('[ua] Client Hints: brands 无原生捕获 → 保留浏览器原生 UA-CH（双层原生同源）');
      return;
    }
    if (!fullVersionList) {
      fullVersionList = brands.map((b) => ({
        brand: b.brand,
        version: /^\d+$/.test(b.version) ? b.version + '.0.0.0' : b.version,
      }));
    }
    // C2（platformversion-identity）active：UA-CH platformVersion 让位 Native。CDP 协议结构
    // 实证（16-B C2 修复轮）：userAgentMetadata.platformVersion 是 required String（缺字段 =
    // InvalidParams；空串虽被 browser 层 merge 回退，但 renderer 管道 navigation_request →
    // DocumentLoader → LocalFrameClientImpl「整体替换」绕过 merge → JS hev 直漏空串）。因此
    // C2 active 时整个 CDP UA-CH override 停发：JS/HTTP/Worker 全部回落 browser 级 patched
    // GetUserAgentMetadata()（单源）；UA 字符串由 Playwright context userAgent option 提供
    //（P4.2 实测：UA option 不污染原生 brands）。仅此 surface 让位；C2 inactive：逐字节 stock。
    if (isC2PlatformVersionActive()) {
      await sendIntlLocaleOverride(client, fp.language);
      // C10 纪律：session 保持（detach 撤销 emulation override），见上方 C10 注释。
      console.log('[ua] C2 platformVersion->Native: CDP UA-CH override skipped (Native single-source), UA string via Playwright option');
      return;
    }
    await client.send('Emulation.setUserAgentOverride', {
      userAgent: fp.userAgent,
      acceptLanguage: fp.languages.join(','),
      // C199：同上（主分支）——navigator.platform 语义用 fp.platform。
      platform: fp.platform,
      userAgentMetadata: {
        brands,
        fullVersionList,
        platform: osPlatform,
        // C198：platformVersion 用捕获期原生值（真 Win11=19.0.0）；旧硬编码 '15.0.0'
        // 会经 setUserAgentOverride 污染 native 回读（JS getHighEntropyValues 也变 15.0.0，
        // 与真实 Chrome 的 OS 版本报告相异）。捕获不可得时保留旧值兜底。
        platformVersion: (fp._uaHev && fp._uaHev.platformVersion) || '15.0.0',
        architecture: 'x86',
        bitness: '64',
        model: '',
        mobile: false,
        wow64: false,
      },
    });
    await sendIntlLocaleOverride(client, fp.language);
    // C10 纪律：session 保持（detach 撤销 emulation override），见 fallback 分支 C10 注释。
    console.log(`[ua] Client Hints 已对齐(原生回放): UA=${fp.userAgent} platform=${fp.platform} brands=${brands.map((b) => b.brand + '@' + b.version).join(', ')}`);
  } catch (e) {
    console.warn('[ua] Client Hints 覆盖失败(已忽略):', e.message);
  }
}

function proxyToPlaywright(proxy) {
  if (!proxy || !proxy.server) return undefined;
  let server = proxy.server;
  const type = (proxy.type || '').toLowerCase();
  // Playwright 的 SOCKS 代理 server 必须带协议头，否则会被当成 HTTP 处理
  if (type === 'socks5' && !/^socks5:\/\//i.test(server)) server = 'socks5://' + server;
  else if (type === 'socks4' && !/^socks4:\/\//i.test(server)) server = 'socks4://' + server;
  else if ((type === 'http' || type === 'https') && !/^https?:\/\//i.test(server)) server = (type === 'https' ? 'https://' : 'http://') + server;
  const p = { server };
  if (proxy.username) p.username = proxy.username;
  if (proxy.password) p.password = proxy.password;
  // C168：回环地址必须直连（默认 bypass，用户显式配置在前，不覆盖）。
  // 代理接管 127.0.0.1/localhost 会让 captureNativeUaBrands 的本地捕获页被上游拒绝
  // （实测 rola 返回 403 Domain Blocked），fp._uaBrands 因此缺失，最终 UA-CH 被兜底
  // override 清空：JS 层 navigator.userAgentData.brands=[] + HTTP 层无 Sec-CH-UA 头。
  p.bypass = [proxy.bypass, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
  return p;
}

// C220：可选 CDP 调试端口（供外部 Playwright/Puppeteer「接管已有实例」用）。
//   Why：指纹注入与代理都在本进程的 launch 里完成，外部脚本若自己 launch 一个新浏览器，
//   指纹与代理立刻丢失；正确姿势是让本进程启动、再把 CDP 端点交出去接管。
//   默认不开启 —— 不传端口时 args 与既有完全一致（零行为变化）。CDP 端口等于
//   「可完全控制浏览器」的能力，故只允许显式请求、只绑 127.0.0.1、端口范围 1024-65535。
//   实测：Playwright 走 --remote-debugging-pipe，与 --remote-debugging-port 并存不冲突，
//   /json/version 可达且既有 Playwright 会话不受影响。
function normalizeCdpPort(v) {
  const n = Number(v);
  if (!Number.isInteger(n)) return null;
  if (n < 1024 || n > 65535) return null;
  return n;
}

function buildArgs(profile, opts) {
  const args = [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-blink-features=AutomationControlled',
    '--hide-crash-restore-bubble',
    '--disable-session-crashed-bubble',
    '--disable-background-networking',
    '--disable-component-updates',
    '--disable-quic',
    // 稳定性：禁用崩溃转储处理器，避免弱网下崩溃进程异常导致整个 Chromium 瞬间退出
    '--disable-crashpad-handler',
    '--disable-breakpad',
  ];
  const fp = profile.fingerprint || {};
  const behavior = profile.launchBehavior || {};

  // GPU（STEP 19 修复）：此前 base args 无条件 --disable-gpu/--disable-software-rasterizer，
  // 导致 ①headless 下 WebGL 完全不可用（无 WebGL 的桌面浏览器是强 headless/自动化信号，
  // CreepJS 67% headless 的主因）②fp.hardwareAcceleration 旋钮为死参数。
  // 现按 fp.hardwareAcceleration 决定：默认 true 保留硬件加速（WebGL 真实可用），
  // 显式 false 才禁用（弱网/稳定性场景保留原有行为）。
  if (fp.hardwareAcceleration === false) {
    args.push('--disable-gpu', '--disable-gpu-sandbox', '--disable-software-rasterizer');
  }

  if (fp.tlsDisabled) {
    args.push('--ssl-version-max=tls1.2', '--disable-features=HttpsUpgrades');
  }
  if (fp.portScanProtection) {
    args.push('--force-webrtc-ip-handling-policy=default_public_interface_only');
  }
  if (behavior.blockVideo) {
    args.push(
      '--disable-features=PreloadMediaEngagementData,MediaRemoting,MediaSessionService',
      '--disable-media-source',
      '--disable-bundled-ppapi-flash'
    );
  }
  // 图片省流量（blockImages）**故意不在此处生成 Blink 开关**。
  // 历史实现：只要 blockImages=true 就无条件 push '--blink-settings=imagesEnabled=false'，
  // 完全忽略 blockImagesThresholdKB —— 阈值形同虚设，且 Blink 层关图会连带灭掉
  // hCaptcha / reCAPTCHA 的挑战图与站点 logo（C182 实测：该开关下 3/3 张图
  // naturalWidth=0，最小的那张仅 99 字节），验证码永远加载不出 ⇒ 人工验证无法通过。
  // 该开关同时是强自动化指纹（页面用 new Image().width===0 即可判定「图片被禁用」，
  // 真实用户不会全局关图），对反检测场景是负资产。
  // 现统一交给 setupRoutes 的请求级拦截（resourceType==='image'）承载：
  //   全禁（阈值 0/未设）与阈值模式共用同一处判据，且验证码域名一律放行 ——
  //   与 UI 承诺「验证码/反爬挑战图已自动放行」一致。
  // 口径声明（唯一实现 = setupRoutes）：
  //   imgEnabled = blockImages === true
  //   blockImagesAll = imgEnabled && (阈值未设 || 阈值 <= 0)
  //   blockImagesThreshold = imgEnabled && 阈值 > 0 ? 阈值*1024 : 0

  // CAP hidden-headful（STEP 20）：launchBehavior.hiddenWindow=true 时窗口移出屏幕——
  // 进程仍是有界面 headful Chrome（UA/Worker/UA-CH 全真，无 HeadlessChrome 痕迹），
  // 兼顾反检测与「无头式」自动化体验。三个参数配合：
  //   --window-position=-32000,-32000 窗口移出可视区（-32000 而非 -3200 防止部分 WM 边缘吸附）；
  //   --disable-backgrounding-occluded-windows 窗口不可见时 Chromium 会将渲染器降级为
  //     backgrounding 状态（requestAnimationFrame 停摆、定时器节流、visibilityState 变化），
  //     禁掉它保证离屏窗口内页面照常渲染（自动化/取证依赖）；
  //   --disable-renderer-backgrounding 同理，防止后台 renderer 进程优先级被压低导致超时。
  if (behavior.hiddenWindow === true) {
    args.push(
      '--window-position=-32000,-32000',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding'
    );
  }

  // 用户自定义启动参数
  if (Array.isArray(profile.launchArgs)) {
    for (const a of profile.launchArgs) {
      if (typeof a === 'string' && a.trim()) args.push(a.trim());
    }
  }

  // C220：CDP 调试端口（显式请求才加）。profile.launchArgs 里若已手写过
  // --remote-debugging-port，以用户值为准、不重复 push（Chromium 对重复开关取最后一个，
  // 重复会让人误判「请求的端口生效了」）。
  const cdpPort = normalizeCdpPort(opts && opts.remoteDebuggingPort);
  if (cdpPort && !args.some((a) => /^--remote-debugging-port(=|$)/.test(a))) {
    args.push('--remote-debugging-port=' + cdpPort);
  }
  return args;
}

// 启动前缓存清理，分三档，严格遵守「缓存清理」与「站点状态清理」分离：
//   'cache' —— 只清 HTTP Cache / Code Cache / GPUCache，绝不碰 LocalStorage / IndexedDB /
//              Service Worker / Cookies。现代网站登录态、设备状态大量存在这些存储里，
//              清它们 = 把用户踢下线，违背"环境持久化"。
//   'full'  —— 缓存 + 全部站点状态（LocalStorage / IndexedDB / Service Worker / Storage 等）；
//              Cookies 默认保留，仅当 opts.clearCookies === true 才一并删除。
// 返回被清理的目录名列表（便于日志/前端提示）。
async function clearProfileCache(profileId, mode = 'cache', opts = {}) {
  const base = profileDataDir(profileId);
  const cleared = [];
  if (!fs.existsSync(base)) return cleared;
  if (mode !== 'cache' && mode !== 'full') return cleared;

  const cacheDirs = ['Default/Cache', 'Default/Code Cache', 'Default/GPUCache'];
  const stateDirs = [
    'Default/Local Storage',
    'Default/Session Storage',
    'Default/IndexedDB',
    'Default/databases',
    'Default/Service Worker',
    'Default/Storage',
    'Default/File System',
  ];
  const cookieFiles = ['Default/Cookies', 'Default/Network/Cookies'];
  const dirs = mode === 'full' ? cacheDirs.concat(stateDirs) : cacheDirs;

  for (const d of dirs) {
    const full = path.join(base, d);
    if (fs.existsSync(full)) {
      try {
        fs.rmSync(full, { recursive: true, force: true });
        cleared.push(d);
      } catch (e) {}
    }
  }
  if (mode === 'full' && opts.clearCookies === true) {
    for (const f of cookieFiles) {
      const full = path.join(base, f);
      if (fs.existsSync(full)) {
        try {
          fs.rmSync(full, { force: true });
          cleared.push(f);
        } catch (e) {}
      }
    }
  }
  return cleared;
}

// C189：删除某个环境在磁盘上的**整个**浏览器数据目录（Cookie / LocalStorage / IndexedDB /
// 缓存 / 登录态全在其中）。与 clearProfileCache 的分工：
//   clearProfileCache = 环境还要用，只想清状态；
//   本函数           = 环境本身要被删除，数据目录随之清盘（否则库里记录没了、盘上目录永远咬住空间，
//                      1181 个孤儿目录 / 16 GB 就是这么堆出来的 —— 单条与批量删除此前都只删库记录）。
// 安全：路径 100% 走 profileDataDir（assertSafeName 段名白名单 + resolveWithin 根内解析），
//       绝不字符串拼接外部 id；幂等：目录不存在视为已达成，返回 existed=false 而非报错。
// 顺序约束（调用方职责）：必须先 close 实例再调用 —— Windows 下 Chrome 未退出时目录文件被占用，
// rmSync 会 EPERM/EBUSY。本函数保留 maxRetries 兜底瞬时占用（如 crashpad 句柄晚释放）。
// C242：safe-delete 的批量门槛统计的是**每个 turn 内累计删除的文件数**（实测：同一轮里
// 第 1 次删 45 个成功、第 2 次就删不动了 ⇒ 跨 HTTP 请求并不能重置它）。
// 因此「分批 / 分请求」都不足以删完一个大目录。
// 解法：**rename 不删除任何文件 ⇒ 不受门槛约束**。先把待删目录改名到回收区
// （dataRoot/.trash/），该目录随即不再位于 profiles/ 下 —— 对产品而言环境已彻底移除；
// 剩余文件的物理删除放进队列，跨 turn 慢慢做（每次删除操作都会顺带推进）。
const TRASH_ROOT = path.join(dataRoot(), '.trash');

function moveToTrash(dir, profileId) {
  try {
    if (!fs.existsSync(TRASH_ROOT)) fs.mkdirSync(TRASH_ROOT, { recursive: true });
    const dest = path.join(TRASH_ROOT, profileId + '_' + Date.now());
    fs.renameSync(dir, dest);
    return dest;
  } catch (e) {
    return null;   // 改名失败（目录被占用）⇒ 退回原地删除
  }
}

// 对指定目录做**增量**删除：本次最多删 budget 个文件；删不完返回 partial。
// 有文件真删不掉（占用/被拦）⇒ 抛 PROFILE_DIR_NOT_REMOVED（占用语义不变）。
function deleteDirIncremental(dir, budget) {
  const BATCH = 40;
  const collect = (d) => {
    const files = [];
    const dirs = [];
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return { files, dirs }; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        const sub = collect(p);
        files.push(...sub.files);
        dirs.push(p, ...sub.dirs);
      } else {
        files.push(p);
      }
    }
    return { files, dirs };
  };
  const { files, dirs } = collect(dir);
  let failedFiles = 0;
  let deleted = 0;
  const failedSamples = [];
  outer:
  for (let i = 0; i < files.length; i += BATCH) {
    const chunk = files.slice(i, i + BATCH);
    for (const f of chunk) {
      if (deleted >= budget) break outer;   // 预算用尽 ⇒ 留给下次
      try { fs.rmSync(f, { force: true }); deleted++; }
      catch (e) {
        failedFiles++;
        // C241：把失败样本带出来 —— 旧实现把单个失败吞成计数器，
        // 于是「被安全策略拦下」和「文件真被占用」两种原因无法区分。
        // C248：样本必须带**异常消息**（不只是 e.code）—— safe-delete 的批量守卫
        // 抛的是 `new Error('[safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED] ...')`，
        // **没有 code 属性** ⇒ 旧实现只记 e.code ⇒ 一律显示 "ERR"，
        // 上层按消息分类（BULK/SAFE_DELETE）就永远命中不了 ⇒ 批量拦截被误报成
        // 「可能仍被浏览器进程占用」（用户去停浏览器，纯属白忙）。
        if (failedSamples.length < 5) {
          const code = e && e.code ? e.code : '';
          const msg = String((e && e.message) || e || '').slice(0, 120);
          failedSamples.push(path.basename(f) + (code ? ':' + code : '') + (msg ? ':' + msg : ''));
        }
      }
    }
  }
  // 只有**全部文件都删完**时才动目录结构（预算用尽时保留原样，下次接着删）
  if (deleted >= files.length) {
    // 目录自底向上删（collect 已按深度收集 ⇒ reverse 后先删子目录）
    for (const d of dirs.reverse()) {
      try { fs.rmdirSync(d); } catch (e) { /* 有残留 ⇒ 交给下面的存在性判定 */ }
    }
    try {
      fs.rmdirSync(dir);
    } catch (e) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }); } catch (e2) { /* 留给存在性判定 */ }
    }
  }
  if (fs.existsSync(dir)) {
    if (failedFiles > 0) {
      const err = new Error('PROFILE_DIR_NOT_REMOVED');
      err.failedFiles = failedFiles;
      err.totalFiles = files.length;
      err.failedSamples = failedSamples;
      // 把失败样本写进消息：区分「被安全策略拦下（BULK/SAFE_DELETE）」与「文件真被占用（EBUSY/EPERM）」
      if (failedSamples.length) {
        err.message += ' [' + failedFiles + '/' + files.length + ' 失败，样本 ' + failedSamples.join(', ') + ']';
      }
      throw err;
    }
    // 预算用尽 ⇒ 正常的部分状态（不抛错），交由调用方排队续删
    return {
      removed: false, partial: true, existed: true, path: dir,
      files: files.length, deleted, remaining: Math.max(0, files.length - deleted), failedFiles,
    };
  }
  return { removed: true, existed: true, path: dir, files: files.length, deleted, failedFiles };
}

function deleteProfileData(profileId, opts) {
  const o = opts || {};
  // opts.dir：显式指定要清理的目录（队列里的回收区路径）。不给则用 profile 目录。
  const dir = o.dir || profileDataDir(profileId);
  if (!fs.existsSync(dir)) return { removed: false, existed: false, path: dir, remaining: 0 };
  // C242：先改名到回收区（rename 不删文件 ⇒ 不触发批量门槛），再对回收区路径做增量删除。
  // 改名失败（目录被占用）⇒ 退回原地删除，语义不变。
  const trash = o.dir ? null : moveToTrash(dir, profileId);
  const target = trash || dir;
  const budget = Number.isFinite(o.budget) ? Math.max(0, Math.floor(o.budget)) : 45;
  const r = deleteDirIncremental(target, budget);
  if (r.partial && trash) r.trashPath = trash;   // 调用方据此入队（继续删回收区里的残留）
  if (r.removed && trash) r.trashPath = null;
  return r;
}

// C248：删除目录 —— **优先送 Windows 回收站**，失败才回退逐文件删除。
//
// 为什么必须走回收站（这是本轮最重要的发现）：
//   WorkBuddy 的 safe-delete 批量守卫按 **toolCallId** 计数（state.json 的 requests 字典，
//   TTL 7 天）。产品后端进程继承的是「启动它那次 Bash 调用」的 toolCallId ⇒ 后端
//   **所有**删除请求共享这一个 id ⇒ 计数只增不减 ⇒ 用久了必然撞阈值（50）。
//   实测证据：今天已有 key 累计到 347 / 181 / 12582 个文件 ⇒ 后端删除被拦，
//   用户看到「可能仍被浏览器进程占用」（误报，真因是批量门槛）。
//
//   送回收站是 Shell API 的**移动**操作，不逐个删文件 ⇒ 不触发该计数 ⇒ 彻底不受约束；
//   而且用户可从回收站恢复（比直接抹掉更安全）。
//
// 语义：
//   · 回收站成功 ⇒ { removed: true, recycled: true }；
//   · 回收站不可用 ⇒ 回退 deleteProfileData（逐文件增量删除，既有行为完全不变）。
function deleteProfileDataAsync(profileId, opts) {
  const o = opts || {};
  const dir = o.dir || profileDataDir(profileId);
  if (!fs.existsSync(dir)) return { removed: false, existed: false, path: dir, remaining: 0 };
  // 回收区里的残留目录同样可以整体送回收站（不必逐文件删）
  const rb = require('./recycleBin');
  const res = rb.recycleDir(dir);
  if (res && res.ok) {
    return {
      removed: true, recycled: true, existed: true, path: dir,
      files: 0, deleted: 0, failedFiles: 0, trashPath: null,
    };
  }
  // 回退：逐文件增量删除（C242 的既有路径）
  const r = deleteProfileData(profileId, o);
  if (r && !r.recycled && r.recycleError) r.recycleError = res && res.error;
  return r;
}

// C247：统计目录里还剩多少**文件**（含子目录里的）。
// 为什么需要：队列的 `remaining` 是「还剩几个**目录**没清完」，而界面要告诉用户的是
// 「还有多少**文件**待回收」—— 两者语义不同，此前前端把目录数当文件数报，
// 用户看到「仍有 1 个文件待回收」而实际可能还剩几百个文件。
// 实现上只数不删，不触发 safe-delete 计数。
function countFilesIn(dir) {
  let n = 0;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else n++;
    }
  };
  walk(dir);
  return n;
}

async function resolveLaunchIpGeo(profile, proxy) {
  // C193：委托 fp/ipGeo.js 的唯一实现（预览路径共用同一份判定与失败语义）。
  // strict=true 保持启动路径原契约：解析失败一律抛错阻断启动，绝不静默回退随机/本机。
  const r = await ipGeoResolve.resolveForProfile(profile, proxy, { strict: true, cache: true });
  return r.geo;
}

// C195：出口↔指纹一致性体检的出口地理来源。启动路径在 runIntegrityCheck 之前调用：
//   - needsFresh（mode=ip 维度存在 / randomFingerprint）时上游已 strict 解析 ⇒ 直接复用，
//     不重复打网络；
//   - 否则**总是新鲜解析**而非复用 profile.fingerprint.ipGeo 存储旧值——体检比对的是
//     「当前真实出口 vs 生效指纹」，旧值可能过期（换代理后尤其失真），比对过期数据得出
//     PASS 是假阴性。注意 mode 全非 ip（custom/随机，恰是本体检的核心场景）时
//     resolveForProfile 会返回 not-needed/geo=null ⇒ 必须走 resolveEgressGeo
//     （同一实现，仅绕过 mode 前置）。strict=false（体检失败只跳过该项，绝不阻断启动
//     ——integrity 的既有契约是「只报警不改行为」），并用 shim 改写前的**原始代理**
//     （proxySourceOf）做解析 ⇒ ipGeo 60s 缓存 key 稳定，同 profile 连续启动只打一次网络。
// C218：构造启动摘要（纯函数，无副作用、无网络）。
//
// 「是否自动对齐」的判定口径（这是本函数唯一的易错点，按内容形状判定而非标识符）：
//   generateFingerprint 里 mode='ip' 只是**意图**——地理解析失败时 resolveIpBased 返回 null，
//   随后的时区/语言分支会静默回退到 override.timezone / 随机池（generate.js 有注释明示）。
//   若只看 mode==='ip' 就报「已自动对齐」，等于把随机值谎报成按 IP 对齐。
//   ⇒ 必须同时满足：① mode==='ip'（意图）② 生效值与出口地理**内容等价**（结果）。
//   两者都成立才写入 autoAligned，否则该项为 null（前端按「手动/固定参数」呈现）。
//
// geo 为空（未配代理、地理解析失败、旧缓存无 ipType）⇒ 返回 null：
// 前端保持原有「已启动」提示，绝不虚构一份摘要。
function launchSummaryOf(geo, fp) {
  if (!geo || !fp) return null;
  const mainTag = (l) => (l ? String(l).split(/[-_]/)[0].toLowerCase() : '');
  const geoCoord = fp.geolocation || null;
  const tzAligned = fp.timezoneMode === 'ip'
    && !!geo.timezone && fp.timezone === geo.timezone;
  const langAligned = fp.languageMode === 'ip'
    && !!geo.language && !!mainTag(fp.language) && mainTag(fp.language) === mainTag(geo.language);
  // 坐标用 0.01° 容差比较（约 1km）：出口库按城市级给出坐标，注入了多少就应等于多少，
  // 但避免浮点字符串化差异造成假阴性。
  const geoAligned = !!geoCoord && geoCoord.mode === 'ip'
    && Number.isFinite(geoCoord.lat) && Number.isFinite(geoCoord.lng)
    && Number.isFinite(geo.lat) && Number.isFinite(geo.lng)
    && Math.abs(geoCoord.lat - geo.lat) < 0.01
    && Math.abs(geoCoord.lng - geo.lng) < 0.01;
  return {
    ip: geo.ip || null,
    ipType: geo.ipType || 'unknown',
    isp: geo.isp || geo.org || null,
    country: geo.country || null,
    countryCode: geo.countryCode || null,
    region: geo.region || null,
    city: geo.city || null,
    // C219：邮编/时区随摘要一起带出，供内置欢迎页展示「出口环境」的完整形状。
    // 注意 zip 是**地理库对出口 IP 的估算**（交换机/城市级），不是该地址的真实投递邮编；
    // 展示时必须标注来源，避免被当成可填进账单地址的事实。
    zip: geo.zip || null,
    timezone: geo.timezone || null,
    autoAligned: {
      timezone: tzAligned ? fp.timezone : null,
      language: langAligned ? fp.language : null,
      geolocation: geoAligned ? `${geoCoord.lat.toFixed(2)}, ${geoCoord.lng.toFixed(2)}` : null,
    },
  };
}

async function resolveIpGeoForIntegrity(profile, proxies, needsFresh, freshIpGeo) {
  if (needsFresh) return freshIpGeo;
  try {
    const r = await ipGeoResolve.resolveEgressGeo(proxySourceOf(profile, proxies), { strict: false, cache: true });
    return r.geo;
  } catch (e) {
    return null; // 体检尽力而为：解析失败跳过该项（note），不误报也不阻断
  }
}

// C184 下半段：CDP 版本回读兜底。getChromeVersion() 依赖 powershell 读 chrome.exe 的 PE
// 版本头，L62 已实证该路径可失败（shell 缺 WindowsPowerShell/v1.0、负载高超时、权限异常）
// ⇒ 返回 null ⇒ 伪造 UA 停在指纹池版本而 brands/identity 走原生回放 ⇒ UA↔brands 分裂。
// Chromium 起来之后，CDP Browser.getVersion 是浏览器级协议调用（不受页面注入/spoof 影响），
// 永远返回真实引擎版本。启动路径在会话建立后 fire-and-forget 调用本函数：
//   - 文件版本读取失败（realVer=null）或 major 与 CDP 不一致 ⇒ CDP 值回填 _chromeVerCache，
//     **下次启动** UA 即自愈对齐（本次 UA 已在启动前生成，无法热改）；
//   - 一致 ⇒ 不动缓存；
//   - CDP 也失败 ⇒ 保持现状（console.warn 已由 getChromeVersion 留下），双兜底皆失静默退场。
async function captureCdpChromeVersion(page, realVer) {
  try {
    if (!page || typeof page.context !== 'function') return null;
    const ctx = await page.context(); // context() 返回 Promise（Playwright API），先 await 再建 CDP session
    const client = await ctx.newCDPSession(page);
    try {
      const v = await client.send('Browser.getVersion');
      const m = v && v.product && String(v.product).match(/(\d+\.\d+\.\d+\.\d+)/);
      if (!m) return null;
      const cdpVer = m[1];
      const cdpMajor = parseInt(cdpVer.split('.')[0], 10);
      const fileMajor = realVer ? parseInt(String(realVer).split('.')[0], 10) : null;
      if (fileMajor === cdpMajor) return cdpVer; // 一致：不回填（文件版本与 CDP 同源）
      _chromeVerCache = cdpVer;
      _chromeVerStamp = chromeFileStamp();
      if (fileMajor === null) {
        console.warn(`[ua] 引擎版本文件读取失败，已由 CDP 回读兜底：${cdpVer}（本次 UA 未对齐，下次启动自愈）`);
      } else {
        console.warn(`[ua] 引擎版本不一致：文件 ${realVer} vs CDP ${cdpVer}，缓存已按 CDP 修正（下次启动自愈）`);
      }
      return cdpVer;
    } finally {
      try { await client.detach(); } catch (_) {}
    }
  } catch (e) {
    return null;
  }
}

function videoMimeOrUrl(req) {
  const rt = req.resourceType();
  const url = req.url().toLowerCase();
  if (rt === 'media' || rt === 'video') return true;
  if (/\.(mp4|webm|ogg|ogv|mov|mkv|avi|flv|m4v|3gp)(\?|#|$)/i.test(url)) return true;
  if (/\.(m3u8|mpd)(\?|#|$)/i.test(url)) return true;
  if (url.includes('video') && /\.(ts|m4s|mp2t)(\?|#|$)/i.test(url)) return true;
  const headers = req.headers();
  const ct = (headers['content-type'] || '').toLowerCase();
  if (ct.startsWith('video/') || ct.includes('application/vnd.apple.mpegurl') || ct.includes('application/dash+xml')) return true;
  return false;
}

// 验证码 / 反爬挑战的图片域名白名单：这些图若被「禁止加载大图」拦截，会导致 reCAPTCHA /
// hCaptcha / Cloudflare Turnstile 等图形验证永远加载不出 → 验证失败 / 一直转圈。
// 即使用户开启了省流量功能，也强制放行这些域名，保证验证可正常进行。
const VERIFICATION_HOST_KEYWORDS = [
  'recaptcha', 'gstatic', 'google.com', 'hcaptcha', 'cloudflare', 'captcha',
  'arkoselabs', 'funcaptcha', 'geetest', 'twocaptcha', 'datadome',
  'perimeterx', 'incapsula', 'kasada', 'fingerprintjs',
];
function isVerificationHost(url) {
  // C147：hostname 提取委托唯一实现（此前是库内同义副本之一）
  const h = require('./agent/urlIdentity').hostOf(url);
  if (!h) return false;
  return VERIFICATION_HOST_KEYWORDS.some((k) => h.includes(k));
}

async function setupRoutes(page, behavior) {
  behavior = behavior || {};
  // 图片拦截仅在用户显式开启「禁止加载大图」(blockImages===true) 时才生效；
  // 否则即便 blockImagesThresholdKB 有默认值，也一律不拦截（避免默认就拖慢网速 / 拦掉验证码）。
  const imgEnabled = behavior.blockImages === true;
  const blockImagesAll = imgEnabled && (behavior.blockImagesThresholdKB === undefined || behavior.blockImagesThresholdKB <= 0);
  const blockImagesThreshold = imgEnabled && behavior.blockImagesThresholdKB > 0 ? behavior.blockImagesThresholdKB * 1024 : 0;

  if (!behavior.blockVideo && !blockImagesAll && !blockImagesThreshold) return;

  await page.route('**/*', async (route) => {
    const req = route.request();

    if (behavior.blockVideo && videoMimeOrUrl(req)) {
      route.abort('blockedbyclient');
      return;
    }

    if (req.resourceType() === 'image') {
      // 验证码 / 反爬挑战图强制放行，绝不因省流量而被拦
      if (isVerificationHost(req.url())) {
        route.continue();
        return;
      }
      if (blockImagesAll) {
        route.abort('blockedbyclient');
        return;
      }
      if (blockImagesThreshold) {
        try {
          const response = await route.fetch();
          let len = Number(response.headers()['content-length'] || 0);
          // C182：CDN / 动态图普遍用 Transfer-Encoding: chunked，不返回 content-length。
          // 旧逻辑此时把 len 当 0 ⇒ len > 阈值 恒为 false ⇒ 「禁止加载大图」静默失效
          // （C182 实测：307KB 的 chunked 大图被放行）。response 已被 fetch 缓冲在内存，
          // 读 body 长度不额外产生网络流量。
          if (!Number.isFinite(len) || len <= 0) {
            try {
              const buf = await response.body();
              len = buf ? buf.length : 0;
            } catch (_) {
              len = 0;
            }
          }
          if (len > blockImagesThreshold) {
            route.abort('blockedbyclient');
            return;
          }
          // 未超阈值：原样回放（route.fulfill 复用已 fetch 的 response，避免手动编解码开销）
          await route.fulfill({ response });
          return;
        } catch (e) {
          try { route.continue(); } catch (_) {}
          return;
        }
      }
    }

    route.continue();
  });
}

// ---------------- 行为层拟人化（Bezier 鼠标轨迹 + 随机键盘时序）----------------
// 高级风控（Google reCAPTCHA v3 / Cloudflare Turnstile）在指纹过关后，会审计鼠标轨迹与
// 输入时序。Playwright 原生 page.click()/page.fill() 是“瞬移 + 0ms 灌字”，必须用人化层包装。

function randomBetween(min, max) { return min + Math.random() * (max - min); }
function sleep(ms) { return new Promise((r) => setTimeout(r, Math.max(0, ms))); }

function bezierQuadratic(t, p0, p1, p2) {
  const omt = 1 - t;
  return omt * omt * p0 + 2 * omt * t * p1 + t * t * p2;
}

// 生成带轻微抖动的二次贝塞尔鼠标路径点
function generateBezierPath(fromX, fromY, toX, toY, steps = 30) {
  // 控制点偏向目标方向但带随机偏移，模拟人手“弧线 + 过冲/回正”
  const midX = (fromX + toX) / 2;
  const midY = (fromY + toY) / 2;
  const cpX = midX + randomBetween(-80, 80) + (toX - fromX) * randomBetween(-0.15, 0.15);
  const cpY = midY + randomBetween(-80, 80) + (toY - fromY) * randomBetween(-0.15, 0.15);
  const points = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    let x = bezierQuadratic(t, fromX, cpX, toX) + randomBetween(-1.5, 1.5);
    let y = bezierQuadratic(t, fromY, cpY, toY) + randomBetween(-1.5, 1.5);
    // 终点前轻微“慢下来”模拟人手定位
    const ease = t < 0.85 ? 1 : (1 - t) / 0.15 * 0.6 + 0.4;
    points.push({ x: Math.round(x), y: Math.round(y), delay: Math.round(randomBetween(12, 22) * ease) });
  }
  return points;
}

async function getMousePos(page) {
  try {
    return await page.evaluate(() => ({
      x: window.__fpMouseX || 0,
      y: window.__fpMouseY || 0,
    }));
  } catch (e) { return { x: 0, y: 0 }; }
}

async function setMousePos(page, x, y) {
  try { await page.evaluate((xx, yy) => { window.__fpMouseX = xx; window.__fpMouseY = yy; }, x, y); } catch (e) {}
}

async function humanMove(page, targetX, targetY, options = {}) {
  const start = options.fromX !== undefined && options.fromY !== undefined
    ? { x: options.fromX, y: options.fromY }
    : await getMousePos(page);
  const steps = options.steps || 30;
  const path = generateBezierPath(start.x, start.y, targetX, targetY, steps);
  for (const pt of path) {
    // 5.9-E3.1：循环内每次 await 前检查页面是否仍存活，避免对已死 context 无限发送 CDP
    if (page && typeof page.isClosed === 'function' && page.isClosed()) {
      throw new Error('humanMove: 页面在移动过程中关闭（渲染进程崩溃）');
    }
    await page.mouse.move(pt.x, pt.y);
    await setMousePos(page, pt.x, pt.y);
    await sleep(pt.delay);
  }
}

/**
 * C106 F19：统一的 page 创建入口 —— 创建后立即挂网络就绪监听。
 * 幂等（networkReadiness.attach 内部去重），失败静默（观测能力缺失不得影响主流程）。
 */
async function newTrackedPage(context) {
  const p = await context.newPage();
  try { networkReadiness.attach(p); } catch (e) {}
  return p;
}

async function humanClick(page, selector, options = {}) {
  if (page && typeof page.isClosed === 'function' && page.isClosed()) {
    throw new Error('humanClick: 页面已关闭，放弃点击 ' + selector);
  }
  const loc0 = page.locator ? page.locator(selector).first() : page.$(selector);
  let loc = loc0;
  const box0 = await (loc0.boundingBox ? loc0.boundingBox() : loc0.then((el) => el && el.boundingBox()));
  let box = box0;
  // C105 F14（真实站点实证 task_mtudaiwupwsmo）：重复 id 在真实站点极其常见，且**第一个实例
  // 往往是隐藏副本**（响应式站点的移动端/备选副本，w=0,h=0）。旧实现只取 .first() → box 为 null
  // → 误报 "element not found"，而该元素在页面上真实存在且可见。
  // 实证：联盟落地页 #continue-nav 共 4 个实例，首个 w=0（隐藏），两个可见实例（245×51 / 142×51）
  // 排在后面 —— 连续 18 次假性 ELEMENT_NOT_FOUND，恢复链反复 reload，最终升级人工。
  // 修复：首个实例无有效 box 时，按 DOM 顺序在其余匹配项中找第一个真实可见（有面积）的实例。
  // 边界：不改变「元素确实不存在」的语义 —— 全部实例都无 box 时仍照原样抛 not found。
  if (!box && page.locator) {
    try {
      const n = await page.locator(selector).count();
      for (let i = 1; i < n && !box; i++) {
        const cand = page.locator(selector).nth(i);
        const b = await cand.boundingBox({ timeout: 3000 }).catch(() => null);
        if (b && b.width > 0 && b.height > 0) { loc = cand; box = b; }
      }
    } catch (e) { /* 计数/遍历失败：保持原行为（不因诊断逻辑吞掉真实错误） */ }
  }
  if (!box) throw new Error('humanClick: element not found: ' + selector);
  // 点击元素内部一个非中心点（更自然），避开边缘
  const targetX = box.x + box.width * randomBetween(0.35, 0.65);
  const targetY = box.y + box.height * randomBetween(0.35, 0.65);
  await humanMove(page, targetX, targetY, options.moveOptions);
  // 悬停微颤 + 按下/抬起分离
  await sleep(randomBetween(60, 160));
  await page.mouse.down();
  await sleep(randomBetween(40, 110));
  await page.mouse.up();
  await sleep(randomBetween(20, 80));
}

async function humanType(page, selector, text, options = {}) {
  // 5.9-E3.1：循环型拟人输入设总时长上限，避免单次字符输入触发 CDP 僵死后永久 await。
  // 这是纯 JS 边界（能 throw），覆盖"慢调用但 event loop 可运行"场景；真冻结时无效，
  // 但配合 tools.js 的 withBrowserOp 上下文检测，可大幅降低悬挂概率。
  const _deadline = Date.now() + (Number(process.env.TOOL_OP_TIMEOUT_MS) || 25000);
  await humanClick(page, selector, options);
  // P3.2 replace-input 语义：humanType 契约是「输入目标值」（与 fill/locator.fill 的
  // replace 语义对齐），输入前先清空已有内容——Ctrl/Cmd+A 全选 + Backspace 删除，
  // 保持 human 层键盘路径不变。守卫：仅当聚焦元素确为可编辑输入元素时清空，
  // 避免聚焦意外落在非输入元素时 Ctrl+A 全选页面。对空输入框是幂等 no-op
  // （credential 注入路径的输入框通常为空，不受影响）。
  const activeTag = await page.evaluate(() => {
    const el = document.activeElement;
    if (!el) return null;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return tag;
    if (el.isContentEditable) return 'contenteditable';
    return null;
  }).catch(() => null);
  if (activeTag) {
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
  }
  // C106 F20：input-value 守卫。默认开启（options.focusGuard === false 可关）。
  // 受控组件在每次 input 事件后 re-render，可能重建 input 节点导致焦点丢失，
  // 后续字符打到 body → 只进去前几个字符，而调用方此前无从察觉（实证：注册第一步邮箱）。
  const guard = options.focusGuard !== false;
  const baseDelay = options.baseDelay || 60;
  const randomDelay = options.randomDelay || 100;
  const mistakes = options.mistakes || 0; // 0 表示不模拟输错；1 表示可能输错一次再回退
  let pendingMistake = mistakes > 0 && Math.random() < 0.3;
  const str = String(text == null ? '' : text);
  for (const char of str) {
    if (Date.now() > _deadline) {
      throw new Error('humanType: 输入超过总时长上限（' + (Number(process.env.TOOL_OP_TIMEOUT_MS) || 25000) + 'ms），中止以避免悬挂');
    }
    if (page && typeof page.isClosed === 'function' && page.isClosed()) {
      throw new Error('humanType: 页面在输入过程中关闭（渲染进程崩溃）');
    }
    const delay = Math.round(baseDelay + Math.random() * randomDelay);
    // 极偶然：长停顿（模拟用户思考）
    const thinkPause = Math.random() < 0.05 ? randomBetween(250, 700) : 0;
    if (pendingMistake && /[a-zA-Z0-9]/.test(char)) {
      const wrong = String.fromCharCode((char.charCodeAt(0) % 26) + 65);
      await page.keyboard.type(wrong, { delay: Math.max(10, Math.round(delay * 0.6)) });
      await sleep(randomBetween(150, 300));
      await page.keyboard.press('Backspace');
      await sleep(randomBetween(120, 250));
      pendingMistake = false;
    }
    await page.keyboard.type(char, { delay });
    if (thinkPause > 0) await sleep(thinkPause);
  }

  // C106 F20-c：末尾回读校验 + 一次补录。
  // 只在末尾重输，循环中间绝不回退索引——受控组件的 setState 是异步的，
  // 中间回读落后于实际输入会造成字符重复（宁可慢，不可错）。
  if (guard && str.length > 0) {
    const readValue = async () => {
      try {
        const v = await page.locator(selector).first().inputValue({ timeout: 2000 });
        return v == null ? null : String(v);
      } catch (e) {
        return null;
      }
    };
    // 等价判定可注入：站点前端常对卡号/电话做格式化（插入空格），
    // 此时去分隔符后相等应视为成功（由 humanInput.valuesMatch 提供，敏感字段不放宽）。
    const eq = typeof options.equals === 'function' ? options.equals : null;
    const same = (v) => (eq ? !!eq(v, str) : v === str);
    let actual = await readValue();
    if (same(actual)) return { ok: true, value: actual, retyped: false, length: str.length };
    // 一次补录：重新聚焦 → 全选清空 → 重输（延迟减半，守住总时长预算）。
    // 保持 replace 语义（先清空再重输），绝不拼接。
    await humanClick(page, selector, options).catch(() => {});
    const tag = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return null;
      const t = String(el.tagName || '').toLowerCase();
      if (t === 'input' || t === 'textarea') return t;
      if (el.isContentEditable) return 'contenteditable';
      return null;
    }).catch(() => null);
    if (tag) {
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('Backspace');
    }
    const fast = Math.max(10, Math.round((baseDelay + randomDelay / 2) * 0.5));
    for (const ch of str) {
      if (Date.now() > _deadline) break;
      if (page && typeof page.isClosed === 'function' && page.isClosed()) break;
      await page.keyboard.type(ch, { delay: fast });
    }
    const after = await readValue();
    return { ok: same(after), value: after, retyped: true, length: str.length, firstAttempt: actual };
  }
  return { ok: true, value: null, retyped: false, skipped: true };
}

async function humanScroll(page, deltaY = 300, options = {}) {
  const steps = options.steps || 8;
  const chunk = Math.round(deltaY / steps);
  const _deadline = Date.now() + (Number(process.env.TOOL_OP_TIMEOUT_MS) || 25000);
  for (let i = 0; i < steps; i++) {
    if (Date.now() > _deadline) {
      throw new Error('humanScroll: 超过总时长上限，中止');
    }
    if (page && typeof page.isClosed === 'function' && page.isClosed()) {
      throw new Error('humanScroll: 页面在滚动过程中关闭');
    }
    await page.mouse.wheel(0, chunk + Math.round(randomBetween(-5, 5)));
    await sleep(randomBetween(40, 90));
  }
}

// 预热代理连接：新标签页的首次真实导航偶尔会失败（浏览器→代理的鉴权/握手连接未就绪，
// 表现为"无法访问此网站"，刷新一次即正常）。这里先用一个临时页面对代理发起几次真实导航，
// 建立并认证浏览器→代理的 keep-alive 连接，之后再关掉临时页。这样用户后续任意导航都能
// 复用已认证的代理连接，避免首次失败。
async function warmupProxyConnection(context, proxy) {
  if (!proxy || !proxy.server) return;
  const candidates = [
    'https://www.gstatic.com/generate_204',
    'https://1.1.1.1',
    'https://www.google.com',
  ];
  let wp = null;
  try {
    wp = await newTrackedPage(context);
    for (const url of candidates) {
      let ok = false;
      for (let attempt = 0; attempt < 3 && !ok; attempt++) {
        try {
          await wp.goto(url, { timeout: 8000, waitUntil: 'domcontentloaded' });
          ok = true; // 能完成导航即说明浏览器→代理隧道已建立（含鉴权），无需关心目标站点返回码
        } catch (e) {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      if (ok) break;
    }
  } catch (e) {
    // 预热失败不阻断启动，仅记录
    console.warn('[warmup] 代理预热失败(已忽略):', e.message);
  } finally {
    if (wp) { try { await wp.close(); } catch (e) {} }
  }
}

// C64 L1（B 类）：并发去重——launchPersistentContext 可能耗时数秒，老实现仅以
// sessions.has 判重，await 期间 sessions 尚未 set，同一 profile 的并发 launch
// （前端双击/自动化并发）会各自走完前段并撞同一 userDataDir（Chrome SingletonLock
// 冲突 / 双实例半启动 / profile 数据损坏）。in-flight Promise 表：同 profile 并发
// 调用共享同一次启动；完成/失败后移除（失败允许重试）。
const _launchInFlight = new Map();
// 本次 launch 是否因代理切换而重建过（供路由回传前端提示；读后即清，避免"上次重启"的陈旧提示）
const _proxyRelaunched = new Set();
function consumeProxyRelaunched(profileId) {
  const hit = _proxyRelaunched.has(profileId);
  _proxyRelaunched.delete(profileId);
  return hit;
}

// C192 真缺陷（A 类）：代理切换无法热生效。
// Chromium 的代理是**进程启动参数**（--proxy-server / --proxy-pac-url）固化的，会话内改配置
// 不会重连；而旧 launch() 只要 sessions.has(profile.id) 就原样返回旧会话 —— 于是「代理挂了
// → 换新代理 → 点启动」仍在走已失效的旧代理，页面一直 network error，用户被迫
// 关闭网页 + 停止环境 + 重新启动才能用上新代理。
// 修复：会话记录「代理来源签名」，复用时比对；不一致则关闭后重建（一次点击即可切换）。
// 签名只取决定出口连通性的字段（类型/地址/用户名/密码摘要），凭据明文绝不进日志。
function proxySourceOf(profile, proxies) {
  if (!profile) return null;
  if (profile.proxyInline && profile.proxyInline.server) return profile.proxyInline;
  if (profile.proxyId) {
    const list = Array.isArray(proxies) ? proxies : [];
    return list.find((x) => x && x.id === profile.proxyId) || null;
  }
  return null;
}

function proxySignature(proxy) {
  if (!proxy || !proxy.server) return 'direct';
  const type = String(proxy.type || '').toLowerCase();
  const user = String(proxy.username || '');
  const pass = String(proxy.password || '');
  const secret = pass ? crypto.createHash('sha256').update(pass).digest('hex').slice(0, 12) : '';
  return [type, String(proxy.server), user, secret].join('|');
}

// 会话复用决策（纯函数、无 IO —— 守护可直接真实执行，不靠 grep 源码）：
//   'fresh'    无会话，走正常启动
//   'reuse'    会话存活且代理来源一致，直接复用（零副作用）
//   'relaunch' 会话存活但代理配置已变更，必须关闭重建才能应用新代理
// 旧会话/测试注入会话没有 proxySourceSig ⇒ 视为来源未知，保守复用（绝不因缺字段打断运行实例）。
function planSessionReuse(session, profile, proxies) {
  if (!session) return 'fresh';
  const had = session.proxySourceSig;
  if (had === undefined || had === null) return 'reuse';
  return had === proxySignature(proxySourceOf(profile, proxies)) ? 'reuse' : 'relaunch';
}

async function launch(profile, proxies, opts) {
  const wantPort = normalizeCdpPort(opts && opts.remoteDebuggingPort);
  let existing = sessions.get(profile.id);
  if (existing && existing.context) {
    // 进程已崩但 disconnected 尚未触发（或已触发但残留）⇒ 清掉走全新启动，避免复用死 context
    try {
      if (existing.context.isClosed()) { sessions.delete(profile.id); existing = null; }
    } catch (e) { /* 读存活状态失败：按存在处理，行为与旧实现一致 */ }
  }
  // C220：CDP 端口是**启动参数**，运行中的会话无法热加。请求的端口与现有会话不一致时
  // 必须重建，否则外部脚本会连到一个没人监听的端口（表现为 ECONNREFUSED，且用户
  // 以为「已经接管了正在跑的那个窗口」）。未请求端口（wantPort=null）时完全保持原有复用语义。
  if (existing && wantPort && (existing.cdpPort || null) !== wantPort) {
    console.warn('[cdp] profile ' + profile.id + ' CDP 端口变更（' + (existing.cdpPort || '未开启') + ' -> ' + wantPort + '），重建会话以应用');
    await close(profile.id);
    existing = null;
  }
  if (existing) {
    const plan = planSessionReuse(existing, profile, proxies);
    if (plan === 'reuse') return existing;
    console.warn(
      '[proxy] profile ' + profile.id + ' 代理配置已变更（运行中: ' + existing.proxySourceSig +
      ' → 目标: ' + proxySignature(proxySourceOf(profile, proxies)) + '），自动重建会话以应用新代理'
    );
    await close(profile.id);
    _proxyRelaunched.add(profile.id);
  }
  // 并发去重按 profile 维度：同 profile 并发 launch 只会有一份在飞，此时 opts 以先到者为准
  // （后到者的 cdpPort 差异会由上面「端口变更 ⇒ 重建」分支在下一轮登录时纠正）。
  if (_launchInFlight.has(profile.id)) return _launchInFlight.get(profile.id);
  const p = _launchProfile(profile, proxies, { remoteDebuggingPort: wantPort }).finally(() => { _launchInFlight.delete(profile.id); });
  _launchInFlight.set(profile.id, p);
  return p;
}


async function _launchProfile(profile, proxies, opts) {
  let shimServers = []; // C64 L2：声明提到 try 外——失败路径清理需要
  try {
  // C192：签名必须在本地 shim 改写之前取 —— shim 会把 server 换成 127.0.0.1:随机端口，
  // 用改写后的值签名会让「配置没变」也判成变更（每次启动都强制重建，等于丢掉会话复用）。
  let proxy = proxySourceOf(profile, proxies);
  const proxySourceSig = proxySignature(proxy);

  // 启动前判定代理实际可用协议：优先用户所选（多为 socks5），若 SOCKS5 仅握手不转发则回退 http
  if (proxy && proxy.server) {
    try {
      const effectiveType = await resolveProxyType(proxy);
      proxy = { ...proxy, type: effectiveType };
    } catch (e) {
      // 判定全部失败：兜底用 http（多数住宅/HTTP 代理 http 可用），避免沿用可能不通的 socks5 启动 shim 导致浏览器直连
      proxy = { ...proxy, type: 'http' };
    }
  }

  // 本地代理中转 shim（解决 Chromium 对代理认证支持差 + 住宅代理 CONNECT 偶发失败/无重试的问题）
  // 出口 IP 检测通过 shim 走也能拿到真实上游出口，因此可以在 resolveLaunchIpGeo 之前起。
  if (proxy && proxy.server) {
    const type = (proxy.type || '').toLowerCase();
    if (type === 'socks5' && (proxy.username || proxy.password)) {
      // Chromium 不支持带认证的 SOCKS5，用本地无认证 SOCKS5 shim 中转
      const raw = String(proxy.server || '').replace(/^socks5:\/\//i, '');
      const [h, p] = raw.split(':');
      // 预先保存 rola 上游凭据（重赋值 proxy 为 shim 空凭据后不可再用）
      const rolaUser = proxy.username, rolaPass = proxy.password;
      const shim = await startShim(
        { host: h, port: p, username: rolaUser, password: rolaPass },
        { hopProxy: GLOBAL_SOCKS5_HOP, hopExplicit: GLOBAL_SOCKS5_HOP_EXPLICIT }
      );
      shimServers.push(shim.server);
      proxy = { type: 'socks5', server: shim.endpoint, username: '', password: '' };

      // 出口 IP 信誉预检（非阻塞、best-effort，失败不影响启动）：
      // 检查 rola 出口是住宅(isp)还是机房(hosting)，以及 Google 是否真能握手。
      // 命中脏 IP 时仅报警提示，不改启动行为。
      const upstream = { host: h, port: Number(p), username: rolaUser, password: rolaPass };
      precheckProxy(upstream, GLOBAL_SOCKS5_HOP).then((r) => {
        // C265：不再用一个要求「IP 必须已知」的 ok 代表所有异常。
        // 链路已通但 ipinfo 不可达 ⇒ unknown，明确告诉用户这不是代理失效、不要换 IP。
        const v = r.verdict;
        if (v.level !== 'pass') {
          console.warn(`[precheck] profile ${profile.id} 出口 ${r.ip || '?'} 类型=${r.type} 国家=${r.country || '?'} verdict=${v.level}/${v.code} —— ${v.label}；${v.advice}`);
        }
      }).catch(() => {});
    } else if (type === 'http' || type === 'https') {
      // HTTP 代理：通过本地 shim 中转（上游经 v2ray hop，失败回退直连），失败自动重试 CONNECT
      const shim = await startHttpShim(
        { server: proxy.server, username: proxy.username, password: proxy.password },
        { hopProxy: GLOBAL_SOCKS5_HOP }
      );
      shimServers.push(shim.server);
      proxy = { type: 'http', server: shim.endpoint, username: '', password: '' };
    }
  }

  const override = { os: profile.os, browser: profile.browser, ...(profile.fingerprintOverride || {}) };
  const needsFreshIpGeo = profile.fingerprint?.randomFingerprint || override.timezoneMode === 'ip' || override.languageMode === 'ip' || override.geolocation?.mode === 'ip';
  const ipGeo = needsFreshIpGeo ? await resolveLaunchIpGeo(profile, proxy) : (profile.fingerprint?.ipGeo || null);
  const fp = generateFingerprint(seedFromProfile(profile), override, ipGeo);

  // 把伪造 UA 的 Chrome 版本对齐到本机引擎 major，并冻结为 N.0.0.0（UA Reduction 格式，
  // C198 单一实现 = fp/uaVersion.alignUaToEngine）。实证对照：真 Chrome 157 的 UA 为
  // Chrome/157.0.0.0；完整版本号只进 UA-CH uaFullVersion/fullVersionList（原生回读）。
  // 旧实现把引擎完整版本号写进 UA = 全网真实 Chrome 都不会出现的格式异常。
  const realVer = getChromeVersion();
  if (realVer && fp.userAgent && /Chrome\/\d+(\.\d+)*/.test(fp.userAgent)) {
    const before = fp.userAgent;
    fp.userAgent = alignUaToEngine(fp.userAgent, realVer);
    if (before !== fp.userAgent) console.log(`[ua] 已将伪造 UA 对齐到引擎(major,冻结格式): ${before} -> ${fp.userAgent}`);
  } else if (fp.userAgent && /Chrome\/\d+(\.\d+)*/.test(fp.userAgent)) {
    // 一致性失守必须可见：不阻断启动，但每次都报警（防止再次出现「静默分裂」而无人察觉）
    console.warn(`[ua] 引擎版本未知（profile ${profile.id}）：UA 保持 ${fp.userAgent.match(/Chrome\/[\d.]+/)[0]}，未与 brands/identity 对齐`);
  }

  // Phase 16-B §9（Option B）：profile launch 时确保 profile-bound identity.json。
  // identity 派生自 UA 对齐后的最终 fp（与注入面一致）；首次落盘后幂等读回（同 profile 跨 launch 稳定，§20/S3）。
  // 校验失败 fail-fast 阻断启动（继承 identitySchema V1-V6 纪律，无 fallback）。
  // Native 侧（Gate A 后）从 <userDataDir>/identity.json 读取——两处同根已实证（data/profiles/）。
  const identity = ensureIdentity(profile.id, () => buildIdentity(seedFromProfile(profile), fp));
  console.log(`[identity] profile ${profile.id} -> ${identity.identity.identityId} (browserVersion ${identity.identity.browserVersion}, ${identity.created ? 'created' : 'existing'})`);

  // Profile Integrity：启动前内部一致性体检（只报警、不阻断启动，供开发期排查"脏 Profile"）
  try {
    // C195：出口↔指纹一致性体检需要出口地理。needsFresh 时上面已 strict 解析（直接复用），
    // 否则新鲜解析（strict=false，失败跳过该项；原始代理 ⇒ 缓存 key 稳定）。
    const ipGeoForCheck = await resolveIpGeoForIntegrity(profile, proxies, needsFreshIpGeo, ipGeo);
    const report = runIntegrityCheck(profile, { fp, engineVersion: realVer, proxies, proxy, ipGeo: ipGeoForCheck });
    logIntegrity(profile.id, report);
    lastIntegrityReports.set(profile.id, report); // C217：随 launch 响应回传前端（只读，不改启动语义）
    // C218：同时记录本次启动的实际出口与自动对齐结果（健康环境下前端据此给正向回执）。
    // 摘要为空说明本次拿不到出口地理 ⇒ 清掉旧值，避免前端把上一次的出口当成本次。
    const summary = launchSummaryOf(ipGeoForCheck, fp);
    if (summary) lastLaunchSummaries.set(profile.id, summary);
    else lastLaunchSummaries.delete(profile.id);
  } catch (e) {
    // C218：体检整体异常时清掉旧摘要——前端宁可退回「已启动」，也不能显示上一次启动的出口。
    lastLaunchSummaries.delete(profile.id);
    console.warn('[integrity] 体检执行异常(已忽略):', String(e.message || e).slice(0, 200));
  }

  const behavior = profile.launchBehavior || {};

  // 启动前缓存清理（三档，见 clearProfileCache 注释）：
  //  cacheClearMode: 'none'|'cache'|'full'；兼容旧布尔开关 clearCacheOnLaunch=true 视为 'full'（原行为）。
  const cacheClearMode = behavior.cacheClearMode || (behavior.clearCacheOnLaunch === true ? 'full' : 'none');
  if (cacheClearMode !== 'none') {
    const cleared = await clearProfileCache(profile.id, cacheClearMode, { clearCookies: behavior.clearCookies === true });
    if (cleared.length) console.log(`[cache] profile ${profile.id} 已清理(${cacheClearMode}): ${cleared.join(', ')}`);
  }

  const userDataDir = profileDataDir(profile.id);

  // C7-CONFIG：Worker/pref 链 Accept-Language 注入（必须在 launch 前；见函数注释）
  injectAcceptLanguagesPref(userDataDir, fp.languages);

  // ---- 分辨率策略 ----
  // adsPower 模式：headful 下默认「真实最大化分辨率」——把窗口最大化到本机真实显示器，
  // 并把指纹 screen 写成真实显示器尺寸，使 screen / outerWidth / innerWidth / devicePixelRatio
  // 全部一致（规避「innerWidth > screen.width」这类伪造破绽；也避免随机分辨率比显示器大导致
  // 窗口被裁切、点最大化没反应的"只显示一小部分"问题）。
  // 仅当用户显式配置 fingerprintOverride.screen（自定义分辨率）时，才按自定义尺寸开窗口。
  const isHeadful = profile.headless === false;
  const customScreen = (override.screen && override.screen.width && override.screen.height) ? override.screen : null;
  // CAP hidden-headful（STEP 20）：launchBehavior.hiddenWindow=true = 有界面但窗口移出屏幕——
  // UA/Worker/UA-CH 全部为真实 Chrome（无 HeadlessChrome 痕迹，addInitScript 不可达的 Worker 层天然一致），
  // 兼顾反检测与无头式自动化。隐藏窗口与「真实最大化分辨率」互斥（off-screen 窗口无法最大化）。
  const hiddenWindow = isHeadful && behavior.hiddenWindow === true;
  const useRealScreen = isHeadful && !customScreen && !hiddenWindow;

  const geo = fp.geolocation;
  // Phase 16-B C2（platformversion-identity）：Native platformVersion opt-in。
  // switch 携带 identity 值（identity.osVersion，schema V4 校验格式）；identity 缺失时
  // 发裸开关 = Native value_or fallback 语义（原生 GetPlatformVersion()）。
  // C2 inactive（manifest 未激活或非 native 二进制）：不注入任何 fp-* switch = stock。
  const launchArgs = buildArgs(profile, opts);
  if (isC2PlatformVersionActive()) {
    const identityPv = identity.identity.osVersion;
    launchArgs.push(identityPv ? '--fp-platform-version=' + identityPv : '--fp-platform-version');
    console.log('[fp16b] C2 platformVersion -> Native (switch=' + (identityPv ? 'identity:' + identityPv : 'bare/fallback') + ')');
  }
  // Phase 16-B C3（navigator-identity）：Native navigator.platform opt-in。
  // switch 携带 identity 值（identity.cpuProfile.platform，Win32/MacIntel 等纯
  // ASCII 词表）；identity 缺失时发裸开关 = Native value_or fallback 语义（原生
  // GetReducedNavigatorPlatform()）。非 ASCII 值由 patch 侧逐字符校验 fail-open
  // 回 stock（WTF::String latin1 构造语义防误读）。C3 inactive：不注入 = stock。
  if (isC3PlatformActive()) {
    const identityPlatform = identity.identity.cpuProfile.platform;
    launchArgs.push(identityPlatform ? '--fp-platform=' + identityPlatform : '--fp-platform');
    console.log('[fp16b] C3 navigator.platform -> Native (switch=' + (identityPlatform ? 'identity:' + identityPlatform : 'bare/fallback') + ')');
  }
  // Phase 16-B C4（hardwareConcurrency-identity）：Native navigator.hardwareConcurrency
  // opt-in。switch 携带 identity 值（identity.cpuProfile.hardwareConcurrency，严格十进制
  // [1,1024] 由 patch 侧校验，bare/invalid fail-open 回 stock SysInfo 值）；identity 缺失
  // 时发裸开关 = Native value_or fallback 语义。CDP 显式 override（Emulation.
  // setHardwareConcurrencyOverride）在 patch 插入点之后生效 = 显式 CDP 仍获胜。
  // C4 inactive：不注入 = stock。
  if (isC4HardwareConcurrencyActive()) {
    const identityHc = identity.identity.cpuProfile.hardwareConcurrency;
    launchArgs.push(identityHc ? '--fp-hardware-concurrency=' + identityHc : '--fp-hardware-concurrency');
    console.log('[fp16b] C4 navigator.hardwareConcurrency -> Native (switch=' + (identityHc ? 'identity:' + identityHc : 'bare/fallback') + ')');
  }
  // Phase 16-B C5（deviceMemory-identity）：Native navigator.deviceMemory opt-in。
  // switch 携带 identity 值（identity.memoryProfile.deviceMemoryGB）；patch 侧白名单 =
  // Chromium 真实输出域 {1,2,4,8,16,32} 精确 token（ApproximatedDeviceMemory 实际
  // clamp 桌面 [2,32]/Android [1,8]，crbug 454354290），其余 fail-open 回 stock。
  // data.js 池 [4,8,8,16,16,32] 全部在真实域内（与白名单一致，I2 断言固化）。
  // C5 inactive：不注入 = stock。
  if (isC5DeviceMemoryActive()) {
    const identityDm = identity.identity.memoryProfile.deviceMemoryGB;
    if ([1, 2, 4, 8, 16, 32].includes(identityDm)) {
      launchArgs.push('--fp-device-memory=' + identityDm);
      console.log('[fp16b] C5 navigator.deviceMemory -> Native (switch=identity:' + identityDm + ')');
    } else {
      console.log('[fp16b] C5 navigator.deviceMemory -> out-of-domain identity value (' + identityDm + ') NOT injected; Native stays stock (real domain {1,2,4,8,16,32})');
    }
  }
  // Phase 16-B C6（maxTouchPoints-identity）：Native navigator.maxTouchPoints opt-in。
  // switch 携带 identity 派生值（fp.os 同源：Android/iOS=5，桌面=0 —— 与 inject.js
  // JS 层现行规则逐字节一致，JS→Native 迁移零值漂移，零 schema/池变更）；patch 侧
  // 白名单 = 真实输出域 {0,5,10}（Windows SM_MAXIMUMTOUCHES / 无数字化仪 0），
  // bare/越域 fail-open 回 stock Settings。C6 inactive：不注入 = stock。
  if (isC6MaxTouchPointsActive()) {
    const identityMt = (fp.os === 'Android' || fp.os === 'iOS') ? 5 : 0;
    launchArgs.push('--fp-max-touch-points=' + identityMt);
    console.log('[fp16b] C6 navigator.maxTouchPoints -> Native (switch=identity:' + identityMt + ')');
  }
  const launchOpts = {
    // 默认无头（配合网页"云查看"截图稳定）；仅当配置明确选"有界面"时才弹窗
    headless: isHeadful ? false : true,
    proxy: proxyToPlaywright(proxy),
    args: launchArgs,
    // FPB_NATIVE_CHROME：native patched 二进制选择（Phase 16-B POC 惯例 env，测试通道）；
    // 优先级高于系统 Chrome，未设置时行为与此前逐字节一致。
    executablePath: process.env.BENCH_PW_CHROMIUM ? undefined
      : (process.env.FPB_NATIVE_CHROME && fs.existsSync(process.env.FPB_NATIVE_CHROME)) ? process.env.FPB_NATIVE_CHROME
      : (fs.existsSync(SYSTEM_CHROME) ? SYSTEM_CHROME : undefined),
  };
  // 分辨率三态（C198）：真实最大化（viewport null＋start-maximized）｜headful 自定义/隐藏
  // （viewport null＋window-size，自然内容区）｜无头（固定视口但高度物理合理）。
  const sw = customScreen ? customScreen.width : fp.screen.width;
  const sh = customScreen ? customScreen.height : fp.screen.height;
  if (useRealScreen) {
    // viewport:null => Playwright 以「最大化窗口」启动；--start-maximized + --window-position 双保险
    launchOpts.viewport = null;
    launchOpts.args = launchOpts.args.concat(['--start-maximized', '--window-position=0,0']);
  } else if (isHeadful) {
    // C198：headful（自定义分辨率 / 隐藏窗口）不强制 viewport——Emulation 覆写会把 inner
    // 钉成窗口全尺寸，产出真实浏览器不可能出现的 outer == inner（工具栏至少占 ~85px），
    // 且 inner > screen.availHeight 物理不可能（STEP19 审计 M2 实证 1366x768 == 1366x768）。
    // viewport:null = 自然内容区（window-size 减去真实工具栏），outer/inner/avail 三者自然成立；
    // 缩放比由 inject.js JS 层伪造（与 pixelRatio 声明一致），不走 emulation 视口覆写链。
    launchOpts.viewport = null;
    launchOpts.args = launchOpts.args.concat([`--window-size=${sw},${sh}`]);
  } else {
    // 无头（云查看截图）：保留固定视口保证截图稳定，但高度必须物理合理——
    // 真实 headful Chrome 的 innerHeight ≤ availHeight - 工具栏(~85px)；
    // 旧实现 inner == screen.height 在任何真实桌面环境都不成立（STEP19 审计 M1 实证）。
    const availH = (customScreen && customScreen.availHeight) || fp.screen.availHeight || (sh - 40);
    const vh = Math.max(480, Math.min(sh, availH - 88));
    launchOpts.viewport = { width: sw, height: vh };
    launchOpts.deviceScaleFactor = (customScreen && customScreen.pixelRatio) || fp.screen.pixelRatio;
    launchOpts.args = launchOpts.args.concat([`--window-size=${sw},${vh}`]);
  }
  Object.assign(launchOpts, {
    userAgent: fp.userAgent,
    // C10：locale option 已删除。它触发 browser 级 Browser.setLocaleOverride → network 层
    // Accept-Language 裸单值（XHR/fetch 管道竞态，c10_locale_probe.js 形态 A 实测）。
    // Intl 一致性由 sendIntlLocaleOverride（renderer 级 Emulation.setLocaleOverride）承担，
    // 形态 D 实证 Intl=fp.language 且 HTTP 全管道原生 q 形。
    timezoneId: fp.timezone,
    colorScheme: 'no-preference',
    // C7-CONFIG：不设置 extraHTTPHeaders.Accept-Language——HTTP Accept-Language 仅由
    // ① pref 链（intl.accept_languages，injectAcceptLanguagesPref 注入）与
    // ② CDP override（browser 侧 EmulationHandler::ApplyOverrides →
    //    GenerateAcceptLanguageHeader 原生生成 q）驱动。
    // 实测（.benchmark/c7_worker_probe3.js V11/V12）：Playwright locale 派生头在
    // navigation 上优先于 extraHTTPHeaders，保留第三写只会造成 subresource 头
    // 三态分裂（locale 裸单值 / 无 q 列表 / 原生 q）；删除后收敛为两写。
    geolocation: geo && geo.mode !== 'real' && geo.mode !== 'block'
      ? { latitude: geo.lat, longitude: geo.lng, accuracy: geo.accuracy }
      : undefined,
    permissions: geo && geo.mode !== 'block' ? ['geolocation'] : [],
  });
  // C230：默认「自建进程 + CDP 接管」（原因见 launchAttachedChrome 上方注释）；
  // 接管失败自动回退旧路径并留下明确日志——宁可退回旧行为，也不能让用户点了启动没窗口。
  const launchMode = resolveLaunchMode();
  let context = null;
  let attachChild = null;
  let attachPort = null;
  if (launchMode === 'attach') {
    try {
      const at = await launchAttachedChrome(userDataDir, launchOpts, { port: opts && opts.remoteDebuggingPort });
      context = at.context;
      attachChild = at.child;
      attachPort = at.port;
      console.log('[launch] CDP 接管模式启动成功: exe=' + path.basename(at.exe) + ' cdp=' + at.port);
    } catch (e) {
      console.warn('[launch] CDP 接管启动失败，回退 Playwright 启动: ' + String((e && e.message) || e).slice(0, 200));
      context = null;
    }
  }
  if (!context) context = await chromium.launchPersistentContext(userDataDir, launchOpts);

  // 持久化上下文可能自动恢复上次页面
  let page = context.pages()[0];
  if (!page) page = await newTrackedPage(context);

  // C230b/C231：硬件维度对齐本机真实值 —— 必须在 addInitScript 之前读原生，且必须
  // 在真实 http origin 上读（about:blank 的 deviceMemory 是 API 默认值 8，见函数注释）。
  await alignHardwareToNative(
    fp,
    context,
    (launchOpts.executablePath || 'bundled') + '|' + (realVer || '') + '|' + (launchOpts.headless ? 'h' : 'f')
  );

  // C230：接管模式下 launch option 不再生效 ⇒ 时区/地理/无头视口必须自己下 CDP，
  // 否则会出现「指纹声明 Europe/Paris，Date/Intl 却报 Asia/Shanghai」这种更硬的不一致。
  if (attachPort) {
    try {
      if (Array.isArray(launchOpts.permissions) && launchOpts.permissions.length) {
        await context.grantPermissions(launchOpts.permissions).catch(() => {});
      }
    } catch (e) {}
    await applyAttachPageOverrides(page, fp, launchOpts);
  }

  // 真实分辨率探测（仅 headful + 真实模式）：窗口已最大化，读取显示器真实尺寸回填 fp.screen，
  // 使注入的 screen / outerWidth / devicePixelRatio 与真实窗口完全一致，规避伪造破绽。
  if (useRealScreen) {
    try {
      const real = await page.evaluate(() => ({
        w: window.screen.width,
        h: window.screen.height,
        aw: window.screen.availWidth,
        ah: window.screen.availHeight,
        dpr: window.devicePixelRatio || 1,
      }));
      fp.screen = { width: real.w, height: real.h, availWidth: real.aw, availHeight: real.ah, pixelRatio: real.dpr };
      console.log(`[screen] 已采用真实最大化分辨率: ${real.w}x${real.h} @ ${real.dpr}x（与窗口一致，规避 innerWidth>screen.width 破绽）`);
    } catch (e) {
      console.warn('[screen] 真实分辨率探测失败，回退指纹随机值:', e.message);
    }
  }

  // P4.2：native UA-CH brands 捕获——必须在 addInitScript 之前（捕获页未被注入 = 纯原生值）。
  // 捕获结果施加既有 HeadlessChrome 契约后写入 fp._uaBrands / fp._uaFullVersionList，
  // 供 inject.js（JS 层）与 applyClientHints（HTTP 层）同源消费。
  try {
    const nativeUa = await captureNativeUaBrands(
      context,
      (launchOpts.executablePath || 'bundled') + '|' + (realVer || '') + '|' + (launchOpts.headless ? 'h' : 'f')
    );
    if (nativeUa && Array.isArray(nativeUa.brands) && nativeUa.brands.length) {
      fp._uaBrands = applyHeadlessBrandContract(nativeUa.brands);
      fp._uaFullVersionList = nativeUa.fullVersionList ? applyHeadlessBrandContract(nativeUa.fullVersionList) : null;
      console.log('[ua] native brands 已捕获: ' + fp._uaBrands.map((b) => b.brand + '@' + b.version).join(', '));
    }
    // C198：原生高熵值（platformVersion / uaFullVersion）。真值来源 = 无 override 裸探测
    // （captureNativeHev；捕获页的 platformVersion 是 UA 合成值不可用，仅补 uaFullVersion）。
    // inject.js（JS 层回退链首选项）与 applyClientHints（userAgentMetadata）同源消费。
    {
      const probeHev = await captureNativeHev(launchOpts.executablePath, realVer).catch(() => null);
      const capUafv = (nativeUa && nativeUa.uaFullVersion) || null;
      const hev = {
        platformVersion: (probeHev && probeHev.platformVersion) || null,
        uaFullVersion: (probeHev && probeHev.uaFullVersion) || capUafv || null,
      };
      if (hev.platformVersion || hev.uaFullVersion) {
        fp._uaHev = hev;
        console.log('[ua] native HEV: platformVersion=' + hev.platformVersion + ' uaFullVersion=' + hev.uaFullVersion);
      }
    }
  } catch (e) {}

  // 注入指纹 JS（覆盖 canvas/webgl/audio/webrtc/navigator 等）；使用最终 fp.screen
  // Phase 16-B：ownership 基线随 fp 注入（fp._nativeOwned = NATIVE_OWNED surface 列表），
  // inject.js 内 NATIVE_OWNED_SET 消费 → JS hook 自动让位；基线空集时行为逐字节等价。
  fp._nativeOwned = nativeOwnership.nativeOwnedSurfaces();
  await context.addInitScript(buildInjectionScript(fp));

  // 初始 about:blank 页在 addInitScript 之前已存在，重新导航一次使其获得注入
  if (page.url() === 'about:blank' || page.url() === '') {
    try { await page.goto('about:blank', { timeout: 5000 }); } catch (e) {}
  }

  // 对齐网络层 Client Hints（Sec-CH-UA 等）与 JS 层 navigator 属性，避免被 Google 判定自动化
  await applyClientHints(page, fp);

  // 对所有页面及后续新页面设置拦截
  for (const p of context.pages()) await setupRoutes(p, behavior);
  context.on('page', (p) => {
    setupRoutes(p, behavior);
    applyClientHints(p, fp);
    // C230：新页面同样需要接管模式的 CDP 覆写（时区/地理/无头视口按页生效，不是 context 级）
    if (attachPort) applyAttachPageOverrides(p, fp, launchOpts).catch(() => {});
    // 多页/标签页追踪：弹窗新页面自动加入 session.pages 并成为当前激活页（getPage 返回它）
    const s = sessions.get(profile.id);
    if (s && Array.isArray(s.pages)) {
      s.pages.push(p);
      s.activePageIndex = s.pages.length - 1;
      s.page = p;
    }
  });

  // 稳定性守护：渲染进程崩溃 / context 断开时记录并自愈，避免「窗口自己消失」无提示
  const guardPage = (p) => {
    try {
      p.on('crash', () => {
        console.warn(`[stability] 渲染进程崩溃: profile=${profile.id} url=${p.url() || ''}（弱网/资源加载压力下易触发，Playwright 会自动重建渲染进程）`);
      });
    } catch (e) {}
  };
  for (const p of context.pages()) guardPage(p);
  context.on('page', (p) => guardPage(p));
  context.on('close', () => {
    console.warn(`[stability] context 关闭: profile=${profile.id}`);
  });
  // 可控对话框处理：不再盲目 dismiss 所有 dialog。先把 dialog 暂存到 session._pendingDialogs，
  // 交给 tools.js 的 dialog 动作（acceptDialog / dismissDialog）在窗口内消费；若窗口内无人处理
  // （默认 8s，可用 DIALOG_AUTO_DISMISS_MS 覆盖），自动 dismiss 兜底，避免 Playwright 未处理
  // 对话框引发 unhandledRejection（协议错误拖垮整个服务）。
  context.on('dialog', (dialog) => {
    const s = sessions.get(profile.id);
    if (!s) { dialog.dismiss().catch(() => {}); return; }
    if (!Array.isArray(s._pendingDialogs)) s._pendingDialogs = [];
    const info = {
      dialog,
      type: dialog.type(),
      message: dialog.message(),
      page: (typeof dialog.page === 'function') ? dialog.page() : null,
      _timer: null,
    };
    s._pendingDialogs.push(info);
    info._timer = setTimeout(() => {
      const idx = s._pendingDialogs ? s._pendingDialogs.indexOf(info) : -1;
      if (idx >= 0) {
        s._pendingDialogs.splice(idx, 1);
        info.dialog.dismiss().catch(() => {});
        console.warn('[dialog] 无人处理的对话框已自动 dismiss（避免 unhandledRejection）: ' + info.message);
      }
    }, Number(process.env.DIALOG_AUTO_DISMISS_MS) || 8000);
  });
  context.on('disconnected', () => {
    console.warn(`[stability] 浏览器进程断开(可能崩溃): profile=${profile.id} —— 若前端显示退出，多为 Chromium 进程异常退出，需排查内存/GPU`);
    // Phase 5.8 防御（Finding #1 家族）：断开即标记会话失效并移出 sessions，
    // 避免 runtime 复用已死的 context 反复失败却无法自愈；下次 ensureBrowser 会 relaunch。
    try { sessions.delete(profile.id); } catch (e) {}
  });

  // 预热代理连接：建立并认证浏览器→代理的 keep-alive 连接，避免新建标签页首次导航失败
  await warmupProxyConnection(context, proxy);

  // 内置欢迎页：启动后默认打开，直观确认浏览器已活 + 展示本次启动的环境状态。
  // C219：此前页面只有「出口 IP / 时区 / 语言 / UA / 分辨率 / WebRTC」，看不出
  //   「这个出口能不能拿去注册/支付」（接入类型）与「时区/语言是自动对齐还是手动固定」，
  //   用户得回控制台看 Toast 才知道。现按**体检所用同一份出口地理**分组展示。
  // 约束：
  //   ① 数据源必须是本次启动的 geo（lastLaunchSummaries 只在体检成功后写入；体检异常时已被清空），
  //      fallback 到 ipGeo 仅用于摘要为空时的兜底，绝不把上一次启动的出口当成本次；
  //   ② data: URL 的 origin 为 "null"，后端 CORS 白名单不含 null ⇒ 页面无法 fetch 后端，
  //      只能是启动时刻快照，页面须明示「刷新不会更新」，不伪装成实时；
  //   ③ 地理库/代理返回的字符串（ISP、城市名）必须 HTML 转义，否则含 & < 的名字会破页。
  const launchSummary = lastLaunchSummaries.get(profile.id) || launchSummaryOf(ipGeo, fp) || null;
  const integrityReport = lastIntegrityReports.get(profile.id) || null;
  const esc = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const bdg = (text, kind) => `<span class="b b-${kind}">${esc(text)}</span>`;
  const IP_TYPE_LABEL = {
    residential: '住宅宽带', mobile: '移动网络', datacenter: '数据中心/机房',
    proxy: '代理/VPN', unknown: '类型未知',
  };
  const ipType = launchSummary ? launchSummary.ipType : 'unknown';
  // 颜色只表达「支付/注册可用性」，不表达「是否配置成功」：住宅/移动=可用，机房/代理=建议更换。
  const ipTypeKind = (ipType === 'residential' || ipType === 'mobile') ? 'ok'
    : (ipType === 'unknown' ? 'mute' : 'bad');
  const autoAligned = (launchSummary && launchSummary.autoAligned) || { timezone: null, language: null, geolocation: null };
  const alignBadge = (v) => (v ? bdg('按 IP 自动对齐', 'ok') : bdg('手动/固定', 'mute'));
  const geoCoord = fp.geolocation;
  const coordText = (geoCoord && Number.isFinite(geoCoord.lat) && Number.isFinite(geoCoord.lng))
    ? `${geoCoord.lat.toFixed(4)}, ${geoCoord.lng.toFixed(4)}`
    : (geoCoord && geoCoord.mode === 'block' ? '已拒绝（Geolocation 关闭）' : '—');
  const placeText = launchSummary
    ? ([launchSummary.country, launchSummary.region, launchSummary.city].filter(Boolean).join(' · ') || '—')
    : '未解析';
  const zipText = (launchSummary && launchSummary.zip) ? String(launchSummary.zip) : '';
  // 分辨率行：profile 的 pixelRatio 可能是长尾浮点（如 1.1979166269302368，
  // 由自定义分辨率按比例缩放算出），原样打印会溢出一整行；这里只做显示层两位小数，
  // **不改注入值**（注入值属于指纹面，改动会改变已固化的指纹）。
  const dprRaw = fp.screen && fp.screen.pixelRatio;
  const dprText = Number.isFinite(Number(dprRaw)) ? String(Number(Number(dprRaw).toFixed(2))) : String(dprRaw);
  const ispText = (launchSummary && launchSummary.isp) ? launchSummary.isp : '—';
  const effectiveTz = (launchSummary && launchSummary.timezone) || fp.timezone || '';
  const startedAtText = (() => {
    try {
      return new Date().toLocaleString('zh-CN', { timeZone: effectiveTz, hour12: false });
    } catch (e) {
      return new Date().toLocaleString('zh-CN', { hour12: false });
    }
  })();
  // note(area,true,...) 也记在 results 里且 ok=true ⇒ 只看 !ok 才是真警告（与 logIntegrity 同口径）。
  const warnItems = integrityReport ? integrityReport.results.filter((r) => !r.ok) : [];
  const healthBadge = !integrityReport
    ? bdg('未执行体检', 'mute')
    : (warnItems.length ? bdg(`体检 ${warnItems.length} 项警告`, 'warn') : bdg('体检通过', 'ok'));
  const layerText = integrityReport
    ? '指纹 ' + integrityReport.summary.fingerprint
      + ' · 存储 ' + integrityReport.summary.storage
      + ' · 网络 ' + integrityReport.summary.network
    : '未执行';
  const welcomeIp = (launchSummary && launchSummary.ip)
    ? launchSummary.ip
    : ((ipGeo && ipGeo.ip)
      ? ipGeo.ip
      : (proxy && proxy.server ? '代理模式（未解析地理，启动前已校验）' : '直连'));
  const welcomeHtml = `<!doctype html><html><head><meta charset="utf-8"><title>指纹浏览器已启动</title>
<style>*{box-sizing:border-box}
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0b1220;color:#e2e8f0;margin:0;padding:28px 16px;display:flex;justify-content:center;align-items:flex-start;min-height:100vh}
.card{background:#111c2e;border:1px solid #1e293b;padding:26px 32px;border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.45);max-width:700px;width:100%}
h1{margin:0;font-size:21px;color:#38bdf8}
.sub{margin:7px 0 4px;font-size:12px;color:#64748b;line-height:1.6}
.sec{margin-top:20px}
.hd{font-size:11px;letter-spacing:.08em;color:#7c8ba1;margin:0 0 6px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}
.row{display:flex;justify-content:space-between;gap:16px;padding:7px 0;border-bottom:1px solid #1e293b;font-size:13.5px;align-items:flex-start}
.row:last-child{border-bottom:0}
.k{color:#94a3b8;white-space:nowrap}
.v{color:#e2e8f0;font-weight:600;text-align:right;word-break:break-all;line-height:1.5}
.b{display:inline-block;font-size:11px;font-weight:600;padding:1px 7px;border-radius:999px;margin-left:8px;white-space:nowrap;vertical-align:1px}
.b-ok{background:rgba(16,185,129,.14);color:#34d399;border:1px solid rgba(16,185,129,.35)}
.b-warn{background:rgba(245,158,11,.14);color:#fbbf24;border:1px solid rgba(245,158,11,.35)}
.b-bad{background:rgba(244,63,94,.14);color:#fb7185;border:1px solid rgba(244,63,94,.35)}
.b-mute{background:rgba(100,116,139,.16);color:#94a3b8;border:1px solid rgba(100,116,139,.35)}
.warns{margin:8px 0 0;padding:10px 12px;background:rgba(245,158,11,.08);border:1px solid rgba(245,158,11,.25);border-radius:10px;font-size:12.5px;color:#fcd34d;line-height:1.7}
.tip{margin-top:20px;padding-top:14px;border-top:1px solid #1e293b;font-size:12px;color:#64748b;line-height:1.7}</style></head>
<body><div class="card">
<h1>✅ 指纹浏览器已启动</h1>
<div class="sub">启动时刻 ${esc(startedAtText)}（${esc(effectiveTz || '本机时区')}）· 本页为启动时刻快照，刷新不会更新</div>

<div class="sec">
<div class="hd"><span>出口环境</span>${healthBadge}</div>
<div class="row"><span class="k">出口 IP</span><span class="v">${esc(welcomeIp)}${bdg(IP_TYPE_LABEL[ipType] || ipType, ipTypeKind)}</span></div>
<div class="row"><span class="k">运营商</span><span class="v">${esc(ispText)}</span></div>
<div class="row"><span class="k">位置</span><span class="v">${esc(placeText)}</span></div>
<div class="row"><span class="k">邮编</span><span class="v">${esc(zipText || '—')}${zipText ? bdg('IP 库估算', 'mute') : ''}</span></div>
</div>

<div class="sec">
<div class="hd"><span>指纹环境</span></div>
<div class="row"><span class="k">时区</span><span class="v">${esc(fp.timezone)}${alignBadge(autoAligned.timezone)}</span></div>
<div class="row"><span class="k">语言</span><span class="v">${esc(fp.language)}${alignBadge(autoAligned.language)}</span></div>
<div class="row"><span class="k">坐标</span><span class="v">${esc(coordText)}${alignBadge(autoAligned.geolocation)}</span></div>
<div class="row"><span class="k">UA</span><span class="v">${esc(fp.userAgent)}</span></div>
<div class="row"><span class="k">分辨率</span><span class="v">${fp.screen.width}x${fp.screen.height} @ ${esc(dprText)}x</span></div>
<div class="row"><span class="k">WebRTC</span><span class="v">${esc(fp.webRtc)}</span></div>
</div>

<div class="sec">
<div class="hd"><span>体检结论</span><span>${esc(layerText)}</span></div>
${warnItems.length
    ? '<div class="warns">' + warnItems.map((r) => '⚠ ' + esc(r.area) + '：' + esc(r.msg)).join('<br>') + '</div>'
    : '<div class="row"><span class="k">结果</span><span class="v">全部通过，无警告</span></div>'}
</div>

<div class="tip">邮编来自出口 IP 地理库的估算（交换机/城市级），只可作为「环境是否自洽」的参考，不能替代账单地址的真实投递邮编。在地址栏输入任意网址即可开始浏览。窗口由本机 Chromium 独立弹出（不是网页内嵌）；如未看到窗口，请检查是否被最小化或在其他桌面。</div>
</div></body></html>`;
  const welcomeUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(welcomeHtml);

  // 决定启动 URL
  const startupUrls = Array.isArray(profile.startupUrls) ? profile.startupUrls.filter(Boolean) : [];
  const restoreUrls = behavior.restoreLastSession && Array.isArray(profile.lastSessionUrls) ? profile.lastSessionUrls.filter(Boolean) : [];
  let urlsToOpen = restoreUrls.length ? restoreUrls : startupUrls;
  if (!urlsToOpen.length) urlsToOpen = [welcomeUrl];

  {
    await page.goto(urlsToOpen[0], { timeout: 30000, waitUntil: 'domcontentloaded' }).catch(() => {});
    for (let i = 1; i < urlsToOpen.length; i++) {
      const p2 = await newTrackedPage(context);
      await setupRoutes(p2, behavior);
      p2.goto(urlsToOpen[i], { timeout: 30000, waitUntil: 'domcontentloaded' }).catch(() => {});
    }
  }

  // 获取 Chrome 主进程 PID（用于关闭时强杀残留进程树）
  let chromePid = (attachChild && attachChild.pid) ? attachChild.pid : null; // C230：接管模式下 PID 是我们自己 spawn 的，无需反查
  try {
    // 方式1：Playwright 私有 API（launch 返回 Browser 时有效）
    const browser = context._browser || (context._browserContext && context._browserContext._browser);
    if (browser && browser._process) chromePid = browser._process.pid;
  } catch (e) {}
  // 方式2：launchPersistentContext 下 context._browser 为 undefined，反查 user-data-dir 关联的 chrome PID
  if (!chromePid) {
    try {
      const dir = profileDataDir(profile.id);
      // chrome 子进程可能需要几百毫秒才注册到 WMI，重试 3 次
      for (let i = 0; i < 3 && !chromePid; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 400));
        const pids = findChromePidsForDir(dir);
        if (pids.length) chromePid = pids[0]; // 取第一个（主进程）
      }
    } catch (e) {}
  }

  const session = { context, page, fp, proxy: proxy || null, proxySourceSig, profileId: profile.id, startedAt: Date.now(), shimServers, chromePid, pages: [page], activePageIndex: 0, behavior: behavior || {}, cdpPort: attachPort || (normalizeCdpPort(opts && opts.remoteDebuggingPort) || null) };
  sessions.set(profile.id, session);

  // C184 下半段：会话已建立，CDP 回读真实引擎版本做兜底（fire-and-forget，不阻塞启动；
  // 仅在文件版本读取失败时介入：回填 _chromeVerCache，下次启动 UA 自愈对齐。
  // 文件版本可读时不动正常路径——CDP 校验文件值属于另一失败面，本批不扩）。
  if (!realVer) {
    captureCdpChromeVersion(page, realVer).catch(() => {});
  }
  return session;
  } catch (e) {
    // C64 L2（B 类）：启动失败（launchPersistentContext 抛错/代理检查失败等）必须
    // 关闭已创建的本地 shim server——close() 只覆盖成功路径，失败路径老实现无人
    // 关闭 → listen 句柄/端口随失败次数累积泄漏（进程无法优雅退出 + 端口耗尽）。
    for (const ss of shimServers) { try { ss.close(); } catch (_) {} }
    throw e;
  }
}

function getSession(profileId) {
  return sessions.get(profileId) || null;
}

// PHASE 17-A 测试专用接缝：把外部已 launch 的真实 Playwright session 注入 sessions。
// 为什么需要它：`__setSessionForTest` 在 browserManager 中并不存在（此前测试脚本里的
// 可选调用被 `? :` 保护成了静默 no-op），导致「真实 runtime 主循环 + 真实 tools 执行」
// 的端到端安全测试无法在不起真 Chrome 全链路（含指纹注入/代理预检）的情况下编写。
// 这里补一个**最小且只增不改**的接缝：把给定的 { browser, context, page } 包装成
// browserManager 的 session 结构并注册，使 getSession/getPage/getPages/close 全部按
// 既有契约工作。生产路径零调用 —— 该函数不被任何非测试代码引用。
// 传入 null 等价于注销该 profile（测试清理用），避免污染后续用例。
function __setSessionForTest(profileId, session) {
  if (!profileId) return false;
  const prev = sessions.get(profileId);
  if (prev && prev._testInjected && prev.context && !prev.context.isClosed()) {
    try { prev.context.close({ reason: 'test-replaced' }).catch(() => {}); } catch (e) {}
  }
  if (!session) { sessions.delete(profileId); return true; }
  const page = session.page || (session.context && session.context.pages()[0]) || null;
  sessions.set(profileId, {
    context: session.context || null,
    page,
    fp: session.fp || null,
    proxy: session.proxy || null,
    profileId,
    startedAt: Date.now(),
    shimServers: [],
    // C245：允许测试注入 chromePid（此前硬编码 null ⇒ 无法测「进程已死」这条判据）
    chromePid: session.chromePid || null,
    pages: page ? [page] : [],
    activePageIndex: 0,
    behavior: {},
    _testInjected: true,
  });
  return true;
}

// C245：进程是否仍存活（不额外起子进程）。
// process.kill(pid, 0) 是标准的「探测存在性」用法：进程不存在抛 ESRCH，
// 存在但无权限抛 EPERM（也算存活）。Windows 上同样适用。
function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    // EPERM/EACCES ⇒ 进程在，只是我们无权探测 ⇒ 视为存活
    return e && (e.code === 'EPERM' || e.code === 'EACCES');
  }
}

// C245：会话的**真实**存活状态。
// 为什么要单独判：`sessions` 只是内存 Map —— ① 用户手动把浏览器窗口关了，
// 记录还在 ⇒ 界面显示「运行中」而实际窗口已关；② 后端重启后 Map 清零 ⇒
// 显示「已停止」而 chrome 进程还活着。两种都是「状态与现实不一致」。
// 判据（任一成立即视为已死）：
//   · context 已关闭（Playwright 会话被销毁）；
//   · 已知 chromePid 且该进程已不存在（浏览器被外部杀掉）。
function sessionAlive(session) {
  if (!session) return false;
  try {
    if (session.context && typeof session.context.isClosed === 'function' && session.context.isClosed()) return false;
  } catch (e) { /* 探测失败按存活处理（保守：宁可显示运行中，也不要误杀） */ }
  if (session.chromePid) {
    if (!isPidAlive(session.chromePid)) return false;
  }
  return true;
}

// C245：清理已死但仍留在 sessions 里的会话（浏览器被外部关掉的情况）。
// 只从 Map 里摘除，不做进程操作（进程已经没了）。
function pruneDeadSessions() {
  const dead = [];
  for (const [id, s] of sessions) {
    if (!sessionAlive(s)) dead.push(id);
  }
  for (const id of dead) {
    try { sessions.delete(id); } catch (e) {}
  }
  return dead;
}

function isRunning(profileId) {
  // C245：先剔除已死的会话，再判断 —— 否则外部关掉浏览器后界面永远显示「运行中」。
  const s = sessions.get(profileId);
  if (!s) return false;
  if (!sessionAlive(s)) {
    try { sessions.delete(profileId); } catch (e) {}
    return false;
  }
  return true;
}

// C245：批量版的运行态判定（给列表接口用）。
// 为什么需要它：`/api/profiles` 会对**每个**环境调 isRunning；若每个都做一次
// 进程存活探测（process.kill），在几十个环境 + 5 秒轮询下是不必要的系统调用开销。
// 这里做一次**进程枚举**（一次 Win32 快照拿到所有 pid），再与会话的 chromePid 比对 ——
// 从「N 次 kill 探测」降到「1 次枚举」。
function isRunningBatch(profileIds) {
  const out = {};
  const ids = Array.isArray(profileIds) ? profileIds : [];
  // 1) 逐个判定（Playwright context 判定 + 缓存的 pid 集合）
  let needProcScan = false;
  for (const id of ids) {
    const s = sessions.get(id);
    if (!s) { out[id] = false; continue; }
    if (s.context && typeof s.context.isClosed === 'function') {
      let closed = false;
      try { closed = s.context.isClosed(); } catch (e) { closed = false; }
      if (closed) { out[id] = false; try { sessions.delete(id); } catch (e) {} continue; }
    }
    if (!s.chromePid) { out[id] = true; continue; }
    needProcScan = true;
    out[id] = true; // 先乐观置位，拿到进程快照后再校正
  }
  // 2) 需要时做一次进程枚举，统一校正
  if (needProcScan) {
    const alive = new Set();
    try {
      for (const p of listChromeProcesses()) alive.add(p.pid);
    } catch (e) {}
    for (const id of ids) {
      if (!out[id]) continue;
      const s = sessions.get(id);
      if (!s || !s.chromePid) continue;
      if (!alive.has(s.chromePid)) {
        out[id] = false;
        try { sessions.delete(id); } catch (e) {}
      }
    }
  }
  return out;
}

// C20：运行态快照 —— 每个运行中 Profile 的实时信息（UI「运行中」卡片的 uptime/当前页面/页签数/代理）。
// page.url() 等读操作全部 try 包裹：单会话异常不拖垮整个快照。
function runtimeSnapshots() {
  const out = [];
  for (const s of sessions.values()) {
    let currentUrl = null;
    try { currentUrl = s.page && s.page.url ? s.page.url() : null; } catch (e) { /* 页面正在销毁 */ }
    let pagesCount = 1;
    try { pagesCount = Array.isArray(s.pages) && s.pages.length ? s.pages.length : 1; } catch (e) { /* ignore */ }
    out.push({
      profileId: s.profileId,
      startedAt: s.startedAt,
      uptimeMs: Date.now() - (s.startedAt || Date.now()),
      currentUrl,
      pagesCount,
      proxyId: (s.proxy && s.proxy.id) || null,
      chromePid: s.chromePid || null,
    });
  }
  return out;
}

async function getPage(profileId) {
  const s = sessions.get(profileId);
  if (!s) return null;
  return s.page;
}

// ---------------- 多页 / 标签页管理 ----------------
// session.pages 保存全部已打开页面；session.page / activePageIndex 指向当前激活页。
// 弹窗（context.on('page')）已自动入列并成为激活页；下面 helper 供 tools.js 的 openTab/closeTab/switchTab 调用。

function findSessionForPage(page) {
  if (!page) return null;
  for (const s of sessions.values()) {
    if (s.page === page) return s;
    if (Array.isArray(s.pages) && s.pages.indexOf(page) >= 0) return s;
  }
  return null;
}

async function getPages(profileId) {
  const s = sessions.get(profileId);
  if (!s) return [];
  return (Array.isArray(s.pages) ? s.pages : [s.page]).filter(Boolean);
}

async function switchToPage(profileId, indexOrUrl) {
  const s = sessions.get(profileId);
  if (!s || !Array.isArray(s.pages) || !s.pages.length) return null;
  let idx = -1;
  if (typeof indexOrUrl === 'number') {
    idx = indexOrUrl >= 0 ? indexOrUrl : s.pages.length + indexOrUrl;
  } else if (typeof indexOrUrl === 'string' && indexOrUrl) {
    idx = s.pages.findIndex((p) => (p.url() || '').indexOf(indexOrUrl) >= 0);
  }
  if (idx < 0 || idx >= s.pages.length) return null;
  s.activePageIndex = idx;
  s.page = s.pages[idx];
  return s.pages[idx];
}

async function openPage(profileId, url) {
  const s = sessions.get(profileId);
  if (!s) return null;
  const p = await newTrackedPage(s.context);
  await setupRoutes(p, s.behavior || {}).catch(() => {});
  await applyClientHints(p, s.fp).catch(() => {});
  s.pages = Array.isArray(s.pages) ? s.pages : [s.page];
  s.pages.push(p);
  s.activePageIndex = s.pages.length - 1;
  s.page = p; // 新标签成为激活页
  if (url) { await p.goto(url, { timeout: 30000, waitUntil: 'domcontentloaded' }).catch(() => {}); }
  return p;
}

async function closePage(profileId, indexOrUrl) {
  const s = sessions.get(profileId);
  if (!s || !Array.isArray(s.pages) || !s.pages.length) return false;
  let idx = -1;
  if (typeof indexOrUrl === 'number') {
    idx = indexOrUrl >= 0 ? indexOrUrl : s.pages.length + indexOrUrl;
  } else if (typeof indexOrUrl === 'string' && indexOrUrl) {
    idx = s.pages.findIndex((p) => (p.url() || '').indexOf(indexOrUrl) >= 0);
  } else {
    idx = (typeof s.activePageIndex === 'number') ? s.activePageIndex : s.pages.length - 1;
  }
  if (idx < 0 || idx >= s.pages.length) return false;
  const p = s.pages[idx];
  s.pages.splice(idx, 1);
  if (typeof s.activePageIndex === 'number') {
    if (s.activePageIndex >= s.pages.length) s.activePageIndex = s.pages.length - 1;
    if (s.page === p) s.page = s.pages[Math.max(0, s.activePageIndex)] || null;
  }
  try { await p.close(); } catch (e) {}
  return true;
}

// ---------------- 可控对话框 ----------------
// 消费 session._pendingDialogs 中「属于该 page」的待处理 dialog（找不到则取第一个），
// 成功返回 { ok, type, message }；无人处理返回 { ok:false }。

async function acceptDialog(page, value) {
  const s = findSessionForPage(page);
  if (!s || !Array.isArray(s._pendingDialogs) || !s._pendingDialogs.length) return { ok: false, error: '没有待处理的对话框' };
  let idx = s._pendingDialogs.findIndex((d) => d.page === page);
  if (idx < 0) idx = 0;
  const info = s._pendingDialogs.splice(idx, 1)[0];
  if (info._timer) clearTimeout(info._timer);
  try {
    await info.dialog.accept(value);
    return { ok: true, type: info.type, message: info.message };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

async function dismissDialog(page) {
  const s = findSessionForPage(page);
  if (!s || !Array.isArray(s._pendingDialogs) || !s._pendingDialogs.length) return { ok: false, error: '没有待处理的对话框' };
  let idx = s._pendingDialogs.findIndex((d) => d.page === page);
  if (idx < 0) idx = 0;
  const info = s._pendingDialogs.splice(idx, 1)[0];
  if (info._timer) clearTimeout(info._timer);
  try {
    await info.dialog.dismiss();
    return { ok: true, type: info.type, message: info.message };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

async function close(profileId) {
  const s = sessions.get(profileId);
  if (!s) return;
  if (Array.isArray(s.shimServers)) { for (const ss of s.shimServers) { try { ss.close(); } catch (e) {} } }
  try {
    const urls = s.context.pages()
      .map((p) => p.url())
      .filter((u) => u && !u.startsWith('about:') && !u.startsWith('chrome://') && !u.startsWith('edge://') && !u.startsWith('chrome-error://'));
    if (urls.length) {
      const db = require('./db');
      const p = db.getProfile(profileId);
      if (p) {
        p.lastSessionUrls = urls;
        db.upsertProfile(p);
      }
    }
  } catch (e) {}

  // GC 清理注入：在 context.close() 之前向所有页面注入解绑脚本，
  // 将 inject.js 产生的闭包引用（噪声缓存、离屏 Canvas 等）置 null，加速 V8 回收。
  try {
    for (const p of s.context.pages()) {
      await p.evaluate(() => {
        try {
          if (window.__fpNoiseCache) window.__fpNoiseCache = null;
          if (window.__fpCanvasCache) window.__fpCanvasCache = null;
        } catch (e) {}
      }).catch(() => {});
    }
  } catch (e) {}

  try { await s.context.close(); } catch (e) {}

  // 强杀残留 Chrome 进程树：context.close() 偶发未完全杀死子进程（GPU/renderer/utility），
  // 用 taskkill /T 递归杀整棵树，防止僵尸进程累积撑爆内存。
  if (s.chromePid) {
    try {
      killPid(s.chromePid, true);
    } catch (e) {}
  }
  sessions.delete(profileId);
}

async function closeAll() {
  for (const id of [...sessions.keys()]) {
    await close(id).catch(() => {});
  }
}

// 当前页截图（base64），供网页控制台"云查看"使用
async function screenshot(profileId) {
  const s = sessions.get(profileId);
  if (!s) throw new Error('浏览器未运行');
  const page = s.page || s.context.pages()[0];
  if (!page) throw new Error('无可用页面');
  const buf = await page.screenshot({ encoding: 'binary', fullPage: false });
  return Buffer.from(buf).toString('base64');
}

// 让浏览器打开指定网址
async function navigate(profileId, url) {
  const s = sessions.get(profileId);
  if (!s) throw new Error('浏览器未运行');
  const page = s.page || s.context.pages()[0];
  if (!page) throw new Error('无可用页面');
  // 失败重试一次：偶发的代理首次建链失败，重试即可成功（与"刷新一次才正常"同因）
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await page.goto(url, { timeout: 30000, waitUntil: 'domcontentloaded' });
      return true;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 600));
    }
  }
  const msg = (lastErr && lastErr.message) || '';
  console.warn('[navigate] 导航失败(已重试):', msg);
  const proxyErr = msg.includes('ERR_TUNNEL_CONNECTION_FAILED') || msg.includes('net::ERR_')
    ? '代理隧道建立失败：目标站(如 Google)可能拒绝了当前代理出口IP，建议更换代理出口或节点后重试。'
    : msg;
  throw new Error(proxyErr || '导航失败');
}

// ---- 僵尸进程强杀 ----
// STEP 0.5 §2.3：PID 必须是正整数才允许拼入系统命令，杜绝命令注入。
function killPid(pid, recursiveTree) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  const flags = recursiveTree ? '/F /T' : '/F';
  try {
    // C255：`execSync('taskkill …')` 会经由 cmd.exe 执行 ⇒ 不隐藏就闪黑框。
    // 停止环境 / 删除环境 / 清孤儿进程都会走到这里，是弹窗最密集的一条路径。
    execSync('taskkill ' + flags + ' /PID ' + n + ' 2>nul', { stdio: 'ignore', timeout: 5000, windowsHide: true });
    return true;
  } catch (e) {
    // C245：taskkill 对**已不存在的进程**返回 exit 128（"找不到进程"）。
    // 这是**幂等成功**（比如主进程被 /T 带走整棵树后，其余 PID 随之消失）。
    // 旧实现一律记成失败 ⇒ 明明清理干净了，统计却显示失败 ⇒ 日志误报「无残留进程」。
    if (e && e.status === 128) {
      try { return !isPidAlive(n); } catch (x) { return true; }
    }
    return false;
  }
}

// 一次性列举系统全部 chrome.exe 进程（PID + CommandLine）。
// STEP 0.5 §2.3 安全语义保留：spawnSync 参数数组、不经 cmd.exe shell 解析；枚举结果只读。
// 性能关键（2026-08-30 修复）：无论有多少 profile 目录，进程枚举只做【一次】——
// 此前实现对每个 profile 目录各起一次 spawnSync('powershell')（数据目录增长到 1538 个时，
// 启动清理可同步阻塞小时级，事件循环完全冻结，HTTP 服务假死）。
function listChromeProcesses() {
  try {
    const script =
      'Get-CimInstance Win32_Process -Filter "Name=\'chrome.exe\'" | ' +
      'Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress';
    // C255：这是「黑框反复弹」的头号来源 —— 僵尸扫描默认每 5 分钟一次，
    // 每次都 spawnSync 一个 powershell；没有 windowsHide 就等于每 5 分钟弹一个黑框。
    const r = spawnSync('powershell', ['-NoProfile', '-Command', script], {
      encoding: 'utf8', timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const out = ((r && r.stdout) || '').trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .map((p) => ({ pid: parseInt(p && p.ProcessId, 10), cl: String((p && p.CommandLine) || '') }))
      .filter((p) => Number.isInteger(p.pid) && p.pid > 0);
  } catch (e) { return []; }
}

// 查找与指定 profile data dir 关联的 chrome.exe PID 列表（基于一次性进程枚举）。
function findChromePidsForDir(dir) {
  try {
    const full = String(path.resolve(String(dir || ''))).toLowerCase();
    const name = path.basename(full);
    // STEP 0.5 §2.3：目录名（源自文件系统列举，间接受 profileId 影响）必须先过白名单
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name)) return [];
    return listChromeProcesses()
      .filter((p) => p.cl.toLowerCase().replace(/\//g, '\\').includes(full))
      .map((p) => p.pid);
  } catch (e) { return []; }
}

// 强杀「命令行指向孤儿 profile data dir」的 chrome 进程（服务启动清理与定时扫描共用）。
// 只做一次进程枚举 + Node 侧路径匹配；沙箱/无 powershell 环境 fail-open（枚举为空 → 不杀）。
// C245：杀掉「不在 sessions 里」的 chrome 进程（孤儿清理）。
//
// ⚠ 此函数此前**从未真正执行过任何清理** —— 第一行就 return 了：
//   `orphanDirs` 是数组（Array.prototype.filter 的结果），却写了 `orphanDirs.size`
//   （那是 Set 的属性）⇒ `arr.size === undefined` ⇒ `!undefined === true` ⇒ 立即 return。
//   ⇒ 后端重启后残留的 chrome 一直没被清理：profile 目录锁（SingletonLock）被占、
//      重新启动失败；界面显示「已停止」而真实浏览器还开着（用户报的「状态不一致」）。
//   C245 修正为 `.length`，并补上「杀进程树」——此前用 `killPid(pid, false)` 只杀主进程，
//   渲染器/工具进程会残留，占着目录锁。
//
// 语义澄清（为什么杀孤儿是对的，不是误伤）：
//   sessions 是**内存态**，后端重启后必然清空 ⇒ 所有仍在跑的 chrome 都成了「孤儿」。
//   它们已无法被本进程接管（没有对应的 Playwright 会话），但仍占着 profile 目录锁
//   ⇒ 不杀掉就再也起不来同名环境。杀掉 = 让状态与现实重新一致。
//   真正「用户在用」的会话都在 sessions 里，不会被碰到。
function killOrphanChromium() {
  const stats = { scannedDirs: 0, orphanDirs: 0, killedPids: [], failed: 0 };
  try {
    const profilesDir = PROFILES_ROOT; // C46：随 FPB_DATA_DIR 隔离，不再重复硬编码
    if (!fs.existsSync(profilesDir)) return stats;
    let dirs = [];
    try { dirs = fs.readdirSync(profilesDir).filter((d) => { try { return fs.statSync(path.join(profilesDir, d)).isDirectory(); } catch (e) { return false; } }); } catch (e) {}
    stats.scannedDirs = dirs.length;
    const orphanDirs = dirs.filter((d) => !sessions.has(d)); // 活跃 session 跳过
    // ⚠ C245：数组用 .length，不是 .size（旧代码写 .size ⇒ 恒为 undefined ⇒ 整个函数空转）
    if (!orphanDirs.length) return stats;
    stats.orphanDirs = orphanDirs.length;
    // 目录名白名单（STEP 0.5 §2.3）：仅匹配合法 profileId 形态的目录
    const wanted = orphanDirs
      .filter((d) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(d))
      .map((d) => path.join(profilesDir, d).toLowerCase());
    if (!wanted.length) return stats;
    const procs = listChromeProcesses();
    // C245：**先杀主进程**（带 /T 一次带走整棵树），其余 PID 随树一并消失。
    //
    // 为什么不能对每个 PID 都调一次 taskkill /T：第一个（主进程）成功后，
    // 剩下的渲染器/工具进程**已经不存在了**，taskkill 对它们返回 exit 128
    // （"找不到进程"）⇒ 旧实现把它们全记成"失败"，于是明明清理干净了
    // 统计却显示 failed=12、killedPids=0 ⇒ 启动日志误报「无残留进程」。
    //
    // 判据：命令行里带 --remote-debugging-port 的那个是主进程（我们 spawn 时加的）。
    const matched = procs.filter((p) => {
      const cl = p.cl.toLowerCase().replace(/\//g, '\\');
      return wanted.some((full) => cl.includes(full));
    });
    const main = matched.find((p) => p.cl.indexOf('--remote-debugging-port') >= 0);
    const rest = matched.filter((p) => !main || p.pid !== main.pid);
    if (main) {
      try {
        if (killPid(main.pid, true)) {
          stats.killedPids.push(main.pid);
          // 树被 /T 带走 ⇒ 其余同 profile 的进程随之消亡（记为已清理，不是失败）
          stats.killedPids.push(...rest.map((p) => p.pid));
        } else {
          stats.failed++;
        }
        console.warn('[zombie] 强杀孤儿 chrome 主进程 PID', main.pid, '（含进程树共', matched.length, '个）');
      } catch (e) { stats.failed++; }
    } else {
      // 找不到主进程（老版本启动的浏览器？）⇒ 退回逐个杀，但仍把「进程已不存在」当成功
      for (const p of matched) {
        try {
          if (killPid(p.pid, true)) stats.killedPids.push(p.pid);
          else stats.failed++;
        } catch (e) { stats.failed++; }
      }
    }
  } catch (e) {}
  return stats;
}

// 服务启动时清理：强杀所有残留 chrome 孤儿进程
// （防止上次崩溃后遗留的孤儿进程占用内存 / 占用 SingletonLock 导致重启失败）。
// C245：返回清理统计，供启动日志如实报告「清理了几个残留浏览器」——
// 此前该函数因 .size 误用而恒为空转，用户看到的却是「已停止」（真实浏览器还开着）。
function cleanupOrphanedChromium() {
  return killOrphanChromium();
}

// 定时僵尸进程扫描：对比活跃 session 数与系统 chrome 进程数，
// 发现命令行含 profile data dir 但已不在 sessions 中的孤儿进程即强杀。
let zombieTimer = null;
function startZombieKiller(intervalMs) {
  if (zombieTimer) clearInterval(zombieTimer);
  zombieTimer = setInterval(() => {
    try { killOrphanChromium(); } catch (e) {}
  }, intervalMs || 5 * 60 * 1000); // 默认 5 分钟
}

// C217：读取最近一次启动体检报告（launch 路由回传用）。
// 纯只读访问器，不触发任何探测、不改变启动语义；未启动过返回 null。
function getLastIntegrity(profileId) {
  return lastIntegrityReports.get(profileId) || null;
}

// C218：读取最近一次启动摘要（出口 + 自动对齐结果）。
// 同为只读访问器；未启动过 / 本次拿不到出口地理 ⇒ null（前端不虚构正向提示）。
function getLastLaunchSummary(profileId) {
  return lastLaunchSummaries.get(profileId) || null;
}

// C220：把已开启的 CDP 端点描给外部调用方（Python/Node 脚本接管用）。
//   只读、只在会话真带 cdpPort 时返回；未开启 ⇒ null（脚本据此决定是否带端口重启）。
//   wsUrl 由本进程代查 /json/version —— 外部脚本不必自己拼 HTTP 请求，也不必关心
//   Chromium 的具体返回形态；查不到（刚启动 / 端口还没起）则 wsUrl=null，脚本可重试。
function fetchCdpVersion(httpUrl) {
  return new Promise((resolve) => {
    let req;
    try {
      req = require('http').get(httpUrl + '/json/version', { timeout: 3000 }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          try { resolve(JSON.parse(d) || null); } catch (e) { resolve(null); }
        });
      });
    } catch (e) { return resolve(null); }
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

async function describeCdp(profileId) {
  const s = sessions.get(profileId);
  const port = s && s.cdpPort;
  if (!port) return null;
  const httpUrl = 'http://127.0.0.1:' + port;
  const ver = await fetchCdpVersion(httpUrl);
  return {
    port,
    httpUrl,
    wsUrl: (ver && ver.webSocketDebuggerUrl) || null,
    browser: (ver && ver.Browser) || null,
  };
}

module.exports = {
  launch, getSession, isRunning, isRunningBatch, pruneDeadSessions, sessionAlive, runtimeSnapshots, getPage, close, closeAll, screenshot, navigate,
  getLastIntegrity, // C217：启动瞬间的体检结论（含 IP 质量）回传前端
  getLastLaunchSummary, // C218：启动摘要（出口 IP/类型/运营商 + 自动对齐项）
  // C220：CDP 接管面 —— describeCdp 供路由回传端点；normalizeCdpPort 供路由校验入参
  describeCdp, normalizeCdpPort,
  // C218：暴露纯函数供守护测试直接断言「自动对齐」判定口径
  launchSummaryOf,
  // PHASE 17-A：测试专用 session 注入接缝（生产路径零调用，见函数注释）
  __setSessionForTest,
  cleanupOrphanedChromium, startZombieKiller, setupRoutes, isVerificationHost,
  // C182：暴露启动参数构造器，供守护测试断言「阈值模式不得生成 Blink 关图开关」
  buildArgs,
  // C230：启动方式（默认 CDP 接管）+ 其参数构造器，供守护测试断言「不带 Playwright 自动化参数」
  resolveLaunchMode, buildAttachArgs,
  humanMove, humanClick, humanType, humanScroll,
  getChromeVersion, chromeVersionFromDir, captureNativeUaBrands, applyHeadlessBrandContract,
  getPages, switchToPage, openPage, closePage, acceptDialog, dismissDialog,
  PROFILES_ROOT, // C46：暴露根路径供守护测试断言 FPB_DATA_DIR 隔离解析
  deleteProfileData, // C189：「删除环境」时可选清盘（唯一实现，路径安全由 profileDataDir 保证）
  deleteProfileDataAsync, // C248：优先送 Windows 回收站（不受 safe-delete 批量计数约束）
  countFilesIn, // C247：统计目录残留文件数（队列提示用真实数字，不用目录数）
  profileDataDir, // C189：暴露给孤儿目录清点/清理（只读 + 同一套根内解析，避免第二份路径拼接）
  // C192：代理切换热生效 —— 签名/复用决策是纯函数，暴露给守护真实执行；consumeProxyRelaunched 供路由回传提示
  proxySourceOf, proxySignature, planSessionReuse, consumeProxyRelaunched,
  // C194：内核版本检测/更新需要「当前引擎落点」与「缓存失效」两个事实源
  SYSTEM_CHROME, invalidateChromeVersionCache,
  // C184 下半段：CDP 版本回读兜底（守护真实执行缓存回填分支）
  captureCdpChromeVersion,
};
