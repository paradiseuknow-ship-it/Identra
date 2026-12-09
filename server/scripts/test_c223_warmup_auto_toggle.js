'use strict';
// C223 守护：「养 Cookie」做成开关 —— 关掉时启动环境**不养 Cookie**。
//
// 背景（2026-11-26 用户需求）：C221 把预热做成了「一启动就自动跑」，但它是无条件的。
// 用户要求：「把 cookie 养成做一个开关选项，关闭的时候不需要养 cookie」。
//
// 实现口径（本守护要咬住的就是这几条语义边界，改坏任意一条都必须变红）：
//   ① 开关落盘持久化，判定只在 warmup.getAuto() 一处；
//      优先级 = FPB_WARMUP_AUTO=0（运维逃生阀，UI 不可覆盖）> 设置里的值 > 默认开。
//   ② 全局开关 ∧ 单环境开关（profile.autoWarmup，缺省=开，只有显式 false 才关）。
//   ③ 关掉时 launch **不再为该环境挑 CDP 调试端口** —— 端口只为「被外部脚本接管」服务，
//      不接管就没必要开（攻击面更小）。这是最容易被后续改动破坏的接线点：
//      --remote-debugging-port 是启动参数、必须在 launch 之前决定，一旦提前挑端口，
//      用户关掉开关却仍在监听本地调试端口，属于「开关没生效」的静默缺陷。
//   ④ 手动触发（source='manual'）是显式意图 ⇒ 开关关着也照跑，只在结果里标注来源，
//      绝不能因为开关关着就把用户主动点的按钮也拦掉。
//   ⑤ 被开关拦下 ≠ 失败：状态 skipped/skipKind='auto_off'，前端不弹 Toast（配置状态不是事件），
//      结果页标题写「已关闭 · 本次未执行」而不是「未完成」。
//
// 分四层：
//   A 判定层：getAuto/setAuto 全分支（真实落盘到隔离的数据根）
//   B 拦截层：start() 在 开/关 × 自动/手动 四种组合下的真实行为（子进程启动被替换为空实现，
//             只为隔离「真跑 3~5 分钟」这一外部副作用；拦截判定本身走真实代码）
//   C 接线层：launch 路由 / 设置路由 / PUT profiles / 前端开关的存在性
//   D 输出层：resultHtml 与 warmupToast 的文案与配色口径（真实执行纯函数/模板）

const os = require('os');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

// 数据根隔离必须在首个 require 之前（dataRoot 在模块加载期解析，见 MEMORY 架构事实）
const TMP_ROOT = path.join(os.tmpdir(), 'c223-guard-' + process.pid);
fs.mkdirSync(TMP_ROOT, { recursive: true });
process.env.FPB_DATA_DIR = TMP_ROOT;
// 显式清掉两个会影响判定的 env：一个是文件覆盖，一个是逃生阀。
delete process.env.FPB_WARMUP_PREFS_FILE;
delete process.env.FPB_WARMUP_AUTO;

const { EventEmitter } = require('events');
const cp = require('child_process');

// B 组用：把 spawn 换成空实现（只记录调用）。warmup.js 在模块加载时解构 spawn，
// 所以必须在 require 之前替换、require 之后立刻还原（不影响本进程其他部分）。
const REAL_SPAWN = cp.spawn;
const spawned = [];
function fakeSpawn(exe, args, opts) {
  spawned.push({ exe, args, opts });
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 999999;
  child.killed = false;
  child.kill = function () {
    if (this.killed) return;
    this.killed = true;
    // 真实子进程被 kill 后会发 close；同步模拟，让 warmup.finish() 正常收尾。
    setImmediate(() => child.emit('close', 0));
  };
  return child;
}
cp.spawn = fakeSpawn;
const warmup = require('../warmup');
cp.spawn = REAL_SPAWN;

let pass = 0; let fail = 0; const fails = []; const skippedNotes = [];
function ok(name, cond, extra) {
  if (cond) { pass++; return; }
  fail++; fails.push(name + (extra ? ' :: ' + extra : ''));
  console.log('FAIL ' + name + (extra ? ' :: ' + extra : ''));
}
function eq(name, a, b) { ok(name, a === b, 'got=' + JSON.stringify(a) + ' want=' + JSON.stringify(b)); }
function skipNote(name, why) { skippedNotes.push(name + ' :: ' + why); console.log('SKIP ' + name + ' :: ' + why); }

const P = (id) => ({ id, name: id });

(async () => {
  console.log('=== C223 养 Cookie 开关守护 ===');

  // ---------------- A 判定层 ----------------
  console.log('\n--- A 开关判定（真实落盘）---');
  // C224：默认 **关** —— 这个功能会主动开站点浏览，必须用户显式开启。
  // 默认开的后果是「只点了启动的人也看到浏览器自己乱逛」，用户视角＝功能坏了。
  eq('A1 未设置过 ⇒ 默认关（opt-in）', warmup.getAuto().auto, false);
  eq('A1b source=default（UI 据此显示「默认」）', warmup.getAuto().source, 'default');
  eq('A1c saved=null（区分「从没设置过」与「显式关」）', warmup.getAuto().saved, null);
  eq('A1d 默认值必须能区分「未开启」与「已关闭」的文案', warmup.getAuto().source !== 'settings', true);
  ok('A1e 默认态文案不说「已在系统设置中关闭」（用户没操作过，不能让他以为自己关过）',
    /未开启/.test(warmup.autoOffReason(null)) && !/已在「系统设置」中关闭/.test(warmup.autoOffReason(null)),
    warmup.autoOffReason(null));
  ok('A2 落盘文件跟 dataRoot 走（回归不污染产品数据根）',
    path.resolve(warmup.PREFS_FILE).indexOf(path.resolve(TMP_ROOT)) === 0, warmup.PREFS_FILE);

  const off = warmup.setAuto(false);
  eq('A3 关 ⇒ auto=false', off.auto, false);
  eq('A3b source=settings', off.source, 'settings');
  eq('A3c saved=false', off.saved, false);
  ok('A3d 写入 updatedAt', typeof off.updatedAt === 'string' && off.updatedAt.length >= 10, off.updatedAt);
  const disk1 = JSON.parse(fs.readFileSync(warmup.PREFS_FILE, 'utf8'));
  eq('A4 原子写落盘：文件里 auto=false', disk1.auto, false);
  eq('A5 重新读取稳定（不是内存假象）', warmup.getAuto().auto, false);

  const on = warmup.setAuto(true);
  eq('A6 开 ⇒ auto=true', on.auto, true);
  eq('A6b source=settings（不再是 default）', on.source, 'settings');
  eq('A6c saved=true', on.saved, true);

  let threw = null;
  try { warmup.setAuto('false'); } catch (e) { threw = e.message; }
  ok('A7 字符串 "false" 必须抛错（不得被当成关）', !!threw && /布尔/.test(threw), String(threw));
  threw = null;
  try { warmup.setAuto(0); } catch (e) { threw = e.message; }
  ok('A8 数字 0 必须抛错', !!threw && /布尔/.test(threw), String(threw));
  threw = null;
  try { warmup.setAuto(null); } catch (e) { threw = e.message; }
  ok('A9 null 必须抛错', !!threw && /布尔/.test(threw), String(threw));
  eq('A10 抛错不得污染落盘（仍是 true）', warmup.getAuto().auto, true);

  process.env.FPB_WARMUP_AUTO = '0';
  const env = warmup.getAuto();
  eq('A11 env 逃生阀 FPB_WARMUP_AUTO=0 ⇒ 关', env.auto, false);
  eq('A11b source=env', env.source, 'env');
  eq('A11c envOverride=true（UI 据此禁用开关并说明）', env.envOverride, true);
  eq('A11d saved 仍是 true（env 不覆盖已保存值）', env.saved, true);
  eq('A12 env 逃生阀不写盘', JSON.parse(fs.readFileSync(warmup.PREFS_FILE, 'utf8')).auto, true);
  process.env.FPB_WARMUP_AUTO = '1';
  eq('A13 "1" ⇒ 强制开（运维批量启用，压过设置）', warmup.getAuto().auto, true);
  eq('A13b 强制开时 source=env（UI 显示「被环境变量强制」）', warmup.getAuto().source, 'env');
  warmup.setAuto(false);
  process.env.FPB_WARMUP_AUTO = 'on';
  eq('A13c "on" 同样强制开（口径接受 1/true/on/yes）', warmup.getAuto().auto, true);
  process.env.FPB_WARMUP_AUTO = 'false';
  eq('A14 "false" 也算关（不是只有精确 0）', warmup.getAuto().auto, false);
  process.env.FPB_WARMUP_AUTO = '0';
  eq('A14b "0" 仍关', warmup.getAuto().auto, false);
  process.env.FPB_WARMUP_AUTO = '随便一个别的值';
  eq('A14c 无法识别的值不生效（回落设置，当前 saved=false ⇒ 关）', warmup.getAuto().auto, false);
  delete process.env.FPB_WARMUP_AUTO;
  warmup.setAuto(true); // 恢复成「开」，供后续 B/C 组按「开关开」的前提做对照

  fs.writeFileSync(warmup.PREFS_FILE, '{ this is not json', 'utf8');
  const broken = warmup.getAuto();
  eq('A15 文件读坏 ⇒ fail-soft 按未设置处理', broken.source, 'default');
  eq('A15b 读坏时按默认关（fail-soft 不得把功能偷偷打开）', broken.auto, false);
  fs.unlinkSync(warmup.PREFS_FILE);

  // 「本次不自动养」的文案必须区分四种成因 —— 排障方向完全不同，混成一句会误导
  warmup.setAuto(true); // 先让总开关是「开」，才能验「单环境关」这条分支
  ok('A16 单环境关 ⇒ 文案指向该环境自己的开关',
    /该环境的/.test(warmup.autoOffReason(false)) && !/系统设置/.test(warmup.autoOffReason(false)),
    warmup.autoOffReason(false));
  warmup.setAuto(false);
  ok('A16b 总开关关 ⇒ 文案指向系统设置（不提单环境）',
    /系统设置/.test(warmup.autoOffReason(null)) && !/该环境的/.test(warmup.autoOffReason(null)),
    warmup.autoOffReason(null));
  warmup.setAuto(true);
  process.env.FPB_WARMUP_AUTO = '0';
  ok('A16c env 逃生阀 ⇒ 文案指向环境变量',
    /FPB_WARMUP_AUTO=0/.test(warmup.autoOffReason(false)), warmup.autoOffReason(false));
  delete process.env.FPB_WARMUP_AUTO;

  // ---------------- B 拦截层 ----------------
  console.log('\n--- B start() 拦截（开/关 × 自动/手动）---');
  const runtimeOk = warmup.runtimeInfo().ok;

  warmup.setAuto(false);
  const before = spawned.length;
  const stAuto = await warmup.start(P('p_c223_auto_off'), { sites: 1 });
  eq('B1 开关关 + 自动来源 ⇒ skipped', stAuto.status, 'skipped');
  eq('B1b skipKind=auto_off', stAuto.skipKind, 'auto_off');
  eq('B1c running=false', stAuto.running, false);
  ok('B1d 一个站都不访问（未 spawn 子进程）', spawned.length === before, 'spawned=' + (spawned.length - before));
  eq('B1e 没有结果对象（=没跑过）', stAuto.result, null);
  ok('B1f reason 指向「系统设置」（排障方向）', /系统设置/.test(String(stAuto.reason || '')), stAuto.reason);

  process.env.FPB_WARMUP_AUTO = '0';
  const stEnv = await warmup.start(P('p_c223_env_off'), { sites: 1 });
  eq('B2 env 逃生阀 ⇒ 同样 skipped/auto_off', stEnv.skipKind, 'auto_off');
  ok('B2b reason 指向环境变量（两种关闭来源文案不同）',
    /FPB_WARMUP_AUTO=0/.test(String(stEnv.reason || '')), stEnv.reason);
  ok('B2c env 关闭的 reason 不提「系统设置」（来源不混）',
    !/系统设置/.test(String(stEnv.reason || '')), stEnv.reason);
  delete process.env.FPB_WARMUP_AUTO;

  warmup.setAuto(true);
  const before3 = spawned.length;
  const stOn = await warmup.start(P('p_c223_on'), { sites: 1 });
  ok('B3 开关开 + 自动来源 ⇒ 不被开关拦下', stOn.skipKind !== 'auto_off', 'skipKind=' + stOn.skipKind);
  if (runtimeOk) {
    eq('B3b 开关开 ⇒ 真的走执行路径', stOn.status, 'running');
    ok('B3c 开关开 ⇒ 真的 spawn 了预热进程', spawned.length === before3 + 1, 'spawned=' + (spawned.length - before3));
    ok('B3d 子进程带 --keep-open（不关用户浏览器）',
      spawned.length > before3 && spawned[spawned.length - 1].args.indexOf('--keep-open') >= 0);
  } else {
    skipNote('B3b/B3c/B3d', '本机无 Python+playwright 依赖，只能验证「未被开关拦下」');
  }
  // 全局并发=1：不清掉上一个 running，后面的 start 会全部变成 queued（本轮踩中，B4 假红）
  warmup.cancel('p_c223_on');
  await new Promise((r) => setTimeout(r, 120));
  eq('B3e 上一轮已收尾（不残留 running 挡住后续断言）', warmup.isRunning('p_c223_on'), false);

  // 手动例外：开关关着，用户点「养 Cookie」仍必须执行
  warmup.setAuto(false);
  const before4 = spawned.length;
  const stManual = await warmup.start(P('p_c223_manual'), { sites: 1, source: 'manual' });
  ok('B4 开关关 + 手动 ⇒ 不得被开关拦下', stManual.skipKind !== 'auto_off', 'skipKind=' + stManual.skipKind);
  if (runtimeOk) {
    eq('B4b 手动 ⇒ 真执行', stManual.status, 'running');
    ok('B4c 手动 ⇒ 真的 spawn', spawned.length === before4 + 1, 'spawned=' + (spawned.length - before4));
    eq('B4d 手动覆盖被标记（结果页据此标注来源）', stManual.autoOffManualOverride, true);
  } else {
    skipNote('B4b/B4c', '本机无 Python 依赖');
  }
  warmup.cancel('p_c223_manual');
  await new Promise((r) => setTimeout(r, 120));

  // 单环境开关：调用方（launch 路由）已判定本次不该自动养，用 opts.autoWarmup=false 传达
  warmup.setAuto(true);
  const stSingle = await warmup.start(P('p_c223_single_off'), { sites: 1, autoWarmup: false });
  eq('B6 总开关开 + 单环境关 ⇒ skipped', stSingle.status, 'skipped');
  eq('B6b skipKind=auto_off', stSingle.skipKind, 'auto_off');
  ok('B6c 文案指向「该环境」而不是「系统设置」（排障方向不同）',
    /该环境的/.test(String(stSingle.reason || '')) && !/系统设置/.test(String(stSingle.reason || '')), stSingle.reason);

  // setAutoOff 是「本次不自动养」的终态写入点 —— 绝不能覆盖正在跑的那一个（否则结束时结果写丢）
  if (runtimeOk) {
    const stRun = await warmup.start(P('p_c223_guard'), { sites: 1 });
    if (stRun.status === 'running') {
      const after = warmup.setAutoOff('p_c223_guard', '不该覆盖');
      eq('B7 setAutoOff 不覆盖正在跑的预热', after.status, 'running');
      eq('B7b 且不写入 auto_off', after.skipKind, null);
    } else {
      skipNote('B7/B7b', '未能起一个 running 的预热：' + stRun.status);
    }
    warmup.cancel('p_c223_guard');
    await new Promise((r) => setTimeout(r, 120));
  } else {
    skipNote('B7/B7b', '本机无 Python 依赖');
  }

  // 排队推进：被开关拦下的任务绝不能留在队列里卡住后面
  // ★ 为什么队列里必须有**两个**排队者（q2 + q3）：只放一个时「q2 变 skipped」这件事由
  //   auto_off 分支自身完成，与分支里的 pump() 无关 —— 咬测时删掉 pump() 依然全绿，
  //   属「夹具缺陷让断言真空」（L57）。q3 才是能咬住 pump() 的那一个：
  //   q2 被拦下后必须由 auto_off 分支里的 pump() 继续推进到 q3，否则 q3 永远 queued。
  if (runtimeOk) {
    warmup.setAuto(true);
    const stQ1 = await warmup.start(P('p_c223_q1'), { sites: 1 });
    const stQ2 = await warmup.start(P('p_c223_q2'), { sites: 1 });
    const stQ3 = await warmup.start(P('p_c223_q3'), { sites: 1 });
    if (stQ1.status === 'running' && stQ2.status === 'queued' && stQ3.status === 'queued') {
      // 关掉开关，让前一个结束 —— 队列里两个都必须按新开关丢弃，而不是永远 queued
      warmup.setAuto(false);
      warmup.cancel('p_c223_q1');
      await new Promise((r) => setTimeout(r, 150));
      const after2 = warmup.status('p_c223_q2');
      const after3 = warmup.status('p_c223_q3');
      eq('B5 队列里的任务被开关停用 ⇒ skipped（不是永远 queued）', after2.status, 'skipped');
      eq('B5b 且 skipKind=auto_off', after2.skipKind, 'auto_off');
      eq('B5c ★队列必须继续推进（auto_off 分支里的 pump）', after3.status, 'skipped');
      eq('B5d 第三个同样标 auto_off', after3.skipKind, 'auto_off');
      ok('B5e 队列已排空（没有残留 queued）',
        !warmup.isRunning('p_c223_q2') && !warmup.isRunning('p_c223_q3'), 'still running');
    } else {
      skipNote('B5', '未能构造「一个在跑 + 两个排队」的现场：q1=' + stQ1.status
        + ' q2=' + stQ2.status + ' q3=' + stQ3.status);
    }
  } else {
    skipNote('B5', '本机无 Python 依赖');
  }
  // 收尾：全部取消，避免残留 running 影响后续
  for (const id of ['p_c223_on', 'p_c223_manual', 'p_c223_q1', 'p_c223_q2', 'p_c223_q3', 'p_c223_guard', 'p_c223_single_off']) {
    try { warmup.cancel(id); } catch (e) {}
  }

  // ---------------- C 接线层 ----------------
  console.log('\n--- C 接线（launch 路由 / 设置路由 / 前端）---');
  const idxSrc = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  const launchSeg = idxSrc.slice(
    idxSrc.indexOf("browserRouter.post('/browser/:id/launch'"),
    idxSrc.indexOf("browserRouter.get('/browser/:id/cdp'"),
  );
  ok('C1 launch 段可定位', launchSeg.length > 500, 'len=' + launchSeg.length);
  ok('C2 launch 读全局开关', /const autoState = warmup\.getAuto\(\)/.test(launchSeg), 'missing');
  ok('C3 全局开关 ∧ 单环境开关（两点必须同时出现）',
    /autoState\.auto && p\.autoWarmup !== false/.test(launchSeg), 'missing');
  ok('C4 请求体显式 autoWarmup 优先', /body\.autoWarmup !== undefined[\s\S]{0,80}!!body\.autoWarmup/.test(launchSeg), 'missing');
  // ★ 本套件最核心的一条：开关关着时绝不挑 CDP 端口
  ok('C5 ★开关关 ⇒ 不挑 CDP 调试端口（端口只为外部接管服务）',
    /if\s*\(autoWarmup\s*&&\s*!cdpPort\)\s*\{[\s\S]{0,400}ensureCdpPort/.test(launchSeg), 'missing guard');
  // C240：原断言用 \s* 连接 if 与 warmup.start，中间一加注释就红（语义未变）。
  // 放宽到「同一 if 块内 400 字符内出现 warmup.start(」—— 仍严格要求它是 autoWarmup 分支。
  ok('C6 预热只在 autoWarmup 为真时拉起',
    /if\s*\(autoWarmup\)\s*\{[\s\S]{0,400}?warmup\.start\(/.test(launchSeg), 'missing');
  ok('C7 响应回传 warmupAuto（前端据此说明）', /res\.json\(\{[^}]*warmupAuto: autoState\.auto/.test(launchSeg), 'missing');
  ok('C8 审计区分「全局关」与「单环境关」', /warmupAutoEnabled: autoState\.auto/.test(launchSeg), 'missing');
  ok('C9 审计记录本次是否自动预热', /warmup: autoWarmup \? 'auto' : 'off'/.test(launchSeg), 'missing');

  const manualSeg = idxSrc.slice(
    idxSrc.indexOf("browserRouter.post('/browser/:id/warmup'"),
    idxSrc.indexOf("browserRouter.post('/browser/:id/warmup/cancel'"),
  );
  ok('C10 手动预热路由标 source=manual（否则开关关着会把手动也拦掉）',
    /source:\s*'manual'/.test(manualSeg), 'missing');
  // ★ 关掉开关后 launch 若沿用上一条陈旧状态，用户会看到「上一次的 Cookie 预热已完成」而误判开关没生效
  ok('C11 ★launch 的关断分支写入可观察 auto_off 终态（不沿用陈旧状态）',
    /warmup\.setAutoOff\(p\.id, warmup\.autoOffReason\(/.test(launchSeg), 'missing');
  // ★ 开关关着 ⇒ 启动不开端口 ⇒ 手动预热会缺端口。若仍按原样 400 拒绝，用户就掉进
  //   「要端口→得开开关→开了还要重启」的死循环，「手动不受开关影响」这句就是假的。
  ok('C12 ★手动预热缺端口时自动带端口重启环境（不留死循环）',
    /if \(!cdp \|\| !cdp\.port\)[\s\S]{0,900}browserManager\.close\(p\.id\)[\s\S]{0,400}ensureCdpPort[\s\S]{0,400}remoteDebuggingPort: port/.test(manualSeg),
    'missing relaunch');
  ok('C13 不再用 400 拒绝手动预热', !/当前会话未开启 CDP 调试端口/.test(manualSeg), 'old reject path still present');
  ok('C14 响应/审计回传 relaunchedForCdp（前端如实告知浏览器被重启）',
    /res\.json\(\{ ok: true, warmup: st, relaunchedForCdp \}\)/.test(manualSeg)
    && /auditReq\(req, 'warmup\.start'[\s\S]{0,200}relaunchedForCdp/.test(manualSeg), 'missing');

  ok('C11 设置读取路由存在', /browserRouter\.get\('\/warmup\/settings'/.test(idxSrc), 'missing');
  ok('C12 设置写入路由存在', /browserRouter\.put\('\/warmup\/settings'/.test(idxSrc), 'missing');
  ok('C13 设置写入校验布尔（非布尔回 400，不得静默把 "false" 存成关）',
    /typeof body\.auto !== 'boolean'[\s\S]{0,200}res\.status\(400\)/.test(idxSrc), 'missing');
  ok('C14 设置写入留审计', /auditReq\(req, 'warmup\.settings'/.test(idxSrc), 'missing');
  ok('C15 PUT profile 落单环境开关（undefined 保持原值、只有 false 才关）',
    /autoWarmup: req\.body\.autoWarmup === undefined \? p\.autoWarmup : req\.body\.autoWarmup !== false/.test(idxSrc), 'missing');

  const cliRoot = path.join(__dirname, '..', '..', 'client', 'src');
  const setSrc = fs.readFileSync(path.join(cliRoot, 'components', 'SettingsPanel.jsx'), 'utf8');
  ok('C16 设置面板有真开关（role=switch + aria-checked）',
    /role="switch"/.test(setSrc) && /aria-checked=\{!!\(warmupAuto && warmupAuto\.auto\)\}/.test(setSrc), 'missing');
  ok('C17 env 逃生阀时开关禁用（UI 不可覆盖）',
    /disabled=\{[^}]*warmupAuto\.envOverride[^}]*\}/.test(setSrc), 'missing');
  ok('C18 设置面板展示三种状态（默认未开启/开启/关闭）',
    /source === 'default'/.test(setSrc) && /当前：未开启/.test(setSrc) && /当前：开启/.test(setSrc), 'missing');
  ok('C18b 面板明写「默认关闭」（默认态必须能自解释，否则用户以为是自己关的）',
    /默认关闭/.test(setSrc), 'missing');
  ok('C19 设置面板读写走 api', /getWarmupSettings\(\)/.test(setSrc) && /updateWarmupSettings\(/.test(setSrc), 'missing');

  const edSrc = fs.readFileSync(path.join(cliRoot, 'components', 'ProfileEditor.jsx'), 'utf8');
  ok('C20 编辑器缺省=开（emptyProfile）', /autoWarmup: true,/.test(edSrc), 'missing');
  ok('C21 编辑器读取归一化（没存过=开）', /autoWarmup: profile\.autoWarmup !== false/.test(edSrc), 'missing');
  ok('C22 编辑器保存归一化（只有 false 才关）', /autoWarmup: form\.autoWarmup !== false/.test(edSrc), 'missing');
  ok('C23 编辑器有单环境 Toggle', /label="启动后自动养 Cookie/.test(edSrc), 'missing');

  const appSrc = fs.readFileSync(path.join(cliRoot, 'App.jsx'), 'utf8');
  ok('C24 环境卡片标出「启动后不自动养 Cookie」', /启动后不自动养 Cookie/.test(appSrc), 'missing');
  ok('C25 环境卡片提供手动「养 Cookie」', /onWarmup\(p\.id\)/.test(appSrc), 'missing');
  ok('C26 手动触发带 force（不吃「已成熟」跳过）', /runWarmup\(id, \{ force: true \}\)/.test(appSrc), 'missing');
  ok('C27 手动触发时若环境被重启开端口，前端如实告知（不静默闪一下）',
    /relaunchedForCdp/.test(appSrc), 'missing');

  const apiSrc = fs.readFileSync(path.join(cliRoot, 'api.js'), 'utf8');
  ok('C27 api 层三个新入口齐全',
    /getWarmupSettings:/.test(apiSrc) && /updateWarmupSettings:/.test(apiSrc) && /runWarmup:/.test(apiSrc), 'missing');

  // ---------------- D 输出层 ----------------
  console.log('\n--- D 结果页与 Toast 口径 ---');
  const warmupSrc = fs.readFileSync(path.join(__dirname, '..', 'warmup.js'), 'utf8');
  const stOff = { status: 'skipped', skipKind: 'auto_off', reason: '自动养 Cookie 已在「系统设置」中关闭', startedAt: Date.now() - 10, finishedAt: Date.now(), result: null };
  const htmlOff = warmup.resultHtml('p_c223_ui', stOff);
  ok('D1 auto_off 标题说「已关闭 · 本次未执行」', /自动养 Cookie 已关闭 · 本次未执行/.test(htmlOff), 'missing title');
  ok('D2 auto_off 不得说成「完成」', !/Cookie 预热完成/.test(htmlOff), 'contains done');
  ok('D3 auto_off 不得说成「未完成」（配置态不是失败）', !/Cookie 预热未完成/.test(htmlOff), 'contains failed');
  ok('D4 auto_off 给出下一步（系统设置 → Cookie 养成）',
    /系统设置 → Cookie 养成/.test(htmlOff), 'missing tip');
  ok('D5 auto_off 明确没访问站点', /没有访问任何站点/.test(htmlOff), 'missing');

  // C224：auto_off 有两种成因，结果页必须分别说 —— 「默认没开」不能让用户以为是自己关的
  const stOffDefault = { status: 'skipped', skipKind: 'auto_off', autoOffSource: 'default', reason: warmup.autoOffReason(null), startedAt: Date.now() - 10, finishedAt: Date.now(), result: null };
  const htmlOffDefault = warmup.resultHtml('p_c224_ui', stOffDefault);
  ok('D5b 默认未开启 ⇒ 标题说「未开启」而不是「已关闭」',
    /自动养 Cookie 未开启 · 本次未执行/.test(htmlOffDefault) && !/已关闭 · 本次未执行/.test(htmlOffDefault),
    'default wording missing');
  ok('D5c 默认未开启 ⇒ 引领句明写「该功能默认关闭」',
    /该功能默认关闭/.test(htmlOffDefault), 'missing headline');
  ok('D5d 已主动关闭（source=settings）⇒ 仍是「已关闭」口径', /已关闭 · 本次未执行/.test(htmlOff), 'regressed');
  ok('D5e autoOffSource 落进 publicState（前端可分辨）',
    /autoOffSource: s\.autoOffSource \|\| null/.test(warmupSrc), 'missing in publicState');
  ok('D5f setAutoOff 记录成因（否则结果页拿不到 default/settings/env）',
    /autoOffSource: getAuto\(\)\.source/.test(warmupSrc), 'missing in setAutoOff');

  const fakeResult = {
    okSites: 3, totalSites: 3, cookiesBefore: 100, cookiesAfter: 130, cookieDelta: 30,
    domainsBefore: 20, domainsAfter: 25, newDomains: ['a.example'], fingerprintOk: true,
    sites: [{ name: 'x.example', ok: true, cookies: [100, 110], seconds: 20, notes: [] }],
    country: 'DE', exit: null,
  };
  const stDone = { status: 'done', skipKind: null, reason: null, startedAt: Date.now() - 5000, finishedAt: Date.now(), result: fakeResult };
  const htmlDone = warmup.resultHtml('p_c223_ui', stDone);
  ok('D6 双向：正常完成仍说「完成」', /Cookie 预热完成/.test(htmlDone), 'missing');
  ok('D7 双向：正常完成不说「已关闭」', !/已关闭/.test(htmlDone), 'leaked autoOff copy');
  ok('D8 双向：正常完成不显示「手动触发」来源行', !/手动触发/.test(htmlDone), 'leaked manualNote');

  const stManualDone = Object.assign({}, stDone, { autoOffManualOverride: true });
  const htmlManual = warmup.resultHtml('p_c223_ui', stManualDone);
  ok('D9 开关关着但手动跑完 ⇒ 标注「手动触发（自动开关当前为关闭）」',
    /手动触发（自动开关当前为关闭）/.test(htmlManual), 'missing manualNote');
  const stManualSkipped = { status: 'skipped', skipKind: 'auto_off', autoOffManualOverride: true, reason: 'r', startedAt: Date.now(), finishedAt: Date.now(), result: null };
  const htmlManualSkipped = warmup.resultHtml('p_c223_ui', stManualSkipped);
  ok('D10 双向：auto_off 跳过时不误标「手动触发」', !/手动触发/.test(htmlManualSkipped), 'wrong note');

  const toast = await import(pathToFileURL(path.join(cliRoot, 'lib', 'warmupToast.mjs')).href);
  eq('D11 auto_off 不弹 Toast（配置状态不是事件）', toast.buildWarmupToast(stOff), null);
  const matureToast = toast.buildWarmupToast({ status: 'skipped', skipKind: 'mature', reason: '已成熟' });
  ok('D12 双向：mature 仍弹绿色正向回执', !!matureToast && matureToast.ok === true, JSON.stringify(matureToast));
  const depToast = toast.buildWarmupToast({ status: 'skipped', reason: 'Python 不可用' });
  ok('D13 双向：缺依赖仍是红色且说明原因',
    !!depToast && depToast.ok === false && /Python/.test(String(depToast.detail || '')), JSON.stringify(depToast));
  const doneToast = toast.buildWarmupToast(stDone);
  ok('D14 双向：完成态语义零变化（C221 不回退）', !!doneToast && doneToast.ok === true && /3\/3/.test(doneToast.msg), JSON.stringify(doneToast));

  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 2 }); } catch (e) {}

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + fail + (skippedNotes.length ? ' SKIP=' + skippedNotes.length : '') + ' ===');
  if (skippedNotes.length) console.log('跳过项（环境依赖，非绿非红）:\n  ' + skippedNotes.join('\n  '));
  if (fail) console.log('失败项:\n  ' + fails.join('\n  '));
  // 必须显式退出：本套件 require 过 warmup（含 25 分钟超时定时器已 unref，但仍有句柄残留风险），
  // 「已出结果但进程不退出」会被回归跑批记成超时。
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.log('FATAL ' + (e && e.stack || e));
  process.exit(1);
});
