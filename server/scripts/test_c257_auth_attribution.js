'use strict';
/*
 * C257 —— 代理故障**归因**守护：不得把「服务端应答异常」误报成「凭据过期」。
 *
 * 真实缺陷（2026-12-11，环境 AAA888，代理 151.246.214.106:6812）：
 *   SOCKS5 认证**通过**（服务端回 01 00；对照填错凭证回 01 01），
 *   但隧道阶段回非标准应答（版本字节 01 而非 05）⇒ socks 库抛
 *   `internal error (this should not happen)`；同一端口用 HTTP CONNECT 打回 407。
 *   旧判据 `AUTH_REJECTED_RE = /Socks5 Authentication failed|\b407\b|.../` 让 407 覆盖
 *   了 SOCKS5 侧的协议异常证据 ⇒ 结论「账号/密码已过期」。用户据此反复换账号、换 IP，
 *   全部无效（认证本来是通的），与 C256「把慢判成死」属于同一类错误：**归因指错方向**。
 *
 * 本守护用**同一个假服务端**按首字节分流（0x05 ⇒ SOCKS5；'C' ⇒ HTTP CONNECT），
 * 精确复刻生产代码对同一端口发两种协议的行为。
 */

const net = require('net');
const fs = require('fs');
const path = require('path');
const { listenSafe } = require('./lib_safe_port');

const pc = require(path.join(__dirname, '..', 'proxyChecker.js'));

let pass = 0;
let fail = 0;
const reds = [];
function ok(name, cond, evidence) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; reds.push(name + (evidence ? ' :: ' + evidence : '')); console.log('  ✗ ' + name + (evidence ? ' :: ' + evidence : '')); }
}

/**
 * mode:
 *   'anomaly'    —— SOCKS5 认证通过(01 00) 但 CONNECT 回非标准字节 01 01；HTTP 回 407
 *   'authfail'   —— SOCKS5 认证直接拒绝(01 01)；HTTP 回 407
 *   'http407'    —— 只走 HTTP 协议的场景，HTTP 回 407
 */
function startFakeProxy(mode) {
  const socks = [];
  const server = net.createServer((sock) => {
    socks.push(sock);
    let buf = Buffer.alloc(0);
    let stage = 'first';
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'first') {
        if (buf[0] === 0x05) {
          // SOCKS5 问候请求：VER NMETHODS METHODS...  ⇒ 回「要求用户名密码」并直接进入认证态
          if (buf.length < 2) return;
          const nm = buf[1];
          if (buf.length < 2 + nm) return;
          sock.write(Buffer.from([0x05, 0x02]));
          stage = 'auth';
          buf = buf.slice(2 + nm);
          if (!buf.length) return;
          // 粘包时继续走下面同一分支的状态机
        } else if (buf[0] === 0x43 /* 'C' of CONNECT */) {
          const text = buf.toString('latin1');
          if (/\r\n\r\n/.test(text)) {
            sock.write(
              'HTTP/1.1 407 Proxy Authentication Required\r\n' +
              'Proxy-Authenticate: Basic realm="proxy"\r\n' +
              'Content-Length: 0\r\n\r\n'
            );
            stage = 'http-done';
          }
          return;
        } else {
          return;
        }
      }
      if (stage === 'auth') {
        // 认证请求：VER(1) ULEN(1) U PASSWD...
        const ulen = buf[1];
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen];
        if (buf.length < 2 + ulen + 1 + plen) return;
        if (mode === 'authfail') {
          // 规范路径：认证被拒 ⇒ 库会抛 'Socks5 Authentication failed'
          sock.write(Buffer.from([0x01, 0x01]));
          stage = 'dead';
        } else {
          // 认证通过
          sock.write(Buffer.from([0x01, 0x00]));
          stage = 'connect';
        }
        buf = Buffer.alloc(0);
        return;
      }
      if (stage === 'connect') {
        // 精确复刻真实服务端行为（探针实测）：只回 2 字节，版本字节是 0x01 而非标准的 0x05，
        // 随后关闭连接 ⇒ socks 库抛 `internal error (this should not happen)` / `Socket closed`。
        sock.write(Buffer.from([0x01, 0x01]));
        try { sock.end(); } catch (e) {}
        stage = 'dead';
        return;
      }
    });
  });
  return { server, socks };
}

async function expectFailure(fake, proxy, budgetMs) {
  const t0 = Date.now();
  let err = null;
  try { await pc.getEgressIp(proxy, { budgetMs }); } catch (e) { err = e; }
  return { err, ms: Date.now() - t0 };
}

(async () => {
  console.log('=== C257 代理故障归因守护 ===');

  // ── A 核心场景：认证通过 + 隧道应答异常 + HTTP 407 ─────────────────────
  {
    const { server, socks } = startFakeProxy('anomaly');
    await listenSafe(server, '127.0.0.1');
    const port = server.address().port;
    const proxy = { type: 'socks5', server: '127.0.0.1:' + port, username: 'u', password: 'p' };
    const { err, ms } = await expectFailure(null, proxy, 12000);
    const msg = String((err && err.message) || '');

    console.log('  A 场景错误原文： ' + msg.slice(0, 200));
    console.log('  A 场景耗时： ' + ms + 'ms');

    ok('A1 必须失败（该实例确实不可用）', !!err);
    ok('A2 结论必须是 protocol_anomaly 而不是凭据被拒',
      err && err.conclusion === 'protocol_anomaly', 'conclusion=' + (err && err.conclusion));
    ok('A3 authRejected 标志必须为 false（认证本来是通的）',
      err && err.authRejected === false, 'authRejected=' + (err && err.authRejected));
    ok('A4 文案不得出现「凭据被拒」', !/凭据被拒/.test(msg), msg.slice(0, 120));
    ok('A5 文案不得出现「密码已过期或无效」（那句会让用户去改密码）',
      !/密码已过期或无效/.test(msg), msg.slice(0, 120));
    ok('A6 文案必须说明「认证已通过」', /认证已通过/.test(msg), msg.slice(0, 120));
    ok('A7 文案必须给出正确出路「更换端口」', /更换端口/.test(msg), msg.slice(0, 120));
    ok('A8 文案必须明确「不是账号密码问题」也不是 IP 被封',
      /不是账号密码问题/.test(msg) && /不是 IP 被封/.test(msg), msg.slice(0, 160));
    ok('A9 证据里必须同时保留两种协议的失败原因（可审计）',
      Array.isArray(err && err.attempts) && err.attempts.length >= 2
      && err.attempts.some((a) => a.type === 'socks5') && err.attempts.some((a) => a.type === 'http'),
      'attempts=' + JSON.stringify((err && err.attempts || []).map((a) => a.type + ':' + a.kind)));
    ok('A10 至少有一条被归类为 protocol_anomaly',
      (err && err.attempts || []).some((a) => a.kind === 'protocol_anomaly'));

    for (const s of socks) { try { s.destroy(); } catch (e) {} }
    try { server.close(); } catch (e) {}
  }

  // ── B 回退守护：真正的凭据拒绝仍必须判凭据（C250 行为不得回退）────────
  {
    const { server, socks } = startFakeProxy('authfail');
    await listenSafe(server, '127.0.0.1');
    const port = server.address().port;
    const proxy = { type: 'socks5', server: '127.0.0.1:' + port, username: 'bad', password: 'bad' };
    const { err } = await expectFailure(null, proxy, 8000);
    const msg = String((err && err.message) || '');
    console.log('  B 场景错误原文： ' + msg.slice(0, 160));
    ok('B1 SOCKS5 认证失败必须判为凭据被拒（C250 语义保留）',
      err && err.conclusion === 'credentials_rejected', 'conclusion=' + (err && err.conclusion));
    ok('B2 且文案必须直说更新凭据', /更新代理凭据/.test(msg), msg.slice(0, 120));
    ok('B3 且不得被误标为协议异常', !/服务端应答异常/.test(msg));
    for (const s of socks) { try { s.destroy(); } catch (e) {} }
    try { server.close(); } catch (e) {}
  }

  // ── C 纯 HTTP 407（用户本就选 http 协议）仍须判凭据 ───────────────────
  {
    const { server, socks } = startFakeProxy('http407');
    await listenSafe(server, '127.0.0.1');
    const port = server.address().port;
    const proxy = { type: 'http', server: '127.0.0.1:' + port, username: 'u', password: 'p' };
    const { err } = await expectFailure(null, proxy, 8000);
    const msg = String((err && err.message) || '');
    console.log('  C 场景错误原文： ' + msg.slice(0, 160));
    ok('C1 纯 HTTP 407 必须判为凭据被拒', err && err.conclusion === 'credentials_rejected',
      'conclusion=' + (err && err.conclusion));
    for (const s of socks) { try { s.destroy(); } catch (e) {} }
    try { server.close(); } catch (e) {}
  }

  // ── D 判据本身：不得存在「407 与协议异常合并」的单条正则 ───────────────
  {
    const src = fs.readFileSync(path.join(__dirname, '..', 'proxyChecker.js'), 'utf8');
    ok('D1 不得再出现把 407 与 Socks5 认证失败合并在同一条正则里的写法',
      !/\/[^/\n]*Socks5 Authentication failed[^/\n]*\\b407\\b/.test(src),
      '发现合并正则 ⇒ 归因会被 407 覆盖');
    ok('D2 必须区分三类证据（socks/http/协议异常）',
      /socks_auth_rejected/.test(src) && /http_auth_rejected/.test(src) && /protocol_anomaly/.test(src));
    ok('D3 结论字段必须是三档之一',
      /credentials_rejected/.test(src) && /conclusion/.test(src));
  }

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + fail + ' ===');
  if (fail) { console.log('失败项:\n - ' + reds.join('\n - ')); process.exitCode = 1; }
})();
