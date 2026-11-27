'use strict';
// C226 守护：内核「触发更新」的代劳通道（schtasks 系统更新任务）必须**默认不执行**，
// 只有用户显式点第二步才跑。
//
// 事故（2026-11-27 真机，C225 交付后 30 分钟）：
//   C225 把「直接调用被拒 ⇒ 自动改走 schtasks 全机更新任务」做成了自动行为。
//   本机安全策略把 schtasks.exe 列入程序黑名单，而拦截发生在**进程创建层**：
//     PROGRAM BLOCKED BY SECURITY POLICY - The sandbox prevented a program ...
//       - schtasks.exe (C:\WINDOWS\system32\schtasks.exe)
//   它不会给父进程返回一个错误码，而是把整个服务进程树一并带走 ⇒ 后端退出码 1、
//   engine-status.json 根本没落盘（说明死在半路）。用户视角是「点了一次触发更新，
//   整个应用失去后端」，既没有失败提示也没有解释 —— 比原来那句
//   "Failed to write security d" 更糟：那次至少还知道失败了。
//
// 结论不是「schtasks 不好用」，而是**产品不得自己去做用户没让它做的事**（同 C224）。
// 现在三种状态严格区分：默认只回报 canRetryViaTask；显式 viaTask 才执行；env 逃生阀可改回自动。
//
// 咬点（按破坏后果排序）：
//   ① 默认分支又变成自动执行 ⇒ 受限环境下点一次就死一次（本守护的主命题）；
//   ② 本机没有 schtasks.exe 还硬试 ⇒ 无意义的失败，风险却照担；
//   ③ 代劳失败却报 ok ⇒ 谎报成功（C225 已有守护，这里再咬一次不重复）；
//   ④ 抛异常（模拟策略拦截的可捕获形态）冒到路由层 ⇒ 500 + 用户看不到归因；
//   ⑤ 默认失败不落 canRetryViaTask ⇒ 刷新后 UI 没有第二步入口，用户被卡死。

const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP_ROOT = path.join(os.tmpdir(), 'c226-guard-' + process.pid);
fs.mkdirSync(TMP_ROOT, { recursive: true });
process.env.FPB_DATA_DIR = TMP_ROOT;
delete process.env.FPB_ENGINE_UPDATE_TASK;

const engineInfo = require('../engineInfo');
const ROOT = path.join(__dirname, '..', '..');

let pass = 0; let fail = 0;
const fails = [];
function ok(name, cond, extra) { if (cond) pass++; else { fail++; fails.push(name + (extra ? ' :: ' + extra : '')); console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); } }
function eq(name, a, b) { ok(name, a === b, 'got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
function has(name, s, sub) { ok(name, typeof s === 'string' && s.includes(sub), 'missing=' + sub + ' got=' + String(s).slice(0, 160)); }

// ---------------- 现场构造 ----------------
// 只注入 runUpdate 的三层依赖（execFile 主路径 / runTask 代劳 / findSchtasks 预检），
// **不覆盖 runUpdate 本身** —— 要测的就是它的分支。
let calls = null;
function scene(o) {
  const c = o || {};
  calls = { exec: [], task: [] };
  engineInfo.__setDepsForTest({
    chromePath: () => (c.chromePath === undefined ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : c.chromePath),
    findSchtasks: () => (c.schtasks === undefined ? 'C:/Windows/System32/schtasks.exe' : c.schtasks),
    execFile: (file, args, opts, cb) => {
      calls.exec.push({ file, args });
      const r = c.exec || { ok: true };
      setTimeout(() => {
        if (r.ok) return cb(null, '', '');
        const err = new Error('Command failed: ' + file + ' ' + args.join(' '));
        err.code = r.code === undefined ? 1 : r.code;
        err.killed = !!r.killed;
        cb(err, '', r.stderr || '');
      }, 0);
    },
    runTask: async (task) => {
      calls.task.push(task);
      if (c.taskThrows) throw new Error('spawn EPERM');
      const plan = (c.tasks || {})[task];
      return plan || { ok: false, task, code: 1, detail: 'denied' };
    },
  });
}

function readStateFile() {
  try { return JSON.parse(fs.readFileSync(path.join(TMP_ROOT, 'engine-status.json'), 'utf8')); } catch (e) { return null; }
}

const DENIED_75009 = { ok: false, code: 75009, stderr: '[1:2:x:VERBOSE1:a.cc:1] noise\n[1:2:x:ERROR:b.cc:9] CreateFile: 拒绝访问。 (0x5)' };
const TASK_OK = { GoogleUpdateTaskMachineUA: { ok: true, task: 'GoogleUpdateTaskMachineUA' } };

(async function main() {
  console.log('=== A 默认分支：绝不自己开计划任务（本守护主命题）===');
  scene({ exec: DENIED_75009, tasks: TASK_OK });
  let r = await engineInfo.triggerUpdate();
  eq('A1 默认不调用 runTask（一条都不试）', calls.task.length, 0);
  eq('A2 仍然如实失败（不因「还能代劳」就算成功）', r.ok, false);
  eq('A3 归因 non_admin 不变', r.reason, 'non_admin');
  eq('A4 回报 canRetryViaTask=true（把选择权交给用户）', r.canRetryViaTask, true);
  eq('A5 viaTask=false（本次没走代劳）', r.viaTask, false);
  eq('A6 默认分支不产生 fallback 记录（没试过就没有失败可记）', r.fallback, null);
  eq('A7 主路径仍只调一次更新器', calls.exec.length, 1);
  has('A8 hint 照旧可操作', r.hint, 'chrome://settings/help');

  console.log('\n=== B 显式第二步：用户点「改用系统更新任务」才执行 ===');
  scene({ exec: DENIED_75009, tasks: TASK_OK });
  r = await engineInfo.triggerUpdate({ viaTask: true });
  eq('B1 显式才调用 runTask', calls.task.length, 1);
  eq('B2 成功 ⇒ ok=true', r.ok, true);
  eq('B3 pending=true（后台跑，不是已更新完）', r.pending, true);
  eq('B4 via 标明走了哪个任务', r.via, 'schtasks:GoogleUpdateTaskMachineUA');
  eq('B5 viaTask=true 落进返回值', r.viaTask, true);
  eq('B6 成功后不再提示「还能代劳」（防重复点）', r.canRetryViaTask, false);

  console.log('\n=== C 主路径成功 / 与代劳无关的失败：即使用户点了 viaTask 也不碰任务通道 ===');
  scene({ exec: { ok: true }, tasks: TASK_OK });
  r = await engineInfo.triggerUpdate({ viaTask: true });
  eq('C1 主路径已成功 ⇒ 不调 runTask', calls.task.length, 0);
  eq('C2 ok=true 且 pending=false', r.ok === true && r.pending === false, true);
  eq('C3 canRetryViaTask=false', r.canRetryViaTask, false);

  scene({ chromePath: 'C:/Users/x/AppData/Local/Google/Chrome/Application/chrome.exe', exec: { ok: true }, tasks: TASK_OK });
  r = await engineInfo.triggerUpdate({ viaTask: true });
  eq('C4 用户级安装成功路径同样不碰任务通道', calls.task.length, 0);

  console.log('\n=== D 本机没有 schtasks.exe：不试、但要说清为什么 ===');
  scene({ exec: DENIED_75009, schtasks: null, tasks: TASK_OK });
  r = await engineInfo.triggerUpdate({ viaTask: true });
  eq('D1 没有 schtasks ⇒ 不调用 runTask', calls.task.length, 0);
  eq('D2 ok=false（没执行就不许说成功）', r.ok, false);
  has('D3 fallback 记录「未找到 schtasks.exe」', JSON.stringify(r.fallback || ''), 'schtasks.exe');

  scene({ exec: DENIED_75009, schtasks: null, tasks: TASK_OK });
  r = await engineInfo.triggerUpdate();
  eq('D4 默认分支下没有 schtasks ⇒ 不给「可代劳」入口（点了也必然失败）', r.canRetryViaTask, false);

  console.log('\n=== E 逃生阀 FPB_ENGINE_UPDATE_TASK（可改回自动，自担风险）===');
  eq('E1 未设置 ⇒ false', engineInfo.taskChannelEnabled(), false);
  for (const v of ['1', 'true', 'on', 'yes', ' TRUE ']) {
    process.env.FPB_ENGINE_UPDATE_TASK = v;
    eq('E2 真值 "' + v + '" ⇒ true', engineInfo.taskChannelEnabled(), true);
  }
  for (const v of ['0', 'false', 'off', 'no', '']) {
    process.env.FPB_ENGINE_UPDATE_TASK = v;
    eq('E3 假值 "' + v + '" ⇒ false', engineInfo.taskChannelEnabled(), false);
  }
  process.env.FPB_ENGINE_UPDATE_TASK = '1';
  scene({ exec: DENIED_75009, tasks: TASK_OK });
  r = await engineInfo.triggerUpdate();
  eq('E4 逃生阀开启 ⇒ 恢复自动代劳（旧 C225 行为）', calls.task.length, 1);
  delete process.env.FPB_ENGINE_UPDATE_TASK;

  console.log('\n=== F 落盘：刷新页面后第二步入口还在 ===');
  scene({ exec: DENIED_75009, tasks: TASK_OK });
  await engineInfo.triggerUpdate();
  let st = readStateFile();
  ok('F1 有 update 记录', !!(st && st.update));
  eq('F2 落盘 canRetryViaTask=true', st.update.canRetryViaTask, true);
  eq('F3 落盘 viaTask=false', st.update.viaTask, false);
  scene({ exec: DENIED_75009, tasks: TASK_OK });
  await engineInfo.triggerUpdate({ viaTask: true });
  st = readStateFile();
  eq('F4 显式代劳成功后落盘 viaTask=true', st.update.viaTask, true);
  eq('F5 落盘 pending=true', st.update.pending, true);

  console.log('\n=== G runTask 抛异常（模拟可捕获的拦截形态）不得冒到路由层 ===');
  scene({ exec: DENIED_75009, taskThrows: true });
  let threw = null;
  r = null;
  try { r = await engineInfo.triggerUpdate({ viaTask: true }); } catch (e) { threw = e; }
  eq('G1 不抛出', threw, null);
  eq('G2 ok=false', r && r.ok, false);
  eq('G3 两条任务都试过（UA + Core）', calls.task.length, 2);
  has('G4 fallback 保留异常信息', JSON.stringify(r && r.fallback || ''), 'EPERM');
  eq('G5 仍然是 non_admin 归因，hint 照旧', r && r.reason, 'non_admin');

  console.log('\n=== H 静态委托断言（防「默认又变回自动」）===');
  const routeSrc = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  ok('H1 路由从 body 取 viaTask', /const\s+viaTask\s*=\s*!!\(req\.body\s*&&\s*req\.body\.viaTask\)/.test(routeSrc));
  ok('H2 路由把 viaTask 传给 triggerUpdate', /triggerUpdate\(\{\s*viaTask\s*\}\)/.test(routeSrc));
  ok('H3 审计记录 viaTask（排障能分清是人点的还是自动的）', /viaTask:\s*!!viaTask,\s*canRetryViaTask/.test(routeSrc));
  const engSrc = fs.readFileSync(path.join(ROOT, 'server', 'engineInfo.js'), 'utf8');
  ok('H4 triggerUpdate 默认把 viaTask 归一为 false', /viaTask:\s*o\.viaTask\s*===\s*true/.test(engSrc));
  ok('H5 执行任务前先做存在性预检', /const\s+schtasks\s*=\s*\(deps\.findSchtasks\s*\|\|\s*findSchtasks\)\(\)/.test(engSrc));
  ok('H6 预检只用 existsSync，不启动程序', /function findSchtasks[\s\S]{0,400}existsSync/.test(engSrc) && !/function findSchtasks[\s\S]{0,400}spawn|function findSchtasks[\s\S]{0,400}execFile/.test(engSrc));
  const apiSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'api.js'), 'utf8');
  ok('H7 前端只在显式 viaTask 时才发 viaTask', /updateEngine:\s*\(opts\)\s*=>[\s\S]{0,120}viaTask\s*\?\s*\{\s*viaTask:\s*true\s*\}/.test(apiSrc));
  const uiSrc = fs.readFileSync(path.join(ROOT, 'client', 'src', 'components', 'SettingsPanel.jsx'), 'utf8');
  ok('H8 界面上第二步是独立按钮，只在 canRetryViaTask 时出现', /updateFail\.canRetryViaTask\s*&&/.test(uiSrc) && /doUpdate\(\{\s*viaTask:\s*true\s*\}\)/.test(uiSrc));
  ok('H9 「触发更新」主按钮走默认路径（不传 viaTask）', /onClick=\{\(\)\s*=>\s*doUpdate\(\)\}/.test(uiSrc));

  console.log('\n=== I 真机事实：本机是否存在 schtasks（只读，不启动）===');
  const real = engineInfo.findSchtasks();
  ok('I1 findSchtasks 返回字符串或 null（不抛）', real === null || typeof real === 'string', String(real));
  ok('I2 若存在则路径落在 System32', real === null || /system32[\\/]schtasks\.exe$/i.test(real), String(real));

  console.log('\n' + (fail === 0 ? 'ALL PASS' : 'FAILED') + '  pass=' + pass + ' fail=' + fail);
  if (fail) { console.log(fails.join('\n')); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.log('CRASH ' + (e && e.stack || e)); process.exit(2); });
