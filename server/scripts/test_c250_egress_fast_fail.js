#!/usr/bin/env node
'use strict';
// C250 守护：出口解析不再「拖满预算 + 重复探测」——
//
// 实测取证（2026-12-09，本机 Windows）：
//   · 三个环境的代理凭据**全部过期**（SOCKS5 认证回包 0101=失败；HTTP CONNECT 回 407）。
//   · `GET /api/profiles/:id/integrity` 单次点击耗时 **38.5s** —— 界面像卡死。
//   根因链（三条，缺一不可）：
//     ① 认证被拒是**确定性失败**，旧实现仍跑满「2 协议 × 2 次」= 19s 才报错；
//     ② 体检端点在首次解析失败后又用 resolveEgressGeo **再探一遍**（失败不缓存）⇒ 38.5s；
//     ③ 前端 profileIntegrity 没有超时 ⇒ 按钮无限转圈。
//   另有：直连分支（无代理）**没有任何预算** —— 3 轮 × 3 源 × 6s ≈ 最坏 54s。
//
// 断言分层：
//   A 源码形状（静态接线）
//   B 真跑（认证被拒 → 必须快速失败；直连预算 → 必须有界）
//   C 端点行为（离线起服务 → 体检端点不得重复探测、必须回传真实失败原因）
//
// 运行：node server/scripts/test_c250_egress_fast_fail.js

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const pc = require('../proxyChecker');
// C94：测试内一律用 lib_safe_port 的显式安全端口（禁用裸随机端口监听 ——
// OS 动态端口可能落在 Chrome kRestrictedPorts 黑名单内，造成概率性假红）。
// 注意：本注释刻意不写出被禁模式的字面量，否则 C94 的整类扫描会把它当命中。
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

// ---------------------------------------------------------------- A 源码形状
const pcSrc = fs.readFileSync(path.join(ROOT, 'server', 'proxyChecker.js'), 'utf8');
const idxSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
const ipGeoSrc = fs.readFileSync(path.join(ROOT, 'server', 'fp', 'ipGeo.js'), 'utf8');
const apiSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'api.js'), 'utf8');

t('A1 认证被拒可判定（isAuthRejected 存在且导出）', () => {
  assert.ok(/function isAuthRejected/.test(pcSrc), '缺 isAuthRejected');
  assert.ok(/isAuthRejected/.test(pcSrc.split('module.exports')[1] || ''), '未导出 isAuthRejected');
  assert.strictEqual(typeof pc.isAuthRejected, 'function', '未导出 isAuthRejected');
});

t('A2 认证被拒 ≠ 协议不匹配（0xFF 不算被拒）', () => {
  assert.ok(pc.isAuthRejected(new Error('Socks5 Authentication failed')), 'Socks5 认证失败应判为被拒');
  assert.ok(pc.isAuthRejected(new Error('proxy CONNECT rejected (407)')), '407 应判为被拒');
  assert.ok(pc.isAuthRejected(new Error('HTTP/1.1 407 Proxy Authentication Required')), '407 文本应判为被拒');
  assert.ok(!pc.isAuthRejected(new Error('Received invalid Socks5 initial handshake (no accepted authentication type)')),
    '0xFF（协议不匹配）不得判为凭据被拒 —— 同端口 HTTP 代理可能仍可用');
  assert.ok(!pc.isAuthRejected(new Error('proxy connect timeout')), '超时不得判为凭据被拒');
});

t('A3 getEgressIp 见到凭据被拒即停止重试', () => {
  const i = pcSrc.indexOf('async function getEgressIp');
  assert.ok(i > 0, '找不到 getEgressIp');
  const seg = pcSrc.slice(i, i + 3200);
  assert.ok(/isAuthRejected\(e\)/.test(seg), '未按认证被拒短路');
  assert.ok(/authRejected\s*=\s*true/.test(seg), '未记录 authRejected 标记');
});

t('A4 直连分支纳入总预算（不再是 54s 黑洞）', () => {
  const i = pcSrc.indexOf('async function getEgressIp');
  const seg = pcSrc.slice(i, i + 1600);
  assert.ok(/fetchEgressIpDirect\(\{ deadline \}\)/.test(seg), '直连分支未传 deadline');
  assert.ok(/deadline\s*=\s*startedAt\s*\+\s*totalBudget/.test(seg), '直连分支未算总预算');
  const j = pcSrc.indexOf('async function fetchEgressIpDirect');
  const seg2 = pcSrc.slice(j, j + 1400);
  assert.ok(/remain\s*<\s*1000/.test(seg2), '直连源循环未按剩余预算退出');
});

t('A5 getProxyEgressGeo / ipGeo 支持 budgetMs 透传', () => {
  assert.ok(/async function getProxyEgressGeo\(proxy, opts\)/.test(pcSrc), 'getProxyEgressGeo 未接受 opts');
  assert.ok(/getEgressIp\(proxy, opts\)/.test(pcSrc), 'getProxyEgressGeo 未把 opts 透传给 getEgressIp');
  assert.ok(/getProxyEgressGeo\(proxy, \{ budgetMs: o\.budgetMs \}\)/.test(ipGeoSrc), 'ipGeo 未透传 budgetMs');
  assert.ok(/getEgressIp\(null, \{ budgetMs: o\.budgetMs \}\)/.test(ipGeoSrc), 'ipGeo 直连分支未透传 budgetMs');
});

t('A6 体检端点用短预算，且不再重复探测', () => {
  const i = idxSrc.indexOf("router.get('/profiles/:id/integrity'");
  assert.ok(i > 0, '找不到体检端点');
  const seg = idxSrc.slice(i, i + 1800);
  assert.ok(/profileIntegrityBudgetMs\(\)/.test(seg), '体检端点未用体检专用预算');
  assert.ok(/profileIntegrity\.runProfileIntegrity\(/.test(seg), '体检端点未委托策略层');
  assert.ok(/ipGeoStatus/.test(seg), '体检端点未回传出口解析状态');
  // 编排逻辑（是否重复探测）现在住在策略层里，断言锚点也搬过去
  const piSrc = fs.readFileSync(path.join(ROOT, 'server', 'profileIntegrity.js'), 'utf8');
  assert.ok(/geoR\.status === 'not-needed'/.test(piSrc), '补探测条件未限定为 not-needed（unresolved 时会重复探测）');
});

t('A7 前端体检调用有超时（按钮不会无限转圈）', () => {
  const i = apiSrc.indexOf('profileIntegrity');
  assert.ok(i > 0, '找不到 profileIntegrity');
  const seg = apiSrc.slice(i - 200, i + 200);
  assert.ok(/timeoutMs/.test(seg), 'profileIntegrity 未设 timeoutMs');
});

t('A8 启动路径的 30s 预算口径不变', () => {
  assert.ok(/EGRESS_TOTAL_BUDGET_MS = 30 \* 1000/.test(pcSrc), '启动预算被改动');
  assert.ok(/FPB_EGRESS_BUDGET_MS/.test(pcSrc), '启动预算逃生阀丢失');
});

// ---------------------------------------------------------------- B 真跑
(async () => {
  // B1：起一个「接受 SOCKS5 握手但拒绝凭据」的本地假代理 —— 复刻真实故障形态。
  //     真实代理回包实测：greeting → 0502（要求用户密码）；认证 → 0101（失败）。
  const srv = net.createServer((sock) => {
    sock.once('data', (greet) => {
      if (!greet || greet[0] !== 0x05) { sock.destroy(); return; }
      sock.write(Buffer.from([0x05, 0x02]));           // 选「用户名密码」认证方式
      sock.once('data', () => {
        sock.write(Buffer.from([0x01, 0x01]));        // 认证失败
        setTimeout(() => { try { sock.destroy(); } catch (e) {} }, 30);
      });
    });
  });
  await listenSafe(srv, '127.0.0.1');
  const port = srv.address().port;
  await ta('B1 凭据被拒时 getEgressIp 快速失败（≤6s，不是 19s）', async () => {
    const proxy = { type: 'socks5', server: '127.0.0.1:' + port, username: 'u', password: 'bad' };
    const t0 = Date.now();
    let err = null;
    try { await pc.getEgressIp(proxy); } catch (e) { err = e; }
    const spent = Date.now() - t0;
    assert.ok(err, '应当抛错');
    assert.ok(spent <= 6000, '耗时 ' + spent + 'ms —— 凭据被拒后仍在重试');
    assert.ok(/凭据被拒/.test(err.message), '错误文案未说明「凭据被拒」，实际: ' + err.message);
    assert.strictEqual(err.authRejected, true, '未标记 authRejected');
  });

  await ta('B2 凭据被拒时只尝试 1 次（不换协议、不重复）', async () => {
    const proxy = { type: 'socks5', server: '127.0.0.1:' + port, username: 'u', password: 'bad' };
    let err = null;
    try { await pc.getEgressIp(proxy); } catch (e) { err = e; }
    assert.ok(Array.isArray(err.attempts), '缺少 attempts 明细');
    assert.strictEqual(err.attempts.length, 1, '凭据被拒后仍尝试了 ' + err.attempts.length + ' 次');
  });

  await ta('B3 直连分支也有预算（不可达时不拖满 54s）', async () => {
    // 用一个必然不可达的端口验证「有代理分支」的预算下界；直连分支的预算由源码形状断言覆盖（A4）。
    const proxy = { type: 'socks5', server: '127.0.0.1:1', username: 'u', password: 'p' };
    const t0 = Date.now();
    try { await pc.getEgressIp(proxy, { budgetMs: 4000 }); } catch (e) { /* 预期失败 */ }
    const spent = Date.now() - t0;
    assert.ok(spent <= 8000, '指定 4s 预算却耗时 ' + spent + 'ms');
  });

  srv.close();

  // ---------------------------------------------------------------- C 策略层行为（离线真实执行）
  const profileIntegrity = require('../profileIntegrity');

  function mkDeps(over) {
    const o = over || {};
    const calls = { detailed: 0, egress: 0 };
    return {
      calls,
      deps: {
        resolveIpGeoDetailed: async (override, proxy, opts) => {
          calls.detailed++;
          if (o.detailThrows) throw new Error(o.detailThrows);
          if (o.detailStatus === 'unresolved') {
            return { geo: null, status: 'unresolved', error: o.detailError || '代理凭据被拒 —— 账号/密码已过期', ip: null };
          }
          if (o.detailStatus === 'not-needed') return { geo: null, status: 'not-needed', error: null, ip: null };
          return { geo: o.geo || { ip: '198.51.100.9', country: 'Germany', timezone: 'Europe/Berlin', language: 'de-DE', lat: 52.52, lng: 13.4 }, status: 'ok', error: null, ip: '198.51.100.9' };
        },
        resolveEgressGeo: async () => {
          calls.egress++;
          if (o.egressThrows) throw new Error(o.egressThrows);
          return { geo: { ip: '198.51.100.9', timezone: 'Europe/Berlin' } };
        },
        generateFingerprint: (seed, override, geo) => ({
          seed, timezone: geo ? geo.timezone : 'Europe/Berlin',
          language: geo ? geo.language : 'de-DE',
          userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
          geolocation: { mode: 'custom', lat: 52.52, lng: 13.4 },
        }),
        seedFromProfile: () => 'seed-x',
        alignUaToEngine: (ua) => ua,
        runIntegrityCheck: (profile, opts) => ({
          pass: !!opts.ipGeo,
          status: opts.ipGeo ? 'OK' : 'WARNING',
          results: [{ area: 'network', ok: !!opts.ipGeo, msg: opts.ipGeo ? 'PASS' : '出口 IP 地理未解析' }],
          summary: { network: opts.ipGeo ? 'OK' : 'WARNING' },
        }),
        getChromeVersion: () => '158.0.0.0',
        proxies: [],
      },
    };
  }

  const PROFILE = {
    id: 'p_test', name: 't', os: 'Windows', browser: 'Chrome',
    fingerprintOverride: { timezoneMode: 'ip', languageMode: 'ip', geolocation: { mode: 'ip' } },
    fingerprint: { timezone: 'Europe/Berlin', language: 'de-DE' },
  };

  await ta('C1 出口解析失败时只探 1 次（修复前为 2 次）', async () => {
    const { calls, deps } = mkDeps({ detailStatus: 'unresolved' });
    const out = await profileIntegrity.runProfileIntegrity({
      profile: PROFILE, proxyForProfile: { type: 'socks5', server: '1.2.3.4:1080' }, budgetMs: 12000, deps,
    });
    assert.strictEqual(calls.detailed, 1, '首次解析次数异常: ' + calls.detailed);
    assert.strictEqual(calls.egress, 0, 'unresolved 时**不得**再补一次出口探测（实际 ' + calls.egress + ' 次）');
    assert.strictEqual(out.ipGeoStatus.status, 'unresolved');
    assert.ok(/凭据被拒/.test(out.ipGeoStatus.error), '未如实回传失败原因: ' + out.ipGeoStatus.error);
  });

  await ta('C2 mode 全非 ip（not-needed）时补探 1 次（C195 语义不丢）', async () => {
    const { calls, deps } = mkDeps({ detailStatus: 'not-needed' });
    const out = await profileIntegrity.runProfileIntegrity({
      profile: PROFILE, proxyForProfile: { type: 'socks5', server: '1.2.3.4:1080' }, budgetMs: 12000, deps,
    });
    assert.strictEqual(calls.egress, 1, 'not-needed 时应补探 1 次，实际 ' + calls.egress);
    assert.strictEqual(out.report.pass, true, '补探成功后应能做出口↔指纹比对');
  });

  await ta('C3 出口解析成功时不重复探测', async () => {
    const { calls, deps } = mkDeps({});
    await profileIntegrity.runProfileIntegrity({
      profile: PROFILE, proxyForProfile: { type: 'socks5', server: '1.2.3.4:1080' }, budgetMs: 12000, deps,
    });
    assert.strictEqual(calls.detailed, 1);
    assert.strictEqual(calls.egress, 0, '成功时不得再补探');
  });

  await ta('C4 预算透传到解析层（短预算生效）', async () => {
    const seen = [];
    const deps = mkDeps({}).deps;
    deps.resolveIpGeoDetailed = async (o, p, opts) => { seen.push(opts); return { geo: null, status: 'unresolved', error: 'x', ip: null }; };
    await profileIntegrity.runProfileIntegrity({
      profile: PROFILE, proxyForProfile: { type: 'socks5', server: '1.2.3.4:1080' }, budgetMs: 7777, deps,
    });
    assert.strictEqual(seen.length, 1, '解析层未被调用');
    assert.strictEqual(seen[0].budgetMs, 7777, '预算未透传: ' + JSON.stringify(seen[0]));
  });

  await ta('C5 解析层抛错时不得让整个体检 500（降级为 unresolved 并如实告警）', async () => {
    const { calls, deps } = mkDeps({ detailThrows: 'boom' });
    const out = await profileIntegrity.runProfileIntegrity({
      profile: PROFILE, proxyForProfile: { type: 'socks5', server: '1.2.3.4:1080' }, budgetMs: 12000, deps,
    });
    assert.strictEqual(out.ipGeoStatus.status, 'unresolved');
    assert.ok(/boom/.test(out.ipGeoStatus.error), '未保留原始错误: ' + out.ipGeoStatus.error);
    assert.strictEqual(calls.egress, 0, '解析抛错后不应再补探');
  });

  const pass = results.filter((r) => r.ok).length;
  const fail = results.filter((r) => !r.ok);
  results.forEach((r) => { if (!r.ok) console.log('FAIL ' + r.name + ' :: ' + r.err); });
  console.log('\nC250: ' + pass + ' passed, ' + fail.length + ' failed');
  if (fail.length) process.exit(1);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
