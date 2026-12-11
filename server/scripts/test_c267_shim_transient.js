'use strict';
/**
 * C267 守护：本地 SOCKS5 shim 对「代理临时断开」的自动重试，以及对确实失效凭据的不重试。
 *
 * 为什么必须有这条守护：
 *   用户说明（2026-12-12）：这类代理不保证持续在线，会临时断开。
 *   实测同一凭据在空闲状态下 20 次连接有 4 次被代理商拒绝、其余正常。
 *   C266 及之前：任何一次上游失败都直接把失败应答交给浏览器 ⇒ 页面时好时坏，
 *   用户看到的就是「IP 又失效了」。
 *   但也不能一律重试：凭据确实被拒时，每条浏览器连接都去反复认证只会加重代理商侧的拒绝。
 *   判据建在事实上（自上一次认证成功以来连续被拒了多少次），不建在错误文案上。
 *
 * 纪律：假服务用 lib_safe_port.listenSafe（C94）。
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

// 假上游：rejectFirstN = 前 N 次认证一律拒绝，之后接受；rejectAfterN = 第 N 次之后一律拒绝；
// rejectSet = 指定序号的认证被拒（其余通过），用于精确编排。
function fakeUpstream(opts = {}) {
  return new Promise((resolve) => {
    const st = { auths: 0, accepted: 0 };
    const srv = net.createServer((s) => {
      let buf = Buffer.alloc(0);
      let stage = 'greet';
      s.on('error', () => {});
      s.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          if (stage === 'greet') {
            if (buf.length < 2) return;
            const n = buf[1]; if (buf.length < 2 + n) return;
            buf = buf.slice(2 + n); stage = 'auth';
            s.write(Buffer.from([0x05, 0x02]));
            continue;
          }
          if (stage === 'auth') {
            if (buf.length < 2) return;
            const ul = buf[1]; if (buf.length < 2 + ul + 1) return;
            const pl = buf[2 + ul]; if (buf.length < 3 + ul + pl) return;
            buf = buf.slice(3 + ul + pl);
            st.auths++;
            const reject = (opts.rejectFirstN && st.auths <= opts.rejectFirstN)
              || (opts.rejectAfterN && st.auths > opts.rejectAfterN)
              || opts.rejectAll === true
              || (Array.isArray(opts.rejectSet) && opts.rejectSet.includes(st.auths));
            if (reject) { stage = 'dead'; s.write(Buffer.from([0x01, 0x01])); return; }
            st.accepted++;
            stage = 'conn';
            s.write(Buffer.from([0x01, 0x00]));
            continue;
          }
          if (stage === 'conn') {
            if (buf.length < 4) return;
            const at = buf[3];
            const need = at === 1 ? 10 : at === 4 ? 22 : 5 + buf[4] + 2;
            if (buf.length < need) return;
            buf = buf.slice(need); stage = 'pipe';
            s.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            continue;
          }
          return;
        }
      });
    });
    listenSafe(srv, '127.0.0.1').then((b) => resolve({ srv: b, port: b.address().port, st }));
  });
}

const GREET = Buffer.from([0x05, 0x01, 0x00]);
function once(shimPort) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect(shimPort, '127.0.0.1', () => {
      const h = Buffer.from('example.com');
      s.write(Buffer.concat([GREET, Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, Buffer.from([0x01, 0xbb])]));
    });
    let buf = Buffer.alloc(0);
    const finish = (r) => { try { s.destroy(); } catch (_) {} resolve(Object.assign({ ms: Date.now() - t0 }, r)); };
    const timer = setTimeout(() => finish({ rep: 'timeout' }), 20000);
    s.on('error', (e) => { clearTimeout(timer); finish({ rep: 'err ' + e.code }); });
    s.on('data', (d) => { buf = Buffer.concat([buf, d]); if (buf.length >= 12) { clearTimeout(timer); finish({ rep: buf[3] }); } });
  });
}
const UP = (port) => ({ host: '127.0.0.1', port, username: 'u', password: 'p' });

(async () => {
  console.log('== D. 临时断开的自动重试 ==');
  // D1：先被拒 2 次，然后恢复 ⇒ 浏览器这一条连接应当最终成功
  {
    const up = await fakeUpstream({ rejectFirstN: 2 });
    const shim = await SHIM.startShim(UP(up.port), {});
    const r = await once(shim.port);
    ok('D1 上游先拒后通：浏览器拿到成功应答', r.rep === 0, 'rep=' + r.rep + ' ' + r.ms + 'ms');
    ok('D1b 上游共收到 3 次认证（2 次被拒 + 1 次成功）', up.st.auths === 3 && up.st.accepted === 1, JSON.stringify(up.st));
    ok('D1c 重试与恢复被计数', shim.stats.retried === 1 && shim.stats.recovered === 1 && shim.stats.failed === 0,
      JSON.stringify({ retried: shim.stats.retried, recovered: shim.stats.recovered, failed: shim.stats.failed }));
    shim.server.close(); up.srv.close();
  }
  // D2：凭据一直被拒 ⇒ 第 1 条连接用满重试额度（1 + 2 轮 = 3 次认证）后停止；
  //     之后每条连接只认证 1 次，不再反复去撞代理商
  {
    const up = await fakeUpstream({ rejectAll: true });
    const shim = await SHIM.startShim(UP(up.port), {});
    const r1 = await once(shim.port);
    const n1 = up.st.auths;
    const r2 = await once(shim.port);
    const r3 = await once(shim.port);
    ok('D2 凭据一直被拒：浏览器拿到失败应答', r1.rep === 1 && r2.rep === 1 && r3.rep === 1, [r1, r2, r3].map((x) => x.rep).join(','));
    ok('D2b 第 1 条连接用满重试额度后停止（共 3 次认证）', n1 === 3, 'auths=' + n1);
    ok('D2b2 之后每条连接只认证 1 次（不反复去撞代理商）', up.st.auths === n1 + 2, 'auths=' + up.st.auths);
    ok('D2c 失败被计数、没有记成重试后恢复', shim.stats.failed === 3 && shim.stats.recovered === 0,
      JSON.stringify({ failed: shim.stats.failed, recovered: shim.stats.recovered }));
    shim.server.close(); up.srv.close();
  }
  // D3：连续被拒达到上限后停止重试；一旦重新认证成功，自动重试随之恢复
  {
    // 第 1 次通过；第 2–6 次被拒；第 7 次通过；第 8 次被拒；第 9 次通过
    const up = await fakeUpstream({ rejectSet: [2, 3, 4, 5, 6, 8] });
    const shim = await SHIM.startShim(UP(up.port), {});
    const r1 = await once(shim.port);
    const r2 = await once(shim.port);   // 用满重试额度：认证 3 次
    const n2 = up.st.auths;
    const r3 = await once(shim.port);   // 已达上限：只认证 1 次
    const n3 = up.st.auths;
    const r4 = await once(shim.port);   // 同上，只认证 1 次
    const n4 = up.st.auths;
    const r5 = await once(shim.port);   // 第 7 次认证通过
    const r6 = await once(shim.port);   // 第 8 次被拒 ⇒ 自动重试 ⇒ 第 9 次通过
    ok('D3 前置：第 1 条成功', r1.rep === 0, 'rep=' + r1.rep);
    ok('D3b 连续被拒期间浏览器拿到失败应答', r2.rep === 1 && r3.rep === 1 && r4.rep === 1, [r2, r3, r4].map((x) => x.rep).join(','));
    ok('D3c 达到上限的那条连接用满重试额度（共认证 4 次 = 1 次成功 + 3 次）', n2 === 4, 'auths=' + n2);
    ok('D3d 达到上限之后每条连接只认证 1 次', n3 === 5 && n4 === 6, JSON.stringify({ after3: n3, after4: n4 }));
    ok('D3e 代理商恢复后连接重新成功，自动重试随之恢复', r5.rep === 0 && r6.rep === 0 && up.st.auths === 9,
      JSON.stringify({ r5: r5.rep, r6: r6.rep, auths: up.st.auths }));
    ok('D3f 最后一条是重试后才建成的', shim.stats.recovered === 1, 'recovered=' + shim.stats.recovered);
    shim.server.close(); up.srv.close();
  }
  // D4：连接在 TCP 层被重置（非认证问题）⇒ 同样自动重试
  {
    // 第一次连接：上游收下后立刻断开；之后正常。
    const up = await fakeUpstream();
    const real = up.srv.listeners('connection')[0];
    let kills = 1;
    up.srv.removeAllListeners('connection');
    up.srv.on('connection', (s) => { if (kills > 0) { kills--; s.destroy(); return; } real(s); });
    const shim = await SHIM.startShim(UP(up.port), {});
    const r = await once(shim.port);
    ok('D4 上游先重置连接后恢复：浏览器拿到成功应答', r.rep === 0 && shim.stats.recovered === 1, 'rep=' + r.rep + ' ' + r.ms + 'ms');
    shim.server.close(); up.srv.close();
  }
  // D5：自动重试仍然受握手计时约束 —— 浏览器不会因为重试而被拖过预算
  {
    // 上游不回应：验证握手计时不会被自动重试拖长
    const srv = net.createServer((s) => { s.on('data', () => {}); s.on('error', () => {}); });
    const b = await listenSafe(srv, '127.0.0.1');
    const port = b.address().port;
    const shim = await SHIM.startShim({ host: '127.0.0.1', port, username: '', password: '' }, { handshakeTimeoutMs: 1500 });
    const r = await once(shim.port);
    ok('D5 上游不回应：浏览器在握手预算附近拿到失败应答（不被重试拖长）', r.rep === 1 && r.ms < 4000, 'rep=' + r.rep + ' ' + r.ms + 'ms');
    shim.server.close(); srv.close();
  }
  // D6：浏览器在重试等待期间断开 ⇒ 不再为它新建上游连接
  {
    // 第 1 次认证通过（本次会话有了成功记录），第 2 次被拒（进入重试等待），第 3 次本应通过
    const up = await fakeUpstream({ rejectSet: [2] });
    const shim = await SHIM.startShim(UP(up.port), {});
    const first = await once(shim.port);
    const s = net.connect(shim.port, '127.0.0.1', () => {
      const h = Buffer.from('example.com');
      s.write(Buffer.concat([GREET, Buffer.from([0x05, 0x01, 0x00, 0x03, h.length]), h, Buffer.from([0x01, 0xbb])]));
    });
    await sleep(100);   // 第 2 次认证已被拒，正处于重试等待
    s.destroy();
    const n = up.st.auths;
    await sleep(2500);
    ok('D6 前置：第 1 条连接成功', first.rep === 0, 'rep=' + first.rep);
    ok('D6b 浏览器在重试等待中断开：不再向上游发起认证', n === 2 && up.st.auths === 2, 'before=' + n + ' after=' + up.st.auths);
    ok('D6c 该连接被计为取消，而不是失败', shim.stats.aborted === 1 && shim.stats.failed === 0, JSON.stringify({ aborted: shim.stats.aborted, failed: shim.stats.failed }));
    ok('D6d 上游没有为它留下连接', shim.stats.upstreams === 0, 'upstreams=' + shim.stats.upstreams);
    shim.server.close(); up.srv.close();
  }

  console.log('== E. 提示文案：不再把「临时中断」说成「账号失效」 ==');
  {
    const fs = require('fs');
    const path = require('path');
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    const checker = read('proxyChecker.js');
    const precheck = require('../proxyPrecheck');
    const v = precheck.derivePrecheckVerdict({ ip: null, type: 'unknown', google: { reachable: false, error: 'Socks5 Authentication failed' } });
    ok('E1 预检：凭据被拒时结论为 auth_rejected', v.code === 'auth_rejected', v.code);
    ok('E1 预检：凭据被拒时提示先重试、不用换 IP', /临时中断/.test(v.advice) && /不需要换 IP/.test(v.advice) && v.changeIp === false, v.advice);
    ok('E1b 预检：持续被拒时仍引导更新凭据', /更新代理凭据/.test(v.advice), v.advice);
    ok('E2 启动检查：凭据被拒与出口不可达两类提示都说明代理可能临时中断',
      (checker.match(/不保证持续在线/g) || []).length >= 3, 'count=' + (checker.match(/不保证持续在线/g) || []).length);
    ok('E2b 启动检查：不再断言账号已停用或账号级失效', !/账号已停用|即属账号级失效/.test(checker));
    ok('E2c 启动检查：仍保留更新凭据的引导', /请更新代理凭据后重试/.test(checker));
    const geo = read('fp/ipGeo.js');
    ok('E3 启动被阻止的提示说明代理可能临时断开、不需要换 IP',
      /避免指纹回退成本机直连导致泄露。这类代理不保证持续在线，可能只是临时断开：稍等后重试即可，不需要换 IP/.test(geo));
  }

  console.log('\n==== C267 结果: PASS=' + pass + ' FAIL=' + reds.length + ' ====');
  if (reds.length) { for (const r of reds) console.log('  ✗ ' + r); process.exit(1); }
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error('fatal', e); process.exit(1); });
