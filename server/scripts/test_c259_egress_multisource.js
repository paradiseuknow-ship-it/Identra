'use strict';
// C259 — 「出口 IP 单源」守护
//
// 真事故（2026-12-11，用户连问两轮「是不是 S5 的问题」）：
//   现象：换一个 IP 用一会儿就「无法访问网络」，换多少个都一样，这两天频繁出现。
//   分层实测该住宅 SOCKS5（51.79.193.11:8999，出口 91.53.238.198 德国）：
//     · TCP 0.4s → 问候 → 认证通过 → CONNECT 应答 1.4–2.8s
//     · 时序 10 轮 × 10s：10/10 成功；并发 8/8、16/16 成功；隧道内真取到 HTTP 200
//     ⇒ **代理完全可用**，不是「S5 挂了」，也不是并发/带宽被打满。
//   真正的错判来自产品侧：出口 IP 只查 api.ipify.org 这一个目标，而同一链路上各源实测耗时
//     icanhazip 4.8s · ip-api 7.6s · ipify 9.8s · ipinfo 9.3s · ifconfig.me 16.2s，
//     单次尝试预算却是 8s ⇒ 最常用的源永远超窗 ⇒ 「可用代理被判成出口不可达」，
//     用户被推去换 IP（换多少都没用，坏的是目标站）。
//
// 判据：
//   A 形状：出口源是多源、首个是最快源、每源有自己的解析函数（不得只剩 ipify）。
//   B 预算：单次尝试预算 ≥ 实测最慢**可用**源；存在单策略上限且 < 尝试预算（保证多源能轮到）；
//          检测/体检预算 ≥ 一次尝试（否则永远跑不满一次）。
//   C 行为（端到端）：假 SOCKS5 上「源 1 挂死、源 2 立刻给 IP」⇒ 必须仍解析出出口 IP。
//      —— 这条是核心：它证明多源真的在轮，而不是只在代码里躺着。
//   D 静态回归：TLS / GET 仍必须吃 leftMs() 剩余（C256 B4 不放宽）。
//   E 静态反向咬：扫描器对「单源 ipify 硬编码」必须命中（避免扫描器坏了还报绿）。

const net = require('net');
const fs = require('fs');
const path = require('path');
const { listenSafe } = require('./lib_safe_port');

const CHECKER = path.resolve(__dirname, '../proxyChecker.js');

let pass = 0;
let fail = 0;
const reds = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; reds.push(name + (detail ? ' :: ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' :: ' + detail : '')); }
}

// ── 假 SOCKS5 网关：按 CONNECT 目标域名分流 ────────────────────────────────
// icanhazip.com → 握手成功后**故意不回**（模拟源 1 挂死）
// 其它          → 立刻回 CONNECT 成功，并对 GET 回一个 JSON
function startFakeGateway(jsonBodyForOthers) {
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let step = 'greet';
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (step === 'greet' && buf.length >= 2 && buf[0] === 0x05) {
        buf = Buffer.alloc(0);
        sock.write(Buffer.from([0x05, 0x02]));                     // 要求用户名密码认证
        step = 'auth';
        return;
      }
      if (step === 'auth' && buf.length >= 2) {
        buf = Buffer.alloc(0);
        sock.write(Buffer.from([0x01, 0x00]));                      // 认证通过
        step = 'connect';
        return;
      }
      if (step === 'connect' && buf.length >= 5) {
        if (buf[0] !== 0x05 || buf[1] !== 0x01) return;
        const atyp = buf[3];
        let host, off;
        if (atyp === 0x03) {
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.slice(5, 5 + len).toString('utf8');
          off = 5 + len;
        } else if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = Array.from(buf.slice(4, 8)).join('.');
          off = 8;
        } else { return; }
        const port = buf.readUInt16BE(off);
        buf = Buffer.alloc(0);
        if (host === 'icanhazip.com') { step = 'swallow'; return; }  // ← 源 1：不回，挂死
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        step = 'http';
        sock._port = port;
        return;
      }
      if (step === 'http') {
        if (!/\r\n\r\n/.test(buf.toString('latin1'))) return;
        buf = Buffer.alloc(0);
        const body = jsonBodyForOthers;
        sock.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ' +
          body.length + '\r\nConnection: close\r\n\r\n' + body);
        step = 'done';
      }
    });
  });
  return listenSafe(server, '127.0.0.1').then(() => ({ server, port: server.address().port }));
}

(async () => {
  console.log('=== C259 出口 IP 多源守护 ===');
  const src = fs.readFileSync(CHECKER, 'utf8');

  // ── A 形状 ────────────────────────────────────────────────────────────────
  // 取块必须按**完整赋值语句**定位：`indexOf('const EGRESS_SOURCES')` 会命中
  // `const EGRESS_SOURCES_OLD` 这类前缀（咬测实证 —— 那时 A2/A3/A4 检的是旧数组，
  // 于是「退回单源」照样全绿，属真空绿）。
  const blockMatch = src.match(/const\s+EGRESS_SOURCES\s*=\s*\[/);
  ok('A1 存在多源表 EGRESS_SOURCES', !!blockMatch);
  const srcIdx = blockMatch ? blockMatch.index : -1;
  const srcBlock = srcIdx >= 0
    ? src.slice(srcIdx, src.indexOf('];', srcIdx) >= 0 ? src.indexOf('];', srcIdx) + 2 : src.length)
    : '';
  const hostList = (srcBlock.match(/host:\s*'([^']+)'/g) || []).map((s) => s.replace(/.*'([^']+)'.*/, '$1'));
  ok('A2 源数量 ≥ 2（不再是单源）', hostList.length >= 2, 'hosts=' + hostList.join(','));
  ok('A3 首选源是实测最快的 icanhazip（第一个 host 必须是它）',
    hostList[0] === 'icanhazip.com' && hostList.indexOf('api.ipify.org') > 0,
    'hosts=' + hostList.join(','));
  ok('A4 每源自带解析函数（纯文本 / ip-api json / ipify json 三种形态都能解）',
    (srcBlock.match(/parse:/g) || []).length === hostList.length && hostList.length >= 2,
    'parse=' + (srcBlock.match(/parse:/g) || []).length + ' hosts=' + hostList.length);
  ok('A5 ipify 只作为其中之一，不再独占出口查询', !/const\s+IPIFY\s*=\s*\{\s*host:\s*'api\.ipify\.org'/.test(src));

  // ── B 预算标定 ────────────────────────────────────────────────────────────
  const num = (re) => { const m = src.match(re); return m ? Number(m[1]) * 1000 : 0; };
  const attempt = num(/const\s+EGRESS_ATTEMPT_MS\s*=\s*(\d+)\s*\*\s*1000/);
  const strat = num(/const\s+EGRESS_STRATEGY_MS\s*=\s*(\d+)\s*\*\s*1000/);
  const checkBudget = num(/const\s+PROXY_CHECK_BUDGET_MS\s*=\s*(\d+)\s*\*\s*1000/);
  const integBudget = num(/const\s+PROFILE_INTEGRITY_BUDGET_MS\s*=\s*(\d+)\s*\*\s*1000/);
  ok('B1 单次尝试预算 ≥ 10s（实测最慢可用源 ipify 9.8s，8s 必然切在波动区）', attempt >= 10000, 'got=' + attempt);
  ok('B2 存在单策略上限且小于尝试预算（保证多源能轮到）', strat > 0 && strat < attempt, 'strategy=' + strat + ' attempt=' + attempt);
  ok('B3 检测预算 ≥ 一次尝试（否则永远跑不满一次就判失败）', checkBudget >= attempt, 'check=' + checkBudget);
  ok('B4 体检预算 ≥ 一次尝试', integBudget >= attempt, 'integrity=' + integBudget);

  // ── D 静态回归（C256 不放宽）──────────────────────────────────────────────
  ok('D1 TLS 与 GET 仍取 leftMs() 剩余量',
    /tlsOver\(info\.socket,\s*src\.host,\s*leftMs\(\)\)/.test(src) &&
    /httpGetOverSocket\(sock,\s*src\.host,\s*src\.path,\s*leftMs\(\)\)/.test(src));
  ok('D2 策略预算仍受 attempt 截止约束（不得回到按源数均分）',
    /Math\.min\(Math\.floor\(attemptBudget\s*\*\s*0\.8\),\s*remainAttempt\)/.test(src) &&
    !/attemptBudget\s*\/\s*EGRESS_SOURCES\.length/.test(src));

  // ── E 扫描器反向咬 ────────────────────────────────────────────────────────
  const staleSingleSource = "const IPIFY = { host: 'api.ipify.org', port: 443, path: '/?format=json' };";
  ok('E1 反向咬：单源 ipify 硬编码必须被 A5 的模式判据命中',
    /const\s+IPIFY\s*=\s*\{\s*host:\s*'api\.ipify\.org'/.test(staleSingleSource));

  // ── C 行为：源 1 挂死、源 2 应答 ⇒ 仍须解析出出口 IP ───────────────────────
  const gw = await startFakeGateway('{"status":"success","query":"203.0.113.7"}');
  const proxy = { type: 'socks5', server: '127.0.0.1:' + gw.port, username: 'u' + 'ser', password: 'p' + 'ass' };
  const checker = require(CHECKER);
  const t0 = Date.now();
  let got = null;
  let errMsg = null;
  try {
    got = await checker.getEgressIp(proxy, { budgetMs: 14000 });
  } catch (e) {
    errMsg = (e && e.message) || String(e);
  }
  const spent = Date.now() - t0;
  try { gw.server.close(); } catch (e) {}

  ok('C1 源 1（icanhazip）挂死时，源 2 仍能给出出口 IP', got === '203.0.113.7', 'got=' + got + ' err=' + errMsg);
  ok('C2 回落耗时受预算约束（≤ 16s）', spent <= 16000, 'spent=' + spent + 'ms');

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + fail + ' ===');
  if (fail) { console.log('失败项:\n - ' + reds.join('\n - ')); }
  // 假网关上有意挂死的 socket 不会随 server.close() 消失（模拟源 1 挂死的代价），
  // 不显式退出会让本套件挂住不返回 —— 那是夹具副作用，不是被测行为。
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('BROKEN:', (e && e.stack) || e);
  process.exit(2);
});
