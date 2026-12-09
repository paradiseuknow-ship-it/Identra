#!/usr/bin/env node
'use strict';
// C241 守护测试：
//   A. 本地目录删除：分批 + 失败样本 + 错误分类（真跑 deleteProfileData，隔离数据根）
//   B. IP 历史与 profile 目录**解耦**（真跑：删掉 profile 目录后，IP 查重仍命中）
//   C. 接线（静态委托）：删除路由区分「批量门槛」与「文件占用」
//
// 运行：node server/scripts/test_c241_profile_delete.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c241-del-'));
process.env.FPB_DATA_DIR = TMP;

const ipUsage = require('../ipUsage');
const browserManager = require('../browserManager');

const results = [];
function t(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}

// ============ A. deleteProfileData 真跑 ============
t('deleteProfileData: 预算足够时删净 profile 目录并返回 removed=true', () => {
  const dir = path.join(TMP, 'profiles', 'p_deltest');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(dir, 'f' + i + '.dat'), 'x');
  // C242：目录会先被改名到回收区（rename 不删文件 ⇒ 不受 safe-delete 门槛约束），
  // 再在回收区里删；预算足够时一次性删净 ⇒ 原路径与回收区路径都不应残留。
  const r = browserManager.deleteProfileData('p_deltest', { budget: 200 });
  assert.strictEqual(r.removed, true, '应删除成功');
  assert.strictEqual(fs.existsSync(dir), false, '原 profile 目录应已消失');
  const trashRoot = path.join(TMP, '.trash');
  if (fs.existsSync(trashRoot)) {
    const left = fs.readdirSync(trashRoot).filter((d) => d.indexOf('p_deltest') === 0);
    assert.strictEqual(left.length, 0, '回收区里不应残留该环境目录');
  }
});

t('deleteProfileData: 目录不存在时幂等（existed=false，不报错）', () => {
  const r = browserManager.deleteProfileData('p_never_existed');
  assert.strictEqual(r.existed, false);
  assert.strictEqual(r.removed, false);
});

t('deleteProfileData: 分批上限 ≤50（safe-delete 单次删除门槛）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'browserManager.js'), 'utf8');
  const m = src.match(/const BATCH = (\d+);/);
  assert.ok(m, '未找到 BATCH 常量');
  assert.ok(Number(m[1]) <= 50, 'BATCH 应 ≤50，当前 ' + m[1]);
});

t('deleteProfileData: 失败时把失败样本写进错误消息（可区分占用 vs 策略拦截）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'browserManager.js'), 'utf8');
  assert.ok(src.indexOf('failedSamples') >= 0, '缺少失败样本采集');
  assert.ok(/err\.message \+= /.test(src), '失败样本应拼进 error.message');
});

// ============ B. IP 历史与 profile 目录解耦 ============
t('IP 历史：删掉 profile 目录后，查重仍能命中该 IP', () => {
  const IP = '203.0.113.222';
  ipUsage.record(IP, { workspaceId: 'wsX', profileId: 'p_gone', profileName: '被删的环境', source: 'launch', at: 1700000000000 });
  // 环境目录被删除（删环境时会连目录一起删）
  const dir = path.join(TMP, 'profiles', 'p_gone');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'x.dat'), 'x');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.strictEqual(fs.existsSync(dir), false, 'profile 目录应已删除');
  // IP 历史仍在
  const r = ipUsage.lookup(IP, { workspaceId: 'wsX' });
  assert.strictEqual(r.reused, true, '环境删除后 IP 查重必须仍然命中');
  assert.strictEqual(r.usedBy[0].profileName, '被删的环境');
});

t('IP 历史：文件独立于 profile 目录存放', () => {
  const histFile = path.join(TMP, 'ip-usage.json');
  assert.ok(fs.existsSync(histFile), 'IP 历史应独立存放在数据根下，而不是 profile 目录里');
  assert.ok(histFile.indexOf(path.join(TMP, 'profiles')) < 0, 'IP 历史不得放在 profiles 目录内');
});

// ============ C. 接线（静态委托断言）============
const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
t('接线: 删除路由区分「批量门槛」与「文件占用」两种错误码', () => {
  const seg = indexSrc.slice(indexSrc.indexOf("router.delete('/profiles/:id'"), indexSrc.indexOf("router.post('/profiles/preview-fp'"));
  assert.ok(seg.indexOf('BULK_DELETE_BLOCKED') >= 0, '缺批量门槛错误码');
  assert.ok(seg.indexOf('FILES_IN_USE') >= 0, '缺占用错误码');
});
t('接线: 批量门槛的提示不再说成「可能被浏览器进程占用」', () => {
  const seg = indexSrc.slice(indexSrc.indexOf("router.delete('/profiles/:id'"), indexSrc.indexOf("router.post('/profiles/preview-fp'"));
  assert.ok(seg.indexOf('本地数据目录删除被安全批量策略拦下') >= 0, '应有批量门槛的专属提示');
  // 「可能仍被浏览器进程占用」只允许出现在 FILES_IN_USE 分支（真占用）那一次
  // —— 注释里为了说明历史问题也会提到它，所以只统计非注释行。
  const codeLines = seg.split('\n').filter((l) => l.indexOf('可能仍被浏览器进程占用') >= 0
    && l.trim().indexOf('//') !== 0 && l.trim().indexOf('*') !== 0);
  assert.strictEqual(codeLines.length, 1, '「浏览器进程占用」在代码里只应出现一次（占用分支），实际 ' + codeLines.length + ' 次');
});

// ============ 汇总 ============
const failed = results.filter((r) => !r.ok);
console.log('\nC241 · 环境删除（分批/错误分类）+ IP 历史解耦 守护测试');
results.forEach((r) => console.log((r.ok ? '  ✓ ' : '  ✗ ') + r.name + (r.ok ? '' : '  → ' + r.err)));
console.log('\n通过 ' + (results.length - failed.length) + '/' + results.length);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
if (failed.length) { console.error('\n失败 ' + failed.length + ' 项'); process.exit(1); }
console.log('全部通过');
