'use strict';
// C227 守护：「启动」是长动作，点下去必须**立刻有可见反馈**，失败原因必须留在卡片上。
//
// 缺陷背景（2026-11-27 用户实测）：「刚设置好 222 环境，点击启动没反应」。
// 真机复现：POST /api/browser/:id/launch **41.1 秒**才返回 200（先经代理解析出口 IP，
// 再拉起内核）；代理抖动时 6.8s 返回 500 也是同样表现。而前端 launch() 全程没有任何
// loading 态 —— 按钮不禁用、不转圈、卡片不变、没有「正在启动」，41 秒里界面完全静止。
// 用户的结论只能是「点了没反应 / 功能坏了」，而且他不知道该等还是该重试，
// 甚至分不清「后端连接被拒」（请求立刻失败、页面同样静止）和「启动中」。
//
// 本守护咬住的回归点：
//   ① 点击后**同步**进入 launching 态（不能等 await 之后），否则头 41 秒仍是静止；
//   ② 秒数要真的在涨（ticker + 清理），否则「启动中…」和死冰柱没区别；
//   ③ 失败原因要留在卡片上 —— 只弹 Toast 等于没弹（Toast 几秒即消失）；
//   ④ launch 结束/失败必须清 launching 态，否则按钮永久禁用，用户再也点不了；
//   ⑤ 启动中重复点击要能被拦住（disabled），否则并发起两次 launch。

const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const CLIENT = path.join(ROOT, 'client');

let pass = 0, fail = 0;
const failures = [];
function chk(name, ok, detail) {
  if (ok) { pass++; }
  else { fail++; failures.push(name + ' :: ' + detail); console.log('FAIL ' + name + ' :: ' + detail); }
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const stripComments = (src) => src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

(async () => {
  // ================= A 层：SSR 渲染（卡片上真的出现进度/失败文案）=================
  let esbuild;
  try { esbuild = require(path.join(CLIENT, 'node_modules', 'esbuild')); }
  catch (e) { esbuild = require('esbuild'); }

  const entry = `
    import React from 'react';
    import { renderToString } from 'react-dom/server';
    import { ProfilesTab } from '${CLIENT.replace(/\\/g, '/')}/src/App.jsx';

    const noop = () => {};
    const fp = {
      os: 'windows', browser: 'chrome',
      screen: { width: 1920, height: 1080, pixelRatio: 1 },
      timezone: 'Europe/Berlin', language: 'de-DE',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/152.0.0.0 Safari/537.36',
    };
    const base = { id: 'pf1', name: '222', group: 'default', running: false, fingerprint: fp, vault: null };
    const NOW = Date.now();
    const common = {
      profiles: [base], proxies: [], runtime: {},
      onAdd: noop, onEdit: noop, onLaunch: noop, onStop: noop, onDuplicate: noop, onRemove: noop,
      onView: noop, onRotate: noop, onExport: noop, onImport: noop, onExportCookies: noop,
      onBatch: noop, notify: noop, onDismissLaunchErr: noop,
    };
    const out = {};
    const render = (k, extra) => {
      try { out[k] = { ok: true, html: renderToString(React.createElement(ProfilesTab, Object.assign({}, common, extra))) }; }
      catch (e) { out[k] = { ok: false, err: e.constructor.name + ': ' + e.message }; }
    };
    render('idle', {});                                                        // 未启动
    render('early', { launchingAt: { pf1: NOW }, launchTick: NOW });           // 刚点（0s）
    render('mid', { launchingAt: { pf1: NOW - 7000 }, launchTick: NOW });      // 7s
    render('slow', { launchingAt: { pf1: NOW - 24000 }, launchTick: NOW });    // 24s
    render('failed', { launchErr: { pf1: '代理出口 IP 解析失败：invalid Socks5 handshake' } });
    render('running', { profiles: [Object.assign({}, base, { running: true })], launchingAt: { pf1: NOW - 5000 }, launchTick: NOW });
    const slim = {};
    for (const k of Object.keys(out)) slim[k] = out[k].ok
      ? { ok: true, html: out[k].html }
      : out[k];
    console.log('SSR_RESULT ' + JSON.stringify(slim));
  `;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c227-ssr-'));
  const bundlePath = path.join(tmpDir, 'bundle.cjs');
  let ssr = null;
  try {
    const built = esbuild.buildSync({
      stdin: { contents: entry, resolveDir: tmpDir, loader: 'jsx', sourcefile: 'c227-ssr-entry.jsx' },
      absWorkingDir: CLIENT,
      nodePaths: [path.join(CLIENT, 'node_modules')],
      bundle: true, platform: 'node', format: 'cjs', jsx: 'transform', write: false,
    });
    fs.writeFileSync(bundlePath, built.outputFiles[0].text);
    const { execFileSync } = require('child_process');
    let stdout = '', childErr = '';
    try { stdout = execFileSync(process.execPath, [bundlePath], { encoding: 'utf8', timeout: 60000 }); }
    catch (e) { childErr = String((e.stderr || '') + (e.stdout || '')).slice(0, 500); }
    const line = stdout.split('\n').find((l) => l.startsWith('SSR_RESULT '));
    chk('A0 SSR bundle 可执行并产出结果', !!line, childErr || '未捕获 SSR_RESULT');
    if (line) ssr = JSON.parse(line.slice('SSR_RESULT '.length));
  } catch (e) {
    chk('A0 SSR bundle 构建成功', false, String(e && e.message).slice(0, 300));
  }

  if (ssr) {
    for (const k of ['idle', 'early', 'mid', 'slow', 'failed', 'running']) {
      chk('A1.' + k + ' ProfilesTab 渲染无异常', ssr[k] && ssr[k].ok, (ssr[k] && ssr[k].err) || '缺失');
    }
    const h = (k) => ((ssr[k] && ssr[k].html) || '');
    // renderToString 会在相邻文本节点间插入 <!-- --> 分隔符（{waitedSec} 前后都有），
    // 直接字符串匹配会把「已等 0s」判成不存在 —— 断言前先去掉注释分隔符。
    const hp = (k) => h(k).replace(/<!--\s*-->/g, '');

    // —— 主命题：点下去立刻可见 ——
    chk('A2 刚点下（0s）卡片即显示「启动中」', h('early').includes('启动中'), '未出现启动中文案');
    chk('A3 启动中带秒数（已等 0s）', /已等\s*0s/.test(hp('early')), '未出现「已等 0s」');
    chk('A4 7s 时秒数正确推进到 7s', /已等\s*7s/.test(hp('mid')), '秒数未推进');
    chk('A5 24s 时给「代理解析较慢，仍在进行」的解释', h('slow').includes('仍在进行'), '慢启动无解释文案');
    chk('A6 0s 阶段文案=建立代理连接/解析出口 IP', h('early').includes('解析出口 IP') || h('early').includes('建立代理连接'), '早期阶段文案缺失');
    chk('A7 7s 阶段文案=拉起浏览器内核', h('mid').includes('拉起浏览器内核'), '中期阶段文案缺失');
    chk('A8 启动中按钮被禁用（防重复点）', /disabled/.test(h('early')) && h('early').includes('启动中…'), '按钮未禁用或标签未变');
    chk('A9 启动中运行态卡片显示「重启中」', h('running').includes('重启中'), '运行中卡片未进入重启反馈');

    // —— 失败原因必须留在卡片上 ——
    chk('A10 失败态卡片显示「启动失败」', h('failed').includes('启动失败'), '失败块未渲染');
    chk('A11 失败原因原文展示（不是一句"失败"）', h('failed').includes('invalid Socks5 handshake'), '原因未透出');
    chk('A12 失败块可关闭（知道了）', h('failed').includes('知道了'), '缺少关闭入口');

    // —— 反向断言：不能恒真 ——
    chk('A13 未启动且无错误时，不出现「启动中」「启动失败」', !h('idle').includes('启动中') && !h('idle').includes('启动失败'), '空闲态出现了启动中/失败文案');
    chk('A14 空闲态按钮文案就是「启动」', idleb(h('idle')), '空闲态按钮文案异常');
  }

  function idleb(html) { return html.includes('>启动<') || /启动<\/button>/.test(html); }

  // ================= B 层：接线与生命周期（文件断言）=================
  const app = stripComments(read('client/src/App.jsx'));

  chk('B1 launch 在 await 之前同步进入 launching 态',
    /const launch = async \(id\) => \{[\s\S]{0,400}?setLaunchingAt\([\s\S]{0,400}?await api\.launch\(id\)/.test(app),
    'setLaunchingAt 不在 api.launch 之前');
  chk('B2 点击即给一句「正在启动」（不等返回）',
    /setLaunchTick\(Date\.now\(\)\);\s*notify\('正在启动/.test(app), '缺少即时提示');
  chk('B3 失败写 launchErr（Toast 之外留一份在卡片上）',
    /setLaunchErr\(\(m\) => \(\{ \.\.\.m, \[id\]: msg \}\)\)/.test(app), '失败原因未落到卡片状态');
  chk('B4 finally 清理 launching 态（否则按钮永久禁用）',
    /finally \{\s*setLaunchingAt\(\(m\) => \(\{ \.\.\.m, \[id\]: null \}\)\);/.test(app), 'finally 未清 launching');
  chk('B5 秒数来自每秒 ticker', /setInterval\(\(\) => setLaunchTick\(Date\.now\(\)\), 1000\)/.test(app), '缺少 1s ticker');
  chk('B6 ticker 有清理函数（卸载/结束不泄漏）',
    /return \(\) => clearInterval\(t\);/.test(app), 'ticker 未清理');
  chk('B7 无启动任务时不启动 ticker（空转防护）',
    /if \(!anyLaunching\) return undefined;/.test(app), '缺少 anyLaunching 守卫');
  chk('B8 ProfileCard 形参收口 launchingAt/launchErr/launchTick',
    /function ProfileCard\(\{[\s\S]{0,400}?launchingAt, launchErr, launchTick/.test(app), 'ProfileCard 形参未收口');
  chk('B9 ProfilesTab 形参收口三件套 + onDismissLaunchErr',
    /function ProfilesTab\(\{[\s\S]{0,600}?launchingAt, launchErr, launchTick, onDismissLaunchErr/.test(app), 'ProfilesTab 形参未收口');
  chk('B10 App → ProfilesTab 透传（含关闭失败提示的回调）',
    /launchingAt=\{launchingAt\} launchErr=\{launchErr\} launchTick=\{launchTick\}\s*\n?\s*onDismissLaunchErr=/.test(app), '透传缺失');
  chk('B11 卡片用 waitedSec 渲染秒数（非静态文案）',
    /const waitedSec = launching \?/.test(app) && /已等 \{waitedSec\}s/.test(app), '秒数未接线');
  chk('B12 启动按钮 disabled={launching}（启动与重启两处）',
    (app.match(/disabled=\{launching\}/g) || []).length >= 3, 'disabled 绑定数量不足');
  chk('B13 失败块只在非启动中显示（不与进度打架）',
    /\{!launching && launchErr && \(/.test(app), '失败块条件缺失');
  chk('B14 卡片只对长动作负责：没有把 launch 结果写成 Toast 就完事',
    /notify\('正在启动/.test(app) && /启动失败/.test(app), '只剩 Toast 无卡片态');

  console.log((fail === 0 ? 'ALL PASS' : 'FAILED') + '  pass=' + pass + ' fail=' + fail);
  if (fail) { console.log(failures.join('\n')); process.exit(1); }
  process.exit(0);
})().catch((e) => { console.log('CRASH ' + (e && e.stack || e)); process.exit(2); });
