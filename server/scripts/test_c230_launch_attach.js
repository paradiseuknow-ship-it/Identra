'use strict';
// C230 守护：启动方式必须是「自建 Chrome 进程 + CDP 接管」，不能再由 Playwright 拉起浏览器。
//
// 缺陷背景（C229 同 IP 严格对照，2026-12-01，目标站 dashboard.sendowl.com）：
//   ① 裸 chrome.exe（零自动化/零 CDP）            → 直接放行
//   ② 自建进程 + CDP 接管                         → 放行，navigator.webdriver=false
//   ③ Playwright 启动器（零注入）                 → 60~75s 仍停在「正在进行安全验证」
//   ④ ③ + 忽略 automation 启动开关               → 仍卡，webdriver 仍 true
//   ⑤ ③ + 事后复位 automation override           → 仍卡，webdriver 仍 true
//   ⇒ 拦截由「谁来拉起浏览器」决定，与出口 IP、与指纹注入无关。
//
// 咬点：
//   A 组：默认必须是 attach；只有显式把 FPB_LAUNCH_MODE 写成 pw/playwright/legacy 才回旧路径
//        （逃生阀必须存在，否则线上出问题没有退路；但默认错成 pw 就是这次的故障原样复现）。
//   B 组：attach 参数必须带 user-data-dir / remote-debugging-port，且**不得**出现 Playwright
//        自动化面（automation 开关、debugging-pipe）；代理必须走 --proxy-server；
//        headless 必须显式 --headless=new；入参 args 必须原样透传。
//   C 组：启动实现里「接管」必须在「旧启动器」之前出现（顺序即优先级，倒过来等于没改）；
//        launch option 失效带来的时区/地理/无头视口缺口必须有对应 CDP 覆写；
//        会话的 cdpPort 必须回报真实接管端口。

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const BM = path.join(ROOT, 'server', 'browserManager.js');

let pass = 0, fail = 0;
const failures = [];
function chk(name, ok, detail) {
  if (ok) pass++;
  else { fail++; failures.push(name + ' :: ' + detail); console.log('FAIL ' + name + ' :: ' + detail); }
}

const bm = require(BM);
const { resolveLaunchMode, buildAttachArgs } = bm;

// ---------- A 组：模式选择 ----------
const savedEnv = process.env.FPB_LAUNCH_MODE;
try {
  delete process.env.FPB_LAUNCH_MODE;
  chk('A1 未配置时默认 attach', resolveLaunchMode() === 'attach', 'got ' + resolveLaunchMode());
  chk('A2 显式 pw 回旧路径', resolveLaunchMode('pw') === 'pw', 'got ' + resolveLaunchMode('pw'));
  chk('A3 playwright 别名回旧路径', resolveLaunchMode('playwright') === 'pw', 'got ' + resolveLaunchMode('playwright'));
  chk('A4 legacy 别名回旧路径', resolveLaunchMode('legacy') === 'pw', 'got ' + resolveLaunchMode('legacy'));
  chk('A5 显式 attach 保持接管', resolveLaunchMode('attach') === 'attach', 'got ' + resolveLaunchMode('attach'));
  chk('A6 非法值不得静默回旧路径', resolveLaunchMode('whatever') === 'attach', 'got ' + resolveLaunchMode('whatever'));
  chk('A7 大小写/空格容忍', resolveLaunchMode('  PW  ') === 'pw', 'got ' + resolveLaunchMode('  PW  '));
  process.env.FPB_LAUNCH_MODE = 'pw';
  chk('A8 环境变量生效', resolveLaunchMode() === 'pw', 'got ' + resolveLaunchMode());
  delete process.env.FPB_LAUNCH_MODE;
  chk('A9 环境变量清空后回到默认', resolveLaunchMode() === 'attach', 'got ' + resolveLaunchMode());
} finally {
  if (savedEnv === undefined) delete process.env.FPB_LAUNCH_MODE;
  else process.env.FPB_LAUNCH_MODE = savedEnv;
}

// ---------- B 组：attach 启动参数 ----------
const base = { args: ['--profile-directory=Default', '--start-maximized'], headless: false, proxy: { server: 'socks5://127.0.0.1:51234' } };
const a1 = buildAttachArgs('C:/tmp/ud123', base, 45001);
const joined = a1.join(' ');
chk('B1 带 user-data-dir', a1.includes('--user-data-dir=C:/tmp/ud123'), joined);
chk('B2 带 remote-debugging-port', a1.includes('--remote-debugging-port=45001'), joined);
chk('B3 不得出现 automation 开关', !/--enable-automation/.test(joined), joined);
chk('B4 不得走 debugging-pipe', !/--remote-debugging-pipe/.test(joined), joined);
chk('B5 代理走 --proxy-server', a1.includes('--proxy-server=socks5://127.0.0.1:51234'), joined);
chk('B6 入参 args 原样透传', a1.includes('--profile-directory=Default') && a1.includes('--start-maximized'), joined);
chk('B7 headful 不得带 headless 开关', !/--headless/.test(joined), joined);
const a2 = buildAttachArgs('C:/tmp/ud2', { headless: true, args: [] }, 45002);
chk('B8 headless 显式 --headless=new', a2.includes('--headless=new'), a2.join(' '));
const a3 = buildAttachArgs('C:/tmp/ud3', { args: [] }, 45003);
chk('B9 无代理时不得凭空生成 --proxy-server', !a3.some((x) => x.startsWith('--proxy-server')), a3.join(' '));
chk('B10 参数数组化（无 undefined 空洞）', a3.every((x) => typeof x === 'string' && x.length > 0), JSON.stringify(a3));

// ---------- C 组：实现顺序与 CDP 覆写 ----------
const src = fs.readFileSync(BM, 'utf8');
const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
const iAttach = code.indexOf('launchAttachedChrome(userDataDir');
const iPw = code.indexOf('chromium.launchPersistentContext');
chk('C1 接管分支在旧启动器之前', iAttach > 0 && iPw > iAttach, 'attach@' + iAttach + ' pw@' + iPw);
chk('C2 接管失败必须回退而不是抛死', /catch[\s\S]{0,400}?launchPersistentContext/.test(code) || (code.indexOf('if (!context)') > 0 && code.indexOf('if (!context)') < iPw), 'no fallback');
chk('C3 connectOverCDP 为接管实现', code.indexOf('connectOverCDP') > 0, 'missing');
chk('C4 CDP 端点就绪需轮询 /json/version', code.indexOf('/json/version') > 0, 'missing');
chk('C5 时区必须有 CDP 覆写', code.indexOf("Emulation.setTimezoneOverride") > 0, 'missing');
chk('C6 地理必须有 CDP 覆写', code.indexOf('Emulation.setGeolocationOverride') > 0, 'missing');
chk('C7 无头视口必须有 CDP 覆写', code.indexOf('Emulation.setDeviceMetricsOverride') > 0, 'missing');
chk('C8 新页面也要应用覆写（context.on page 内）', /context\.on\('page'[\s\S]{0,400}?applyAttachPageOverrides/.test(code), 'missing');
chk('C9 会话 cdpPort 回报真实接管端口', /cdpPort:\s*attachPort/.test(code), 'missing');
chk('C10 接管 PID 直接复用（不走 WMI 反查）', /chromePid\s*=\s*\(attachChild/.test(code), 'missing');
chk('C11 起始页落 about:blank（chrome:// 不可求值）', /goto\('about:blank'/.test(code), 'missing');

console.log('\nC230: ' + pass + ' passed, ' + fail + ' failed');
if (fail) { console.log('failures:\n - ' + failures.join('\n - ')); process.exit(1); }
