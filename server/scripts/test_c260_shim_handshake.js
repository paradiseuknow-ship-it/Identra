'use strict';
/**
 * C260 守护：本地 SOCKS5 shim 的客户端握手必须能处理「合并 / 分片 / 粘连」三种到达方式。
 *
 * 为什么必须有这条守护：
 *   旧实现 `client.once('data', greet)` 套 `client.once('data', req)` 隐含假设两条 SOCKS5
 *   请求分两个 TCP 段到达。实测（2026-12-12，假上游解耦）把 greet 与 CONNECT 合并到一个 write
 *   时，连接**挂死到超时**、一个字节都不回 —— 浏览器表现是「打不开/一直转圈」而不报代理错误。
 *   这类缺陷是静默的（正常路径全绿），只能靠「构造非默认到达方式」的用例抓住。
 *
 * 纪律：本文件起假上游用 lib_safe_port.listenSafe（C94：测试禁裸写端口 0 的 listen，
 * 且该字面量连注释里也不许出现——C94 P3a 按字面量扫描整个文件）。
 */

const net = require('net');
const fs = require('fs');
const path = require('path');
const { listenSafe } = require('./lib_safe_port');
const SHIM = require('../socksShim');

let pass = 0;
const reds = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { reds.push(name + (extra ? '  [' + extra + ']' : '')); console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

// ── 假上游 SOCKS5 ───────────────────────────────────────────────────────────
// mode: 'echo' 正常认证+CONNECT+回显；'hang' 接受连接后永不回复
function fakeUpstream(mode) {
  return new Promise((resolve) => {
    const srv = net.createServer((s) => {
      if (mode === 'hang') { s.on('data', () => {}); s.on('error', () => {}); return; }
      let stage = 'greet';
      s.on('data', (b) => {
        if (stage === 'greet') { stage = 'auth'; s.write(Buffer.from([0x05, 0x02])); return; }
        if (stage === 'auth') { stage = 'conn'; s.write(Buffer.from([0x01, 0x00])); return; }
        if (stage === 'conn') {
          stage = 'pipe';
          s.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        s.write(b); // echo
      });
      s.on('error', () => {});
    });
    listenSafe(srv, '127.0.0.1').then((bound) => resolve({ srv: bound, port: bound.address().port }));
  });
}

function socksReq(host, port, atypIp) {
  if (atypIp) {
    const ip = atypIp.split('.').map(Number);
    return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x01]), Buffer.from(ip), Buffer.from([(port >> 8) & 0xff, port & 0xff])]);
  }
  const h = Buffer.from(host, 'utf8');
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, Buffer.from([(port >> 8) & 0xff, port & 0xff])]);
}

const GREET = Buffer.from([0x05, 0x01, 0x00]);

// 一个客户端会话：mode 决定到达方式。
// 返回 { greetMethod, rep, body, ms, why }：
//   前 2 字节是 greeting 应答（05 METHOD），之后的 10 字节才是 CONNECT 应答 ——
//   旧脚本直接取 stream[1] 会把 greeting 的 METHOD 当作 REP（B3 因此假红过一次）。
function session(shimPort, mode, payload) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect(shimPort, '127.0.0.1');
    let stream = Buffer.alloc(0);
    let done = false;
    const req = socksReq('example.com', 443);
    const want = payload ? Buffer.from(payload) : null;

    const finish = (why) => {
      if (done) return;
      done = true;
      const greetMethod = stream.length >= 2 ? stream[1] : null;
      const rep = stream.length >= 12 ? stream[3] : null;      // 跳过 2 字节 greeting 应答
      const body = stream.length > 12 ? stream.slice(12) : Buffer.alloc(0);
      try { s.destroy(); } catch (_) {}
      resolve({ why, greetMethod, rep, body, ms: Date.now() - t0, bytes: stream.length, buf: stream });
    };
    s.setTimeout(4000, () => finish('TIMEOUT'));
    s.on('error', (e) => finish('ERR ' + e.code));
    s.on('close', () => finish(stream.length ? 'CLOSED_WITH_DATA' : 'CLOSED_EMPTY'));

    if (mode === 'split') {
      s.write(GREET);
      s.once('data', () => s.write(req));
    } else if (mode === 'merged') {
      // ★ C260 核心场景：greet 与 CONNECT 请求合并成同一个 write
      s.write(Buffer.concat([GREET, req]));
    } else if (mode === 'bytewise') {
      const all = Buffer.concat([GREET, req]);
      let i = 0;
      const step = () => {
        if (i >= all.length || done) return;
        s.write(all.slice(i, ++i));
        setImmediate(step);
      };
      step();
    } else if (mode === 'glued') {
      // 请求后紧跟首包数据（粘连）——不得丢字节
      s.write(Buffer.concat([GREET, req, Buffer.from(payload || 'PING')]));
    } else if (mode === 'auth_only') {
      s.write(Buffer.from([0x05, 0x01, 0x02])); // 只提供用户名密码认证
    } else if (mode === 'bad_ver') {
      s.write(Buffer.from([0x04, 0x01, 0x00]));
    } else if (mode === 'bad_cmd') {
      const h = Buffer.from('example.com');
      s.write(Buffer.concat([GREET, Buffer.from([0x05, 0x02, 0x00, 0x03, h.length]), h, Buffer.from([0x01, 0xbb])]));
    }
    s.on('data', (d) => {
      stream = Buffer.concat([stream, d]);
      // 收到 CONNECT 应答即收尾；有 payload 期望时还要等它回显
      if (stream.length >= 12 && (!want || stream.slice(12).includes(want))) finish('OK');
    });
  });
}

(async () => {
  console.log('=== C260 SOCKS5 shim 客户端握手 ===');

  // ── A 到达方式（核心）───────────────────────────────────────────────────
  const up = await fakeUpstream('echo');
  const shim = await SHIM.startShim({ host: '127.0.0.1', port: up.port, username: 'u', password: 'p' }, {});

  const rSplit = await session(shim.port, 'split');
  ok('A1 分段发送（历史正常路径）仍能打通', rSplit.rep === 0x00 && rSplit.bytes >= 10, 'rep=' + rSplit.rep + ' ms=' + rSplit.ms);

  const rMerged = await session(shim.port, 'merged');
  ok('A2 ★ greet+CONNECT 合并成一个 TCP 段必须打通（旧实现此处挂死到超时）',
    rMerged.rep === 0x00 && rMerged.bytes >= 10,
    'why=' + rMerged.why + ' rep=' + rMerged.rep + ' ms=' + rMerged.ms + ' bytes=' + rMerged.bytes);
  ok('A3 合并场景不得拖到预算上限（应 < 1500ms）', rMerged.ms < 1500, 'ms=' + rMerged.ms);

  const rByte = await session(shim.port, 'bytewise');
  ok('A4 逐字节分片发送必须打通（不得依赖 readSocks5Request 一次看全）',
    rByte.rep === 0x00, 'rep=' + rByte.rep + ' ms=' + rByte.ms);

  const rGlued = await session(shim.port, 'glued', 'PING');
  ok('A5 CONNECT 请求后粘连的客户端首包必须送达上游（不得丢字节）',
    rGlued.rep === 0x00 && rGlued.body.includes(Buffer.from('PING')),
    'rep=' + rGlued.rep + ' body=' + JSON.stringify(rGlued.body.toString('latin1').slice(0, 12)));

  // ── B 协议边界 ──────────────────────────────────────────────────────────
  const rAuthOnly = await session(shim.port, 'auth_only');
  ok('B1 greeting 只提供带认证方法 → 回 0xFF 并断开（RFC 1928）', rAuthOnly.greetMethod === 0xff, 'method=' + rAuthOnly.greetMethod + ' why=' + rAuthOnly.why);

  const rBadVer = await session(shim.port, 'bad_ver');
  ok('B2 版本字节不是 0x05 → 直接断开（不回任何 SOCKS5 报文）', rBadVer.bytes === 0, 'bytes=' + rBadVer.bytes);

  const rBadCmd = await session(shim.port, 'bad_cmd');
  ok('B3 非 CONNECT 命令 → REP=0x07（command not supported）', rBadCmd.rep === 0x07, 'rep=' + rBadCmd.rep + ' bytes=' + rBadCmd.bytes);

  // ── C 预算与计数 ────────────────────────────────────────────────────────
  const hangUp = await fakeUpstream('hang');
  const fastShim = await SHIM.startShim({ host: '127.0.0.1', port: hangUp.port, username: 'u', password: 'p' }, { handshakeTimeoutMs: 800 });
  const rHang = await session(fastShim.port, 'merged');
  ok('C1 上游无响应时必须在握手预算内失败（不得无限等待）', rHang.why !== 'TIMEOUT', 'why=' + rHang.why + ' ms=' + rHang.ms);
  ok('C2 预算可配置且真实生效（800ms 档应在 600–2500ms 内收尾）', rHang.ms >= 600 && rHang.ms < 2500, 'ms=' + rHang.ms);
  ok('C3 超时计入 stats.timeouts', fastShim.stats.timeouts >= 1, JSON.stringify(fastShim.stats));

  ok('C4 stats 记录了连接数与成功数', shim.stats.conns >= 5 && shim.stats.ok >= 4, JSON.stringify({ c: shim.stats.conns, ok: shim.stats.ok, peak: shim.stats.peakActive }));
  ok('C5 peakActive 反映并发高峰（≥1 且 ≤ conns）', shim.stats.peakActive >= 1 && shim.stats.peakActive <= shim.stats.conns, 'peak=' + shim.stats.peakActive);

  // ── D 解析器单元 ────────────────────────────────────────────────────────
  const pv4 = SHIM.readSocks5Request(socksReq('', 8080, '1.2.3.4'));
  ok('D1 解析 IPv4 atyp', pv4.state === 'ok' && pv4.host === '1.2.3.4' && pv4.port === 8080 && pv4.consumed === 10, JSON.stringify(pv4));
  const pDom = SHIM.readSocks5Request(socksReq('example.com', 443));
  ok('D2 解析域名 atyp（含长度前缀）', pDom.state === 'ok' && pDom.host === 'example.com' && pDom.port === 443 && pDom.consumed === 5 + 11 + 2, JSON.stringify(pDom));
  const v6 = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x04]), Buffer.alloc(16, 1), Buffer.from([0x01, 0xbb])]);
  const pv6 = SHIM.readSocks5Request(v6);
  ok('D3 解析 IPv6 atyp', pv6.state === 'ok' && pv6.port === 443 && pv6.consumed === 22, JSON.stringify(pv6));
  ok('D4 字节不足时返回 need（不得误判）', SHIM.readSocks5Request(Buffer.from([0x05, 0x01, 0x00])).state === 'need');

  // ── E 静态防回归 ────────────────────────────────────────────────────────
  const raw = fs.readFileSync(path.join(__dirname, '..', 'socksShim.js'), 'utf8');
  // 只看代码：注释里会提到旧写法（说明历史是必要的），若整文件匹配就会把注释当回归。
  const code = raw.split(/\r?\n/)
    .filter((l) => { const t = l.trim(); return t && !t.startsWith('*') && !t.startsWith('//') && !t.startsWith('/*'); })
    .join('\n');
  const src = code;
  ok('E1 握手阶段不得再用「两次链式 once(data)」等两段报文（这正是 A2 的回归形态）',
    !/client\.once\(\s*['"]data['"]/.test(src));
  ok('E2 greeting 必须按 NMETHODS 消费（否则 Chromium 的 05 01 00 会剩 1 字节）',
    /nmethods/.test(src) && /buf\.slice\(2 \+ nmethods\)/.test(src));
  ok('E3 握手预算默认值已从 30s 收紧到 12s', /DEFAULT_HANDSHAKE_MS\s*=\s*12\s*\*\s*1000/.test(src));
  ok('E4 预算支持环境变量覆盖（宿主线路变慢时不必改代码）', /FPB_SHIM_HANDSHAKE_MS/.test(src));

  // ── 收尾 ────────────────────────────────────────────────────────────────
  try { up.srv.close(); } catch (_) {}
  try { hangUp.srv.close(); } catch (_) {}
  try { shim.server.close(); } catch (_) {}
  try { fastShim.server.close(); } catch (_) {}

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + reds.length + ' ===');
  if (reds.length) { console.log('失败项:\n - ' + reds.join('\n - ')); process.exitCode = 1; }
  setTimeout(() => process.exit(process.exitCode || 0), 200);
})().catch((e) => { console.error('BROKEN', e); process.exit(2); });
