#!/usr/bin/env node
'use strict';
// C246 守护测试：代理检测不再挂起（界面「检测」按钮不再无限转圈）。
//
// 缺陷背景（实测取证）：
//   ① `checkProxy` 实测耗时 **40.3s** —— 界面按钮转 40 秒；
//      原因：detectProxyProtocol 对两种协议**各跑一份完整 30s 预算**（合计 60s 上限）。
//   ② `tlsOver`（TLS 握手）**完全没有超时** —— 代理「接受 TCP 但不回应握手」时
//      可**无限挂起**；C228 的预算只在**尝试之间**检查，约束不到进行中的握手。
//   ③ 前端 `req()` 的 fetch **默认永不超时** ⇒ 服务端一旦悬挂，按钮永远转圈。
//
// 断言策略：真跑 + 静态断言结合。
// 运行：node server/scripts/test_c246_proxy_check_timeout.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const pc = require('../proxyChecker');
// C94：显式安全端口（禁用裸随机端口 —— 动态端口可能落在 Chrome 黑名单内 ⇒ 概率性假红）
const { listenSafe } = require('./lib_safe_port');

const results = [];
function t(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}
async function ta(name, fn) {
  try { await fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}

// ---------------- A 组：源码硬断言 ----------------
const pcSrc = fs.readFileSync(path.join(ROOT, 'server', 'proxyChecker.js'), 'utf8');
const idxSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
const apiSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'api.js'), 'utf8');

t('A1 tlsOver 必有超时（否则握手挂起可无限等待）', () => {
  const i = pcSrc.indexOf('function tlsOver');
  assert.ok(i > 0, '找不到 tlsOver');
  const seg = pcSrc.slice(i, i + 1200);
  assert.ok(/timeoutMs/.test(seg), 'tlsOver 无超时参数');
  assert.ok(/setTimeout/.test(seg), 'tlsOver 未设置超时定时器');
  assert.ok(/tls handshake timeout/.test(seg), '缺超时错误文案');
});

t('A2 detectProxyProtocol 两轮共享同一个总预算（不是各一份）', () => {
  const i = pcSrc.indexOf('async function detectProxyProtocol');
  assert.ok(i > 0, '找不到 detectProxyProtocol');
  const seg = pcSrc.slice(i, i + 1400);
  assert.ok(/deadline/.test(seg), '未用共享 deadline');
  assert.ok(/budgetMs/.test(seg), '未接受预算参数');
  assert.ok(/remain < EGRESS_MIN_ATTEMPT_MS/.test(seg), '未按剩余预算提前退出');
});

t('A3 checkProxy / checkProxyGeo 默认用检测专用短预算', () => {
  assert.ok(/PROXY_CHECK_BUDGET_MS/.test(pcSrc), '缺检测专用预算常量');
  assert.ok(/proxyCheckBudgetMs/.test(pcSrc), '缺 proxyCheckBudgetMs');
  assert.ok(/FPB_PROXY_CHECK_BUDGET_MS/.test(pcSrc), '缺逃生阀');
  const i = pcSrc.indexOf('async function checkProxy(proxy, opts)');
  const seg = pcSrc.slice(i, i + 500);
  assert.ok(/proxyCheckBudgetMs\(\)/.test(seg), 'checkProxy 未用短预算');
});

t('A4 三个检测路由都有兜底超时（无论如何必须响应）', () => {
  assert.ok(/function withTimeout/.test(idxSrc), '缺 withTimeout');
  const seg = idxSrc.slice(idxSrc.indexOf("proxyRouter.post('/proxies/:id/check'"),
    idxSrc.indexOf("proxyRouter.post('/proxies/check-inline'") + 2000);
  const count = (seg.match(/withTimeout\(/g) || []).length;
  assert.ok(count >= 3, '三个检测路由未全部接入 withTimeout（实际 ' + count + ' 处）');
  assert.ok(/FPB_PROXY_CHECK_TIMEOUT_MS/.test(idxSrc), '缺逃生阀');
});

t('A5 前端 fetch 有超时（按钮不会无限转圈）', () => {
  assert.ok(/AbortController/.test(apiSrc), '未用 AbortController');
  assert.ok(/timeoutMs/.test(apiSrc), '未支持 timeoutMs');
  const i = apiSrc.indexOf('checkInlineProxy');
  const seg = apiSrc.slice(i - 400, i + 200);
  assert.ok(/timeoutMs/.test(seg), '代理检测未传 timeoutMs');
  assert.ok(/TIMEOUT/.test(apiSrc), '缺超时错误码');
});

t('A6 启动路径的 30s 预算口径不变（不动既有排障语义）', () => {
  assert.ok(/EGRESS_TOTAL_BUDGET_MS = 30 \* 1000/.test(pcSrc), '启动预算被改动');
  assert.ok(/FPB_EGRESS_BUDGET_MS/.test(pcSrc), '启动预算逃生阀丢失');
});

// ---------------- B 组：真跑 ----------------
(async () => {
  // B1：checkProxy 对一个不可达代理必须在**检测预算内**返回（不是启动预算的两倍）
  await ta('B1 checkProxy 在检测预算内返回（≤ 20s）', async () => {
    const proxy = { type: 'socks5', server: '127.0.0.1:59999', username: 'u', password: 'p' };
    const t0 = Date.now();
    const r = await pc.checkProxy(proxy);
    const spent = Date.now() - t0;
    assert.ok(r && r.ok === false, '不可达代理应返回 ok=false，实际 ' + JSON.stringify(r).slice(0, 120));
    assert.ok(spent <= 20000, '耗时 ' + spent + 'ms 超过 20s（检测预算未被遵守）');
  });

  // B2：detectProxyProtocol 共享预算 —— 两种协议合计不超过一份预算
  await ta('B2 detectProxyProtocol 两轮合计不超总预算', async () => {
    const proxy = { type: 'socks5', server: '127.0.0.1:59999', username: 'u', password: 'p' };
    const t0 = Date.now();
    try {
      await pc.detectProxyProtocol(proxy, { budgetMs: 6000 });
    } catch (e) { /* 预期失败 */ }
    const spent = Date.now() - t0;
    // 两份 6s 预算 ⇒ 最长 12s；共享一份 ⇒ ≤6s + 余量
    assert.ok(spent <= 9000, '耗时 ' + spent + 'ms —— 两轮未共享预算');
  });

  // B3：getEgressIp 支持外部指定预算
  await ta('B3 getEgressIp 接受 budgetMs 参数', async () => {
    const proxy = { type: 'socks5', server: '127.0.0.1:59999', username: 'u', password: 'p' };
    const t0 = Date.now();
    try {
      await pc.getEgressIp(proxy, { budgetMs: 4000 });
    } catch (e) { /* 预期失败 */ }
    const spent = Date.now() - t0;
    assert.ok(spent <= 8000, '指定 4s 预算却耗时 ' + spent + 'ms');
  });

  // B4：tlsOver 对不回应握手的 socket 必须超时退出
  await ta('B4 tlsOver 对不回应握手的 socket 会超时退出', async () => {
    const net = require('net');
    // 起一个只接受连接、但永不回应的服务器
    const srv = net.createServer((s) => { /* 故意不回应 */ });
    await listenSafe(srv, '127.0.0.1');
    const port = srv.address().port;
    const sock = net.connect(port, '127.0.0.1');
    await new Promise((r) => sock.once('connect', r));
    const t0 = Date.now();
    let msg = '';
    try {
      await pc.tlsOver(sock, 'example.com', 1500);
    } catch (e) { msg = String(e.message || e); }
    const spent = Date.now() - t0;
    try { srv.close(); } catch (e) {}
    try { sock.destroy(); } catch (e) {}
    assert.ok(spent <= 4000, '握手超时未生效，耗时 ' + spent + 'ms');
    assert.ok(/timeout/i.test(msg), '错误文案未说明超时，实际: ' + msg);
  });

  // ---------------- 输出 ----------------
  const pass = results.filter((r) => r.ok).length;
  const fail = results.filter((r) => !r.ok);
  results.forEach((r) => { if (!r.ok) console.log('FAIL ' + r.name + ' :: ' + r.err); });
  console.log('\nC246: ' + pass + ' passed, ' + fail.length + ' failed');
  if (fail.length) process.exit(1);
})();
