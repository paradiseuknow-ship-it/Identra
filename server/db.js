'use strict';

const fs = require('fs');
const path = require('path');

// B.11：代理凭据加密落库。复用 vault 的 AES-256-GCM 透明加解密：
// 落盘只存 passwordEnc（密文），读取时解密为内存明文供消费点（browserManager/proxyChecker）使用，
// 避免明文 JSON 残留（与 vault 凭据加密策略一致）。
const vault = require('./vault');

// C116：db 根改由 server/dataRoot.js 的 dataRoot() 单一裁定（此前本文件自持一份解析
// 逻辑，与 browserManager/identityStore 重复）。语义逐字不变：FPB_DATA_DIR 优先，
// 否则 <repo>/data（db.js 的 profiles/proxies/tasks 属该根，见 .gitignore:22）。
const { dataRoot } = require('./dataRoot');

const DATA_DIR = dataRoot();
const PROFILES_FILE = path.join(DATA_DIR, 'profiles.json');
const PROXIES_FILE = path.join(DATA_DIR, 'proxies.json');
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json');
// C271：自动浏览任务链接池（每项 { id, taskGroup, url, visitCount, lastVisitedAt, enabled }）
const AUTO_BROWSE_LINKS_FILE = path.join(DATA_DIR, 'auto_browse_links.json');

// 解密单个 proxy（passwordEnc → password；兼容旧明文 password 字段）
function _decryptProxy(p) {
  if (!p) return p;
  const np = { ...p };
  if (typeof np.passwordEnc === 'string' && np.passwordEnc) {
    try { np.password = vault.decrypt(np.passwordEnc); } catch (e) { np.password = ''; }
    delete np.passwordEnc;
  }
  return np;
}

// 加密单个 proxy（password 明文 → passwordEnc；空密码或缺失则不存密文）
function _encryptProxy(p) {
  if (!p) return p;
  const np = { ...p };
  if (typeof np.password === 'string') {
    if (np.password === '') { delete np.password; delete np.passwordEnc; }
    else { np.passwordEnc = vault.encrypt(np.password); delete np.password; }
  }
  return np;
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

// C80 读路径硬化（消费 C62 fsSafe，范式对齐 identity.js readJson）：
// 本模块三个集合（profiles/proxies/tasks）的 upsert/delete 全是 read-all → modify → write-all
// RMW 链——旧实现 readJson 把瞬时文件锁（EPERM/EBUSY，杀毒/索引器）与真损坏一并吞成
// fallback[]，下一次 save* 就把整个集合覆写成空 = 永久静默清空（C60/C61/C62 同族 A 类）。
//   - 瞬时锁：5 次退避重试，耗尽 fail-loud 抛出（API 5xx 优于数据覆写清空）；
//   - ENOENT：集合尚未创建，返回 fallback（合法缺省语义，含 exists 竞态）；
//   - 真 JSON 损坏：仍走 fallback（与 C60 jsonStore / identity 契约一致）；
//   - 写路径：tmp+rename 原子写（旧裸 writeFileSync 崩溃/锁中断会留下半截 JSON，
//     而「半截 JSON」正是下一次 readJson 走损坏 fallback 的直接来源）。
const { readFileSyncRetry, atomicWriteFileSync } = require('./fsSafe');

function readJson(file, fallback) {
  ensureDir();
  if (!fs.existsSync(file)) return fallback;
  let raw;
  try {
    raw = readFileSyncRetry(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') return fallback;
    throw e; // 瞬时锁耗尽 / 其他 fs 故障：fail-loud，绝不静默降级
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    return fallback; // 真损坏：保持 fallback 契约
  }
}

function writeJson(file, data) {
  ensureDir();
  atomicWriteFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

// ---- Profiles ----
function getProfiles() {
  return readJson(PROFILES_FILE, []);
}

function saveProfiles(list) {
  writeJson(PROFILES_FILE, list);
  return list;
}

function getProfile(id) {
  return getProfiles().find((p) => p.id === id) || null;
}

function upsertProfile(profile) {
  const list = getProfiles();
  const idx = list.findIndex((p) => p.id === profile.id);
  if (idx >= 0) list[idx] = profile;
  else list.push(profile);
  saveProfiles(list);
  return profile;
}

function deleteProfile(id) {
  const list = getProfiles().filter((p) => p.id !== id);
  saveProfiles(list);
  return list;
}

// C185：批量删除（一次读取 + 一次落盘）。
// deleteProfile 单条 = 全量重写 profiles 文件；「全部环境 → 全部删除」若循环调用即退化成
// O(n²) 落盘（n 个环境 = n 次全量写）。批量入口必须保持 O(1) 次落盘，且筛选语义与单条一致：
// 只删库记录；运行实例关闭与凭据清理由调用方按同一顺序负责（不在此层越界）。
function deleteProfiles(ids) {
  const set = new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean));
  const before = getProfiles();
  if (!set.size) return { removed: 0, remaining: before.length, ids: [] };
  const list = before.filter((p) => !set.has(p.id));
  const removedIds = before.filter((p) => set.has(p.id)).map((p) => p.id);
  if (removedIds.length) saveProfiles(list);
  return { removed: removedIds.length, remaining: list.length, ids: removedIds };
}

// ---- Proxies ----
// 读取时透明解密（内存明文供消费点使用；落盘仅密文）
function getProxies() {
  return readJson(PROXIES_FILE, []).map(_decryptProxy);
}

// 落盘前透明加密 password → passwordEnc（不写明文）
function saveProxies(list) {
  const enc = (list || []).map(_encryptProxy);
  writeJson(PROXIES_FILE, enc);
  return list; // 返回原始（含明文），供调用方内存链路继续使用
}

// 对外接口（GET 列表）：mask 密码，避免 API 泄露明文（与 vault.getMaskedSummary 一致）
function getProxiesPublic() {
  return getProxies().map((p) => ({
    ...p,
    password: p.password ? '••••••' + (p.password.length > 2 ? p.password.slice(-2) : '') : '',
  }));
}

// ---- Tasks (workflow definitions) ----
function getTasks() {
  return readJson(TASKS_FILE, []);
}

function saveTasks(list) {
  writeJson(TASKS_FILE, list);
  return list;
}

function getTask(id) {
  return getTasks().find((t) => t.id === id) || null;
}

function upsertTask(task) {
  const list = getTasks();
  const idx = list.findIndex((t) => t.id === task.id);
  if (idx >= 0) list[idx] = task;
  else list.push(task);
  saveTasks(list);
  return task;
}

function deleteTask(id) {
  const list = getTasks().filter((t) => t.id !== id);
  saveTasks(list);
  return list;
}

// ---- Auto-browse link pool (C271) ----
// 集合文件 auto_browse_links.json，每项 { id, taskGroup, url, visitCount, lastVisitedAt, enabled }。
// 读改写全部走同一个同步临界区（readJson → 修改 → writeJson 的 sync fs），Node 单线程下
// 不会被别的请求插进来，因此 incrementAutoBrowseVisit 等价于 SQL 的 visitCount = visitCount + 1。
function getAutoBrowseLinks() {
  const list = readJson(AUTO_BROWSE_LINKS_FILE, []);
  return Array.isArray(list) ? list : [];
}

function saveAutoBrowseLinks(list) {
  writeJson(AUTO_BROWSE_LINKS_FILE, Array.isArray(list) ? list : []);
  return list;
}

function getAutoBrowseLink(id) {
  return getAutoBrowseLinks().find((x) => x.id === id) || null;
}

function upsertAutoBrowseLink(link) {
  const list = getAutoBrowseLinks();
  const idx = list.findIndex((x) => x.id === link.id);
  if (idx >= 0) list[idx] = link;
  else list.push(link);
  saveAutoBrowseLinks(list);
  return link;
}

function updateAutoBrowseLink(id, patch) {
  const list = getAutoBrowseLinks();
  const it = list.find((x) => x.id === id);
  if (!it) return null;
  Object.assign(it, patch);
  saveAutoBrowseLinks(list);
  return it;
}

function deleteAutoBrowseLink(id) {
  const list = getAutoBrowseLinks();
  const next = list.filter((x) => x.id !== id);
  if (next.length !== list.length) saveAutoBrowseLinks(next);
  return list.length - next.length;
}

function deleteAutoBrowseLinks(ids) {
  const set = new Set((Array.isArray(ids) ? ids : []).map(String));
  const list = getAutoBrowseLinks();
  const next = list.filter((x) => !set.has(x.id));
  if (next.length !== list.length) saveAutoBrowseLinks(next);
  return list.length - next.length;
}

// 原子 +1：全同步 read-modify-write（不可被并行请求打断）+ tmp+rename 原子写。
// 多环境同时启动、各自停留在自己页面时，每次完成只会在此同步函数里一次性加一，不会互相覆盖。
function incrementAutoBrowseVisit(id) {
  const list = getAutoBrowseLinks();
  const it = list.find((x) => x.id === id);
  if (!it) return null;
  it.visitCount = (Number(it.visitCount) || 0) + 1;
  it.lastVisitedAt = new Date().toISOString();
  saveAutoBrowseLinks(list);
  return it;
}

// 重置访问计数（可按 ids 或 taskGroup 过滤；都不传 = 全部）
function resetAutoBrowseCounts({ ids, group } = {}) {
  const set = Array.isArray(ids) && ids.length ? new Set(ids.map(String)) : null;
  const g = group ? String(group) : null;
  const list = getAutoBrowseLinks();
  let changed = 0;
  for (const it of list) {
    if (set && !set.has(it.id)) continue;
    if (g && it.taskGroup !== g) continue;
    it.visitCount = 0;
    it.lastVisitedAt = null;
    changed++;
  }
  if (changed) saveAutoBrowseLinks(list);
  return changed;
}

module.exports = {
  getProfiles, saveProfiles, getProfile, upsertProfile, deleteProfile, deleteProfiles,
  getProxies, saveProxies, getProxiesPublic,
  getTasks, saveTasks, getTask, upsertTask, deleteTask,
  // C271
  getAutoBrowseLinks, saveAutoBrowseLinks, getAutoBrowseLink, upsertAutoBrowseLink,
  updateAutoBrowseLink, deleteAutoBrowseLink, deleteAutoBrowseLinks,
  incrementAutoBrowseVisit, resetAutoBrowseCounts,
};
