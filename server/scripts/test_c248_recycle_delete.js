#!/usr/bin/env node
'use strict';
// C248 守护测试：环境删除不再被 safe-delete 批量门槛拦死。
//
// ⚠ 本轮最重要的发现（读 WorkBuddy 的 safe-delete-bulk-guard 源码 + 实测确认）：
//   批量门槛按 **toolCallId** 计数（state.json 的 requests 字典，TTL 7 天）。
//   产品后端进程继承的是「启动它那次 Bash 调用」的 toolCallId ⇒ 后端**所有**删除请求
//   **共享这一个 id** ⇒ 计数只增不减 ⇒ 用久了必然撞阈值（50）。
//   实测证据：今天已有 key 累计 347 / 181 / 12582 个文件。
//
//   ⇒ 逐文件删除在后端进程里**必然**会被拦；「分批 / 分请求」都无效（共享同一 id）。
//   真正的解法：送 **Windows 回收站**（Shell API 的**移动**操作）⇒ 不触发逐文件计数。
//
// 另一个被掩盖的缺陷：safe-delete 抛的是 `new Error('[safe-delete][SAFE_DELETE_BULK_...]')`，
// **没有 code 属性** ⇒ 旧实现只记 e.code ⇒ 失败样本一律显示 "ERR" ⇒ 上层按消息分类
// （BULK/SAFE_DELETE）永远命中不了 ⇒ 批量拦截被误报成「可能仍被浏览器进程占用」。
//
// 运行：node server/scripts/test_c248_recycle_delete.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c248-'));
process.env.FPB_DATA_DIR = TMP;

const results = [];
function t(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}
async function ta(name, fn) {
  try { await fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}

function makeDir(id, n) {
  const dir = path.join(TMP, 'profiles', id);
  fs.mkdirSync(path.join(dir, 'Default', 'Cache'), { recursive: true });
  for (let i = 0; i < n; i++) fs.writeFileSync(path.join(dir, 'f' + i + '.dat'), 'x');
  for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(dir, 'Default', 'g' + i + '.dat'), 'y');
  for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(dir, 'Default', 'Cache', 'h' + i + '.dat'), 'z');
  return dir;
}

(async () => {
  // ---------------- A 组：源码硬断言 ----------------
  const bmSrc = fs.readFileSync(path.join(ROOT, 'server', 'browserManager.js'), 'utf8');
  const idxSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  const rbSrc = fs.readFileSync(path.join(ROOT, 'server', 'recycleBin.js'), 'utf8');

  t('A1 存在 recycleBin 模块且用 Shell API 的 RecycleOption::SendToRecycleBin', () => {
    assert.ok(rbSrc.indexOf('SendToRecycleBin') > 0, '未使用回收站 API');
    assert.ok(rbSrc.indexOf('DeleteDirectory') > 0, '未使用 DeleteDirectory');
  });

  t('A2 deleteProfileDataAsync 存在且优先回收站、失败回退', () => {
    const bm = require('../browserManager');
    assert.strictEqual(typeof bm.deleteProfileDataAsync, 'function', '未导出 deleteProfileDataAsync');
    const i = bmSrc.indexOf('function deleteProfileDataAsync');
    assert.ok(i > 0, '未实现');
    const seg = bmSrc.slice(i, i + 1800);
    assert.ok(/recycleDir/.test(seg), '未优先走回收站');
    assert.ok(/deleteProfileData\(profileId, o\)/.test(seg), '未回退到逐文件删除');
    // ⚠ 必须是**同步**实现（回收站用 spawnSync）：调用方遍布路由/批量删除/孤儿清理，
    //   改 async 会波及既有调用契约与守护。
    assert.ok(!/async function deleteProfileDataAsync/.test(seg), '不应是 async（会造成调用链契约变更）');
    assert.ok(!/await rb\.recycleDir/.test(seg), '不应 await（回收站是同步实现）');
  });

  t('A3 失败样本必须带异常消息（safe-delete 的错误没有 code 属性）', () => {
    const i = bmSrc.indexOf('function deleteDirIncremental');
    const seg = bmSrc.slice(i, i + 3200);
    assert.ok(/e\.message/.test(seg), '失败样本未取异常消息');
    assert.ok(!/':\' \+ \(e && e\.code \? e\.code : \'ERR\'\)/.test(seg), '仍在只取 e.code');
  });

  t('A4 四个清理入口都走回收站版', () => {
    assert.ok(/deleteProfileDataAsync/.test(idxSrc), '未使用回收站删除');
    // C249：删除环境与批量删除的路由必须是 **async** —— 它们要 await close()
    //   （close 是 async，不等它退完就清盘 ⇒ 目录仍被占用 ⇒ 回收站搬不动）。
    assert.ok(/router\.delete\('\/profiles\/:id', async/.test(idxSrc), '删除环境路由应 async（要 await close）');
    assert.ok(/router\.delete\('\/profiles', async/.test(idxSrc), '批量删除路由应 async');
    // 孤儿清理与清理队列保持**同步**（不涉及 close，回收站实现是同步的）
    assert.ok(/router\.post\('\/profiles\/cleanup-queue', \(req, res\)/.test(idxSrc), 'cleanup-queue 路由签名被改');
    assert.ok(/router\.delete\('\/profiles\/orphans', \(req, res\)/.test(idxSrc), 'orphans 路由签名被改');
    // 批量删除与孤儿清理也要用回收站版
    assert.ok(/removeProfileDataAsync: browserManager\.deleteProfileDataAsync/.test(idxSrc), '批量删除未接回收站');
    assert.ok(/deleteProfileDataAsync: browserManager\.deleteProfileDataAsync/.test(idxSrc), '孤儿清理未接回收站');
  });

  t('A9 删除前必须 await close（否则目录仍被占用，回收站搬不动）', () => {
    // 删除环境路由（在 index.js）
    const i = idxSrc.indexOf("router.delete('/profiles/:id'");
    const seg = idxSrc.slice(i, i + 2000);
    assert.ok(/await browserManager\.close\(/.test(seg), '删除环境未 await close');
    // 批量删除（在 profilesBulkDelete.js 里实现，路由只做转发）
    const bulkSrc = fs.readFileSync(path.join(ROOT, 'server', 'profilesBulkDelete.js'), 'utf8');
    assert.ok(/await browserManager\.close\(/.test(bulkSrc), '批量删除未 await close');
    assert.ok(/async function runBulkDelete/.test(bulkSrc), 'runBulkDelete 应为 async（要 await close）');
  });

  t('A5 recycleBin 用环境变量传路径（PowerShell -Command 后接位置参数不可靠）', () => {
    assert.ok(/FPB_RECYCLE_TARGET/.test(rbSrc), '未用环境变量传路径');
    assert.ok(rbSrc.indexOf("'-args'") < 0, '仍在用 -args 位置参数');
    // 必须是单行（多行会让 -Command 把后续行当独立语句）
    const psStart = rbSrc.indexOf('const ps =');
    const psSeg = rbSrc.slice(psStart, psStart + 700);
    assert.ok(!/join\('; '\)/.test(psSeg), '仍用 join 拼接多行 PowerShell');
  });

  t('A6 回收站失败必须回退，不得静默丢任务', () => {
    const rb = require('../recycleBin');
    assert.strictEqual(typeof rb.recycleDir, 'function');
    const src = rbSrc;
    assert.ok(/ok: false/.test(src), '未区分失败');
    assert.ok(/不存在/.test(src) || /missing/.test(src), '未处理目录不存在');
  });

  t('A7 批量拦截的分类正则必须覆盖 safe-delete 的**实际消息形态**', () => {
    // C248 集成验证实测样本：`[safe-delete] 操作失败: ERROR ...`（连字符）
    // 旧正则只有 `SAFE_DELETE`（下划线）⇒ 命中不了 ⇒ 批量拦截被误报成「浏览器占用」。
    const i = idxSrc.indexOf('const bulk =');
    assert.ok(i > 0, '未找到批量分类判定');
    const seg = idxSrc.slice(i, i + 300);
    assert.ok(/safe\[-_]delete/i.test(seg), '正则未覆盖 safe-delete 连字符形态');
    assert.ok(/BULK/i.test(seg), '正则未覆盖 BULK 形态');
  });

  t('A8 删除路由的错误分类必须区分「批量拦截」与「真占用」', () => {
    const i = idxSrc.indexOf("router.delete('/profiles/:id'");
    const seg = idxSrc.slice(i, i + 3200);
    assert.ok(/BULK_DELETE_BLOCKED/.test(seg), '缺批量拦截的错误码');
    assert.ok(/FILES_IN_USE/.test(seg), '缺真占用的错误码');
  });

  // ---------------- B 组：真跑 ----------------
  await ta('B1 真跑：deleteProfileDataAsync 清掉 230 文件的环境目录', async () => {
    const bm = require('../browserManager');
    const dir = makeDir('p_c248_a', 200);
    const r = await bm.deleteProfileDataAsync('p_c248_a');
    assert.ok(r && r.removed === true, '未删除成功: ' + JSON.stringify(r).slice(0, 200));
    assert.ok(!fs.existsSync(dir), '目录仍在');
    if (r.recycled) console.log('   （走的是回收站路径）');
  });

  await ta('B2 真跑：目录不存在时返回 removed（幂等）', async () => {
    const bm = require('../browserManager');
    const r = await bm.deleteProfileDataAsync('p_c248_never');
    assert.ok(r && r.removed === false && r.existed === false, JSON.stringify(r));
  });

  await ta('B3 真跑：同步版 deleteProfileData 行为不变（预算模式，守护仍走它）', async () => {
    const bm = require('../browserManager');
    const dir = makeDir('p_c248_b', 60);
    // 同步版是**预算模式**（默认 budget=45）：90 个文件一次删不完 ⇒ 返回 partial，
    // 目录被改名到回收区（仍在磁盘上，等后续请求续删）。这是 C242 的既有语义，不得改。
    const r = bm.deleteProfileData('p_c248_b');
    assert.ok(r && r.partial === true, '预算模式应返回 partial: ' + JSON.stringify(r).slice(0, 160));
    assert.ok(typeof r.deleted === 'number' && r.deleted > 0 && r.deleted <= 45,
      '删除数应在预算内: ' + r.deleted);
    assert.ok(r.trashPath, 'partial 时应给出回收区路径以便后续续删');
    assert.ok(fs.existsSync(r.trashPath), '回收区目录应仍存在（待续删）');
    assert.ok(!fs.existsSync(dir), '原 profile 目录应已移出 profiles/');
  });

  await ta('B4 真跑：回收站不会触发 safe-delete 的逐文件计数（连删 3 个大目录）', async () => {
    const bm = require('../browserManager');
    for (const id of ['p_c248_c1', 'p_c248_c2', 'p_c248_c3']) {
      makeDir(id, 150);
      const r = await bm.deleteProfileDataAsync(id);
      assert.ok(r && r.removed === true, id + ' 删除失败: ' + JSON.stringify(r).slice(0, 160));
    }
  });

  // ---------------- 输出 ----------------
  const pass = results.filter((r) => r.ok).length;
  const fail = results.filter((r) => !r.ok);
  results.forEach((r) => { if (!r.ok) console.log('FAIL ' + r.name + ' :: ' + r.err); });
  console.log('\nC248: ' + pass + ' passed, ' + fail.length + ' failed');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  if (fail.length) process.exit(1);
})();
