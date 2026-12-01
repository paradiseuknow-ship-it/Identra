'use strict';
// C229 守护：UA-CH 替身必须自洽（toJSON 不能抛），窗口几何必须物理可能。
//
// 缺陷背景（2026-11-27 用户实测：dashboard.sendowl.com 的 Cloudflare 挑战「点验证→刷新→还是这页」）：
// 排查中在同一台机器上做了严格对照，拿到两条**客观**缺陷（与 CF 是否放行无关也照样是缺陷）：
//
//   ① navigator.userAgentData.toJSON() 抛 `TypeError: Illegal invocation`
//      —— 原生 NavigatorUAData.prototype.toJSON 读内部槽，我们的 Object.create(原型) 替身没有槽。
//      干净 Chrome 恒返回 {brands, mobile, platform}。反自动化脚本一次 try/catch 就能拿到
//      「原生方法被替身顶掉」的铁证，比任何数值偏差都直白。
//
//   ② outerWidth = max(screen.availWidth, innerWidth) ⇒ 实测 outer=3206 / inner=1576，
//      差值 1630px 全被算成「窗口边框」——任何真实桌面都不可能。
//      根因：browserManager 的 useRealScreen 分支已把 fp.screen 覆盖成显示器真实分辨率，
//      而 inject 仍按「虚拟屏幕」推外框，两套坐标系叠加产出了物理不可能的几何。
//
// 咬点（删掉任一条即红）：
//   A 组 toJSON 必须存在、形状对齐原生、必须在 userAgentData 暴露**之前**安装、必须洗白；
//   B 组 outer 推导不得再引用 screen.avail*，必须以「原生 outer-inner 差」为边框量，
//       回退量必须是真实工具栏量级常数（16/88），且恒等于 inner + 边框（保住 outer ≥ inner）。
//   C 组 生成后的脚本字符串里同样具备上述两处（防模板转义/拼接待价把修复吃掉）。

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const INJECT = path.join(ROOT, 'server', 'fp', 'inject.js');

let pass = 0, fail = 0;
const failures = [];
function chk(name, ok, detail) {
  if (ok) pass++;
  else { fail++; failures.push(name + ' :: ' + detail); console.log('FAIL ' + name + ' :: ' + detail); }
}

const src = fs.readFileSync(INJECT, 'utf8');
const srcNoComment = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');

// ---------- A 组：UA-CH toJSON ----------
chk('A1 替身自带 toJSON', /uaDataObj\.toJSON\s*=\s*function toJSON\s*\(/.test(src),
  '未定义 uaDataObj.toJSON ⇒ navigator.userAgentData.toJSON() 会抛 Illegal invocation');
chk('A2 toJSON 返回三键（brands/mobile/platform）',
  /uaDataObj\.toJSON\s*=\s*function toJSON\s*\(\)\s*\{\s*return\s*\{[^}]*brands:[^}]*mobile:[^}]*platform:/s.test(src),
  'toJSON 返回形状必须与原生一致（只含 brands/mobile/platform）');
chk('A3 toJSON 返回的 brands 是拷贝（slice）', /uaDataObj\.toJSON[\s\S]{0,200}brands:\s*brands\.slice\(\)/.test(src),
  '直接返回 brands 引用会让调用方可改写内部状态（原生每次返回新数组）');
chk('A4 toJSON 必须洗白（toString 不得暴露源码）', /whiten\(uaDataObj\.toJSON,\s*'toJSON'\)/.test(src),
  '缺 whiten ⇒ toString 暴露注入源码');
const iToJSON = src.indexOf('uaDataObj.toJSON');
const iExpose = src.indexOf("Object.defineProperty(NP2, 'userAgentData'");
chk('A5 toJSON 必须在 userAgentData 暴露之前安装', iToJSON > 0 && iExpose > 0 && iToJSON < iExpose,
  'toJSON 位置=' + iToJSON + ' 暴露位置=' + iExpose);
chk('A6 不得删除/覆盖 toJSON 为 undefined', !/delete\s+uaDataObj\.toJSON/.test(src), '存在 delete uaDataObj.toJSON');

// ---------- B 组：窗口几何 ----------
chk('B1 outerWidth 不再引用 screen.availWidth',
  !/Object\.defineProperty\(window,\s*'outerWidth'[\s\S]{0,160}FP\.screen\.availWidth/.test(src),
  'outerWidth 仍按整屏宽度推算 ⇒ outer-inner 会出现上千像素的「边框」');
chk('B2 outerHeight 不再引用 screen.availHeight',
  !/Object\.defineProperty\(window,\s*'outerHeight'[\s\S]{0,200}FP\.screen\.availHeight/.test(src),
  'outerHeight 仍按整屏高度推算');
chk('B3 边框量取自原生 outer-inner 差', /NATIVE_DW/.test(src) && /NATIVE_DH/.test(src),
  '缺少 NATIVE_DW/NATIVE_DH（原生边框量）');
chk('B4 回退量是真实工具栏量级常数', /FALLBACK_DW\s*=\s*16/.test(src) && /FALLBACK_DH\s*=\s*88/.test(src),
  '回退量必须是 16 / 88 量级，不能是整屏');
chk('B5 outerWidth = inner + 边框（保住 outer ≥ inner）',
  /get:\s*\(\)\s*=>\s*\(window\.innerWidth\s*\|\s*0\)\s*\+\s*\(NATIVE_DW\s*\|\|\s*FALLBACK_DW\)/.test(src),
  'outerWidth 推导式不符');
chk('B6 outerHeight = inner + 边框（保住 outer ≥ inner）',
  /get:\s*\(\)\s*=>\s*\(window\.innerHeight\s*\|\s*0\)\s*\+\s*\(NATIVE_DH\s*\|\|\s*FALLBACK_DH\)/.test(src),
  'outerHeight 推导式不符');
chk('B7 注释行不得伪装成通过（真实代码里必须有 NATIVE_DW 使用点）',
  /get:\s*\(\)\s*=>[^\n]*NATIVE_DW/.test(srcNoComment), 'NATIVE_DW 只出现在注释里');

// ---------- C 组：生成的脚本文本里同样成立 ----------
let buildInjectionScript = null;
try { ({ buildInjectionScript } = require(path.join(ROOT, 'server', 'fp', 'inject.js'))); } catch (e) { /* 下面会判红 */ }
if (typeof buildInjectionScript === 'function') {
  const out = buildInjectionScript({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36',
    platform: 'Win32', vendor: 'Google Inc.', language: 'fr-FR', languages: ['fr-FR', 'fr', 'en-US', 'en'],
    hardwareConcurrency: 4, deviceMemory: 32,
    screen: { width: 1536, height: 864, availWidth: 1536, availHeight: 824, pixelRatio: 2 },
    timezone: 'Europe/Paris', noiseSeed: 7,
  });
  chk('C1 产物含 toJSON', /toJSON\s*=\s*function toJSON/.test(out), '生成的脚本里没有 toJSON');
  chk('C2 产物含清洗后的 toJSON 洗白', /whiten\(uaDataObj\.toJSON/.test(out), '生成的脚本里缺少 toJSON 洗白');
  chk('C3 产物 outer 推导不含整屏回退', !/outerWidth'[\s\S]{0,200}FP\.screen\.availWidth/.test(out),
    '生成的脚本仍按整屏推算 outerWidth');
  chk('C4 产物可被解析（无语法错误）', (() => { try { new Function(out); return true; } catch (e) { return false; } })(),
    '生成的脚本存在语法错误');
} else {
  chk('C0 可加载 buildInjectionScript', false, '无法 require server/fp/inject.js');
}

console.log('\nC229 守护结果: PASS=' + pass + ' FAIL=' + fail);
if (fail) { console.log('失败项:'); failures.forEach((f) => console.log('  - ' + f)); process.exit(1); }
console.log('ALL PASS');
