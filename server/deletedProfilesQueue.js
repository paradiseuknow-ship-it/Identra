'use strict';

// C242：待清理 profile 目录队列 —— 解决「一次删不完」的问题。
//
// 为什么需要队列：
//   WorkBuddy 的 safe-delete 对**单次请求内累计删除的文件数**有 50 上限。
//   一个用久的环境目录有 1000+ 文件，一个新建环境也有 150~250 个 ⇒
//   单次请求内无论怎么分批，累计都会超限 ⇒ 删除必然失败。
//   而「库记录已删、目录还在」的目录如果只记在库里是找不到的（记录已没了），
//   所以必须有一份**独立于库记录**的待清理清单。
//
// 队列项：{ id, path, addedAt }
//   · 队列本身就在磁盘上，**天然可续**：同一个目录没删完，下次接着删。
//   · 每次任意删除操作都会顺带推进队列 ⇒ 用户不需要额外操作。
//
// 写入路径沿用 db.js 同款范式：readFileSyncRetry（瞬时锁退避重试，耗尽 fail-loud）
// + atomicWriteFileSync（tmp+rename 原子写）。

const fs = require('fs');
const path = require('path');
const { dataRoot } = require('./dataRoot');
const { readFileSyncRetry, atomicWriteFileSync } = require('./fsSafe');

const FILE = path.join(dataRoot(), 'deleted-profiles-queue.json');
const MAX_ITEMS = 2000;      // 队列长度上限（超出丢弃最旧的待清理项）

function ensureDir() {
  const dir = path.dirname(FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function readQueue() {
  ensureDir();
  if (!fs.existsSync(FILE)) return { version: 1, pending: [] };
  let raw;
  try {
    raw = readFileSyncRetry(FILE);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { version: 1, pending: [] };
    throw e;
  }
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object' || !Array.isArray(j.pending)) return { version: 1, pending: [] };
    return { version: j.version || 1, pending: j.pending };
  } catch (e) {
    return { version: 1, pending: [] };
  }
}

function writeQueue(q) {
  ensureDir();
  atomicWriteFileSync(FILE, JSON.stringify(q, null, 2), 'utf8');
}

// 入队（去重：同一 id 只留一条）
function enqueue(profileId, dirPath) {
  const q = readQueue();
  const id = String(profileId);
  if (!q.pending.some((x) => x.id === id)) {
    q.pending.push({ id, path: dirPath, addedAt: Date.now() });
    if (q.pending.length > MAX_ITEMS) q.pending.splice(0, q.pending.length - MAX_ITEMS);
    writeQueue(q);
  }
  return q.pending.length;
}

// 出队（删除成功）
function dequeue(profileId) {
  const q = readQueue();
  const before = q.pending.length;
  q.pending = q.pending.filter((x) => x.id !== String(profileId));
  if (q.pending.length !== before) writeQueue(q);
  return q.pending.length;
}

// 队列快照（给 UI 显示「还有多少目录待清理」）
function list() {
  return readQueue().pending;
}

function count() {
  return readQueue().pending.length;
}

module.exports = { enqueue, dequeue, list, count, FILE };
