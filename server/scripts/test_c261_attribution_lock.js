'use strict';
/**
 * C261 守护：协议探测层的**证据锁定**。
 *
 * 真机事故（2026-12-12）：住宅 SOCKS5 凭据被上游拒绝。
 *   getEgressIp({type:'socks5'}) 明明给出 `Socks5 Authentication failed`（7.45s，结论正确），
 *   但界面报的是「代理凭据被拒（http proxy CONNECT rejected (407)）」——
 *   因为 detectProxyProtocol 拿到确定性证据后**没有早停**，换 http 又试了一次，
 *   而该网关对 HTTP 文本回 407，lastErr 覆盖了前面的结论。
 *   后果：用户被指向一个根本不存在的「HTTP 代理配置」去排查，且白等 18s。
 *
 * 一条假端口同时扮 SOCKS5 与 HTTP（按首字节分流），把两种归因放在**同一个上游**上对比。
 * 纪律：起服务器用 lib_safe_port.listenSafe（C94）。
 */

const net = require('net');
const fs = require('fs');
const path = require('path');
const { listenSafe } = require('./lib_safe_port');
const PC = require('../proxyChecker');

let pass = 0;
const reds = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { reds.push(name + (extra ? '  [' + extra + ']' : '')); console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

// mode:
//   'auth_reject'  SOCKS5 认证被拒（01 01）+ HTTP 407   —— 凭据证据，应锁定
//   'anomaly'      SOCKS5 认证通过但 CONNECT 后对端关闭 + HTTP 407 —— 协议异常优先
function dualPort(mode) {
  const state = { conns: 0, socks: 0, http: 0 };
  return new Promise((resolve) => {
    const srv = net.createServer((s) => {
      state.conns++;
      s.on('error', () => {});
      s.once('data', (d) => {
        const isSocks = d[0] === 0x05;
        if (!isSocks) {
          state.http++;
          s.write('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Agent: fake\r\n\r\n');
          return;
        }
        state.socks++;
        s.write(Buffer.from([0x05, 0x02]));           // 要求用户名密码认证
        s.once('data', () => {
          if (mode === 'auth_reject') { s.write(Buffer.from([0x01, 0x01])); return; }  // 认证拒绝
          s.write(Buffer.from([0x01, 0x00]));          // 认证通过
          s.once('data', () => { s.destroy(); });      // CONNECT 后直接掐断 ⇒ 协议异常
        });
      });
    });
    listenSafe(srv, '127.0.0.1').then((b) => resolve({ srv: b, port: b.address().port, state }));
  });
}

function callDetect(port, type) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    PC.detectProxyProtocol({ type, server: '127.0.0.1:' + port, username: 'u', password: 'p' }, { budgetMs: 9000 })
      .then((r) => resolve({ ok: true, r, ms: Date.now() - t0 }))
      .catch((e) => resolve({ ok: false, msg: String((e && e.message) || e), ms: Date.now() - t0 }));
  });
}

(async () => {
  console.log('=== C261 协议探测证据锁定 ===');

  // ── A 凭据证据必须锁定 ──────────────────────────────────────────────────
  const dupA = await dualPort('auth_reject');
  const a = await callDetect(dupA.port, 'socks5');

  ok('A1 SOCKS5 认证被拒时探测必须失败', a.ok === false, JSON.stringify(a).slice(0, 120));
  ok('A2 ★ 结论必须是 SOCKS5 认证被拒，不得被同端口的 HTTP 407 覆盖',
    /Socks5 Authentication failed/i.test(a.msg || ''),
    '实际文案=' + String(a.msg || '').slice(0, 120));
  ok('A3 文案里不得以 http 407 作为主归因（那是低价值连带证据）',
    !/^代理凭据被拒（http proxy CONNECT rejected \(407\)）/.test(a.msg || ''),
    '实际=' + String(a.msg || '').slice(0, 80));
  ok('A4 ★ 拿到确定性凭据证据后必须早停（不得再跑 http 分支把预算吃满）',
    a.ms < 9000, 'ms=' + a.ms + '（旧实现吃满预算）');
  // 决定性判据：早停与否直接体现在「上游被连了几次」。
  // 只允许 1 次（socks5）；出现第 2 次就说明换协议重试了（耗时判据在快应答假服务器上区分不出来）。
  ok('A5 ★ 认证被拒后只允许一次上游尝试（conns=1，不得再打 http 分支）',
    dupA.state.conns === 1, 'conns=' + dupA.state.conns + ' socks=' + dupA.state.socks + ' http=' + dupA.state.http);

  // ── B C257 的 anomaly 规则不得被本次改动破坏 ────────────────────────────
  const dupB = await dualPort('anomaly');
  const b = await callDetect(dupB.port, 'socks5');
  ok('B1 SOCKS5 认证通过但隧道异常时，不得被判成「凭据被拒」（否则用户去改密码也没用）',
    b.ok === false && !/账号\/密码|凭据被拒/.test(String(b.msg || '')),
    '实际=' + String(b.msg || '').slice(0, 140));
  ok('B2 该场景应落到「应答异常」档（明确让用户别去换 IP/改密码）',
    /应答异常|协议|不可达/.test(String(b.msg || '')),
    '实际=' + String(b.msg || '').slice(0, 140));

  // ── C 静态：锁定机制存在 ────────────────────────────────────────────────
  const raw = fs.readFileSync(path.join(__dirname, '..', 'proxyChecker.js'), 'utf8');
  const code = raw.split(/\r?\n/)
    .filter((l) => { const t = l.trim(); return t && !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*'); })
    .join('\n');
  ok('C1 detectProxyProtocol 持有 lockedAuthErr（确定证据只记第一次）', /lockedAuthErr/.test(code));
  ok('C2 socks_auth_rejected 命中后直接 break（同凭据换协议必然同样被拒）',
    /if \(kind === 'socks_auth_rejected'\)[\s\S]{0,200}break;/.test(code));
  ok('C3 http 407 仍受「此前无协议异常证据」约束（C257 规则保留）',
    /kind === 'http_auth_rejected'[\s\S]{0,120}!sawAnomaly/.test(code));
  ok('C4 最终抛出的是锁定证据，而非无条件 lastErr', /throw lockedAuthErr \|\| lastErr/.test(code));
  ok('C5 凭据被拒文案按证据层级分叉（SOCKS5 vs HTTP）',
    /kinds\.includes\('socks_auth_rejected'\)[\s\S]{0,120}代理凭据被拒（SOCKS5 认证被拒/.test(code));

  try { dupA.srv.close(); } catch (_) {}
  try { dupB.srv.close(); } catch (_) {}

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + reds.length + ' ===');
  if (reds.length) { console.log('失败项:\n - ' + reds.join('\n - ')); process.exitCode = 1; }
  setTimeout(() => process.exit(process.exitCode || 0), 200);
})().catch((e) => { console.error('BROKEN', e); process.exit(2); });
