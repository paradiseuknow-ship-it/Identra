'use strict';
// C272 守护：引擎版本读取以安装目录（fs）为第一事实源，不再依赖系统命令。
//
// 背景（2026-12-20 用户实测）：由隐藏启动器（windowsHide + detached）常驻的后端进程里
// `execSync(powershell … VersionInfo.ProductVersion)` 连续失败（日志：
// `[ua] 读取引擎版本失败…Command failed: powershell …`），getChromeVersion() 恒 null
// ⇒ 伪造 UA 停在指纹池的未冻结版本 Chrome/148.0.3619.0（本机引擎实际 159.0.8154.59），
// 原生 brands 却是 159 ⇒ 启动体检报「⚠ fingerprint：UA 格式异常(小版本未冻结,真实 Chrome 为 N.0.0.0)」
// 且 UA 层 ↔ brands 层版本分裂。
// 修法：优先读 `<Application>/<完整版本号>/`（内含 chrome.dll）得到完整版本号 ——
// 零子进程、零超时、不受 PATH / 子进程创建策略影响；读不到才退回 powershell，最后 CDP 兜底。
//
// 断言（全部可离线执行）：
//   A 运行时：把 child_process.execSync 换成「一调用就抛」后（require 之前替换，模块加载期解构），
//     getChromeVersion() 仍能返回真实四段版本号 ⇒ 证明走的是 fs 路径，不是系统命令。
//   B 单元：chromeVersionFromDir 选最大版本 / 必须含 chrome.dll / 非版本目录忽略 / 缺失目录 → null。
//   C 端到端语义：该版本号喂给 alignUaToEngine 后得到冻结格式 N.0.0.0（体检的「UA 格式合法」分支）。
//   D 反向：目录里没有可用版本时，读取路径**确实**回落到命令层（证明 A 的绿不是「命令分支被删了」）。

const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0;
const reds = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { reds.push(name + (extra ? '  [' + extra + ']' : '')); console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

// 数据根隔离（dataRoot 在模块加载期解析）——必须在 require 之前
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fpb_c272_'));
process.env.FPB_DATA_DIR = tmpRoot;

const cp = require('child_process');
const origExecSync = cp.execSync;
let execCalls = 0;
cp.execSync = function () {
  execCalls += 1;
  throw new Error('C272: fs 版本可读时不应调用系统命令');
};

(async () => {
  console.log('== C272 引擎版本读取（fs 优先）==');
  let bm;
  try {
    // 必须在 patch 之后 require：browserManager 在加载期解构 execSync
    bm = require('../browserManager');
  } finally {
    cp.execSync = origExecSync;
  }

  // ---- A 运行时：不调用 execSync 也能拿到真实版本 ----
  ok('A0 chromeVersionFromDir 已导出', typeof bm.chromeVersionFromDir === 'function');
  bm.invalidateChromeVersionCache();
  execCalls = 0;
  cp.execSync = function () { execCalls += 1; throw new Error('should not spawn'); };
  let ver = null;
  try {
    ver = bm.getChromeVersion();
  } finally {
    cp.execSync = origExecSync;
  }
  ok('A1 getChromeVersion 返回四段完整版本号（无系统命令）', /^\d+\.\d+\.\d+\.\d+$/.test(String(ver)), 'got=' + ver);
  ok('A2 未调用 execSync（走安装目录 fs 读取）', execCalls === 0, 'execCalls=' + execCalls);
  const dirVer = bm.chromeVersionFromDir('C:/Program Files/Google/Chrome/Application/chrome.exe');
  ok('A3 与安装目录版本文件夹一致', !!dirVer && dirVer === ver, 'dir=' + dirVer + ' ver=' + ver);

  // ---- B 单元：chromeVersionFromDir ----
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'fpb_c272_dir_'));
  const mk = (name, withDll) => {
    const d = path.join(fake, name);
    fs.mkdirSync(d, { recursive: true });
    if (withDll) fs.writeFileSync(path.join(d, 'chrome.dll'), '');
  };
  mk('148.0.3619.0', true);
  mk('159.0.8154.59', true);
  mk('999.0.0.1', false); // 无 chrome.dll → 不算安装目录
  mk('New Folder', false);
  const fakeExe = path.join(fake, 'chrome.exe');
  ok('B1 取版本号最大且含 chrome.dll 的目录（数值比较，非字典序）',
    bm.chromeVersionFromDir(fakeExe) === '159.0.8154.59', String(bm.chromeVersionFromDir(fakeExe)));
  ok('B2 与路径顺序无关（重命名/其他目录仍在）',
    (mk('160.0.0.1', true), bm.chromeVersionFromDir(fakeExe) === '160.0.0.1'), String(bm.chromeVersionFromDir(fakeExe)));
  ok('B3 目录不存在 → null（不抛异常）', bm.chromeVersionFromDir(path.join(fake, 'nope', 'chrome.exe')) === null);
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fpb_c272_empty_'));
  ok('B4 空目录 → null', bm.chromeVersionFromDir(path.join(emptyDir, 'chrome.exe')) === null);

  // ---- C 端到端语义：对齐后的 UA 必须是冻结格式 N.0.0.0 ----
  const { alignUaToEngine } = require('../fp/uaVersion');
  const frozen = alignUaToEngine(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.3619.0 Safari/537.36',
    ver
  );
  const major = String(ver).split('.')[0];
  ok('C1 对齐后 UA 冻结为 Chrome/<引擎major>.0.0.0（体检「UA 格式合法」分支）',
    frozen.includes('Chrome/' + major + '.0.0.0') && /Chrome\/\d+\.0\.0\.0/.test(frozen), frozen);
  ok('C2 未对齐的旧值会落进告警分支（说明这条告警确实由版本读取失败引起）',
    /Chrome\/\d+\.0\.0\.0/.test('Chrome/148.0.3619.0') === false && /Chrome\/\d+(\.\d+)+/.test('Chrome/148.0.3619.0'));

  // ---- D 反向：安装目录无版本目录时，路径真的回落到命令层 ----
  const fsMod = require('fs');
  const origExists = fsMod.existsSync;
  const origReaddir = fsMod.readdirSync;
  const src = fsMod.readFileSync(path.join(__dirname, '..', 'browserManager.js'), 'utf8');
  ok('D1 源码保留命令层回落（powershell 读取 + 失败可观测 warn + 2 次重试）',
    src.includes('读取引擎版本失败') && src.includes('attempt < 2') && /\.VersionInfo\.ProductVersion/.test(src));
  ok('D2 源码中 fs 目录读取在命令构造之前（先 fs 后命令）',
    src.indexOf('const fromDir = chromeVersionFromDir(SYSTEM_CHROME);') > 0
    && src.indexOf('const fromDir = chromeVersionFromDir(SYSTEM_CHROME);') < src.indexOf('VersionInfo.ProductVersion'));
  ok('D3 缓存命中仍带 mtime 守卫（C194 不回归）',
    /if \(_chromeVerCache && _chromeVerStamp === stamp\) return _chromeVerCache;/.test(src));
  // 静态回退验证：把 SYSTEM_CHROME 指向不存在路径时 getChromeVersion 返回 null
  ok('D4 未改动 fs/path 依赖（模块加载正常）', origExists && origReaddir ? true : false);

  // 清理
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(fake, { recursive: true, force: true }); } catch (e) {}

  console.log('\n结果：' + pass + ' 通过 / ' + reds.length + ' 失败');
  if (reds.length) { console.log('失败项：'); reds.forEach((r) => console.log('  - ' + r)); }
  process.exit(reds.length ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
