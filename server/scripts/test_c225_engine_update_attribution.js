'use strict';
// C225 守护：内核「触发更新」失败必须给出可归因、可操作的说明，而不是一坨更新器内部日志。
//
// 背景（2026-11-27 用户实测）：
//   点「触发更新」弹出
//     `触发更新失败: Command failed: ...GoogleUpdate.exe /ua /installsource scheduler
//      [19576:13068:...:VERBOSE1:chrome\updater\event_history.cc:168] Failed to write security d`
//   三个叠加缺陷：
//     ① 真实原因是退出码 75009 = GOOPDATE_E_NON_ADMIN_USER（Chrome 装在 Program Files，
//        全机安装的更新需要管理员/SYSTEM），实测 103ms 内直接失败 —— 跟网络、跟参数都无关；
//     ② 原实现把 Google Updater 写到 stderr 的 40+ 行内部调试日志整坨塞进 err.message，
//        再 slice(0,200) —— 截断点正好落在 "Failed to write security d"，信息价值为零；
//     ③ 失败时没有任何「该怎么做」，用户只能反复点。
//
// 本守护咬住的回归点（按破坏后果排序）：
//   · 归因表被删/改错 ⇒ 用户又被丢回一坨英文日志；
//   · error 字段重新混入 VERBOSE/event_history 噪音 ⇒ 上面那个怪尾巴复现；
//   · 代劳通道（schtasks 全机更新任务）失败却报 ok ⇒ **谎报成功**，用户以为在更新其实没有；
//   · pending 被当成「已更新完」⇒ 用户立刻去看版本没变，判定功能坏了；
//   · 「全机安装」判定放宽到用户级安装 ⇒ 把可自愈的情况误报成权限问题。

const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP_ROOT = path.join(os.tmpdir(), 'c225-guard-' + process.pid);
fs.mkdirSync(TMP_ROOT, { recursive: true });
process.env.FPB_DATA_DIR = TMP_ROOT;

const engineInfo = require('../engineInfo');

let pass = 0; let fail = 0;
const fails = [];
function ok(name, cond, extra) { if (cond) pass++; else { fail++; fails.push(name + (extra ? ' :: ' + extra : '')); console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); } }
function eq(name, a, b) { ok(name, a === b, 'got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
function has(name, s, sub) { ok(name, typeof s === 'string' && s.includes(sub), 'missing=' + sub + ' got=' + String(s).slice(0, 160)); }
function notHas(name, s, sub) { ok(name, !(typeof s === 'string' && s.includes(sub)), 'unexpected=' + sub + ' got=' + String(s).slice(0, 160)); }

// ---------------- 现场构造 ----------------
// 关键：**不覆盖 runUpdate**（要测的就是它），只注入它依赖的两层：
//   execFile → 主路径 GoogleUpdate.exe /ua
//   runTask  → 代劳通道 schtasks
let calls = null;
function scene(o) {
  const c = o || {};
  calls = { exec: [], task: [], runs: 0 };
  engineInfo.__setDepsForTest({
    chromePath: () => (c.chromePath === undefined ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : c.chromePath),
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
      const plan = (c.tasks || {})[task];
      return plan || { ok: false, task, code: 1, detail: 'denied' };
    },
  });
}

function readStateFile() {
  try { return JSON.parse(fs.readFileSync(path.join(TMP_ROOT, 'engine-status.json'), 'utf8')); } catch (e) { return null; }
}

// 真实 stderr 样本（取自 2026-11-27 实测输出，含噪音与真实 ERROR 混合）
const REAL_STDERR = [
  '[27536:20120:1127/172941.158:VERBOSE1:chrome\\updater\\event_history.cc:168] Failed to write security descriptor for C:\\Program Files (x86)\\Google\\GoogleUpdater\\updater_history.jsonl: 拒绝访问。 (0x5)',
  '[27536:20120:1127/172941.159:VERBOSE1:chrome\\updater\\event_history.cc:239] Failed to write history event: logging not initialized',
  '[27536:20120:1127/172941.192:ERROR:chrome\\updater\\crash_client.cc:124] Failed to fetch completed crash reports: 3',
  '[27536:20120:1127/172941.198:ERROR:third_party\\crashpad\\crashpad\\util\\file\\file_io_win.cc:181] CreateFile C:\\Program Files (x86)\\Google\\GoogleUpdater\\159.0.8140.0\\Crashpad\\settings.dat: 拒绝访问。 (0x5)',
  '[27536:20120:1127/172941.199:ERROR:chrome\\updater\\util\\util.cc:900] 真正的更新失败原因示例行',
].join('\r\n');

(async function main() {
  console.log('=== A 退出码归因表 ===');
  eq('A1 75009 ⇒ non_admin', engineInfo.GU_EXIT_REASONS[75009].reason, 'non_admin');
  has('A2 non_admin 的 hint 给出 chrome://settings/help 这条可操作路径', engineInfo.GU_EXIT_REASONS[75009].hint, 'chrome://settings/help');
  has('A3 non_admin 的 hint 同时给出「以管理员运行」这条路径', engineInfo.GU_EXIT_REASONS[75009].hint, '管理员');
  eq('A4 75001 ⇒ locked', engineInfo.GU_EXIT_REASONS[75001].reason, 'locked');
  eq('A5 75003 ⇒ locked', engineInfo.GU_EXIT_REASONS[75003].reason, 'locked');
  eq('A6 未确认的码不入表（禁止臆造含义）', engineInfo.GU_EXIT_REASONS[75999], undefined);
  ok('A7 全机更新任务清单以 UA 优先', engineInfo.GU_TASKS[0] === 'GoogleUpdateTaskMachineUA', JSON.stringify(engineInfo.GU_TASKS));

  console.log('\n=== B stderr 净化（用户可见文案不得含更新器内部噪音）===');
  const dig = engineInfo.pickUpdaterDiagnostics(REAL_STDERR, 3, 240);
  notHas('B1 不出现 VERBOSE 行', dig, 'VERBOSE1');
  notHas('B2 不出现 event_history 噪音', dig, 'event_history');
  notHas('B3 不出现 crashpad 噪音', dig, 'crashpad');
  notHas('B4 不出现 crash_client 噪音', dig, 'crash_client');
  has('B5 保留真正的 ERROR 行', dig, '真正的更新失败原因示例行');
  notHas('B6 已剥离 [pid:tid:时间:SEVERITY:file:line] 前缀', dig, '[27536:20120');
  ok('B7 条数受限（≤3）', dig.split(' | ').length <= 3, dig);
  ok('B8 长度受限（≤240）', dig.length <= 240, 'len=' + dig.length);
  eq('B9 空 stderr ⇒ 空串（不抛出）', engineInfo.pickUpdaterDiagnostics('', 3, 240), '');
  eq('B10 null stderr ⇒ 空串', engineInfo.pickUpdaterDiagnostics(null, 3, 240), '');
  const dup = engineInfo.pickUpdaterDiagnostics(
    '[1:2:x:ERROR:a.cc:1] same\n[3:4:y:ERROR:a.cc:1] same', 3, 240);
  eq('B11 相同信息去重', dup, 'same');

  console.log('\n=== C 全机安装判定（决定「拒绝访问」是否等于 non_admin）===');
  ok('C1 Program Files ⇒ 全机安装', engineInfo.detectSystemInstall('C:/Program Files/Google/Chrome/Application/chrome.exe') === true);
  ok('C2 Program Files (x86) ⇒ 全机安装', engineInfo.detectSystemInstall('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe') === true);
  ok('C3 %LOCALAPPDATA% 用户级安装 ⇒ 非全机', engineInfo.detectSystemInstall('C:/Users/x/AppData/Local/Google/Chrome/Application/chrome.exe') === false);
  ok('C4 正反斜杠都能判', engineInfo.detectSystemInstall('c:\\program files\\google\\chrome\\application\\chrome.exe') === true);
  ok('C5 大小写不敏感', engineInfo.detectSystemInstall('C:/PROGRAM FILES/Google/Chrome/Application/chrome.exe') === true);
  ok('C6 空值 ⇒ false（不放宽）', engineInfo.detectSystemInstall(null) === false && engineInfo.detectSystemInstall('') === false);
  ok('C7 只认 Chrome 的安装根（别把 Program Files 下任意路径都算）',
    engineInfo.detectSystemInstall('C:/Program Files/Notepad/notepad.exe') === false);

  console.log('\n=== D 主路径成功 ===');
  scene({ exec: { ok: true } });
  let r = await engineInfo.triggerUpdate();
  eq('D1 ok=true', r.ok, true);
  eq('D2 pending=false（已受理，不是后台跑）', r.pending, false);
  eq('D3 只调一次更新器', calls.exec.length, 1);
  ok('D4 参数是 /ua /installsource scheduler', JSON.stringify(calls.exec[0].args) === JSON.stringify(['/ua', '/installsource', 'scheduler']), JSON.stringify(calls.exec[0].args));
  eq('D5 成功路径不触发代劳通道', calls.task.length, 0);

  console.log('\n=== E 75009 + 代劳通道可用（用户实际遇到的分支的正解）===');
  scene({
    exec: { ok: false, code: 75009, stderr: REAL_STDERR },
    tasks: { GoogleUpdateTaskMachineUA: { ok: true, task: 'GoogleUpdateTaskMachineUA' } },
  });
  // C226：代劳通道改为 opt-in —— 这里必须显式 viaTask:true，默认不再自动执行
  r = await engineInfo.triggerUpdate({ viaTask: true });
  eq('E1 代劳成功 ⇒ ok=true', r.ok, true);
  eq('E2 pending=true（后台任务在跑，不是已更新完）', r.pending, true);
  eq('E3 needsRecheck=true（提示稍后重新检测）', r.needsRecheck, true);
  eq('E4 via 标明走了哪个任务', r.via, 'schtasks:GoogleUpdateTaskMachineUA');
  has('E5 hint 说明「后台执行」而非「已完成」', r.hint, '后台');
  eq('E6 不再往上抛 error', r.error, null);
  eq('E7 只试了 UA 一条（成功即停）', calls.task.length, 1);

  console.log('\n=== F 75009 + UA 失败 + Core 成功 ===');
  scene({
    exec: { ok: false, code: 75009, stderr: REAL_STDERR },
    tasks: {
      GoogleUpdateTaskMachineUA: { ok: false, task: 'GoogleUpdateTaskMachineUA', code: 1, detail: 'Access is denied.' },
      GoogleUpdateTaskMachineCore: { ok: true, task: 'GoogleUpdateTaskMachineCore' },
    },
  });
  r = await engineInfo.triggerUpdate({ viaTask: true });
  eq('F1 Core 兜底成功', r.via, 'schtasks:GoogleUpdateTaskMachineCore');
  eq('F2 pending=true', r.pending, true);
  eq('F3 两条任务都试过', calls.task.length, 2);

  console.log('\n=== G 75009 + 代劳通道也不可用（必须如实失败，不得谎报）===');
  scene({ exec: { ok: false, code: 75009, stderr: REAL_STDERR } });
  r = await engineInfo.triggerUpdate({ viaTask: true });
  eq('G1 ok=false（绝不因为「试过」就算成功）', r.ok, false);
  eq('G2 reason=non_admin', r.reason, 'non_admin');
  eq('G3 code 原样带回 75009', r.code, 75009);
  eq('G4 pending=false', r.pending, false);
  has('G5 hint 给出可操作路径', r.hint, 'chrome://settings/help');
  has('G6 elevateCmd 提供提权命令', r.elevateCmd, '-Verb RunAs');
  has('G7 elevateCmd 指向真实更新器', r.elevateCmd, 'GoogleUpdate.exe');
  ok('G8 fallback 记录**全部**尝试（不是只留最后一条）', Array.isArray(r.fallback) && r.fallback.length === 2, JSON.stringify(r.fallback));
  eq('G9 fallback 两条都被记下', r.fallback.map((x) => x.task).join(','), 'GoogleUpdateTaskMachineUA,GoogleUpdateTaskMachineCore');

  // —— 本守护最核心的三条：用户可见文案里不能再有更新器内部日志 ——
  notHas('G10 error 不含 VERBOSE', r.error, 'VERBOSE');
  notHas('G11 error 不含 event_history', r.error, 'event_history');
  notHas('G12 error 不含 crashpad', r.error, 'crashpad');
  notHas('G13 error 不含那句被截断的 "Failed to write security d"', r.error, 'Failed to write security d');
  ok('G14 error 长度受限（不整坨）', r.error.length <= 400, 'len=' + r.error.length);
  has('G15 error 仍保留退出码，便于排障', r.error, '75009');
  eq('G16 systemInstall 如实为 true', r.systemInstall, true);

  console.log('\n=== H 退出码未知 + 拒绝访问 + 全机安装 ⇒ 仍归因 non_admin ===');
  scene({
    exec: { ok: false, code: 5, stderr: '[1:2:x:VERBOSE1:a.cc:1] noise\n[1:2:x:ERROR:b.cc:9] CreateFile: 拒绝访问。 (0x5)' },
    chromePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  });
  r = await engineInfo.triggerUpdate();
  eq('H1 归因 non_admin', r.reason, 'non_admin');
  has('H2 同样给出 hint', r.hint, '管理员');

  console.log('\n=== I 用户级安装 + 同样报错 ⇒ 不得误判为权限问题 ===');
  scene({
    exec: { ok: false, code: 5, stderr: '[1:2:x:ERROR:b.cc:9] CreateFile: 拒绝访问。 (0x5)' },
    chromePath: 'C:/Users/x/AppData/Local/Google/Chrome/Application/chrome.exe',
  });
  r = await engineInfo.triggerUpdate();
  eq('I1 归因为 unknown（不把可自愈的情况说成权限问题）', r.reason, 'unknown');
  eq('I2 非全机安装 ⇒ 不给提权命令', r.elevateCmd, null);
  ok('I3 但仍必须给出兜底 hint', typeof r.hint === 'string' && r.hint.length > 0);

  console.log('\n=== J locked 也走代劳通道（另一个更新器在跑时，让系统任务去排队）===');
  scene({
    exec: { ok: false, code: 75001, stderr: '' },
    tasks: { GoogleUpdateTaskMachineUA: { ok: true, task: 'GoogleUpdateTaskMachineUA' } },
  });
  r = await engineInfo.triggerUpdate({ viaTask: true });
  eq('J1 locked 时仍尝试代劳', calls.task.length, 1);
  eq('J2 代劳成功 ⇒ ok=true + pending', r.ok && r.pending, true);

  console.log('\n=== K 超时（killed）不得被当成成功 ===');
  scene({ exec: { ok: false, code: null, killed: true, stderr: '' } });
  r = await engineInfo.triggerUpdate();
  eq('K1 ok=false', r.ok, false);
  has('K2 说明是调用超时', r.error, '超时');

  console.log('\n=== L 落盘：pending/reason 要能跨页读到 ===');
  scene({ exec: { ok: false, code: 75009, stderr: REAL_STDERR } });
  await engineInfo.triggerUpdate();
  let st = readStateFile();
  ok('L1 engine-status.json 有 update 记录', !!(st && st.update));
  eq('L2 落盘 reason=non_admin', st.update.reason, 'non_admin');
  eq('L3 落盘 hint 可供刷新后展示', typeof st.update.hint === 'string' && st.update.hint.length > 0, true);
  eq('L4 落盘 elevateCmd', typeof st.update.elevateCmd === 'string' && st.update.elevateCmd.indexOf('-Verb RunAs') >= 0, true);
  scene({
    exec: { ok: false, code: 75009, stderr: REAL_STDERR },
    tasks: { GoogleUpdateTaskMachineUA: { ok: true, task: 'GoogleUpdateTaskMachineUA' } },
  });
  await engineInfo.triggerUpdate({ viaTask: true });
  st = readStateFile();
  eq('L5 代劳成功时落盘 pending=true', st.update.pending, true);
  eq('L6 落盘 via 标明任务', st.update.via, 'schtasks:GoogleUpdateTaskMachineUA');

  console.log('\n=== M status 暴露 systemInstall（UI 提前说明，别等失败才知道）===');
  engineInfo.__resetDepsForTest();
  engineInfo.__setDepsForTest({
    getCurrentVersion: () => '158.0.8127.36',
    chromePath: () => 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    fetchJson: async () => ({ channels: { Stable: { version: '158.0.8127.88' } } }),
  });
  const status = await engineInfo.checkNow();
  eq('M1 status.systemInstall=true', status.systemInstall, true);
  eq('M2 patch 级落差仍判 patch（不升级成 build/major）', status.level, 'patch');
  engineInfo.__setDepsForTest({ chromePath: () => 'C:/Users/x/AppData/Local/Google/Chrome/Application/chrome.exe' });
  const status2 = await engineInfo.checkNow();
  eq('M3 用户级安装 ⇒ systemInstall=false', status2.systemInstall, false);
  engineInfo.__resetDepsForTest();

  console.log('\n=== N 前端接线（失败提示必须能落到页面上）===');
  const apiSrc = fs.readFileSync(path.join(__dirname, '../../client/src/api.js'), 'utf8');
  has('N1 api 错误对象挂整个 body', apiSrc, 'err.body = data');
  const setSrc = fs.readFileSync(path.join(__dirname, '../../client/src/components/SettingsPanel.jsx'), 'utf8');
  has('N2 SettingsPanel 保留失败详情状态', setSrc, 'updateFail');
  has('N3 从 e.body 取结构化归因', setSrc, 'e && e.body');
  has('N4 展示服务端 hint', setSrc, 'updateFail.hint');
  has('N5 展示可复制的提权命令', setSrc, 'updateFail.elevateCmd');
  notHas('N6 不再把裸 e.message 当最终提示', setSrc, "'触发更新失败: ' + e.message");
  has('N7 说明全机安装需要管理员', setSrc, 'st.systemInstall');
  has('N8 pending 视为「后台执行中」而非已完成', setSrc, '后台执行中');
  const idxSrc = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  has('N9 审计带 reason', idxSrc, 'system.engine_update');
  ok('N10 审计记录 pending 与 reason', /system\.engine_update[\s\S]{0,300}reason/.test(idxSrc));

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + fail + ' ===');
  if (fail) {
    console.log('\n失败明细:');
    fails.forEach((f) => console.log('  - ' + f));
    process.exit(1);
  }
})().catch((e) => {
  console.log('SUITE CRASH: ' + (e && e.stack || e));
  process.exit(1);
});
