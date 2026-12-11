'use strict';
/**
 * C263 守护：SOCKS5 归因必须以**协议字节**为准，不能以 `socks` 库的错误文案为准。
 *
 * 为什么必须有这条守护（2026-12-12 实测）：
 *   同一代理 `51.79.193.11:8999`，手工走协议字节得：TCP OK → greeting `05 02`
 *   → 认证应答 `01 01` ⇒ **认证被拒**（账号级失效）。
 *   而 `socks` 库在两次不同的调用里分别报了：
 *     · `Socks5 Authentication failed`            → 归为凭据被拒（正确）
 *     · `Socks5 proxy rejected connection - Failure` → 命中 anomaly 正则（**错误**）
 *   后者让界面告诉用户「认证已通过、但无法建立隧道，请更换端口或新建会话」——
 *   把「核对账号状态/换凭据」这个正确动作替换成了永远无效的「换端口/换 IP」。
 *   ⇒ 任何基于库文案的判据都会在两种场景之一说反话，必须补字节判据。
 *
 * 判据分两层：
 *   · 纯函数层：attemptKind 在拿到 layerEvidence 时必须**证据优先**（本文件 A 组）
 *   · 行为层：probeSocksLayers 对真实构造的 SOCKS5 应答应答正确分层（本文件 C 组）
 * 纪律：起假服务器用 lib_safe_port.listenSafe（C94：测试禁裸写端口 0 的 listen，
 * 且该字面量连注释里也不许出现——C94 P3a 按字面量扫描整个文件）。
 */

const net = require('net');
const fs = require('fs');
const path = require('path');
const { listenSafe } = require('./lib_safe_port');
const pc = require('../proxyChecker');

let pass = 0;
const reds = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { reds.push(name + (extra ? '  [' + extra + ']' : '')); console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

// ── 假 SOCKS5 服务器：可编排各阶段应答 ───────────────────────────────────
// mode: 'auth_reject'   回 05 02 → 等凭据 → 回 01 01
//       'connect_drop'  回 05 02 → 01 00 → 收到 CONNECT 后直接断开
//       'no_method'     回 05 FF
//       'tunnel_ok'     回 05 02 → 01 00 → CONNECT 回 05 00
function fakeSocks(mode) {
  return new Promise((resolve) => {
    const srv = net.createServer((s) => {
      s.on('error', () => {});
      let stage = 'greet';
      s.on('data', (d) => {
        if (stage === 'greet') {
          // greeting 可能是 05 02 00 02（我们探测时发的）
          stage = 'auth';
          if (mode === 'no_method') { s.write(Buffer.from([0x05, 0xff])); return; }
          s.write(Buffer.from([0x05, 0x02]));
          return;
        }
        if (stage === 'auth') {
          stage = 'connect';
          if (mode === 'auth_reject') { s.write(Buffer.from([0x01, 0x01])); return; }
          s.write(Buffer.from([0x01, 0x00]));
          return;
        }
        if (stage === 'connect') {
          if (mode === 'connect_drop') { s.destroy(); return; }
          s.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
      });
    });
    listenSafe(srv, '127.0.0.1').then((b) => resolve({ srv: b, port: b.address().port }));
  });
}

(async () => {
  // ── A 纯函数：证据优先 ──────────────────────────────────────────────────
  console.log('\n── A 归因：字节证据必须优先于库文案 ──');
  const NONSENSE = 'Socks5 proxy rejected connection - Failure';
  ok('A1 无证据时该文案判为 protocol_anomaly（这是旧行为的真相）',
    pc.attemptKind(new Error(NONSENSE)) === 'protocol_anomaly');
  ok('A2 ★ 同一文案 + 字节证据「认证被拒」⇒ 必须改判 socks_auth_rejected',
    pc.attemptKind(new Error(NONSENSE), { verdict: 'credentials_rejected' }) === 'socks_auth_rejected');
  ok('A3 同一文案 + 字节证据「CONNECT 被拒」⇒ 仍是 protocol_anomaly（不得误判为凭据）',
    pc.attemptKind(new Error(NONSENSE), { verdict: 'connect_rejected' }) === 'protocol_anomaly');
  ok('A4 字节证据「TCP 不通」⇒ unreachable',
    pc.attemptKind(new Error(NONSENSE), { verdict: 'tcp_failed' }) === 'unreachable');
  ok('A5 证据挂在 err 上同样生效（调用方无需逐处传参）',
    (() => {
      const e = new Error(NONSENSE);
      e.layerEvidence = { verdict: 'credentials_rejected' };
      return pc.attemptKind(e) === 'socks_auth_rejected';
    })());
  ok('A6 证据为 tunnel_ok 时不得改写归因（偶发成功不能反过来"洗白"失败）',
    pc.attemptKind(new Error(NONSENSE), { verdict: 'tunnel_ok' }) === 'protocol_anomaly');
  ok('A7 标准认证失败文案在无证据时仍是 socks_auth_rejected（C250 语义保留）',
    pc.attemptKind(new Error('Socks5 Authentication failed')) === 'socks_auth_rejected');
  ok('A8 407 仍是 http_auth_rejected（C257 语义保留）',
    pc.attemptKind(new Error('proxy CONNECT rejected (407)')) === 'http_auth_rejected');
  ok('A9 isAuthRejected 也会用到证据（早停不可被旧文案绕过）',
    (() => {
      const e = new Error(NONSENSE);
      e.layerEvidence = { verdict: 'credentials_rejected' };
      return pc.isAuthRejected(e) === true;
    })());

  // ── B 行为：probeSocksLayers 分层 ─────────────────────────────────────
  console.log('\n── B 字节层探测（真实构造 SOCKS5 应答）──');
  const parts = { type: 'socks5', host: '127.0.0.1', port: 0, username: 'u1', password: 'p1' };

  const s1 = await fakeSocks('auth_reject');
  const ev1 = await pc.probeSocksLayers({ ...parts, port: s1.port }, { host: 'example.com', port: 443 }, 3000);
  ok('B1 ★ 认证应答 01 01 ⇒ verdict=credentials_rejected', ev1.verdict === 'credentials_rejected',
    'verdict=' + ev1.verdict + ' note=' + ev1.note);
  ok('B2 且必须保留 authRep=1 作为可审计证据', ev1.authRep === 1, 'authRep=' + ev1.authRep);
  ok('B3 且 method 记录了「要求用户名密码」(2)', ev1.method === 2, 'method=' + ev1.method);
  try { s1.srv.close(); } catch (e) {}

  const s2 = await fakeSocks('connect_drop');
  const ev2 = await pc.probeSocksLayers({ ...parts, port: s2.port }, { host: 'example.com', port: 443 }, 3000);
  ok('B4 ★ 认证通过后 CONNECT 被断开 ⇒ verdict=connect_rejected（不得判成凭据）',
    ev2.verdict === 'connect_rejected', 'verdict=' + ev2.verdict + ' note=' + ev2.note);
  ok('B5 且 authRep=0 证明认证本身是通的', ev2.authRep === 0, 'authRep=' + ev2.authRep);
  try { s2.srv.close(); } catch (e) {}

  const s3 = await fakeSocks('no_method');
  const ev3 = await pc.probeSocksLayers({ ...parts, port: s3.port }, { host: 'example.com', port: 443 }, 3000);
  ok('B6 greeting 回 05 FF ⇒ verdict=credentials_rejected',
    ev3.verdict === 'credentials_rejected', 'verdict=' + ev3.verdict + ' method=' + ev3.method);
  try { s3.srv.close(); } catch (e) {}

  const s4 = await fakeSocks('tunnel_ok');
  const ev4 = await pc.probeSocksLayers({ ...parts, port: s4.port }, { host: 'example.com', port: 443 }, 3000);
  ok('B7 正常隧道 ⇒ verdict=tunnel_ok 且 rep=0',
    ev4.verdict === 'tunnel_ok' && ev4.rep === 0, 'verdict=' + ev4.verdict + ' rep=' + ev4.rep);
  try { s4.srv.close(); } catch (e) {}

  // 无人监听的端口：必须先 bind 再 close 拿到一个确定没人用的端口
  const freePort = await new Promise((resolve) => {
    const tmp = net.createServer();
    listenSafe(tmp, '127.0.0.1').then((b) => {
      const p = b.address().port;
      b.close(() => resolve(p));
    });
  });
  const ev5 = await pc.probeSocksLayers({ ...parts, port: freePort }, { host: 'example.com', port: 443 }, 2000);
  ok('B8 端口无人监听 ⇒ verdict=tcp_failed（不得报成凭据问题）',
    ev5.verdict === 'tcp_failed', 'verdict=' + ev5.verdict);

  // ── C 形状：探测只在归因不明时触发，且必须留痕 ────────────────────────
  console.log('\n── C 接入方式（避免与 C261 的"只连一次"判据冲突）──');
  const src = fs.readFileSync(path.join(__dirname, '..', 'proxyChecker.js'), 'utf8');
  ok('C1 探测条件必须限定 socks5 + attemptKind 判成 protocol_anomaly',
    /parts\.type === 'socks5' && !layerEvidence && attemptKind\(e\) === 'protocol_anomaly'/.test(src));
  ok('C2 每个 attempt 只探测一次（layerEvidence 缓存）',
    /!layerEvidence/.test(src) && /let layerEvidence = null;/.test(src));
  ok('C3 探测结果必须挂到 err.layerEvidence（供上游 attemptKind 复用）',
    /e\.layerEvidence = ev;/.test(src));
  ok('C4 纠正归因时必须 warn 留痕（可审计，不静默改变结论）',
    /\[proxy\] 字节层探测纠正归因/.test(src));
  ok('C5 探测预算受 attempt 截止约束（不得把预算吃穿）',
    /Math\.min\(3000, attemptDeadline - Date\.now\(\)\)/.test(src));

  // ── D 反向咬：把证据优先级拿掉，A 组必须变红 ──────────────────────────
  console.log('\n── D 扫描器反向咬（防真空绿）──');
  const hasEvidenceBranch = /const ev = evidence \|\| \(err && err\.layerEvidence\);/.test(src);
  ok('D1 源码里存在证据解析分支（删掉它 A2/A5/A9 会红）', hasEvidenceBranch);
  ok('D2 反向咬：证据分支被删除时，纯函数层会退回旧行为',
    pc.attemptKind(new Error(NONSENSE), { verdict: 'credentials_rejected' }) === 'socks_auth_rejected'
    && hasEvidenceBranch, '若此项与 A2 同时红，说明证据链断了');

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + reds.length + ' ===');
  if (reds.length) {
    console.log('失败项:\n - ' + reds.join('\n - '));
    process.exitCode = 1;
  }
})().catch((e) => {
  console.error('守护自身异常: ' + ((e && e.stack) || e));
  process.exitCode = 2;
});
