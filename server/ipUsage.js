'use strict';

// C238：出口 IP 使用历史 ——「这个 IP 之前被哪个环境用过、哪天用的」。
//
// 为什么必须单独记：
//   ① 住宅代理「一条代理条目 = 一个出口 IP」并不成立（rotating residential 每次连接
//      可能换 IP），所以复用性只能按**出口 IP** 判定，不能按代理条目判定。
//   ② 现有 proxyPool.recordCheck 记的是代理条目自身的健康档案
//      （滑动窗口 {ok, latencyMs, at}），**完全不记 IP** ⇒ 站点侧最容易被关联的特征
//      （同一出口 IP 先后出现在多个环境）在产品里查不到任何痕迹。
//
// 判据（建在内容形状上，不是标识符）：
//   「复用」= 该出口 IP 在**本工作区**的历史里出现过，且使用记录所属环境 ≠ 当前环境。
//   · 跨工作区不互查（身份隔离）。
//   · 排除当前环境自己 —— 同一环境反复重启不算「别人用过」。
//   · **检测不写入历史**：代理检测是「观测」，不是「使用」。若把检测也写进去，用户
//     连点两次检测就会自我判成「复用」，等于把观测当事实。写入只发生在真实使用
//     （环境启动并解析出出口 IP）那一刻。
//
// 存储：dataRoot()/ip-usage.json（与 profiles/proxies 同级，独立文件，互不影响）。
// 写路径沿用 db.js 同款范式：readFileSyncRetry（瞬时锁退避重试，耗尽 fail-loud）
// + atomicWriteFileSync（tmp+rename 原子写）。

const fs = require('fs');
const path = require('path');
const { dataRoot } = require('./dataRoot');
const { readFileSyncRetry, atomicWriteFileSync } = require('./fsSafe');

const FILE = path.join(dataRoot(), 'ip-usage.json');
const USES_WINDOW = 24;   // 每个 IP 保留最近 N 条使用记录（防无限增长）
const MAX_IPS = 5000;     // IP 表上限，超出按 lastSeenAt 淘汰最旧的

// 只接受像样的 IPv4 / IPv6，避免把错误串当 key 写进历史
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const IPV6_RE = /^[0-9a-fA-F:.]+$/;

function isValidIp(ip) {
  if (!ip || typeof ip !== 'string') return false;
  const s = ip.trim();
  if (!s || s.length > 45) return false;
  if (IPV4_RE.test(s)) return s.split('.').every((x) => Number(x) >= 0 && Number(x) <= 255);
  if (s.indexOf(':') < 0) return false;
  if (!IPV6_RE.test(s)) return false;
  // '::' 是 IPv6 的压缩写法，**最多出现一次**；出现两次（2001:db8::1::2）不是合法地址。
  if ((s.match(/::/g) || []).length > 1) return false;
  if (s.indexOf(':::') >= 0) return false;
  return true;
}

function ensureDir() {
  const dir = path.dirname(FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function readStore() {
  ensureDir();
  if (!fs.existsSync(FILE)) return { version: 1, ips: {} };
  let raw;
  try {
    raw = readFileSyncRetry(FILE);
  } catch (e) {
    // ENOENT 是合法缺省（集合尚未创建）；其余（瞬时锁耗尽等）必须 fail-loud，
    // 绝不能吞成空库 —— 那会把历史静默清空（与 C60/C61 同族 A 类事故同构）。
    if (e && e.code === 'ENOENT') return { version: 1, ips: {} };
    throw e;
  }
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || !j.ips || typeof j.ips !== 'object') return { version: 1, ips: {} };
    return { version: j.version || 1, ips: j.ips };
  } catch (e) {
    return { version: 1, ips: {} }; // 真损坏：保持空库契约
  }
}

function writeStore(store) {
  ensureDir();
  atomicWriteFileSync(FILE, JSON.stringify(store, null, 2), 'utf8');
}

function normWs(workspaceId) {
  return workspaceId === undefined || workspaceId === null ? '' : String(workspaceId);
}

// 记录一次**真实使用**（环境启动并解析出出口 IP）。
// 返回写入的 use 记录；IP 形态不合法则返回 null（不写脏数据）。
function record(ip, entry) {
  const key = String(ip || '').trim();
  if (!isValidIp(key)) return null;
  const e = entry || {};
  const store = readStore();
  const now = Number(e.at) || Date.now();
  let rec = store.ips[key];
  if (!rec || typeof rec !== 'object') {
    rec = { firstSeenAt: now, lastSeenAt: now, uses: [] };
    store.ips[key] = rec;
  }
  if (!Array.isArray(rec.uses)) rec.uses = [];
  if (!rec.firstSeenAt) rec.firstSeenAt = now;
  rec.lastSeenAt = now;
  const use = {
    workspaceId: normWs(e.workspaceId),
    profileId: e.profileId || null,
    profileName: e.profileName || null,
    proxyId: e.proxyId || null,
    source: e.source || 'launch',
    at: now,
  };
  rec.uses.push(use);
  if (rec.uses.length > USES_WINDOW) rec.uses.splice(0, rec.uses.length - USES_WINDOW);

  const keys = Object.keys(store.ips);
  if (keys.length > MAX_IPS) {
    keys.sort((a, b) => (store.ips[a].lastSeenAt || 0) - (store.ips[b].lastSeenAt || 0));
    for (let i = 0; i < keys.length - MAX_IPS; i++) delete store.ips[keys[i]];
  }
  writeStore(store);
  return use;
}

// 查询某出口 IP 的复用情况。
// excludeProfileId：排除当前环境自己（同一环境重启不是「别人用过」）。
// workspaceId 为 undefined 时不做工作区过滤（内部/诊断用）；传 null 之外的显式值
// 则只在本工作区内比较。
function lookup(ip, opts) {
  const o = opts || {};
  const key = String(ip || '').trim();
  const empty = { ip: key, reused: false, usedBy: [], firstUsedAt: null, lastUsedAt: null, totalUses: 0 };
  if (!isValidIp(key)) return empty;
  let store;
  try {
    store = readStore();
  } catch (e) {
    return empty; // 读取失败不阻断检测主流程
  }
  const rec = store.ips[key];
  if (!rec || !Array.isArray(rec.uses)) return empty;

  const filterWs = Object.prototype.hasOwnProperty.call(o, 'workspaceId') && o.workspaceId !== undefined;
  const ws = normWs(o.workspaceId);
  const exclude = o.excludeProfileId ? String(o.excludeProfileId) : null;

  const mine = rec.uses.filter((u) => {
    if (filterWs && normWs(u.workspaceId) !== ws) return false;
    if (exclude && u.profileId && String(u.profileId) === exclude) return false;
    return true;
  }).sort((a, b) => (b.at || 0) - (a.at || 0));

  if (!mine.length) return empty;
  return {
    ip: key,
    reused: true,
    usedBy: mine.map((u) => ({
      profileId: u.profileId || null,
      profileName: u.profileName || null,
      proxyId: u.proxyId || null,
      source: u.source || 'launch',
      at: u.at,
    })),
    firstUsedAt: (mine[mine.length - 1] && mine[mine.length - 1].at) || null,
    lastUsedAt: (mine[0] && mine[0].at) || null,
    totalUses: mine.length,
  };
}

// 工作区内所有 IP 的使用摘要（代理列表页用：一眼看出哪些 IP 被多个环境用过）。
function summaryByIp(workspaceId) {
  const out = {};
  let store;
  try {
    store = readStore();
  } catch (e) {
    return out;
  }
  const ws = normWs(workspaceId);
  Object.keys(store.ips).forEach((ip) => {
    const rec = store.ips[ip];
    if (!rec || !Array.isArray(rec.uses)) return;
    const mine = rec.uses.filter((u) => normWs(u.workspaceId) === ws);
    if (!mine.length) return;
    const sorted = mine.slice().sort((a, b) => (b.at || 0) - (a.at || 0));
    const profiles = [];
    sorted.forEach((u) => {
      if (u.profileId && profiles.indexOf(u.profileId) < 0) profiles.push(u.profileId);
    });
    out[ip] = {
      firstUsedAt: (sorted[sorted.length - 1] && sorted[sorted.length - 1].at) || null,
      lastUsedAt: (sorted[0] && sorted[0].at) || null,
      totalUses: mine.length,
      profileCount: profiles.length,
      profiles,
    };
  });
  return out;
}

module.exports = { record, lookup, summaryByIp, isValidIp, FILE, USES_WINDOW, MAX_IPS };
