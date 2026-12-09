'use strict';
// C254 守护：环境卡片上的预热回执必须**与真实状态一致** —— 「养 Cookie 进行中」只能属于
// 真正在跑的那一轮。
//
// 背景（2026-12-10 用户实测截图）：
//   环境 444 卡片显示「已停止」，下面却仍挂着呼吸动画的「养 Cookie 进行中」。
//   那一刻后端真相是 status='skipped'（环境已成熟，Cookie 282 / 域名 66，跳过预热）+ running=false。
//
// 真因（纯前端渲染条件写错，后端没错）：
//   ProfileCard 的条件是 `{warmupState && warmupState.status && (…「养 Cookie 进行中」…)}`
//   —— 只看「有没有记录」，**完全没看状态值**。而 C244 的「重开控制台接回预热」恰恰
//   会把**终态**（done / skipped / cancelled）写回 warmupStates，好让用户刷新后仍能看到本轮结果。
//   两者凑在一起 ⇒ 终态被演成「进行中」，且呼吸点永不熄灭，用户以为预热卡死。
//
// 另一条同类症状（本次一并咬住）：点了「停止」之后，后端对 Python 子进程的收割是异步的
//   （最多 3s 才 SIGKILL），所以 stop 返回那一刻 status 可能还是 running；此时 p.running 已 false。
//   卡片不许再说「进行中」，必须显示「已中断（环境已停止）」，并且 stop() 要当场读一次真实状态。
//
// 守护口径（改坏任意一条都必须变红）：
//   ① 「进行中」只由 kind='running' 产出，任何终态 / 未知状态都不得出现这四个字；
//   ② 终态各有独立文案与配色，且**不脉冲**（pulse=false）——呼吸动画是「还在动」的语义；
//   ③ browserRunning=false 且非 launching ⇒ 必须降级成「已中断」，不得说进行中；
//   ④ launching=true 期间不做中断判定（那一刻 p.running 还没回填，否则刚点启动就误报中断）；
//   ⑤ tone 必须能在 WARMUP_TONES 里查到（否则 className 会拼出 undefined，样式静默失效）；
//   ⑥ 接线：卡片渲染必须由 warmupCardView 驱动、脉冲必须由 .pulse 驱动，
//      App.jsx 里不得再有第二份「养 Cookie 进行中」字面量（两套文案迟早再分叉）；
//   ⑦ stop() 必须调 settleWarmupAfterStop（读真实状态 + 终态清理 + 继续盯到终态）。
//
// 本套件零外部依赖：纯函数层真实 import client/src/lib/warmupToast.mjs；
// 接线层读源码做静态断言（JSX 无法单独执行，与 C223/C227 同口径）。

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const repoRoot = path.resolve(__dirname, '..', '..');
const cliRoot = path.join(repoRoot, 'client', 'src');
const appPath = path.join(cliRoot, 'App.jsx');
const libPath = path.join(cliRoot, 'lib', 'warmupToast.mjs');

let pass = 0;
let fail = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; return; }
  fail++; fails.push(name + (extra ? ' → ' + extra : ''));
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), 'got=' + JSON.stringify(actual) + ' want=' + JSON.stringify(expected));
}
// 静态断言只针对**可执行代码**：注释里会引用旧条件原文（说明「为什么改」），
// 按字面量全文件扫描会自伤 —— 这正是「注释不得写锚形文本」那条教训的反面用法。
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')   // 块注释（含 JSX 的 {/* … */}）
    .replace(/^[ \t]*\/\/.*$/gm, ' ');   // 整行行注释（不动字符串里的 http://）
}

(async () => {
  const lib = await import(pathToFileURL(libPath).href);
  const view = lib.warmupCardView;
  ok('A0 warmupCardView 已导出（否则卡片退回手写条件）', typeof view === 'function', typeof view);
  ok('A0b WARMUP_TONES 已导出（配色收敛在一处）', !!lib.WARMUP_TONES && typeof lib.WARMUP_TONES === 'object');

  // ── A 纯函数层：全状态分支 ───────────────────────────────────────────────
  const running = { status: 'running', doneSites: 2, totalSites: 3, tail: ['正在浏览 spiegel.de'] };
  const vRun = view(running, { browserRunning: true });
  eq('A1 running + 浏览器在跑 ⇒ kind=running', vRun && vRun.kind, 'running');
  ok('A2 running 文案含「进行中」与站点进度', /进行中/.test(vRun.label) && /2\/3 站/.test(vRun.label), vRun.label);
  eq('A3 running 必须脉冲（这是真的在动）', vRun.pulse, true);
  eq('A4 running 用 amber 档', vRun.tone, 'amber');
  ok('A5 running 的 detail 取 tail 最后一行', /spiegel/.test(String(vRun.detail || '')), vRun.detail);

  // 本次缺陷的正脸：浏览器已停止，状态还停在 running
  const vInt = view(running, { browserRunning: false, launching: false });
  ok('A6 浏览器已停止 + status=running ⇒ 降级为「已中断」', vInt && vInt.kind === 'interrupted', JSON.stringify(vInt));
  ok('A7 ★症状判据：已中断的文案里**不得**出现「进行中」', !/进行中/.test(String(vInt.label)), vInt.label);
  ok('A8 已中断必须说明环境已停止', /已停止/.test(String(vInt.label)), vInt.label);
  eq('A9 已中断不得脉冲（不是「还在动」）', vInt.pulse, false);
  eq('A10 已中断用中性 slate 档', vInt.tone, 'slate');

  // 启动瞬间不许误报中断：launching 期间 p.running 还没回填
  const vLaunch = view(running, { browserRunning: false, launching: true });
  eq('A11 launching 期间仍算进行中（不误报中断）', vLaunch && vLaunch.kind, 'running');

  // starting / queued 同属「未跑完」
  const vStart = view({ status: 'starting' }, { browserRunning: true });
  eq('A12 starting ⇒ 进行中', vStart && vStart.kind, 'running');
  const vStartStop = view({ status: 'starting' }, { browserRunning: false });
  eq('A13 starting + 浏览器已停止 ⇒ 已中断（别名也要覆盖）', vStartStop && vStartStop.kind, 'interrupted');
  const vQueue = view({ status: 'queued' }, { browserRunning: true });
  eq('A14 queued ⇒ 排队中文案', vQueue && vQueue.kind, 'queued');
  ok('A15 queued 文案说明在排队而不是在跑', /排队/.test(String(vQueue.label)) && !/进行中/.test(String(vQueue.label)), vQueue.label);
  const vQueueStop = view({ status: 'queued' }, { browserRunning: false });
  eq('A16 queued + 浏览器已停止 ⇒ 已中断（后端的排队项会被 cancel 出队）', vQueueStop && vQueueStop.kind, 'interrupted');

  // 终态：都不许出现「进行中」，都不许脉冲
  const done = { status: 'done', result: { okSites: 3, totalSites: 3, cookiesBefore: 24, cookiesAfter: 63, domainsBefore: 6, domainsAfter: 21, fingerprintOk: true } };
  const vDone = view(done, { browserRunning: false });
  eq('A17 done ⇒ kind=done（终态不因浏览器停止而降级）', vDone && vDone.kind, 'done');
  ok('A18 done 文案含完成与站点比', /已完成/.test(vDone.label) && /3\/3 站/.test(vDone.label), vDone.label);
  eq('A19 done 不脉冲', vDone.pulse, false);
  eq('A20 done 用 emerald 档', vDone.tone, 'emerald');
  ok('A21 done 的 detail 含 Cookie 变化', /24 → 63/.test(String(vDone.detail || '')), vDone.detail);

  const vMature = view({ status: 'skipped', skipKind: 'mature', reason: '环境已成熟（Cookie 282 条 / 域名 66 个，阈值 100/30）' }, { browserRunning: false });
  eq('A22 skipped+mature ⇒ kind=skipped_mature', vMature && vMature.kind, 'skipped_mature');
  ok('A23 ★用户实际遇到的那一条：成熟跳过不得说「进行中」', !/进行中/.test(String(vMature.label)), vMature.label);
  ok('A24 成熟跳过要能读到阈值原因', /282/.test(String(vMature.detail || '')), vMature.detail);
  eq('A25 成熟跳过不脉冲', vMature.pulse, false);
  eq('A26 成熟跳过是好事 ⇒ emerald', vMature.tone, 'emerald');

  const vSkip = view({ status: 'skipped', reason: 'Python 不可用' }, { browserRunning: true });
  eq('A27 skipped（非 mature）⇒ 中性档', vSkip && vSkip.tone, 'slate');
  ok('A28 skipped 非 mature 文案含跳过与原因', /跳过/.test(vSkip.label) && /Python/.test(String(vSkip.detail || '')), vSkip.label + ' / ' + vSkip.detail);

  const vFail = view({ status: 'failed', reason: '全部站点超时' }, { browserRunning: true });
  eq('A29 failed ⇒ rose 档', vFail && vFail.tone, 'rose');
  ok('A30 failed 文案含未完成与原因', /未完成/.test(vFail.label) && /超时/.test(String(vFail.detail || '')), vFail.label);
  eq('A31 failed 不脉冲', vFail.pulse, false);

  const vCancel = view({ status: 'cancelled' }, { browserRunning: false });
  eq('A32 cancelled ⇒ slate 档', vCancel && vCancel.tone, 'slate');
  ok('A33 cancelled 文案含已取消', /已取消/.test(vCancel.label), vCancel.label);
  ok('A34 cancelled 且浏览器已停 ⇒ detail 说清是浏览器停止', /已停止/.test(String(vCancel.detail || '')), vCancel.detail);
  eq('A35 cancelled 不脉冲', vCancel.pulse, false);

  // 空值 / 未知状态：卡片上什么都不该显示（宁可少说，不可乱说）
  eq('A36 无状态 ⇒ null', view(null, { browserRunning: true }), null);
  eq('A37 空对象 ⇒ null', view({}, { browserRunning: true }), null);
  eq('A38 未知状态 ⇒ null（不编造文案）', view({ status: 'weird' }, { browserRunning: true }), null);

  // 总判据：全状态遍历，只有 kind='running' 才许出现「进行中」
  const allStates = [
    running, { status: 'starting' }, { status: 'queued' },
    done, { status: 'skipped', skipKind: 'mature', reason: 'r' }, { status: 'skipped', reason: 'r' },
    { status: 'failed', reason: 'r' }, { status: 'cancelled', reason: 'r' },
  ];
  let leaked = [];
  for (const st of allStates) {
    for (const br of [true, false]) {
      const v = view(st, { browserRunning: br, launching: false });
      if (!v) continue;
      const saysRunning = /进行中/.test(v.label);
      if (saysRunning && v.kind !== 'running') leaked.push(st.status + '/br=' + br);
      if (v.kind === 'running' && !saysRunning) leaked.push('running-无文案:' + st.status + '/br=' + br);
      if (saysRunning && v.pulse !== true) leaked.push('进行中却不脉冲:' + st.status);
    }
  }
  ok('A39 ★总判据：「进行中」与 kind=running 必须一一对应（双向）', leaked.length === 0, leaked.join(', '));

  // tone 必须查得到，否则 className 会拼出 undefined 样式
  const badTone = allStates
    .map((st) => view(st, { browserRunning: true }))
    .filter((v) => v && !lib.WARMUP_TONES[v.tone])
    .map((v) => v.kind + ':' + v.tone);
  ok('A40 每个 kind 的 tone 都在 WARMUP_TONES 里', badTone.length === 0, badTone.join(', '));

  // ── B 接线层：App.jsx ───────────────────────────────────────────────────
  const appSrcRaw = fs.readFileSync(appPath, 'utf8');
  // ⚠ 必须只扫**代码**：注释里会引用旧条件原文（说明「为什么改」），按字面量扫描会自伤
  // （教训：注释不得写锚形文本；这里双向兜住——先剥注释，再断言）。
  const appSrc = stripComments(appSrcRaw);
  ok('B0 剥注释确实生效（旧条件原文仍在注释里 ⇒ 剥离后必须查不到）',
    appSrcRaw.indexOf('warmupState && warmupState.status') >= 0 && appSrc.indexOf('warmupState && warmupState.status') < 0,
    'stripComments 失效');
  ok('B1 App.jsx 必须 import warmupCardView', /import\s*\{[^}]*warmupCardView[^}]*\}\s*from\s*'\.\/lib\/warmupToast\.mjs'/.test(appSrc), 'missing import');
  ok('B2 App.jsx 必须 import WARMUP_TONES', /import\s*\{[^}]*WARMUP_TONES/.test(appSrc), 'missing tones import');
  ok('B3 ★旧渲染条件必须消失（`warmupState && warmupState.status` ⇒ 任何记录都当进行中）',
    !/warmupState\s*&&\s*warmupState\.status/.test(appSrc), '旧条件仍在');
  ok('B4 App.jsx 里不得再有第二份「养 Cookie 进行中」字面量（文案只在纯函数里）',
    appSrc.indexOf('养 Cookie 进行中') < 0, '发现字面量');
  ok('B5 卡片渲染必须由 warmupView 驱动', /\{warmupView\s*&&\s*\(/.test(appSrc), 'missing render guard');
  ok('B6 脉冲必须由 warmupView.pulse 驱动（不能无条件 animate-pulse）',
    /warmupView\.pulse\s*\?\s*'animate-pulse'\s*:\s*''/.test(appSrc), 'pulse not bound');
  ok('B7 warmupCardView 调用点必须传 browserRunning: !!p.running（否则症状判据失效）',
    /warmupCardView\(warmupState,\s*\{\s*browserRunning:\s*!!p\.running/.test(appSrc), 'browserRunning not passed');
  ok('B8 warmupCardView 调用点必须传 launching（启动瞬间不许误报中断）',
    /warmupCardView\(warmupState,[^)]*launching/.test(appSrc), 'launching not passed');

  // stop()：当场读真实状态 + 终态清理 + 继续盯到终态
  const settleAt = appSrc.indexOf('const settleWarmupAfterStop');
  ok('B9 stop 之后必须调 settleWarmupAfterStop', settleAt > 0 && /await settleWarmupAfterStop\(id\)/.test(appSrc), 'not wired');
  if (settleAt > 0) {
    const seg = appSrc.slice(settleAt, settleAt + 1200);
    ok('B10 settle 必须读真实预热状态（api.warmup）', /api\.warmup\(id\)/.test(seg), 'missing api.warmup');
    ok('B11 settle 必须按 WARMUP_FINAL_STATES 判终态（不得自造状态名）', /WARMUP_FINAL_STATES\.indexOf\(w\.status\)/.test(seg), 'missing final-state check');
    ok('B12 settle 终态时必须停轮询并清掉卡片记录（否则僵尸记录永远挂着）',
      /stopWarmupPoll\(id\)/.test(seg) && /delete n\[id\]/.test(seg), 'no cleanup');
    ok('B13 settle 遇到仍在跑时必须继续 poll（异步收割期间别丢掉终态）', /pollWarmup\(id\)/.test(seg), 'no re-poll');
  }

  // ── C 后端事实源：状态名集合与前端终态口径一致 ─────────────────────────
  const warmupSrc = fs.readFileSync(path.join(repoRoot, 'server', 'warmup.js'), 'utf8');
  ok('C1 后端 onBrowserStopped 仍会 cancel + release（stop 路由的承重前提）',
    /function onBrowserStopped[\s\S]{0,200}cancel\(profileId\)[\s\S]{0,200}release\(profileId\)/.test(warmupSrc), 'onBrowserStopped 变了');
  ok('C2 前端终态集合必须是后端 skipped 语义的超集（含 skipped）',
    lib.WARMUP_FINAL_STATES.indexOf('skipped') >= 0, JSON.stringify(lib.WARMUP_FINAL_STATES));

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + fail + ' ===');
  if (fail) console.log('失败项:\n  ' + fails.join('\n  '));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.log('FATAL ' + (e && e.stack || e));
  process.exit(1);
});
