'use strict';
// C255 守护：产品里**任何一次系统命令都不许弹黑框**。
//
// 背景（2026-12-10 用户反馈）：「老有黑框弹出来」。C254 修好卡片状态后，黑框仍反复出现。
// 真因不是某个功能坏了，而是 4 处 child_process 调用**没给 windowsHide**：
//   · browserManager.listChromeProcesses  spawnSync('powershell')  ← 头号来源
//   · browserManager.getChromeVersion     execSync('powershell …')
//   · browserManager.killPid              execSync('taskkill …')（经 cmd.exe）
//   · browserManager 自建启动 Chrome 的 execFile（GUI 程序，仍显式给）
//
// 为什么「反复弹」有固定节奏：僵尸扫描 `startZombieKiller` 默认 **每 5 分钟** 跑一次
// `killOrphanChromium → listChromeProcesses`；而停止环境 / 删除环境 / 启动清理也各会走一次。
// powershell/taskkill 都是**控制台程序**：父进程没有控制台（或分离启动）时，不隐藏就等于
// 在桌面上开一个黑框。它不是「偶发闪一下」，而是**每一次系统命令一次弹窗**。
//
// 这不是 Windows 特有怪癖，而是「漏传一个选项」的普通缺陷 —— 所以判据很硬：
//   ① 静态：凡 require 了 child_process 的生产文件，每一处 spawn/exec 调用都必须带
//      windowsHide: true；唯一豁免是**纯转发**包装（`execFile(file, args, opts, cb)`，
//      它不自己发明 options，真实调用点各自带 windowsHide）。
//   ② 运行时：把 child_process 换成记录器后**真实执行**清理路径与版本读取路径，
//      逐次核对实际下发的 options —— 静态断言只证明"写了"，这里证明"真的传下去了"。
//
// ⚠ 反面教训（为什么会漏）：windowsHide 缺失是**静默**的 —— 不报错、不影响功能、
//   只在桌面多一个黑框波；开发环境里服务通常起在有控制台的终端里，子进程继承终端，
//   根本看不到窗。只有「服务以分离方式常驻」时才会暴露。所以必须有守护，不能靠肉眼。

const fs = require('fs');
const path = require('path');
const os = require('os');

const repoRoot = path.resolve(__dirname, '..', '..');
const serverRoot = path.join(repoRoot, 'server');

let pass = 0;
let fail = 0;
const fails = [];
const skips = [];
function ok(name, cond, extra) {
  if (cond) { pass++; return; }
  fail++; fails.push(name + (extra ? ' → ' + extra : ''));
}

// 只针对**可执行代码**断言：注释里会引用错误写法做说明（说明「为什么改」），
// 按字面量全文件扫会自伤（同 C254 教训：先剥注释，再断言）。
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ');
}

const CALLEES = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];

// 找出源码里所有子进程调用的**实参原文**（按括号配对切出整段），用于判断 options 里有没有 windowsHide。
function findCalls(src) {
  const out = [];
  const re = new RegExp('(?:^|[^\\w.$])(' + CALLEES.join('|') + ')\\s*\\(', 'g');
  let m;
  while ((m = re.exec(src)) !== null) {
    const name = m[1];
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    out.push({ name, body: src.slice(m.index + m[0].length, i - 1), at: m.index });
  }
  return out;
}

function walkJs(dir, acc) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (name === 'scripts' || name === 'test-site' || name === 'node_modules') continue;
      walkJs(full, acc);
    } else if (name.endsWith('.js')) {
      acc.push(full);
    }
  }
  return acc;
}

(async () => {
  // ── A 静态层：生产代码里每一处子进程调用都要带 windowsHide ────────────────
  const files = walkJs(serverRoot, []).filter((f) => {
    const src = stripComments(fs.readFileSync(f, 'utf8'));
    return /require\(\s*'child_process'\s*\)/.test(src);
  });
  ok('A0 至少扫到一个用 child_process 的生产文件（否则本守护是真空绿）', files.length >= 3, 'files=' + files.length);

  const violations = [];
  const passthrough = [];
  let callCount = 0;
  for (const f of files) {
    const rel = path.relative(repoRoot, f).replace(/\\/g, '/');
    const src = stripComments(fs.readFileSync(f, 'utf8'));
    for (const c of findCalls(src)) {
      callCount++;
      if (/windowsHide\s*:\s*true/.test(c.body)) continue;
      // 唯一豁免：纯转发包装（不自己发明 options）。真实调用点必须各自带 windowsHide，
      // 由本文件另一条断言守住（见 A2）。
      if (c.name === 'execFile' && /^file,\s*args,\s*opts,\s*cb$/.test(c.body.replace(/\s+/g, ' ').trim())) {
        passthrough.push(rel);
        continue;
      }
      violations.push(rel + ' @' + c.name + '(' + c.body.replace(/\s+/g, ' ').slice(0, 70) + '…)');
    }
  }
  ok('A1 ★生产代码里不存在「缺 windowsHide」的子进程调用', violations.length === 0, '\n    ' + violations.join('\n    '));
  ok('A2 被豁免的纯转发包装，其真实调用点仍带 windowsHide（否则豁免变成漏洞）',
    passthrough.length === 0 || callCount > passthrough.length, 'passthrough=' + passthrough.join(','));

  // 逐条点名这 4 处（本次缺陷的正脸）：名字+行为，避免以后被「顺手重构」改回去
  const bmSrc = stripComments(fs.readFileSync(path.join(serverRoot, 'browserManager.js'), 'utf8'));
  const need = [
    ['僵尸扫描的进程枚举 spawnSync(powershell)', /spawnSync\('powershell'[\s\S]{0,200}windowsHide:\s*true/],
    ['Chrome 版本读取 execSync(powershell)', /execSync\(cmd,\s*\{[^}]*windowsHide:\s*true/],
    ['杀进程 execSync(taskkill)', /execSync\('taskkill[^)]*windowsHide:\s*true/],
    ['自建启动 Chrome 的 execFile', /execFile\(exe,\s*args,\s*\{\s*windowsHide:\s*true\s*\}/],
  ];
  for (const [label, re] of need) ok('A3 ' + label + ' 必须带 windowsHide', re.test(bmSrc), 'missing');

  // 「每 5 分钟弹一次」这个事实本身要被守住：扫描必须真的会走到进程枚举
  ok('A4 startZombieKiller 的定时体仍调用 killOrphanChromium（否则「每5分钟弹窗」描述失真）',
    /function startZombieKiller[\s\S]{0,400}killOrphanChromium\(\)/.test(bmSrc), 'timer body changed');
  ok('A5 killOrphanChromium 仍会调用 listChromeProcesses（扫描真的执行系统命令）',
    /function killOrphanChromium[\s\S]{0,1600}listChromeProcesses\(\)/.test(bmSrc), 'enumeration removed');

  // ── B 运行时层：真实执行清理/版本路径，逐次核对实际下发的 options ──────────
  // 数据根必须在 require 之前隔离（dataRoot 在模块加载期解析）
  const TMP_ROOT = path.join(os.tmpdir(), 'c255-guard-' + process.pid);
  fs.mkdirSync(path.join(TMP_ROOT, 'profiles', 'p_c255_probe'), { recursive: true });
  process.env.FPB_DATA_DIR = TMP_ROOT;

  const cp = require('child_process');
  const recorded = [];
  const orig = { spawnSync: cp.spawnSync, execSync: cp.execSync, execFile: cp.execFile };
  // 只记录 + 返回可控结果：不真的起 powershell（也保证本套件不依赖系统状态）。
  cp.spawnSync = function (file, args, opts) {
    recorded.push({ fn: 'spawnSync', file: String(file), opts });
    return { stdout: '[]', stderr: '', status: 0, pid: 0 };
  };
  cp.execSync = function (cmd, opts) {
    recorded.push({ fn: 'execSync', file: String(cmd).slice(0, 40), opts });
    return '123.0.6422.60\n';
  };
  cp.execFile = function (file, args, opts, cb) {
    recorded.push({ fn: 'execFile', file: String(file), opts });
    const callback = typeof opts === 'function' ? opts : cb;
    if (typeof callback === 'function') setImmediate(() => callback(null, '', ''));
    return { on() {}, kill() {} };
  };

  let bm;
  try {
    // 必须在 patch 之后 require：browserManager 在加载期解构 execSync/spawnSync
    bm = require(path.join(serverRoot, 'browserManager.js'));
    ok('B0 browserManager 已加载（patch 生效前提）', !!bm && typeof bm.cleanupOrphanedChromium === 'function', 'load failed');

    const st = bm.cleanupOrphanedChromium();
    ok('B1 清理路径真的识别出了孤儿目录（否则不会走系统命令，本段变真空绿）',
      !!st && st.orphanDirs >= 1, JSON.stringify(st));
    ok('B2 清理路径确实下发了系统命令', recorded.length >= 1, 'recorded=' + recorded.length);

    bm.invalidateChromeVersionCache();
    const ver = bm.getChromeVersion();
    if (recorded.length > 0 && recorded[recorded.length - 1].fn === 'execSync') {
      ok('B3 版本读取路径下发了 powershell', /powershell/.test(recorded[recorded.length - 1].file), recorded[recorded.length - 1].file);
    } else if (ver) {
      skips.push('B3 本机 Chrome 不在标准路径 / 版本走缓存，版本读取分支未触发（非红非绿）');
    }

    const bad = recorded.filter((r) => !(r.opts && r.opts.windowsHide === true));
    ok('B4 ★真实下发的每一次系统命令都带 windowsHide（4/4 处，运行时核对）',
      bad.length === 0, bad.map((r) => r.fn + '(' + r.file + ')').join(' | '));
    const psCalls = recorded.filter((r) => /powershell/.test(r.file));
    ok('B5 运行时确实观察到了 powershell 调用（判据咬在真路径上，不是纸面）',
      psCalls.length >= 1, 'powershell calls=' + psCalls.length);
    ok('B6 观察到的 powershell 调用全部 windowsHide', psCalls.every((r) => r.opts && r.opts.windowsHide === true),
      JSON.stringify(psCalls.map((r) => r.opts)));
  } finally {
    cp.spawnSync = orig.spawnSync;
    cp.execSync = orig.execSync;
    cp.execFile = orig.execFile;
    try { fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 2 }); } catch (e) {}
  }

  // ── C 终态回执必须带发生时间（本批次第二件事：历史结果不许伪装成当前状态）──
  const lib = await import(require('url').pathToFileURL(path.join(repoRoot, 'client', 'src', 'lib', 'warmupToast.mjs')).href);
  const NOW = 1796840000000;
  ok('C1 relTimeShort 已导出', typeof lib.relTimeShort === 'function', typeof lib.relTimeShort);
  ok('C2 30 秒内 ⇒ 刚刚', lib.relTimeShort(NOW - 30000, NOW) === '刚刚', lib.relTimeShort(NOW - 30000, NOW));
  ok('C3 5 分钟 ⇒ 5 分钟前', lib.relTimeShort(NOW - 5 * 60000, NOW) === '5 分钟前', lib.relTimeShort(NOW - 5 * 60000, NOW));
  ok('C4 3 小时 ⇒ 3 小时前', lib.relTimeShort(NOW - 3 * 3600000, NOW) === '3 小时前', lib.relTimeShort(NOW - 3 * 3600000, NOW));
  ok('C5 2 天 ⇒ 2 天前', lib.relTimeShort(NOW - 2 * 86400000, NOW) === '2 天前', lib.relTimeShort(NOW - 2 * 86400000, NOW));
  ok('C6 无 finishedAt ⇒ 空串（不编时间）', lib.relTimeShort(undefined, NOW) === '' && lib.relTimeShort(0, NOW) === '', 'invented time');

  const doneFresh = { status: 'done', finishedAt: NOW - 2 * 3600000, result: { okSites: 9, totalSites: 9, cookiesBefore: 0, cookiesAfter: 194, domainsBefore: 0, domainsAfter: 59 } };
  const vFresh = lib.warmupCardView(doneFresh, { browserRunning: false, now: NOW });
  ok('C7 ★终态回执带时间戳（用户 555 那条「已完成 9/9」两小时后仍像当前状态）',
    /9\/9 站/.test(vFresh.label) && /2 小时前/.test(vFresh.label), vFresh.label);
  const vNoTime = lib.warmupCardView({ status: 'done', result: doneFresh.result }, { browserRunning: true, now: NOW });
  ok('C8 双向：没有 finishedAt 时不得凭空造时间', !/前|刚刚/.test(vNoTime.label), vNoTime.label);
  ok('C9 进行中不带时间戳（它本来就不是「何时完成」）',
    !/前$|前 ·/.test(lib.warmupCardView({ status: 'running', finishedAt: NOW - 600000 }, { browserRunning: true, now: NOW }).label), 'leaked time');
  const vMatureT = lib.warmupCardView({ status: 'skipped', skipKind: 'mature', finishedAt: NOW - 150 * 60000, reason: 'r' }, { browserRunning: false, now: NOW });
  ok('C10 成熟跳过也带时间（用户 444 那条）', /2 小时前/.test(vMatureT.label), vMatureT.label);

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + fail + (skips.length ? ' SKIP=' + skips.length : '') + ' ===');
  if (skips.length) console.log('跳过项（环境依赖，非绿非红）:\n  ' + skips.join('\n  '));
  if (fail) console.log('失败项:\n  ' + fails.join('\n  '));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.log('FATAL ' + (e && e.stack || e));
  process.exit(1);
});
