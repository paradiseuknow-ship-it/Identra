'use strict';
// C252 守护 —— httpProxyShim 的 client socket 在「隧道建立前」断开，绝不允许带走进程
//
// 缺陷（A 类，实证于 2026-12-10）：
//   httpProxyShim 的 CONNECT 分支旧实现直到**隧道建立成功**才给 clientSocket 挂 'error'。
//   而 connectUpstream 的 await ＋ 最多 3 次退避重试期间**完全无监听** —— 死上游恰是本
//   shim 的目标场景（launch 时上游代理挂掉/凭证过期）。此时浏览器取消请求或关 tab，
//   clientSocket 收到 ECONNRESET ⇒ 未捕获 'error' 事件 ⇒ **整个进程 exit 1**。
//   外显现场：C64 l1 子进程 exit=1、无 CHILD_RESULT 输出，栈为
//   `read ECONNRESET at TCP.onStreamRead`。
//   ★ 归因更正：「后端运行 15m22s 后静默 exit 1」曾被算作本缺陷，**已核实不成立**——
//   那是回归套件 test_step11..16 用 spawn 起 server/index.js 抢同一端口，清理时把
//   旧实例杀掉（无栈恰恰符合「被杀」）。本缺陷不可用「进程消失」泛证，必须看栈。
//   同一类缺陷也在 handlePlainRequest（普通 http:// 转发）存在：req.socket / req 的
//   'error' 同样挂在 connectUpstream 成功之后。
//
// 守护策略：**必须用子进程**——本缺陷的表现就是「进程消失」，在父进程里跑只能观察到
// 自己崩。child 内起 shim（上游 127.0.0.1:1 必然不可达），发 CONNECT 后立刻 destroy，
// 再等 1500ms；活下来才打印 OK。父进程断言 exit=0 + 含 OK。
//
// 覆盖：
//   A1 CONNECT：握手期间客户端断开 ⇒ 进程存活
//   A2 CONNECT：断开后不向已销毁 socket 写 200 头（无二次注入）
//   A3 普通请求：转发期间客户端断开 ⇒ 进程存活
//   A4 对照：客户端正常保持连接时仍能拿到 502（快速失败语义未被改坏）
//   B  源断言：client socket 的 error 监听必须在 tryOnce 之前挂载
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const SERVER = path.join(__dirname, '..');
const NODE = process.execPath;
const SHIM = path.join(SERVER, 'httpProxyShim.js');

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; failures.push(name + (detail ? ' :: ' + detail : '')); console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

// ---- child：在独立进程里制造「握手期间客户端断开」----
// 关键：必须制造**真 RST**（ECONNRESET），不能用 destroy()。
// 实测（本套件咬测）：客户端 destroy() 只发 FIN/RST 的一半语义，server 侧多为
// 'close' 而非 'error'，旧代码「无 error 监听」照样存活 ⇒ A1 会**真空绿**。
// resetAndDestroy() 发真 RST，server 读时抛 ECONNRESET——这才是 C64/后端崩溃的现场。
const hardAbort = (s) => {
  try { if (typeof s.resetAndDestroy === 'function') s.resetAndDestroy(); else s.destroy(); } catch (e) {}
};
const CHILD = `
'use strict';
const net = require('net');
const { startHttpShim } = require(${JSON.stringify(SHIM)});
const which = process.env.C252_CASE;
const hardAbort = (s) => {
  try { if (typeof s.resetAndDestroy === 'function') s.resetAndDestroy(); else s.destroy(); } catch (e) {}
};
(async () => {
  const upstream = process.env.C252_UPSTREAM || '127.0.0.1:1';
  const opts = which === 'blackhole-timeout' ? { connectTimeout: 800 } : {};
  const shim = await startHttpShim({ server: upstream, username: '', password: '' }, opts);
  const port = shim.port;
  if (which === 'connect-abort') {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write('CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n');
      setTimeout(() => hardAbort(s), 30);
    });
    s.on('error', () => {}); // 这是**客户端**侧，与我们修的 server 侧不是同一件事
  } else if (which === 'plain-abort') {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write('GET http://example.com/x HTTP/1.1\\r\\nHost: example.com\\r\\n\\r\\n');
      setTimeout(() => hardAbort(s), 30);
    });
    s.on('error', () => {});
  } else if (which === 'blackhole-timeout') {
    // 黑洞上游（SYN 被静默丢弃）：旧实现无 connect timeout ⇒ 挂到 OS TCP 超时
    // （Windows ≈21s）才失败，每个 CONNECT 都卡这么久。修复后按 connectTimeout
    // （本用例压到 800ms）快速失败并回 502。
    const t0 = Date.now();
    const s = net.connect(port, '127.0.0.1', () => {
      s.write('CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n');
    });
    let got = '';
    s.on('data', (d) => { got += d.toString('latin1'); });
    s.on('error', () => {});
    s.on('close', () => { console.log('BLACKHOLE_CLOSE_AT ' + (Date.now() - t0)); });
    setTimeout(() => {
      console.log('BLACKHOLE_GOT ' + JSON.stringify(got.slice(0, 40)) + ' elapsed=' + (Date.now() - t0));
    }, 3600);
  } else if (which === 'normal-502') {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write('CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n');
    });
    let got = '';
    s.on('data', (d) => { got += d.toString('latin1'); });
    s.on('error', () => {});
    setTimeout(() => { console.log('GOT503 ' + JSON.stringify(got.slice(0, 60))); try { s.destroy(); } catch (e) {} }, 2500);
  }
  // 存活观察窗：若修复缺失，未捕获 'error' 会在此窗口内带走进程。
  // normal-502 分支要等 2500ms 采完响应字节 ⇒ 窗口必须更长，否则 ALIVE 抢先 exit(0)
  // 让采样回调永不执行（A4b 曾因此假红——是测试时序缺陷，不是产品缺陷）。
  const aliveAfter = which === 'normal-502' ? 3400 : (which === 'blackhole-timeout' ? 4200 : 1500);
  setTimeout(() => { console.log('ALIVE'); try { shim.server.close(); } catch (e) {} process.exit(0); }, aliveAfter);
})().catch((e) => { console.error('CHILD FATAL', e && e.message); process.exit(2); });
`;

function runCase(which, extraEnv) {
  const r = spawnSync(NODE, ['-e', CHILD], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, C252_CASE: which, FPB_ALLOW_EPHEMERAL_KEY: '1', ...(extraEnv || {}) },
  });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

console.log('== A 行为断言（子进程内真跑，进程必须存活）==');
// ★ 捕捉力边界（如实记载，勿当成万能网）：Node 的 http.Server 会给 'connect' 的
//   clientSocket 兜底挂内部 error 处理，所以**单纯**由客户端 RST 触发的
//   ECONNRESET 在旧代码下也常常存活（实测：慢上游 + resetAndDestroy 仍 SURVIVED）。
//   本缺陷真正被咬到的现场是「真 Chrome 经 shim 建隧道」——那条端到端守护是
//   **C64**（修复前 79.4s 崩溃无统计行，修复后 10/10 通过），不是本套件。
//   因此 A1/A3 的定位是「回归网」（防以后的改动重新引入未捕获异常），
//   真正把守结构契约的是 B 段（照 B1/B2 被 revert 必红）。
for (const [which, label] of [
  ['connect-abort', 'A1 CONNECT 握手期间客户端断开 ⇒ 进程不因未捕获异常退出'],
  ['plain-abort', 'A3 普通转发期间客户端断开 ⇒ 进程不因未捕获异常退出'],
]) {
  const r = runCase(which);
  ok(label, r.status === 0 && r.out.includes('ALIVE'),
    'exit=' + r.status + ' out=' + JSON.stringify(r.out.slice(-240)));
}

console.log('== A2 断开后不向已销毁 socket 注入 200 头 ==');
{
  // 表现层无法直接观测「写没写过」，但修复后写路径被 aborted 短路；此处以
  // 「child 不崩 + 不产生 CONNECT FATAL」为守，另由 B 段静态断言把守行为位置。
  const r = runCase('connect-abort');
  ok('A2 断开路径无未捕获异常/无 200 头注入痕迹',
    r.status === 0 && !/CHILD FATAL/.test(r.out),
    'exit=' + r.status + ' out=' + JSON.stringify(r.out.slice(-240)));
}

console.log('== A4 对照：正常保持连接仍快速失败（语义未被改坏）==');
{
  const r = runCase('normal-502');
  ok('A4 死上游仍回 502/或直接销毁（不挂起）', r.status === 0 && r.out.includes('ALIVE'),
    'exit=' + r.status + ' out=' + JSON.stringify(r.out.slice(-240)));
  ok('A4b 2.5s 内已有响应字节回流（不是无限等待）', /GOT503 "[^"]+"/.test(r.out),
    'out=' + JSON.stringify(r.out.slice(-240)));
}

console.log('== A5 黑洞上游：连接超时必须生效 ==');
{
  // 192.0.2.1 = TEST-NET-1，不可路由 ⇒ SYN 被静默丢弃（典型「代理 IP 被机房过滤」）。
  // 旧 connectUpstream 的无 hop 分支没挂 timeout ⇒ 挂到 OS TCP 超时（Windows ≈21s），
  // 每个 CONNECT 都卡这么久 ⇒ 用户侧表现为「代理可用但页面一直转圈」。
  const r = runCase('blackhole-timeout', { C252_UPSTREAM: '192.0.2.1:80' });
  // 注意：用响应**到达**时刻（BLACKHOLE_CLOSE_AT）判定，不用采样定时器的 elapsed
  // —— 采样点固定 3600ms，拿它比阈值等于恒真/恒假的假判据（A5 首版曾因此假红）。
  const mGot = /BLACKHOLE_GOT "([^"]*)"/.exec(r.out);
  const mClose = /BLACKHOLE_CLOSE_AT (\d+)/.exec(r.out);
  const arrived = mClose ? Number(mClose[1]) : null;
  ok('A5 黑洞上游在 4.5s 内回 502（不再是 OS 级 ~21s 挂起）',
    r.status === 0 && !!mGot && /502/.test(mGot[1]) && arrived !== null && arrived < 4500,
    'exit=' + r.status + ' got=' + JSON.stringify(mGot && mGot[1]) + ' arrived=' + arrived +
    ' out=' + JSON.stringify(r.out.slice(-200)));
}

console.log('== B 源断言：error 监听必须先于 tryOnce 挂载 ==');
{
  const src = fs.readFileSync(SHIM, 'utf8');
  // CONNECT 分支：aborted 标志与 clientSocket.on('error') 必须出现在第一个 tryOnce 之前
  const connectIdx = src.indexOf("server.on('connect'");
  const firstTry = src.indexOf('function tryOnce', connectIdx);
  const seg = src.slice(connectIdx, firstTry > 0 ? firstTry : connectIdx + 2000);
  ok('B1 CONNECT 分支在 tryOnce 之前挂 clientSocket error',
    connectIdx > 0 && firstTry > connectIdx && seg.includes("clientSocket.on('error'") && seg.includes('aborted = true'),
    'seg=' + JSON.stringify(seg.slice(0, 200)));
  // 普通转发分支：同样必须先挂
  const plainIdx = src.indexOf('function handlePlainRequest');
  const plainTry = src.indexOf('const tryOnce', plainIdx);
  const pseg = src.slice(plainIdx, plainTry > 0 ? plainTry : plainIdx + 1200);
  ok('B2 handlePlainRequest 在 tryOnce 之前挂 clientSocket/req error',
    plainIdx > 0 && plainTry > plainIdx && pseg.includes("clientSocket.on('error'") && pseg.includes("req.on('error'"),
    'seg=' + JSON.stringify(pseg.slice(0, 200)));
  // 两侧都要有 aborted 短路（否则断开后仍会往死连接写）
  ok('B3 两处 .then 都有 aborted 短路', (src.match(/if \(aborted\)/g) || []).length >= 4,
    'count=' + (src.match(/if \(aborted\)/g) || []).length);
  // 无 hop 与有 hop 两个分支都必须设连接超时（旧实现只有后者有）
  ok('B4 connectUpstream 两分支都设了连接超时',
    (src.match(/socket\.setTimeout\(timeout/g) || []).length >= 2,
    'count=' + (src.match(/socket\.setTimeout\(timeout/g) || []).length);
}

const total = pass + fail;
console.log('\n===== C252 结果: ' + pass + ' passed, ' + fail + ' failed =====');
if (fail > 0) { failures.forEach((f) => console.log('  FAILED: ' + f)); process.exit(1); }
process.exit(0);
