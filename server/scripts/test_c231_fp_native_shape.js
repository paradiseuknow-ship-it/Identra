'use strict';
// C231 守护：指纹替身必须与**原生 Chrome 实测形状**一致。
//
// 缺陷背景（2026-12-02）：CF 挑战环形被定位到「注入本身」——同一台机器、同一个出口、
// 同一条启动路径下，零注入 2/2 放行、完整注入 6/6 卡死。为了不靠猜测，用本地双端口
// A/B 台（_c231_ab.js）把原生值与注入值逐键对比，81 个信号里 20 处不同，其中 7 处
// 是「一行就能判死」的硬痕迹：
//   ① Navigator.prototype.webdriver 的 enumerable 被写成 false（原生 true）
//   ② plugins/mimeTypes 的索引属性 enumerable:false（原生 true，Object.keys 为空）
//   ③ length/item/namedItem/refresh 被挂在实例上（原生在原型上，实例 ownNames 没有）
//   ④ plugins.item 的 toString 直泄箭头函数源码
//   ⑤ Plugin 多了一个原生不存在的 mimeTypes 属性
//   ⑥ Plugin 实例属性集与原生不同（原生是 0,1,application/pdf,text/pdf）
//   ⑦ MimeType 实例带 own props（原生 ownNames 为空）
// 另有两条同一来源的自洽缺陷：
//   ⑧ deviceMemory 在 about:blank 上读到 API 默认值 8（真实 32）→ 主线程 8 / iframe 8 /
//      Worker 32，同页两套硬件（C230b 对齐只对了 hc，且读错了页面）
//   ⑨ chrome.csi/loadTimes 被 whiten 标成具名，原生是匿名函数
//
// 断言对象 = buildInjectionScript(fp) 生成的**实际执行字符串** + 真实 Chromium 中的
// 求值结果（纪律：断言真正会执行的那份，不 eval 源码、不 readFileSync 后 eval）。
// 用法：node server/scripts/test_c231_fp_native_shape.js

const http = require('http');
const { chromium } = require('playwright');
const { buildInjectionScript } = require('../fp/inject');
const { generateFingerprint } = require('../fp/generate');
// C94：显式安全端口（禁用裸随机端口 —— 动态端口可能落在 Chrome 黑名单内 ⇒ 概率性假红）
const { listenSafe } = require('./lib_safe_port');

let pass = 0, fail = 0;
const failures = [];
function chk(name, ok, detail) {
  if (ok) pass++;
  else { fail++; failures.push(name); console.log('FAIL ' + name + ' :: ' + JSON.stringify(detail).slice(0, 240)); }
}

const NATIVE_PLUGIN_NAMES = 'PDF Viewer|Chrome PDF Viewer|Chromium PDF Viewer|Microsoft Edge PDF Viewer|WebKit built-in PDF';
const NATIVE_HEV_ALL = 'architecture,bitness,brands,fullVersionList,mobile,model,platform,platformVersion,uaFullVersion,wow64';

(async () => {
  const fp = generateFingerprint('test-c231-shape::seed1', { os: 'Windows', browser: 'Chrome' }, null);
  // 让 UA-CH 覆盖分支真正跑起来（否则断言会落在原生值上，等于空转）
  fp._uaBrands = [{ brand: 'Chromium', version: '158' }, { brand: 'Not.A/Brand', version: '24' }, { brand: 'Google Chrome', version: '158' }];
  fp._uaFullVersionList = [{ brand: 'Chromium', version: '158.0.1.1' }, { brand: 'Not.A/Brand', version: '24.0.0.0' }, { brand: 'Google Chrome', version: '158.0.1.1' }];
  fp._uaHev = { platformVersion: '19.0.0', uaFullVersion: '158.0.1.1' };

  const script = buildInjectionScript(fp);
  chk('S0 生成脚本非空', typeof script === 'string' && script.length > 5000, script && script.length);

  // ---------- 静态：生成脚本里必须有的结构性决策（防模板转义/拼接待价把修复吃掉）----------
  chk('S1 plugins 走原型成员定义（defGet/defOp 到 PluginArray 原型）',
    /defGet\(PAProto, 'length'/.test(script) && /defOp\(PAProto, 'item'/.test(script),
    '未在 PluginArray.prototype 上定义成员');
  chk('S2 索引属性 enumerable 必须为 true', /setIndexed[\s\S]{0,200}enumerable: true/.test(script),
    '索引属性改成不可枚举 = 原生 Object.keys(plugins) 恒为空的痕迹');
  chk('S3 不得再给 Plugin 挂 mimeTypes 属性', script.indexOf('mimeTypes: { value: mtArr') === -1,
    '旧实现给 Plugin 加了原生不存在的 mimeTypes');
  chk('S4 webdriver 的 enumerable 沿用原生既有 flags', /enumerable: prevWd \? !!prevWd\.enumerable : true/.test(script),
    '写死 enumerable:false 与原生 ecg-- 不符');
  chk('S5 webdriver getter 用 whitenGetter（原生名 get webdriver）', /whitenGetter\(Navigator\.prototype, 'webdriver'\)/.test(script),
    '用 whiten() 会得到 function get() 而不是 function get webdriver()');
  chk('S6 chrome.csi/loadTimes 标为匿名', /markHook\(window\.chrome && window\.chrome\.csi, ''\)/.test(script) &&
    /markHook\(window\.chrome && window\.chrome\.loadTimes, ''\)/.test(script),
    '原生这两个函数 toString 是 function () { [native code] }');
  chk('S7 HEV 按请求过滤并按字母序返回', /Object\.keys\(base\)\.sort\(\)/.test(script),
    '把整张表无条件全给 = 与原生 keys 集合和顺序都不同');
  chk('S8 硬件捕获必须走真实 http origin 捕获页（不在调用方页面读）',
    /function captureNativeHardware/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'browserManager.js'), 'utf8')) &&
    /server\.listen\(0, '127\.0\.0\.1'/.test(require('fs').readFileSync(require('path').join(__dirname, '..', 'browserManager.js'), 'utf8')),
    'about:blank 的 deviceMemory 是 API 默认值 8，会把 32 的机器写成 8');

  // ---------- 运行时：真实 Chromium 求值后逐条比对原生形状 ----------
  const server = http.createServer((req, res) => {
    if (String(req.url).indexOf('/echo') === 0) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.headers));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><meta charset=utf-8><title>c231</title><body>c231</body>');
  });
  await listenSafe(server, '127.0.0.1');
  const port = server.address().port;

  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext();
  await ctx.addInitScript(script);
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load', timeout: 20000 });

  const r = await page.evaluate(async () => {
    const d = (o, k) => {
      const x = Object.getOwnPropertyDescriptor(o, k);
      if (!x) return 'absent';
      return (x.enumerable ? 'e' : '-') + (x.configurable ? 'c' : '-') + (x.get ? 'g' : '-') + ('value' in x ? 'v' : '-') + (x.writable ? 'w' : '-');
    };
    const src = (fn) => { try { return String(Function.prototype.toString.call(fn)).replace(/\s+/g, ' '); } catch (e) { return 'ERR'; } };
    const pa = navigator.plugins;
    const ma = navigator.mimeTypes;
    const own = Object.getOwnPropertyNames(pa);
    const methodNames = ['length', 'item', 'namedItem', 'refresh'];
    const hevArch = await navigator.userAgentData.getHighEntropyValues(['architecture']);
    const hevAll = await navigator.userAgentData.getHighEntropyValues(['platformVersion', 'architecture', 'bitness', 'model', 'uaFullVersion', 'fullVersionList', 'wow64']);
    return {
      plugKeys: Object.keys(pa).join(','),
      mitKeys: Object.keys(ma).join(','),
      ownHasMethods: own.filter((k) => methodNames.indexOf(k) !== -1),
      idxDesc: d(pa, 0),
      namedDesc: d(pa, 'PDF Viewer'),
      itemSrc: src(pa.item),
      plugin0Own: Object.getOwnPropertyNames(pa[0]).join(','),
      pluginHasMimeTypes: 'mimeTypes' in pa[0],
      mimeOwn: Object.getOwnPropertyNames(ma[0]).join(','),
      mimeIdxDesc: d(ma, 0),
      topEnabled: ma[0].enabledPlugin === pa[0],
      ownerOk: Array.from(pa).every((pl) => Array.from(pl).every((m) => m.enabledPlugin === pl)),
      distinct: Array.from(pa).every((pl) => Array.from(pl).every((m, j) => m !== ma[j])),
      wdDesc: d(Navigator.prototype, 'webdriver'),
      wdSrc: src(Object.getOwnPropertyDescriptor(Navigator.prototype, 'webdriver').get),
      plugDesc: d(Navigator.prototype, 'plugins'),
      plugGetterSrc: src(Object.getOwnPropertyDescriptor(Navigator.prototype, 'plugins').get),
      mitGetterSrc: src(Object.getOwnPropertyDescriptor(Navigator.prototype, 'mimeTypes').get),
      csiSrc: src(window.chrome && window.chrome.csi),
      loadTimesSrc: src(window.chrome && window.chrome.loadTimes),
      toJSON: (function () { try { return JSON.stringify(navigator.userAgentData.toJSON()); } catch (e) { return 'ERR:' + e.message; } })(),
      hevArchKeys: Object.keys(hevArch).join(','),
      hevAllKeys: Object.keys(hevAll).join(','),
      plugLen: pa.length,
      mitLen: ma.length,
      plugNames: Array.from(pa).map((p) => p.name).join('|'),
      plugItem0: pa.item(0) === pa[0],
      plugNamed0: pa.namedItem('PDF Viewer') === pa[0],
      plugSpreadLen: Array.from(pa).length,
    };
  });

  chk('R1 Object.keys(plugins) = 0,1,2,3,4（原生）', r.plugKeys === '0,1,2,3,4', r.plugKeys);
  chk('R2 Object.keys(mimeTypes) = 0,1（原生）', r.mitKeys === '0,1', r.mitKeys);
  chk('R3 实例 ownNames 不含 length/item/namedItem/refresh（原生 absent）',
    r.ownHasMethods.length === 0, r.ownHasMethods);
  chk('R4 索引属性描述符 = ec-v-（原生）', r.idxDesc === 'ec-v-', r.idxDesc);
  chk('R5 具名属性描述符 = -c-v-（原生）', r.namedDesc === '-c-v-', r.namedDesc);
  chk('R6 plugins.item 的 toString 是原生形态', r.itemSrc === 'function item() { [native code] }', r.itemSrc);
  chk('R7 Plugin 实例 ownNames = 0,1,application/pdf,text/pdf（原生）',
    r.plugin0Own === '0,1,application/pdf,text/pdf', r.plugin0Own);
  chk('R8 Plugin 无 mimeTypes 属性（原生 undefined）', r.pluginHasMimeTypes === false, r.pluginHasMimeTypes);
  chk('R9 MimeType 实例 ownNames 为空（原生）', r.mimeOwn === '', r.mimeOwn);
  chk('R10 MimeType 索引描述符 = ec-v-', r.mimeIdxDesc === 'ec-v-', r.mimeIdxDesc);
  chk('R11 mimeTypes[0].enabledPlugin === plugins[0]', r.topEnabled === true, r.topEnabled);
  chk('R12 plugins[i][j].enabledPlugin 指向所属插件（原生）', r.ownerOk === true, r.ownerOk);
  chk('R13 plugins[i][j] 与 mimeTypes[j] 是不同实例（原生）', r.distinct === true, r.distinct);
  chk('R14 webdriver 描述符 = ecg--（原生 enumerable:true）', r.wdDesc === 'ecg--', r.wdDesc);
  chk('R15 webdriver getter toString = function get webdriver()', r.wdSrc === 'function get webdriver() { [native code] }', r.wdSrc);
  chk('R16 navigator.plugins 描述符 = ecg--', r.plugDesc === 'ecg--', r.plugDesc);
  chk('R17 plugins getter toString = function get plugins()',
    r.plugGetterSrc === 'function get plugins() { [native code] }', r.plugGetterSrc);
  chk('R18 mimeTypes getter toString = function get mimeTypes()',
    r.mitGetterSrc === 'function get mimeTypes() { [native code] }', r.mitGetterSrc);
  chk('R19 chrome.csi 是匿名（原生）', r.csiSrc === 'function () { [native code] }', r.csiSrc);
  chk('R20 chrome.loadTimes 是匿名（原生）', r.loadTimesSrc === 'function () { [native code] }', r.loadTimesSrc);
  chk('R21 userAgentData.toJSON 可用且三键（C229 不回归）',
    r.toJSON === '{"brands":[{"brand":"Chromium","version":"158"},{"brand":"Not.A/Brand","version":"24"},{"brand":"Google Chrome","version":"158"}],"mobile":false,"platform":"Windows"}', r.toJSON);
  chk('R22 HEV 只回请求项（+' + '低熵三项）', r.hevArchKeys === 'architecture,brands,mobile,platform', r.hevArchKeys);
  chk('R23 HEV 全量键序 = 原生字母序且含 wow64', r.hevAllKeys === NATIVE_HEV_ALL, r.hevAllKeys);
  chk('R24 plugins.length = 5 / mimeTypes.length = 2', r.plugLen === 5 && r.mitLen === 2, [r.plugLen, r.mitLen]);
  chk('R25 插件清单 = 原生 5 项', r.plugNames === NATIVE_PLUGIN_NAMES, r.plugNames);
  chk('R26 item()/namedItem() 仍可用（索引与具名双通道）', r.plugItem0 === true && r.plugNamed0 === true, [r.plugItem0, r.plugNamed0]);
  chk('R27 Array.from(plugins) 仍为 5（length 走原型 getter）', r.plugSpreadLen === 5, r.plugSpreadLen);

  await browser.close();
  await new Promise((r2) => server.close(r2));

  console.log('\nC231 原生形状守护: PASS=' + pass + ' FAIL=' + fail + (fail ? ' => TEST_FAILED' : ' => TEST_OK'));
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('FATAL', e && e.message); process.exit(1); });
