'use strict';
/**
 * C266 守护：本地 SOCKS5 shim 的上游连接生命周期与路径顺序。
 *
 * 为什么必须有这条守护（全部来自 2026-12-12 的实测，不是推测）：
 *   ① 泄漏：浏览器发出 CONNECT 后立刻取消 10 条连接，旧实现上游留下 10 条无人认领的隧道
 *      （隧道建好后才去 pipe 一个早已关闭的连接，而那个连接的 close 事件已经发过）。
 *      旧计数器显示 active=0 —— 产品完全看不见这些隧道。关闭 shim 也只停止监听，不回收它们。
 *   ② 路径：旧实现无论用户有没有配置 SOCKS5_HOP，都固定「先经本机 v2ray 跳板再连上游」。
 *      实测同一上游：直连建隧道 2.2–2.8s，经跳板 5.3–6.0s —— 每条浏览器连接都被多拖约 3s；
 *      而直连的 TCP 握手会间歇性丢包（同一时刻经跳板的握手稳定）。
 *      所以隐式默认的跳板应当「直连优先、失败回退」；用户显式配置的跳板保持「跳板优先」。
 *   ③ 归因：上游拒绝账号密码时产品侧没有任何记录，事后分不清
 *      「代理商拒绝了凭据」与「本机网络 / 浏览器出问题」。
 *
 * 纪律：本文件起假服务用 lib_safe_port.listenSafe（C94：测试禁裸写端口 0 的监听，
 * 且该调用写法的字面量连注释里也不许出现——C94 P3a 按字面量扫描整个文件）。
 */

const net = require('net');
const { listenSafe } = require('./lib_safe_port');
const SHIM = require('../socksShim');

let pass = 0;
const reds = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { reds.push(name + (extra ? '  [' + extra + ']' : '')); console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 假上游 SOCKS5（带认证）──────────────────────────────────────────────────
// opts.authReject   认证一律回 01 01
// opts.connectDelayMs  CONNECT 成功应答前延迟（模拟「建隧道慢」，给浏览器留出提前断开的窗口）
function fakeUpstream(opts = {}) {
  return new Promise((resolve) => {
    const st = { sockets: new Set(), auths: 0, connects: 0, established: 0 };
    const srv = net.createServer((s) => {
      st.sockets.add(s);
      let buf = Buffer.alloc(0);
      let stage = 'greet';
      s.on('close', () => st.sockets.delete(s));
      s.on('error', () => {});
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          if (stage === 'greet') {
            if (buf.length < 2) return;
            const n = buf[1]; if (buf.length < 2 + n) return;
            buf = buf.slice(2 + n);
            stage = 'auth';
            s.write(Buffer.from([0x05, 0x02]));
            continue;
          }
          if (stage === 'auth') {
            if (buf.length < 2) return;
            const ul = buf[1]; if (buf.length < 2 + ul + 1) return;
            const pl = buf[2 + ul]; if (buf.length < 3 + ul + pl) return;
            buf = buf.slice(3 + ul + pl);
            st.auths++;
            if (opts.authReject) { stage = 'dead'; s.write(Buffer.from([0x01, 0x01])); return; }
            stage = 'conn';
            s.write(Buffer.from([0x01, 0x00]));
            continue;
          }
          if (stage === 'conn') {
            if (buf.length < 4) return;
            const at = buf[3];
            const need = at === 1 ? 10 : at === 4 ? 22 : 5 + buf[4] + 2;
            if (buf.length < need) return;
            buf = buf.slice(need);
            st.connects++;
            const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
            if (opts.connectDelayMs) {
              setTimeout(() => { if (!s.destroyed) { st.established++; s.write(reply); } }, opts.connectDelayMs);
            } else { st.established++; s.write(reply); }
            stage = 'pipe';
            continue;
          }
          if (stage === 'pipe') { s.write(Buffer.concat([Buffer.from('pong:'), buf])); buf = Buffer.alloc(0); }
          return;
        }
      });
    });
    listenSafe(srv, '127.0.0.1').then((bound) => resolve({ srv: bound, port: bound.address().port, st, open: () => st.sockets.size }));
  });
}

// ── 假跳板（无认证 SOCKS5）────────────────────────────────────────────────
// opts.map：{ 端口: 实际连到的端口 } —— 模拟「直连某端口不通，但经跳板能到」。
function fakeHop(opts = {}) {
  return new Promise((resolve) => {
    const st = { conns: 0 };
    const srv = net.createServer((s) => {
      let buf = Buffer.alloc(0);
      let stage = 'greet';
      s.on('error', () => {});
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (stage === 'greet') {
          if (buf.length < 2) return;
          const n = buf[1]; if (buf.length < 2 + n) return;
          buf = buf.slice(2 + n); stage = 'conn';
          s.write(Buffer.from([0x05, 0x00]));
        }
        if (stage === 'conn') {
          if (buf.length < 4) return;
          const at = buf[3];
          const need = at === 1 ? 10 : 5 + buf[4] + 2;
          if (buf.length < need) return;
          const host = at === 1 ? Array.from(buf.slice(4, 8)).join('.') : buf.slice(5, 5 + buf[4]).toString();
          const port = buf.readUInt16BE(need - 2);
          buf = buf.slice(need); stage = 'done';
          st.conns++;
          const realPort = (opts.map && opts.map[port]) || port;
          const up = net.connect(realPort, host === '10.255.255.1' ? '127.0.0.1' : host);
          up.once('connect', () => {
            up.pipe(s); s.pipe(up);
            s.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          });
          up.once('error', () => { try { s.destroy(); } catch (_) {} });
        }
      });
    });
    listenSafe(srv, '127.0.0.1').then((bound) => resolve({ srv: bound, port: bound.address().port, st }));
  });
}

// 一个已关闭的端口：连它必然被拒（用于「直连不通」）。
async function closedPort() {
  const srv = net.createServer(() => {});
  const bound = await listenSafe(srv, '127.0.0.1');
  const port = bound.address().port;
  await new Promise((r) => srv.close(r));
  return port;
}

const GREET = Buffer.from([0x05, 0x01, 0x00]);
function socksReq(host, port) {
  const h = Buffer.from(host, 'utf8');
  return Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, Buffer.from([(port >> 8) & 0xff, port & 0xff])]);
}

// 正常走完一次连接。resolve({ rep, body, ms })；keepSocket=true 时把客户端 socket 也交出去。
function once(shimPort, keepSocket) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect(shimPort, '127.0.0.1', () => s.write(Buffer.concat([GREET, socksReq('example.com', 443)])));
    let buf = Buffer.alloc(0);
    const finish = (r) => { if (!keepSocket) { try { s.destroy(); } catch (_) {} } resolve(Object.assign({ ms: Date.now() - t0 }, r, keepSocket ? { socket: s } : {})); };
    const timer = setTimeout(() => finish({ rep: 'timeout' }), 20000);
    s.on('error', (e) => { clearTimeout(timer); finish({ rep: 'err ' + e.code }); });
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length >= 12) { clearTimeout(timer); finish({ rep: buf[3], body: buf.slice(12).toString() }); }
    });
  });
}

const UP_AUTH = { username: 'u', password: 'p' };
const quiet = [];
async function withWarn(fn) {
  const orig = console.warn; const lines = [];
  console.warn = (...a) => lines.push(a.join(' '));
  try { await fn(); } finally { console.warn = orig; }
  return lines;
}

(async () => {
  console.log('== A. 上游连接生命周期 ==');
  // A1：握手完成前浏览器断开 ⇒ 不留隧道
  {
    const up = await fakeUpstream({ connectDelayMs: 400 });
    const shim = await SHIM.startShim({ host: '127.0.0.1', port: up.port, ...UP_AUTH }, {});
    const N = 10;
    const socks = [];
    for (let i = 0; i < N; i++) {
      socks.push(net.connect(shim.port, '127.0.0.1', function () { this.write(Buffer.concat([GREET, socksReq('example.com', 443)])); }));
    }
    await sleep(120);           // 认证已到上游，CONNECT 应答还没回来
    for (const c of socks) c.destroy();
    await sleep(1500);
    ok('A1 浏览器提前断开的连接不留上游隧道（上游残留 0 条）', up.open() === 0, 'upstream open=' + up.open());
    ok('A1b 上游没有为这些连接建起隧道', up.st.established === 0, 'established=' + up.st.established);
    ok('A1c 取消的连接被计数（而不是算作失败或成功）', shim.stats.aborted === N && shim.stats.failed === 0 && shim.stats.ok === 0,
      JSON.stringify({ aborted: shim.stats.aborted, failed: shim.stats.failed, ok: shim.stats.ok }));
    ok('A1d upstreams 计数归零（看得见上游真实存在的隧道）', shim.stats.upstreams === 0 && shim.stats.peakUpstreams > 0,
      'upstreams=' + shim.stats.upstreams + ' peak=' + shim.stats.peakUpstreams);
    shim.server.close(); up.srv.close();
  }
  // A2：正常连接仍可双向转发（改动没有破坏既有转发）
  {
    const up = await fakeUpstream();
    const shim = await SHIM.startShim({ host: '127.0.0.1', port: up.port, ...UP_AUTH }, {});
    const r = await once(shim.port);
    const s = net.connect(shim.port, '127.0.0.1', () => s.write(Buffer.concat([GREET, socksReq('example.com', 443)])));
    await new Promise((res) => { let b = Buffer.alloc(0); s.on('data', (d) => { b = Buffer.concat([b, d]); if (b.length >= 12) res(); }); });
    s.write('hello');
    const echo = await new Promise((res) => { let b = Buffer.alloc(0); s.on('data', (d) => { b = Buffer.concat([b, d]); if (b.length >= 5) res(b.toString()); }); setTimeout(() => res(''), 2000); });
    ok('A2 正常连接建立成功', r.rep === 0, 'rep=' + r.rep);
    ok('A2b 上行数据能送到上游并被回显', echo === 'pong:hello', JSON.stringify(echo));
    ok('A2c 上游隧道计入 upstreams（峰值 2 条；此刻第一条已关闭，剩 1 条）', shim.stats.upstreams === 1 && shim.stats.ok === 2 && shim.stats.peakUpstreams === 2,
      JSON.stringify(shim.stats));
    s.destroy(); await sleep(300);
    ok('A2d 浏览器正常关闭后上游隧道随之关闭', up.open() === 0, 'upstream open=' + up.open());
    shim.server.close(); up.srv.close();
  }
  // A3：关闭 shim 会回收名下全部隧道
  {
    const up = await fakeUpstream();
    const shim = await SHIM.startShim({ host: '127.0.0.1', port: up.port, ...UP_AUTH }, {});
    const live = [];
    for (let i = 0; i < 3; i++) { const r = await once(shim.port, true); live.push(r.socket); }
    await sleep(100);
    ok('A3 前置：3 条已建立的连接对应上游 3 条隧道', up.open() === 3 && shim.stats.upstreams === 3, 'upstream open=' + up.open());
    shim.server.close();
    await sleep(600);
    ok('A3b 关闭 shim 后上游隧道全部回收', up.open() === 0 && shim.stats.upstreams === 0, 'upstream open=' + up.open());
    ok('A3c 浏览器一侧的连接被一并关闭', live.every((s) => s.destroyed), live.filter((s) => !s.destroyed).length + ' 条仍在');
    up.srv.close();
  }

  console.log('== B. 路径顺序 ==');
  // B1：隐式默认跳板 ⇒ 直连优先
  {
    const up = await fakeUpstream(); const hop = await fakeHop();
    const shim = await SHIM.startShim({ host: '127.0.0.1', port: up.port, ...UP_AUTH }, { hopProxy: { host: '127.0.0.1', port: hop.port } });
    const r = await once(shim.port);
    ok('B1 隐式默认跳板：连接成功', r.rep === 0, 'rep=' + r.rep);
    ok('B1b 隐式默认跳板：直连优先（上游直接收到连接，跳板没有被使用）',
      hop.st.conns === 0 && shim.stats.order === 'direct-first' && shim.stats.failReasons && Object.keys(shim.stats.failReasons).length === 0,
      JSON.stringify({ hopConns: hop.st.conns, order: shim.stats.order, failReasons: shim.stats.failReasons }));
    shim.server.close(); up.srv.close(); hop.srv.close();
  }
  // B2：用户显式配置的跳板 ⇒ 跳板优先（C266 之前的顺序不变）
  {
    const up = await fakeUpstream(); const hop = await fakeHop();
    const shim = await SHIM.startShim({ host: '127.0.0.1', port: up.port, ...UP_AUTH }, { hopProxy: { host: '127.0.0.1', port: hop.port }, hopExplicit: true });
    const r = await once(shim.port);
    ok('B2 显式配置的跳板：连接成功', r.rep === 0, 'rep=' + r.rep);
    ok('B2b 显式配置的跳板：跳板优先（连接经跳板到达上游）', hop.st.conns === 1 && shim.stats.order === 'hop-first',
      JSON.stringify({ hopConns: hop.st.conns, order: shim.stats.order }));
    shim.server.close(); up.srv.close(); hop.srv.close();
  }
  // B3：直连被拒 ⇒ 回退跳板；连续 3 次后本会话改为跳板优先
  {
    const dead = await closedPort();
    const up = await fakeUpstream();
    const hop = await fakeHop({ map: { [dead]: up.port } });
    const shim = await SHIM.startShim({ host: '127.0.0.1', port: dead, ...UP_AUTH }, { hopProxy: { host: '127.0.0.1', port: hop.port } });
    const rs = [];
    for (let i = 0; i < 3; i++) rs.push(await once(shim.port));
    ok('B3 直连不通时每条连接都经跳板回退成功', rs.every((r) => r.rep === 0), rs.map((r) => r.rep).join(','));
    ok('B3b 直连连续 3 次在 TCP 阶段失败后改为跳板优先', shim.stats.flippedToHop === 1 && shim.stats.order === 'hop-first',
      JSON.stringify({ flipped: shim.stats.flippedToHop, order: shim.stats.order }));
    const refusedKey = Object.keys(shim.stats.failReasons).find((k) => /ECONNREFUSED/.test(k));
    const before = refusedKey ? shim.stats.failReasons[refusedKey] : 0;
    const r4 = await once(shim.port);
    const after = refusedKey ? shim.stats.failReasons[refusedKey] : 0;
    ok('B3c 改为跳板优先后，新连接不再先去撞直连', r4.rep === 0 && before === 3 && after === 3, JSON.stringify({ before, after, rep: r4.rep }));
    ok('B3d 前三次的直连失败没有被算成「连接失败」', shim.stats.ok === 4 && shim.stats.failed === 0, JSON.stringify({ ok: shim.stats.ok, failed: shim.stats.failed }));
    shim.server.close(); up.srv.close(); hop.srv.close();
  }
  // B4：没有跳板可用时，直连失败就是失败（浏览器拿到明确应答，不悬挂）
  {
    const dead = await closedPort();
    const shim = await SHIM.startShim({ host: '127.0.0.1', port: dead, ...UP_AUTH }, {});
    const r = await once(shim.port);
    ok('B4 无跳板且直连被拒：浏览器拿到失败应答', r.rep === 1, 'rep=' + r.rep + ' ' + r.ms + 'ms');
    shim.server.close();
  }
  // B5：直连握手包无人应答时，只等很短时间就回退跳板（不耗尽整个建隧道预算）
  {
    const up = await fakeUpstream();
    // 「直连」指向不回应握手包的不可路由地址；跳板把它映射到真实上游。
    const hop = await fakeHop({ map: { 1: up.port } });
    const shim = await SHIM.startShim(
      { host: '10.255.255.1', port: 1, ...UP_AUTH },
      { hopProxy: { host: '127.0.0.1', port: hop.port }, handshakeTimeoutMs: 12000 }
    );
    const r = await once(shim.port);
    // 若沿用 12s 的建隧道预算等直连，12s 的握手计时器会先到点 ⇒ 失败。
    // 这里要求回退后仍然成功，即直连那一段必须远早于预算结束。
    ok('B5 直连握手包无应答：短超时后回退跳板并成功', r.rep === 0, 'rep=' + r.rep + ' ' + r.ms + 'ms');
    shim.server.close(); up.srv.close(); hop.srv.close();
  }

  console.log('== C. 归因留痕 ==');
  {
    const up = await fakeUpstream({ authReject: true });
    const shim = await SHIM.startShim({ host: '127.0.0.1', port: up.port, ...UP_AUTH }, {});
    const lines = await withWarn(async () => { const r = await once(shim.port); ok('C1 上游拒绝认证时浏览器拿到失败应答', r.rep === 1, 'rep=' + r.rep); });
    // C267 起，上游拒绝认证会被当作临时断开自动重试：单条连接最多认证 3 次（1 + 2 轮重试）。
    ok('C1b 产品侧留下「上游拒绝认证」的记录', lines.some((l) => /上游拒绝认证/.test(l)) && shim.stats.authRejects === 3,
      JSON.stringify({ lines: lines.length, authRejects: shim.stats.authRejects }));
    ok('C1c 记录文案说明这是代理商拒绝凭据', lines.some((l) => /代理商/.test(l)), lines.join(' | ').slice(0, 120));
    shim.server.close(); up.srv.close();
  }

  console.log('\n==== C266 结果: PASS=' + pass + ' FAIL=' + reds.length + ' ====');
  if (reds.length) { for (const r of reds) console.log('  ✗ ' + r); process.exit(1); }
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error('fatal', e); process.exit(1); });
