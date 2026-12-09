#!/usr/bin/env node
'use strict';
// C238 守护测试：出口 IP 使用历史（复用检测）。
//
// 覆盖：
//   A. ipUsage 模块运行时行为（真跑，隔离数据根，不碰生产 server/data/）
//   B. index.js 的静态委托断言（check / check-geo / check-inline / launch 四个接线点）
//
// 运行：node server/scripts/test_c238_ip_usage.js
// 隔离：FPB_DATA_DIR 必须在首个 require 之前设置（dataRoot 在模块加载期解析）。

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ---- 隔离：数据根指向临时目录，绝不污染生产 server/data/ ----
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c238-ipusage-'));
process.env.FPB_DATA_DIR = TMP;

const ipUsage = require('../ipUsage');

const results = [];
function t(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
  } catch (e) {
    results.push({ name, ok: false, err: e && e.message ? e.message : String(e) });
  }
}

const IP = '203.0.113.77';
const IP2 = '198.51.100.23';

// ---------- A. IP 形态校验 ----------
t('isValidIp: 合法 IPv4 为 true', () => assert.strictEqual(ipUsage.isValidIp('1.2.3.4'), true));
t('isValidIp: 合法 IPv6 为 true', () => assert.strictEqual(ipUsage.isValidIp('2001:db8::1'), true));
t('isValidIp: 越界 IPv4 为 false', () => assert.strictEqual(ipUsage.isValidIp('999.1.1.1'), false));
t('isValidIp: 非 IP 字符串为 false', () => assert.strictEqual(ipUsage.isValidIp('not-an-ip'), false));
t('isValidIp: 空串为 false', () => assert.strictEqual(ipUsage.isValidIp(''), false));
t('isValidIp: null 为 false', () => assert.strictEqual(ipUsage.isValidIp(null), false));
t('isValidIp: 缺段的 IPv4 为 false', () => assert.strictEqual(ipUsage.isValidIp('1.2.3'), false));
t('isValidIp: 双 :: 的 IPv6 为 false', () => assert.strictEqual(ipUsage.isValidIp('2001:db8::1::2'), false));

// ---------- B. 记录与查询 ----------
t('record: 合法 IP 写入成功并返回 use', () => {
  const u = ipUsage.record(IP, { workspaceId: 'wsA', profileId: 'p_1', profileName: '环境 555', proxyId: 'px_1', source: 'launch', at: 1000 });
  assert.ok(u, 'record 应返回 use');
  assert.strictEqual(u.profileId, 'p_1');
  assert.strictEqual(u.at, 1000);
});

t('lookup: 记录后可查到，reused=true', () => {
  const r = ipUsage.lookup(IP, { workspaceId: 'wsA' });
  assert.strictEqual(r.reused, true);
  assert.strictEqual(r.totalUses, 1);
  assert.strictEqual(r.ip, IP);
});

t('lookup: usedBy 带环境名与时间戳', () => {
  const r = ipUsage.lookup(IP, { workspaceId: 'wsA' });
  assert.strictEqual(r.usedBy[0].profileName, '环境 555');
  assert.strictEqual(r.usedBy[0].at, 1000);
  assert.strictEqual(r.firstUsedAt, 1000);
  assert.strictEqual(r.lastUsedAt, 1000);
});

t('lookup: 未知 IP 返回空复用信息', () => {
  const r = ipUsage.lookup('192.0.2.99', { workspaceId: 'wsA' });
  assert.strictEqual(r.reused, false);
  assert.strictEqual(r.totalUses, 0);
  assert.deepStrictEqual(r.usedBy, []);
});

t('lookup: 排除当前环境自己后不再算复用', () => {
  const r = ipUsage.lookup(IP, { workspaceId: 'wsA', excludeProfileId: 'p_1' });
  assert.strictEqual(r.reused, false);
});

t('lookup: 工作区之间互不可见（身份隔离）', () => {
  const r = ipUsage.lookup(IP, { workspaceId: 'wsB' });
  assert.strictEqual(r.reused, false);
});

t('lookup: 排除项不影响其它环境的记录', () => {
  ipUsage.record(IP, { workspaceId: 'wsA', profileId: 'p_2', profileName: '环境 556', source: 'launch', at: 2000 });
  const r = ipUsage.lookup(IP, { workspaceId: 'wsA', excludeProfileId: 'p_1' });
  assert.strictEqual(r.reused, true);
  assert.strictEqual(r.totalUses, 1);
  assert.strictEqual(r.usedBy[0].profileId, 'p_2');
});

t('record: 非法 IP 不写库（返回 null）', () => {
  const before = fs.existsSync(ipUsage.FILE) ? fs.readFileSync(ipUsage.FILE, 'utf8') : '';
  const u = ipUsage.record('not-an-ip', { workspaceId: 'wsA', profileId: 'p_9' });
  assert.strictEqual(u, null);
  const after = fs.existsSync(ipUsage.FILE) ? fs.readFileSync(ipUsage.FILE, 'utf8') : '';
  assert.strictEqual(after, before, '非法 IP 不应改动历史文件');
});

// ---------- C. 窗口裁剪与时间序 ----------
t('窗口: 超过 USES_WINDOW 后只保留最近 N 条', () => {
  const n = ipUsage.USES_WINDOW + 5;
  for (let i = 0; i < n; i++) {
    ipUsage.record(IP2, { workspaceId: 'wsA', profileId: 'p_w', profileName: '窗', source: 'launch', at: 100000 + i });
  }
  const r = ipUsage.lookup(IP2, { workspaceId: 'wsA' });
  assert.strictEqual(r.totalUses, ipUsage.USES_WINDOW, '应裁剪到 USES_WINDOW');
});

t('时间序: lastUsedAt 是最新、firstUsedAt 是最早', () => {
  const r = ipUsage.lookup(IP2, { workspaceId: 'wsA' });
  const times = r.usedBy.map((u) => u.at);
  assert.deepStrictEqual(times.slice().sort((a, b) => b - a), times, 'usedBy 应按时间倒序');
  assert.strictEqual(r.lastUsedAt, Math.max.apply(null, times));
  assert.strictEqual(r.firstUsedAt, Math.min.apply(null, times));
});

// ---------- D. 落盘 ----------
t('落盘: 历史文件写在隔离数据根下且是合法 JSON', () => {
  assert.ok(fs.existsSync(ipUsage.FILE), 'ip-usage.json 应存在');
  const j = JSON.parse(fs.readFileSync(ipUsage.FILE, 'utf8'));
  assert.ok(j.ips && typeof j.ips === 'object');
  assert.ok(j.ips[IP], '记录过的 IP 应在库里');
  assert.ok(j.ips[IP].firstSeenAt >= 0);
});

t('落盘: 文件位于隔离目录（未污染生产数据根）', () => {
  assert.ok(ipUsage.FILE.indexOf(TMP) === 0, '历史文件必须在临时隔离目录内，实际: ' + ipUsage.FILE);
});

t('summaryByIp: 工作区维度汇总 IP 使用', () => {
  const s = ipUsage.summaryByIp('wsA');
  assert.ok(s[IP], '汇总里应含该 IP');
  assert.strictEqual(s[IP].profileCount, 2);
  assert.strictEqual(s[IP].totalUses, 2, 'IP 共被记录 2 次（p_1、p_2）');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(s, IP2), true);
});

// ---------- E. 静态委托断言（HTTP 接线点无法真跑代理，故用静态委托） ----------
const INDEX = path.join(__dirname, '..', 'index.js');
const src = fs.readFileSync(INDEX, 'utf8');
function countOccurrences(needle) {
  return src.split(needle).length - 1;
}
t('接线: index.js 引入 ipUsage 模块', () => {
  assert.ok(countOccurrences("require('./ipUsage')") >= 1);
});
t('接线: check 路由把 ipUsage 放进响应', () => {
  const seg = src.slice(src.indexOf("'/proxies/:id/check'"), src.indexOf("'/proxies/health'"));
  assert.ok(seg.indexOf('ipUsage.lookup') >= 0, 'check 路由应调用 ipUsage.lookup');
  assert.ok(/res\.json\(\{[^}]*ipUsage/.test(seg), 'check 响应应带 ipUsage 字段');
});
t('接线: check-geo 路由把 ipUsage 放进响应', () => {
  const seg = src.slice(src.indexOf("'/proxies/:id/check-geo'"), src.indexOf("'/proxies/check-inline'"));
  assert.ok(seg.indexOf('ipUsage.lookup') >= 0);
  assert.ok(/res\.json\(\{[^}]*ipUsage/.test(seg));
});
t('接线: check-inline 路由把 ipUsage 放进响应', () => {
  const seg = src.slice(src.indexOf("'/proxies/check-inline'"), src.indexOf("'// ---------------- Browser control'"));
  assert.ok(seg.indexOf('ipUsage.lookup') >= 0);
});
t('接线: launch 记录真实使用并回传复用信息', () => {
  const seg = src.slice(src.indexOf("'/browser/:id/launch'"), src.indexOf("'/browser/:id/cdp'"));
  assert.ok(seg.indexOf('ipUsage.record') >= 0, 'launch 应记录使用');
  assert.ok(seg.indexOf('excludeProfileId: p.id') >= 0, 'launch 查询应排除当前环境自己');
  assert.ok(/res\.json\(\{[^}]*ipUsage/.test(seg), 'launch 响应应带 ipUsage');
});
t('接线: 检测路由不写历史（观测 ≠ 使用）', () => {
  const seg = src.slice(src.indexOf("'/proxies/:id/check'"), src.indexOf('// ---------------- Browser control'));
  assert.ok(seg.length > 0, '应能定位到代理路由区段');
  assert.ok(seg.indexOf('ipUsage.record') < 0, '代理检测不得写入使用历史');
});

// ---------- 汇总 ----------
const failed = results.filter((r) => !r.ok);
console.log('\nC238 · 出口 IP 使用历史（复用检测）守护测试');
results.forEach((r) => {
  console.log((r.ok ? '  ✓ ' : '  ✗ ') + r.name + (r.ok ? '' : '  → ' + r.err));
});
console.log('\n通过 ' + (results.length - failed.length) + '/' + results.length);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { /* 临时目录清不掉不影响结论 */ }
if (failed.length) { console.error('\n失败 ' + failed.length + ' 项'); process.exit(1); }
console.log('全部通过');
