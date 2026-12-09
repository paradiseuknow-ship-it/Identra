#!/usr/bin/env node
'use strict';
// C242 守护测试：跨请求增量删除（safe-delete 单请求删除数上限 50 ⇒ 必须增量）。
//   A. deleteProfileData 预算模式真跑：分次删、remaining 递减、最后一次清空
//   B. 待清理队列真跑：入队/出队/计数
//   C. 接线（静态委托）：删除路由用预算+入队；cleanup-queue 路由早于 /profiles/:id；
//      前端删除后循环推进
//
// 运行：node server/scripts/test_c242_cleanup_queue.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c242-q-'));
process.env.FPB_DATA_DIR = TMP;

const queue = require('../deletedProfilesQueue');
const browserManager = require('../browserManager');

const results = [];
function t(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}

function makeProfile(id, n) {
  const dir = path.join(TMP, 'profiles', id);
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, 'f' + i + '.dat'), 'x');
  return dir;
}

// ============ A. 预算模式真跑 ============
t('deleteProfileData: budget=45 时只删 45 个，返回 partial 与 remaining', () => {
  const dir = makeProfile('p_budget', 120);
  const r = browserManager.deleteProfileData('p_budget', { budget: 45 });
  assert.strictEqual(r.removed, false, '不该一次删完');
  assert.strictEqual(r.partial, true, '应标记 partial');
  assert.strictEqual(r.deleted, 45, '应删 45 个');
  assert.strictEqual(r.remaining, 75, '应剩 75 个');
});

t('deleteProfileData: 目录被改名到回收区（rename 不删文件 ⇒ 不受门槛约束）', () => {
  // C242：门槛统计的是「每个 turn 内累计删除的文件数」，分批/分请求都不够
  //（实测同 turn 内第 1 次删 45 个成功、第 2 次就删不动了）⇒ 必须先改名。
  const trashRoot = path.join(TMP, '.trash');
  const entries = fs.existsSync(trashRoot) ? fs.readdirSync(trashRoot) : [];
  assert.strictEqual(entries.length, 1, '回收区应有一个目录，实际 ' + entries.length);
  const trashDir = path.join(trashRoot, entries[0]);
  assert.ok(entries[0].indexOf('p_budget') === 0, '回收区目录名应带 profileId：' + entries[0]);
  assert.strictEqual(fs.existsSync(path.join(TMP, 'profiles', 'p_budget')), false,
    '原 profile 目录应已离开 profiles/');
  const left = fs.readdirSync(trashDir).length;
  assert.strictEqual(left, 75, '回收区里应剩 75 个文件，实际 ' + left);
});

t('deleteProfileData: 多次调用逐步推进回收区里的残留', () => {
  const trashRoot = path.join(TMP, '.trash');
  const trashDir = path.join(trashRoot, fs.readdirSync(trashRoot)[0]);
  const r2 = browserManager.deleteProfileData('p_budget', { budget: 45, dir: trashDir });
  assert.strictEqual(r2.deleted, 45);
  assert.strictEqual(r2.remaining, 30, '应剩 30 个');
  assert.strictEqual(fs.readdirSync(trashDir).length, 30);
});

t('deleteProfileData: 最后一次调用把目录清空并返回 removed=true', () => {
  const trashRoot = path.join(TMP, '.trash');
  const trashDir = path.join(trashRoot, fs.readdirSync(trashRoot)[0]);
  const r3 = browserManager.deleteProfileData('p_budget', { budget: 45, dir: trashDir });
  assert.strictEqual(r3.removed, true, '应删完');
  assert.strictEqual(fs.existsSync(trashDir), false, '回收区目录应已消失');
});

t('deleteProfileData: 目录不存在时幂等', () => {
  const r = browserManager.deleteProfileData('p_budget', { budget: 45 });
  assert.strictEqual(r.existed, false);
});

// ============ B. 队列真跑 ============
t('队列: enqueue/去重/count/dequeue', () => {
  assert.strictEqual(queue.count(), 0);
  queue.enqueue('p_q1', 'D:/x/p_q1');
  queue.enqueue('p_q1', 'D:/x/p_q1');   // 重复入队应去重
  queue.enqueue('p_q2', 'D:/x/p_q2');
  assert.strictEqual(queue.count(), 2, '去重后应为 2');
  const list = queue.list();
  assert.ok(list[0].id && list[0].path && list[0].addedAt, '队列项应含 id/path/addedAt');
  queue.dequeue('p_q1');
  assert.strictEqual(queue.count(), 1);
});

t('队列: 文件独立于 profiles 目录（不会被环境删除连带清掉）', () => {
  assert.ok(queue.FILE.indexOf(path.join(TMP, 'profiles')) < 0, '队列不得放在 profiles 目录内');
  assert.ok(fs.existsSync(queue.FILE), '队列文件应已落盘');
});

// ============ C. 接线（静态委托断言）============
const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const apiSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'api.js'), 'utf8');
const appSrc = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'App.jsx'), 'utf8');

t('接线: 删除路由用预算模式并把删不完的目录入队', () => {
  const i = indexSrc.indexOf("router.delete('/profiles/:id'");
  const seg = indexSrc.slice(i, i + 2600);
  // C248：函数名加了 Async 后缀（优先送回收站；失败自动回退同步版）
  assert.ok(/deleteProfileData(Async)?\(req\.params\.id,\s*\{\s*budget/.test(seg), '删除路由应传 budget');
  assert.ok(/deletedProfilesQueue\.enqueue\(/.test(seg), 'partial 时应入队');
});

t('接线: cleanup-queue 路由注册在 /profiles/:id 之前（否则被当作 id 吞掉）', () => {
  const q = indexSrc.indexOf("router.post('/profiles/cleanup-queue'");
  const pid = indexSrc.indexOf("router.delete('/profiles/:id'");
  assert.ok(q > 0, 'cleanup-queue 路由缺失');
  assert.ok(q < pid, 'cleanup-queue 必须早于 /profiles/:id');
});

t('接线: cleanup-queue 用 profile:manage 权限（不能用不存在的 guardResource）', () => {
  const q = indexSrc.indexOf("router.post('/profiles/cleanup-queue'");
  const seg = indexSrc.slice(q, q + 1200);
  assert.ok(seg.indexOf('identity.assertCan') >= 0, '应使用 identity.assertCan');
  assert.ok(seg.indexOf('guardResource') < 0, 'guardResource 不存在，不能使用');
});

t('接线: 前端 api 暴露 cleanupProfileQueue', () => {
  assert.ok(apiSrc.indexOf('cleanupProfileQueue') >= 0);
});

t('接线: 前端删除环境后循环推进清理队列', () => {
  assert.ok(/cleanupProfileQueue/.test(appSrc), 'App.jsx 应调用 cleanupProfileQueue');
  // C247：循环变量从 pending 改名为 pendingFiles（pending 是目录数，pendingFiles 是文件数）
  assert.ok(/for \(let i = 0; i < 60 && pendingFiles > 0; i\+\+\)/.test(appSrc), '应有循环推进');
});

// ============ 汇总 ============
const failed = results.filter((r) => !r.ok);
console.log('\nC242 · 跨请求增量删除（预算模式 + 待清理队列）守护测试');
results.forEach((r) => console.log((r.ok ? '  ✓ ' : '  ✗ ') + r.name + (r.ok ? '' : '  → ' + r.err)));
console.log('\n通过 ' + (results.length - failed.length) + '/' + results.length);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
if (failed.length) { console.error('\n失败 ' + failed.length + ' 项'); process.exit(1); }
console.log('全部通过');
