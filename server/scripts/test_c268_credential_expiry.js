'use strict';
/**
 * C268 守护：代理凭据自带的到期时间 —— 「IP 经常失效」的真因。
 *
 * 事实（2026-12-12，同一代理商的 4 条凭据 + 2.5 小时低频监视日志 `_c266_monitor_long.log`）：
 *   用户名以「-<3 位>-<10 位时间戳>」结尾，时间戳 = 环境创建时刻 + 约 2 小时；
 *   凭据在该时刻之后被代理商持续拒绝（333：到期 04:51:45，最后一次通过 04:51:04，
 *   04:52:04 起每分钟 1 次探测、连续 68 分钟全部被拒，期间零流量、零隧道）。
 * 产品此前对这种情形一律说「可能只是临时断开，稍后重试」—— 恰好是无效建议。
 *
 * 守护三件事：
 *   A. 纯函数只认可信的时间戳；
 *   B. 结论：被拒 + 已到期 ⇒ 明确说「已到期、重试无效」；其余情形与 C267 逐字相同；
 *   C. 三处接线真实执行（启动检查 / 阻止启动的提示 / 浏览器会话中的日志），不是只对源码做正则。
 *
 * 纪律：假服务用 lib_safe_port.listenSafe（C94）。
 */

const net = require('net');
const { listenSafe } = require('./lib_safe_port');
const exp = require('../proxyCredentialExpiry');
const { derivePrecheckVerdict } = require('../proxyPrecheck');
const checker = require('../proxyChecker');
const ipGeo = require('../fp/ipGeo');
const SHIM = require('../socksShim');

let pass = 0;
const reds = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { reds.push(name + (extra ? '  [' + extra + ']' : '')); console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => (n < 10 ? '0' : '') + n;
const clock = (ms) => { const d = new Date(ms); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); };
// at(时, 分[, 秒]) 取 12 日；at(日, 时, 分, 秒) 显式指定日期。
const at = (a, b, c, d) => (d === undefined
  ? new Date(2026, 11, 12, a, b, c || 0).getTime()
  : new Date(2026, 11, a, b, c, d).getTime());
const user = (s) => 'user-account-364-' + s;

// 真实观察到的四条记录（本机时区；日期为 2026-12-12，001 为 2026-12-11）。expTs = 用户名末尾时间戳；
// created = 环境 createdAt；lastOk / firstReject = 监视日志里的时刻（未观察到则为 null）。
const FACTS = [
  { name: '001', expTs: 1796997378, created: at(11, 19, 59, 52), lastOk: null, firstReject: null },
  { name: '222', expTs: 1797016204, created: at(12, 1, 12, 27), lastOk: at(2, 56), firstReject: at(3, 16) },
  { name: '333', expTs: 1797022305, created: at(12, 2, 53, 16), lastOk: at(4, 51, 4), firstReject: at(4, 52, 4) },
  { name: '444', expTs: 1797032510, created: at(12, 5, 46, 29), lastOk: null, firstReject: null },
];

(async () => {
  console.log('== A. 纯函数：只认可信的时间戳 ==');
  {
    const e = exp.deriveCredentialExpiry(user(1797022305), at(4, 0));
    ok('A1 用户名末尾 10 位读为到期时刻', !!e && e.expiresAt === 1797022305 * 1000 && e.clock === clock(1797022305 * 1000), JSON.stringify(e));
    ok('A2 没有时间戳 ⇒ null', exp.deriveCredentialExpiry('plain-user') === null && exp.deriveCredentialExpiry('') === null
      && exp.deriveCredentialExpiry(null) === null && exp.deriveCredentialExpiry(undefined) === null);
    ok('A3 紧跟在数字后面的 10 位不算（11 / 13 位数字的尾巴）',
      exp.deriveCredentialExpiry('13800138000') === null && exp.deriveCredentialExpiry('x-11702230512') === null
      && exp.deriveCredentialExpiry('1797022305123') === null);
    ok('A4 超出 [2024, 2036) 的时间戳不算', exp.deriveCredentialExpiry(user(1500000000)) === null
      && exp.deriveCredentialExpiry(user(2200000000)) === null);
    const E = 1797022305 * 1000;
    ok('A5 到期前一毫秒不算过期', exp.expiryState(E, E - 1).expired === false);
    ok('A5b 到期那一刻算过期', exp.expiryState(E, E).expired === true);
    ok('A5c 30 分钟内算「即将到期」，超过不算', exp.expiryState(E, E - exp.SOON_MS).expiringSoon === true
      && exp.expiryState(E, E - exp.SOON_MS - 1).expiringSoon === false);
    ok('A6 不可信的到期时刻 ⇒ null', exp.expiryState(null) === null && exp.expiryState(NaN) === null
      && exp.expiryState(1500000000 * 1000) === null && exp.expiryState(0) === null);
  }

  console.log('== B. 结论：只有「被拒 + 已到期」才改口 ==');
  {
    const E = 1797022305 * 1000;
    const rejected = { ip: null, type: 'unknown', google: { reachable: false, error: 'Socks5 Authentication failed' }, credExpiresAt: E };
    const v = derivePrecheckVerdict(rejected, at(5, 0));
    ok('B1 被拒 + 已到期 ⇒ cred_expired', v.code === 'cred_expired' && v.level === 'fail' && v.changeIp === false, v.code);
    ok('B1b 说清到期时刻，并说明重试无效、需重新生成', v.advice.indexOf(clock(E)) > 0 && /重新生成代理凭据/.test(v.advice) && /重试都无效/.test(v.advice), v.advice);
    ok('B1c 不再建议「临时中断 / 稍等后重试」', !/可能只是临时|稍等后重试|稍后重试即可/.test(v.advice), v.advice);
    const stillValid = derivePrecheckVerdict(rejected, at(4, 0));
    ok('B2 被拒但未到期 ⇒ 仍是 C267 的 auth_rejected 说法（先重试）', stillValid.code === 'auth_rejected'
      && /临时中断/.test(stillValid.advice) && /不需要换 IP/.test(stillValid.advice), JSON.stringify(stillValid));
    const noExp = { ip: null, type: 'unknown', google: { reachable: false, error: 'Socks5 Authentication failed' } };
    const sameNoExp = derivePrecheckVerdict({ ...noExp, credExpiresAt: null }, at(5, 0));
    ok('B3 没有到期时间 ⇒ 结论逐字相同，且不多出任何字段',
      JSON.stringify(derivePrecheckVerdict(noExp, at(5, 0))) === JSON.stringify(sameNoExp)
      && !('credExpiresAt' in derivePrecheckVerdict(noExp, at(5, 0))));
    const healthy = { ip: '1.2.3.4', type: 'isp', google: { reachable: true, status: 200 } };
    const soon = derivePrecheckVerdict({ ...healthy, credExpiresAt: E }, at(4, 41));
    ok('B4 链路正常 + 10 分钟后到期 ⇒ 结论不变，只追加一句提醒', soon.level === 'pass' && soon.code === 'healthy'
      && /将于 04:51 到期/.test(soon.advice) && soon.advice.indexOf('链路与出口身份均正常') === 0, soon.advice);
    const far = derivePrecheckVerdict({ ...healthy, credExpiresAt: E }, at(2, 53));
    ok('B5 链路正常 + 2 小时后才到期 ⇒ 不打扰（建议与没有到期信息时逐字相同）',
      far.advice === derivePrecheckVerdict(healthy, at(2, 53)).advice && far.credExpiresAt === E, far.advice);
    const blocked = derivePrecheckVerdict({ ip: '1.2.3.4', type: 'isp', google: { reachable: true, blocked: true }, credExpiresAt: E }, at(5, 0));
    ok('B6 到期时间不能推翻别的已证实事实（Google 风控仍是 Google 风控）', blocked.code === 'google_blocked' && blocked.changeIp === true, blocked.code);
    const unknown = derivePrecheckVerdict({ ip: null, type: 'unknown', google: { reachable: true }, credExpiresAt: E }, at(4, 45));
    ok('B7 「出口 IP 未知」也会收到即将到期的提醒', unknown.code === 'egress_unknown' && /到期/.test(unknown.advice), unknown.advice);
  }

  console.log('== C. 回放真实记录 ==');
  for (const f of FACTS) {
    const E = f.expTs * 1000;
    const mins = (E - f.created) / 60000;
    ok('C ' + f.name + ' 到期时刻 = 创建时刻 + 约 2 小时（' + mins.toFixed(1) + ' 分钟）', mins > 110 && mins < 125, String(mins));
    if (f.lastOk != null) {
      ok('C ' + f.name + ' 最后一次通过时未到期', exp.expiryState(E, f.lastOk).expired === false);
      ok('C ' + f.name + ' 首次被拒时已到期', exp.expiryState(E, f.firstReject).expired === true);
    }
  }

  console.log('== D. 三处接线（真实执行） ==');
  // 假上游：SOCKS5 认证一律回 01 01；HTTP CONNECT 回 407。
  const srv = net.createServer((s) => {
    let buf = Buffer.alloc(0); let stage = 'greet';
    s.on('error', () => {});
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length && buf[0] !== 0x05) { s.end(Buffer.from('HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n')); return; }
      if (stage === 'greet' && buf.length >= 2) { buf = buf.slice(2 + buf[1]); stage = 'auth'; s.write(Buffer.from([0x05, 0x02])); }
      if (stage === 'auth' && buf.length >= 3) { buf = Buffer.alloc(0); stage = 'dead'; s.write(Buffer.from([0x01, 0x01])); }
    });
  });
  await listenSafe(srv, '127.0.0.1');
  const upPort = srv.address().port;
  const server = '127.0.0.1:' + upPort;
  try {
    // D1 启动检查
    const expiredUser = user(Math.floor(at(3, 0) / 1000));
    let e1 = null;
    try { await checker.getEgressIp({ type: 'socks5', server, username: expiredUser, password: 'pw' }, { budgetMs: 6000 }); } catch (e) { e1 = e; }
    ok('D1 已到期的凭据被拒 ⇒ 归因为「凭据被拒」且标记已到期', !!e1 && e1.conclusion === 'credentials_rejected' && e1.credExpired === true, e1 && e1.conclusion);
    ok('D1b 提示一开头就是「已到期」和到期时刻（界面只留前 200 字）', !!e1 && /^代理凭据已到期（到期时间 \d\d:\d\d/.test(e1.message)
      && !/可能只是临时|稍等后重试|稍后重试即可/.test(e1.message), e1 && e1.message.slice(0, 80));
    let e2 = null;
    // 「未到期」的凭据必须相对真实当前时刻构造：写死 2026-12-12 09:00 在次日就会过期（2026-12-20 复跑踩到）。
    const notYetExpiredUser = user(Math.floor((Date.now() + 24 * 3600 * 1000) / 1000));
    try { await checker.getEgressIp({ type: 'socks5', server, username: notYetExpiredUser, password: 'pw' }, { budgetMs: 6000 }); } catch (e) { e2 = e; }
    ok('D1c 未到期的凭据被拒 ⇒ 仍是「可能临时中断」（C267）', !!e2 && e2.conclusion === 'credentials_rejected' && e2.credExpired === false
      && /临时中断/.test(e2.message), e2 && e2.message.slice(0, 60));
    let e3 = null;
    try { await checker.getEgressIp({ type: 'socks5', server, username: 'plain-user', password: 'pw' }, { budgetMs: 6000 }); } catch (e) { e3 = e; }
    ok('D1d 用户名不带时间戳 ⇒ 不标记已到期', !!e3 && e3.credExpired === false && e3.conclusion === 'credentials_rejected');

    // D2 阻止启动时的提示
    ipGeo.__setDepsForTest({
      getProxyEgressGeo: async () => { const x = new Error('代理凭据被拒（x）'); x.credExpired = true; throw x; },
    });
    let strictMsg = '';
    try { await ipGeo.resolveForOverride({ timezoneMode: 'ip' }, { server, username: expiredUser }, { strict: true, cache: false }); } catch (e) { strictMsg = e.message; }
    ok('D2 已到期时阻止启动的提示不再让人「稍等后重试」', /凭据已到期/.test(strictMsg) && /重新生成代理凭据/.test(strictMsg)
      && !/可能只是临时|稍等后重试|稍后重试即可/.test(strictMsg), strictMsg.slice(0, 120));
    ipGeo.__setDepsForTest({ getProxyEgressGeo: async () => { throw new Error('代理凭据被拒（x）'); } });
    let plainMsg = '';
    try { await ipGeo.resolveForOverride({ timezoneMode: 'ip' }, { server, username: 'plain-user' }, { strict: true, cache: false }); } catch (e) { plainMsg = e.message; }
    ok('D2b 未到期时提示与之前逐字相同', /避免指纹回退成本机直连导致泄露。这类代理不保证持续在线，可能只是临时断开：稍等后重试即可，不需要换 IP。/.test(plainMsg), plainMsg.slice(0, 120));
    ipGeo.__resetDepsForTest(); ipGeo.__clearCacheForTest();

    // D3 浏览器会话里的日志
    const captureWarn = async (fn) => { const lines = []; const orig = console.warn; console.warn = (...a) => lines.push(a.join(' ')); try { return { result: await fn(), lines }; } finally { console.warn = orig; } };
    const browserOnce = (port) => new Promise((resolve, reject) => {
      const s = net.connect(port, '127.0.0.1'); const t = setTimeout(() => { s.destroy(); reject(new Error('client timeout')); }, 20000);
      let stage = 0;
      s.on('error', (x) => { clearTimeout(t); reject(x); });
      s.on('data', (d) => {
        if (stage === 0) { stage = 1; const h = Buffer.from('example.com'); s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([0, 80])])); }
        else { clearTimeout(t); const rep = d[1]; s.destroy(); resolve(rep); }
      });
      s.write(Buffer.from([5, 1, 0]));
    });
    for (const [label, uname, want] of [['已到期', expiredUser, /到期时间 \d\d:\d\d 已过.*重试都无效/], ['未到期', 'plain-user', /稍后重试或重新启动环境即可/]]) {
      const shim = await SHIM.startShim({ host: '127.0.0.1', port: upPort, username: uname, password: 'pw' }, { hopProxy: null });
      try {
        // 拒绝认证的日志在重试过程中写出；浏览器拿到失败应答后再留一小段时间收尾。
        const { result: rep, lines } = await captureWarn(async () => { const r = await browserOnce(shim.port); await sleep(600); return r; });
        ok('D3 ' + label + '：浏览器拿到失败应答，上游被拒 3 次', rep === 1 && shim.stats.authRejects === 3, 'rep=' + rep + ' authRejects=' + shim.stats.authRejects);
        const line = lines.find((l) => /已停止自动重试/.test(l));
        ok('D3 ' + label + '：停止重试的那行日志' + (want.source.indexOf('到期') >= 0 ? '说明凭据已到期、重试无效' : '仍说稍后重试即可'),
          !!line && want.test(line), lines.join(' | ').slice(0, 200));
        const authLines = lines.filter((l) => /上游.*拒绝认证/.test(l));
        // 既有两条累计日志说的是「不是浏览器把出口 IP 用坏」，停止重试那条说「不需要换 IP」。
        ok('D3 ' + label + '：三条日志都不建议换 IP', authLines.length === 3 && !lines.some((l) => /建议更换|建议换|请更换 IP/.test(l))
          && authLines.filter((l) => /累计/.test(l)).every((l) => /不是浏览器把出口 IP「用坏」了/.test(l)) && authLines.filter((l) => /连续拒绝认证/.test(l)).every((l) => /不需要换 IP/.test(l)),
          JSON.stringify(lines).slice(0, 400));
      } finally { shim.server.close(); }
    }
  } finally { srv.close(); }

  console.log('\n==== C268 结果: PASS=' + pass + ' FAIL=' + reds.length + ' ====');
  if (reds.length) { for (const r of reds) console.log('  ✗ ' + r); process.exit(1); }
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error('fatal', e); process.exit(1); });
