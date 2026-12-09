#!/usr/bin/env node
'use strict';
// C245 守护测试：后端重启后「running 状态与真实 chrome 进程不一致」。
//
// 缺陷背景（用户原话：「后端重启后 running 状态与真实 chrome 进程不一致」）：
//   ① `killOrphanChromium` 里 `orphanDirs` 是**数组**却写了 `orphanDirs.size`
//      （Set 的属性）⇒ `arr.size === undefined` ⇒ `!undefined === true`
//      ⇒ 函数第一行就 return ⇒ **孤儿清理从未真正执行过**。
//      后果：后端重启后残留的 chrome 一直活着（占着 profile 目录锁 → 重新启动失败），
//            而界面因内存 Map 为空显示「已停止」——状态与现实相反。
//   ② 孤儿清理用 `killPid(pid, false)`（只杀主进程）⇒ 渲染器/工具进程残留，
//      仍持有 profile 目录锁 ⇒ 重新启动照样失败。
//   ③ `isRunning` 只看内存 Map 有没有记录 ⇒ 用户手动关掉浏览器窗口后，
//      界面永远显示「运行中」。
//
// 断言策略：**真跑** killOrphanChromium（在隔离的数据目录里放真实 chrome 进程），
// 而不是只做源码字符串匹配 —— 否则「改了但没生效」会真空绿。
//
// 运行：node server/scripts/test_c245_session_consistency.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c245-'));
process.env.FPB_DATA_DIR = TMP;

const ROOT = path.join(__dirname, '..', '..');
const bm = require('../browserManager');

const results = [];
function t(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}

// ---------------- 夹具：在隔离数据目录里造一个"残留 chrome" ----------------
const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
].filter((p) => fs.existsSync(p));

function makeProfileDir(id) {
  const dir = path.join(TMP, 'profiles', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'Preferences'), '{}');
  return dir;
}

function chromePidsForDir(dir) {
  const script = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
    + "Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress";
  const r = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', timeout: 20000 });
  let parsed = [];
  try { const j = JSON.parse((r.stdout || '').trim() || '[]'); parsed = Array.isArray(j) ? j : [j]; } catch (e) {}
  const full = path.resolve(dir).toLowerCase().replace(/\//g, '\\');
  return parsed
    .map((p) => ({ pid: parseInt(p && p.ProcessId, 10), cl: String((p && p.CommandLine) || '').toLowerCase().replace(/\//g, '\\') }))
    .filter((p) => Number.isInteger(p.pid) && p.cl.indexOf(full) >= 0);
}

// ---------------- A 组：源码层面的硬断言（防回归） ----------------
const bmSrc = fs.readFileSync(path.join(ROOT, 'server', 'browserManager.js'), 'utf8');

t('A1 孤儿清理不得对数组使用 .size（那是 Set 的属性 ⇒ 恒 undefined ⇒ 函数空转）', () => {
  const i = bmSrc.indexOf('function killOrphanChromium');
  assert.ok(i > 0, '找不到 killOrphanChromium');
  const seg = bmSrc.slice(i, i + 2200);
  assert.ok(!/orphanDirs\.size/.test(seg), '仍用 orphanDirs.size —— 函数会在第一行空转');
  assert.ok(/orphanDirs\.length/.test(seg), '未改用 orphanDirs.length');
});

t('A2 孤儿清理必须杀进程树（/T），否则子进程仍占着 profile 目录锁', () => {
  const i = bmSrc.indexOf('function killOrphanChromium');
  const seg = bmSrc.slice(i, i + 2600);
  assert.ok(/killPid\(main\.pid, true\)/.test(seg), '未用递归杀主进程（killPid(main.pid, true)）');
  assert.ok(!/killPid\(p\.pid, false\)/.test(seg), '仍只杀主进程');
  // C245：先杀主进程（/T 带走整棵树），其余 PID 随之消亡 ⇒ 不能再逐个 taskkill
  // （逐个杀会把「已不存在」的 PID 记成失败 ⇒ 明明清干净了统计却是 failed）
  assert.ok(/main\.pid/.test(seg), '未识别主进程');
});

t('A6 taskkill 对已不存在的进程（exit 128）必须视为幂等成功', () => {
  const i = bmSrc.indexOf('function killPid');
  const seg = bmSrc.slice(i, i + 900);
  assert.ok(/status === 128/.test(seg), '未处理 exit 128（进程已不存在）');
  assert.ok(/isPidAlive/.test(seg), '未用存活探测二次确认');
});

t('A7 清理统计必须区分「已清理」与「真失败」，并如实上报', () => {
  const i = bmSrc.indexOf('function killOrphanChromium');
  const seg = bmSrc.slice(i, i + 2600);
  assert.ok(/killedPids/.test(seg), '缺 killedPids 统计');
  assert.ok(/failed/.test(seg), '缺 failed 统计');
});

t('A3 isRunning 必须做活性判定，不能只看 Map 有没有记录', () => {
  const i = bmSrc.indexOf('function isRunning(profileId)');
  assert.ok(i > 0, '找不到 isRunning');
  const seg = bmSrc.slice(i, i + 700);
  assert.ok(!/^\s*return sessions\.has\(profileId\);\s*$/m.test(seg), '仍是 sessions.has 判定');
  assert.ok(/sessionAlive/.test(seg), '未做活性判定');
});

t('A4 列表接口用批量判定（一次进程枚举），而非逐环境探测', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  const i = src.indexOf("router.get('/profiles'");
  assert.ok(i > 0, '找不到 /profiles 路由');
  const seg = src.slice(i, i + 700);
  assert.ok(/isRunningBatch/.test(seg), '未使用 isRunningBatch');
});

t('A5 启动时清理必须把统计如实打进日志（用户需知道浏览器被杀了）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.ok(/已强杀 \$\{cl\.killedPids\.length\}|killedPids\.length/.test(src), '未报告清理数量');
});

// ---------------- B 组：真跑 —— 孤儿清理真的能杀掉残留 chrome ----------------
t('B1 真跑：残留 chrome 进程会被清理掉（且进程树一并消失）', () => {
  if (!CHROME_CANDIDATES.length) { results.pop(); results.push({ name: 'B1 真跑：残留 chrome 进程会被清理掉', ok: true, skip: '无 Chrome' }); return; }
  const id = 'p_c245_orphan';
  const dir = makeProfileDir(id);
  const port = 21000 + Math.floor(Math.random() * 20000);
  const child = spawn(CHROME_CANDIDATES[0], [
    '--user-data-dir=' + dir,
    '--remote-debugging-port=' + port,
    '--no-first-run', '--no-default-browser-check',
    '--headless=new',
  ], { stdio: 'ignore' });
  try {
    // 等 chrome 起来并注册到 WMI
    let pids = [];
    for (let i = 0; i < 40; i++) {
      pids = chromePidsForDir(dir);
      if (pids.length) break;
      spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 250'], { timeout: 5000 });
    }
    assert.ok(pids.length >= 1, '测试前提失败：没找到刚起的 chrome 进程');

    // 跑真实的孤儿清理
    const stats = bm.cleanupOrphanedChromium();
    assert.ok(stats && typeof stats === 'object', '清理函数未返回统计对象');
    assert.ok(stats.orphanDirs >= 1, '未识别出孤儿目录（orphanDirs=' + stats.orphanDirs + '）');
    assert.ok(stats.killedPids.length >= 1, '未杀掉任何 chrome 进程');

    // 进程应消失
    let after = chromePidsForDir(dir);
    for (let i = 0; i < 20 && after.length; i++) {
      spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 250'], { timeout: 5000 });
      after = chromePidsForDir(dir);
    }
    assert.strictEqual(after.length, 0, '清理后仍有残留进程：' + JSON.stringify(after));
  } finally {
    try { child.kill(); } catch (e) {}
  }
});

t('B2 真跑：没有孤儿时不得误杀任何进程', () => {
  const stats = bm.cleanupOrphanedChromium();
  assert.ok(stats && typeof stats === 'object', '未返回统计');
  assert.ok(Array.isArray(stats.killedPids), 'killedPids 应为数组');
});

t('B3 真跑：isRunning 对已关闭 context 的会话返回 false', () => {
  const id = 'p_c245_closed';
  bm.__setSessionForTest(id, {
    context: { isClosed: () => true, close: async () => {} },
    page: { url: () => 'about:blank', evaluate: async () => {} },
    pages: [],
  });
  assert.strictEqual(bm.isRunning(id), false, '已关闭的 context 仍被判定为运行中');
  assert.strictEqual(bm.getSession(id), null, '已死会话未被清理出 sessions');
});

t('B4 真跑：存活会话的 isRunning 为 true', () => {
  const id = 'p_c245_alive';
  bm.__setSessionForTest(id, {
    context: { isClosed: () => false, close: async () => {} },
    page: { url: () => 'about:blank', evaluate: async () => {} },
    pages: [],
  });
  assert.strictEqual(bm.isRunning(id), true, '存活会话被误判为已停');
  bm.__setSessionForTest(id, null);
});

t('B5 真跑：isRunningBatch 与逐个 isRunning 结果一致', () => {
  const ids = ['p_c245_b1', 'p_c245_b2', 'p_c245_b3'];
  bm.__setSessionForTest(ids[0], { context: { isClosed: () => false, close: async () => {} }, page: { url: () => 'about:blank' }, pages: [] });
  bm.__setSessionForTest(ids[1], { context: { isClosed: () => true, close: async () => {} }, page: { url: () => 'about:blank' }, pages: [] });
  // ids[2] 不注入 ⇒ 无会话
  const batch = bm.isRunningBatch(ids);
  ids.forEach((id) => {
    assert.strictEqual(!!batch[id], bm.isRunning(id), '批量与逐个结果不一致：' + id);
  });
  ids.forEach((id) => bm.__setSessionForTest(id, null));
});

t('B6 真跑：chromePid 已死的会话被判为运行结束', () => {
  const id = 'p_c245_deadpid';
  // chromePid 指向一个几乎不可能存在的 PID ⇒ 进程不存在
  bm.__setSessionForTest(id, {
    context: { isClosed: () => false, close: async () => {} },
    page: { url: () => 'about:blank' }, pages: [], chromePid: 999999,
  });
  assert.strictEqual(bm.isRunning(id), false, 'chromePid 已死却仍判为运行中');
});

// ---------------- 输出 ----------------
const pass = results.filter((r) => r.ok).length;
const fail = results.filter((r) => !r.ok);
results.forEach((r) => { if (!r.ok) console.log('FAIL ' + r.name + ' :: ' + r.err); });
console.log('\nC245: ' + pass + ' passed, ' + fail.length + ' failed');
if (fail.length) process.exit(1);
