'use strict';
// C256 — 「慢代理被误判成死代理」守护
//
// 真机事故（2026-12-11，环境 666，出口 91.32.53.244 德国）：
//   分层实测同一代理：TCP 0.43s → SOCKS5 应答 05 02 → 认证 01 00 → CONNECT 05 00，
//   全链路 2.7s；curl 经它取出口 IP：http 3.71s / https 4.07s ⇒ **完全可用**。
//   但产品报「代理出口不可达」，用户因此反复换 IP（换多少个都同样被判死）。
//
// 根因：fetchEgressIpViaProxy 把 attempt 预算(8000ms) 按策略数硬均分(4000ms)，
//   再拿同一个 4000ms 当「socks 握手 / TLS / HTTP GET」三段超时。而三段延迟极不均衡：
//   握手占 3–4s，TLS+GET 合计 <1.5s ⇒ 4000ms 正切在握手波动区间。
//
// 判据（两条，独立可咬）：
//   A 行为：一个「握手要 5s」的代理，443 端口拒绝、80 端口可用 ⇒ 必须解析出出口 IP。
//     旧实现（4000ms 均分）在 80 策略上也会超时 ⇒ 整体失败。
//   B 静态：不得再出现「attempt 预算 / 策略数」的均分写法（防回归到旧公式）。

const net = require('net');
const fs = require('fs');
const path = require('path');
const { listenSafe } = require('./lib_safe_port');

const PROXY_CHECKER = path.resolve(__dirname, '../proxyChecker.js');
const HANDSHAKE_DELAY_MS = 5000;   // 关键：>旧均分线 4000，<新策略预算 6400

let pass = 0;
let fail = 0;
const reds = [];

function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; reds.push(name + (detail ? ' :: ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' :: ' + detail : '')); }
}

// ── 假 SOCKS5 代理：443 立即拒绝，80 延迟 HANDSHAKE_DELAY_MS 后放行 ──────────
function startFakeSocks5() {
  const state = new Map();
  const live = new Set();          // 必须跟踪：否则 close() 回调会被活跃连接挂住
  const server = net.createServer((sock) => {
    live.add(sock);
    sock.on('close', () => live.delete(sock));
    let stage = 'greet';
    let buf = Buffer.alloc(0);
    let replied = false;
    state.set(sock, stage);
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 'greet') {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        buf = Buffer.alloc(0); stage = 'auth'; state.set(sock, stage);
        sock.write(Buffer.from([0x05, 0x02]));   // 要求用户名密码
        return;
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        const ulen = buf[1];
        const afterUser = 2 + ulen;
        if (buf.length < afterUser + 1) return;
        const plen = buf[afterUser];
        if (buf.length < afterUser + 1 + plen) return;
        buf = Buffer.alloc(0); stage = 'connect'; state.set(sock, stage);
        sock.write(Buffer.from([0x01, 0x00]));   // 认证通过
        return;
      }
      if (stage === 'connect') {
        if (buf.length < 10) return;
        const port = buf.readUInt16BE(buf.length - 2);
        buf = Buffer.alloc(0); stage = 'relay'; state.set(sock, stage);
        if (port === 443) {
          // 该代理不允许 443 ⇒ 快速拒绝（真实常见：只放行部分端口）
          sock.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          setTimeout(() => { try { sock.destroy(); } catch (e) {} }, 30);
          return;
        }
        // 80：握手慢 —— 这正是「慢代理」的形态
        setTimeout(() => {
          try {
            sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            stage = 'http'; state.set(sock, stage);
          } catch (e) {}
        }, HANDSHAKE_DELAY_MS);
        return;
      }
      if (stage === 'http' && !replied) {
        if (buf.indexOf('GET ') !== 0) return;
        replied = true;
        const body = JSON.stringify({ ip: '203.0.113.9' });
        sock.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ' +
          Buffer.byteLength(body) + '\r\nConnection: close\r\n\r\n' + body);
        setTimeout(() => { try { sock.end(); } catch (e) {} }, 30);
      }
    });
  });
  return listenSafe(server, '127.0.0.1').then((s) => {
    s.__live = live;
    return s;
  });
}

// 关闭假服务器：先销毁活跃 socket 再 close（不 await 回调，避免被半开连接挂住）
function shutdown(server) {
  try { (server.__live || new Set()).forEach((s) => { try { s.destroy(); } catch (e) {} }); } catch (e) {}
  try { server.close(); } catch (e) {}
}

(async () => {
  console.log('=== C256 慢代理预算守护 ===\n');

  const server = await startFakeSocks5();
  const port = server.address().port;
  console.log('假代理监听 127.0.0.1:' + port + '（443 拒绝 / 80 握手 ' + HANDSHAKE_DELAY_MS + 'ms）\n');

  const pc = require(PROXY_CHECKER);
  const proxy = { type: 'socks5', server: '127.0.0.1:' + port, username: 'u', password: 'p' };

  console.log('── A 行为：慢握手代理必须仍被判定为可用 ──');
  const t0 = Date.now();
  let res = null;
  let err = null;
  try {
    res = await pc.checkProxy(proxy);
  } catch (e) {
    err = e;
  }
  const elapsed = Date.now() - t0;
  console.log('  实测耗时 ' + elapsed + 'ms  结果=' + (res ? JSON.stringify(res).slice(0, 120) : 'FAIL ' + (err && err.message || '').slice(0, 160)));
  ok('A1 握手 ' + HANDSHAKE_DELAY_MS + 'ms 的代理未被误判为不可达', !!res && res.ok === true,
    err ? (err.message || '').slice(0, 200) : 'res=' + JSON.stringify(res));
  ok('A2 解析出的出口 IP 正确', !!res && res.ip === '203.0.113.9', 'ip=' + (res && res.ip));
  ok('A3 未落入「出口不可达」错误分类', !err || !/不可达/.test(String(err.message || '')), err && err.message);

  // 反向判据：真死代理必须仍然快速失败（不能被本修复改成「永远等待」）
  console.log('\n── A4 反向：真死代理仍须失败（不得因放宽而永不返回） ──');
  const dead = net.createServer(() => {});
  await listenSafe(dead, '127.0.0.1');
  const deadProxy = { type: 'socks5', server: '127.0.0.1:' + dead.address().port, username: 'u', password: 'p' };
  const tDead = Date.now();
  // checkProxy 的契约是**永不抛错**：失败返回 { ok:false, ip:null, error }。
  let deadRes = null;
  try { deadRes = await pc.checkProxy(deadProxy, { budgetMs: 9000 }); } catch (e) { deadRes = { threw: String(e.message || e) }; }
  const deadMs = Date.now() - tDead;
  ok('A4 无应答代理必须判为不可用（ok:false，或抛错）',
    !!deadRes && (deadRes.ok === false || deadRes.threw), 'res=' + JSON.stringify(deadRes && { ok: deadRes.ok }));
  ok('A5 且不突破给定预算（≤ 预算+3s 容差）', deadMs <= 12000, 'elapsed=' + deadMs + 'ms');
  try { dead.close(); } catch (e) {}

  // ── B 静态：公式不得退回「attempt / 策略数」均分 ──────────────────────────
  console.log('\n── B 静态：阶段预算公式 ──');
  const src = fs.readFileSync(PROXY_CHECKER, 'utf8');
  ok('B1 不得再出现「attempt(预算) / 策略数」均分写法',
    !/EGRESS_ATTEMPT_MS\s*\)\s*\/\s*strategies\.length/.test(src) &&
    !/perStrategyMs\s*=\s*Math\.max\(1500/.test(src),
    'found legacy perStrategyMs formula');
  ok('B2 必须存在策略截止时间原语 strategyDeadline', /const\s+strategyDeadline\s*=\s*Date\.now\(\)\s*\+\s*strategyMs/.test(src));
  ok('B3 socks 握手超时必须取自剩余量 leftMs()',
    /SocksClient\.createConnection\(\{[\s\S]{0,400}?timeout:\s*leftMs\(\)/.test(src), 'socks timeout not from leftMs');
  ok('B4 TLS 与 GET 也必须取剩余量（不得各拿满额）',
    /tlsOver\(info\.socket,\s*IPIFY\.host,\s*leftMs\(\)\)/.test(src) &&
    /httpGetOverSocket\(sock,\s*IPIFY\.host,\s*IPIFY\.path,\s*leftMs\(\)\)/.test(src));
  ok('B5 策略预算必须同时受 0.8×attempt 与「attempt 剩余」双重约束（不得超预算）',
    /Math\.min\(Math\.floor\(attemptBudget\s*\*\s*0\.8\),\s*remainAttempt\)/.test(src));
  ok('B6 必须有 attempt 级截止时间（两策略共享同一份预算）',
    /const\s+attemptDeadline\s*=\s*Date\.now\(\)\s*\+\s*attemptBudget/.test(src));

  shutdown(server);

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + fail + ' ===');
  if (fail) { console.log('失败项:\n - ' + reds.join('\n - ')); process.exitCode = 1; }
})().catch((e) => {
  console.error('BROKEN:', e && e.stack || e);
  process.exit(2);
});
