'use strict';
// C258 — 「夹具站端口写死」守护
//
// 真事故（2026-12-11）：回归里 testAgentPhase{5,22,23,31} 整批「无统计行」9.8s 假红，
//   起初被归因为「测试夹具 EPERM C:\WINDOWS\temp + viewport 起不来」。实际根因是
//   server/test-site/server.js 写死端口 9555，而该端口落在 **Windows 动态保留段**内：
//     netsh int ipv4 show excludedportrange protocol=tcp
//       → 9079~9278 / 9333~9432 / 9453~9552 / **9553~9652** / 9653~9752 / 9871~10070
//   绑 127.0.0.1 与 0.0.0.0 都回 listen EACCES ⇒ 夹具站起不来（C257b 已让它显式报错退出）。
//   该保留段**随系统重启/网络配置漂移**（文件头当年写的是「避开 8446~9061」）⇒
//   任何写死端口都只是「暂时没被保留」。根治 = 端口单一事实源 + 环境变量覆盖。
//
// 判据：
//   A 事实源形状：port.js 导出整数 PORT + BASE，且 BASE 与 PORT 自洽。
//   B 环境变量覆盖真实生效（不是文档承诺）：改 TEST_SITE_PORT 后重新 require 必须换端口。
//   C 静态：夹具侧文件里不得再写死端口 —— 除 port.js 事实源与「后端自身端口」
//     （8787 / 7788，与夹具站无关）之外，任何 `localhost:<port>` / `portOpen(<port>)` /
//     `const PORT = <port>` 都是回归。扫描器自带反向咬（合成样本必须命中），
//     否则「扫不到」可能只是扫描器坏了，真空绿。
//   D 委托：三个消费方（夹具站 / 启动助手 / mock planner）都必须从事实源取端口。
//   E 宿主可绑：当前默认端口在这台机器上必须能 bind（EACCES ⇒ 又漂进保留段，红；
//     EADDRINUSE ⇒ 端口本身可用、只是被占，算过；但默认值不许选常驻占用端口，见 A4）。
//   F 失败显式：夹具站监听失败必须打出 exit 1 + EACCES 归因提示（C257b 不回归）。

const fs = require('fs');
const net = require('net');
const path = require('path');

const SERVER_DIR = path.resolve(__dirname, '..');
const PORT_MOD = path.join(SERVER_DIR, 'test-site', 'port.js');
const PORT_REL = path.join('test-site', 'port.js');

// 与夹具站无关的应用自身端口：允许以字面量出现（后端 8787 / Phase4 的后端 7788）。
const APP_PORTS = new Set([8787, 7788]);

// 夹具侧文件清单：凡是要起夹具站或访问夹具站的，都必须在册且从事实源取端口。
const FIXTURE_FILES = [
  'test-site/server.js',
  'scripts/_testSite.js',
  'agent/provider.mock.js',
  'scripts/testAgentPhase2.js',
  'scripts/testAgentPhase3.js',
  'scripts/testAgentPhase4.js',
  'scripts/testAgentPhase5.js',
  'scripts/testAgentPhase22.js',
  'scripts/testAgentPhase23.js',
  'scripts/testAgentPhase31.js',
  'scripts/test_c108_mock_planner_contract.js',
  'scripts/test_c152_nav_landing_evidence.js',
  'scripts/test_phase15_recover.js',
];

let pass = 0;
let fail = 0;
const reds = [];

function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; reds.push(name + (detail ? ' :: ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' :: ' + detail : '')); }
}

// ── 扫描器（提成纯函数是为了能对它做反向咬）──────────────────────────────────
// 命中写死端口的三种常见写法。用捕获组把端口还给调用方，便于给出证据。
const HARDCODED_RE = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{2,5})\b|portOpen\(\s*(\d{3,5})\s*\)|const\s+PORT\s*=\s*(\d{2,5})\s*;/g;

function scanHardcodedPorts(text) {
  const hits = [];
  let m;
  HARDCODED_RE.lastIndex = 0;
  while ((m = HARDCODED_RE.exec(text)) !== null) {
    hits.push({ at: m.index, port: Number(m[1] || m[2] || m[3]), text: m[0] });
  }
  return hits;
}

// 夹具侧只允许「后端自身端口」以字面量出现。
function scanFixtureViolations(text) {
  return scanHardcodedPorts(text).filter((h) => !APP_PORTS.has(h.port));
}

(async () => {
  console.log('=== C258 夹具站端口单一事实源 ===');

  // ── A 事实源形状 ──────────────────────────────────────────────────────────
  ok('A1 存在 server/test-site/port.js', fs.existsSync(PORT_MOD));
  const mod = require(PORT_MOD);
  ok('A2 PORT 是合法整数端口', Number.isInteger(mod.PORT) && mod.PORT > 1023 && mod.PORT < 65536, 'got=' + mod.PORT);
  ok('A3 BASE 与 PORT 自洽', mod.BASE === 'http://localhost:' + mod.PORT, 'got=' + mod.BASE);
  ok('A4 默认端口 18555（换默认值须同步改本断言并说明理由）',
    mod.PORT === 18555 || !!process.env.TEST_SITE_PORT, 'got=' + mod.PORT);

  // ── B 环境变量覆盖真实生效 ────────────────────────────────────────────────
  const prevEnv = process.env.TEST_SITE_PORT;
  const prevCache = require.cache[PORT_MOD];
  try {
    process.env.TEST_SITE_PORT = '18231';
    delete require.cache[PORT_MOD];
    const overridden = require(PORT_MOD);
    ok('B1 TEST_SITE_PORT 覆盖真实生效（重新 require 后 PORT=18231）', overridden.PORT === 18231, 'got=' + overridden.PORT);
    ok('B2 覆盖后 BASE 同步', overridden.BASE === 'http://localhost:18231', 'got=' + overridden.BASE);
  } finally {
    if (prevEnv === undefined) delete process.env.TEST_SITE_PORT; else process.env.TEST_SITE_PORT = prevEnv;
    delete require.cache[PORT_MOD];
    if (prevCache) require.cache[PORT_MOD] = prevCache;
  }

  // ── C 静态：夹具侧无写死端口（扫描器先自证不真空）──────────────────────────
  const biteSample = "targetUrl: 'http://localhost:9555/form', portOpen(9555), const PORT = 9555;";
  const biteHits = scanHardcodedPorts(biteSample);
  ok('C1 扫描器反向咬：合成样本必须命中 3 处（否则真空绿）', biteHits.length === 3, 'got=' + biteHits.length);
  ok('C2 扫描器反向咬：写死夹具端口命中 / 后端自身端口放行 / 注释里的数字不算命中',
    scanFixtureViolations("const x = 'http://localhost:18080/form'; // 9555 只是注释里的数字").length === 1 &&
    scanFixtureViolations("const o = { base: 'http://localhost:8787' };").length === 0 &&
    scanFixtureViolations("const b = 'http://localhost:16555/x';").length === 1);

  const offenders = [];
  for (const rel of FIXTURE_FILES) {
    const abs = path.join(SERVER_DIR, rel);
    if (!fs.existsSync(abs)) { offenders.push(rel + ' (缺失)'); continue; }
    const hits = scanFixtureViolations(fs.readFileSync(abs, 'utf8'));
    if (hits.length) offenders.push(rel + ' → ' + hits.map((h) => h.text).join(' , '));
  }
  ok('C3 夹具侧 ' + FIXTURE_FILES.length + ' 个文件零写死端口', offenders.length === 0, offenders.join(' | '));

  // 历史值 9555 不得以任何形式残留在夹具侧（含注释里的「端口 9555」式说明已改为归因叙述）。
  const stale = FIXTURE_FILES.filter((rel) => {
    const abs = path.join(SERVER_DIR, rel);
    return fs.existsSync(abs) && /9555/.test(fs.readFileSync(abs, 'utf8'));
  });
  ok('C4 夹具侧无 9555 残留', stale.length === 0, 'stale: ' + stale.join(','));

  // ── D 委托：消费方必须从事实源取 ───────────────────────────────────────────
  const fixtureSrc = fs.readFileSync(path.join(SERVER_DIR, 'test-site', 'server.js'), 'utf8');
  const helperSrc = fs.readFileSync(path.join(SERVER_DIR, 'scripts', '_testSite.js'), 'utf8');
  const mockSrc = fs.readFileSync(path.join(SERVER_DIR, 'agent', 'provider.mock.js'), 'utf8');
  ok('D1 夹具站从 ./port 取端口', /require\(['"]\.\/port['"]\)/.test(fixtureSrc) && /const\s*\{\s*PORT\s*\}\s*=\s*require/.test(fixtureSrc));
  ok('D2 启动助手从 ../test-site/port 取端口',
    /require\(['"]\.\.\/test-site\/port['"]\)/.test(helperSrc) && /const\s*\{\s*PORT\s*\}\s*=\s*require/.test(helperSrc));
  ok('D3 mock planner 从 ../test-site/port 取 BASE',
    /BASE:\s*TEST_SITE_BASE/.test(mockSrc) && /TEST_SITE_BASE\s*\+\s*['"]\/form['"]/.test(mockSrc));
  const agentSuites = FIXTURE_FILES.filter((f) => /testAgentPhase\d+\.js$/.test(f));
  const missing = agentSuites.filter((f) => !/require\(['"]\.\.\/test-site\/port['"]\)/.test(
    fs.readFileSync(path.join(SERVER_DIR, f), 'utf8')));
  ok('D4 七个 agent 套件全部改成从事实源取端口', agentSuites.length === 7 && missing.length === 0,
    'count=' + agentSuites.length + ' missing: ' + missing.join(','));

  // ── E 宿主可绑（动态）─────────────────────────────────────────────────────
  const bindResult = await new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (e) => resolve({ code: (e && e.code) || 'ERR' }));
    srv.listen(mod.PORT, '127.0.0.1', () => {
      const actual = srv.address() && srv.address().port;
      srv.close(() => resolve({ code: 'OK', port: actual }));
    });
  });
  ok('E1 默认端口在当前宿主可绑（EACCES=漂进保留段 / EADDRINUSE=只是被占）',
    bindResult.code === 'OK' || bindResult.code === 'EADDRINUSE', 'got=' + bindResult.code);

  // ── F 失败显式（C257b 不回归）─────────────────────────────────────────────
  ok('F1 监听绑 loopback 且端口取自 PORT', /app\.listen\(PORT,\s*['"]127\.0\.0\.1['"]/.test(fixtureSrc));
  ok('F2 error 挂在 listen() 返回的 http.Server 上（不是 express app）',
    /const\s+srv\s*=\s*app\.listen\(/.test(fixtureSrc) && /srv\.on\(['"]error['"]/.test(fixtureSrc));
  ok('F3 监听失败 exit 1 且给出 EACCES 归因提示',
    /process\.exit\(1\)/.test(fixtureSrc) && /EACCES/.test(fixtureSrc) && /TEST_SITE_PORT/.test(fixtureSrc));

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + fail + ' ===');
  if (fail) { console.log('失败项:\n - ' + reds.join('\n - ')); process.exitCode = 1; }
})().catch((e) => {
  console.error('BROKEN:', (e && e.stack) || e);
  process.exit(2);
});
