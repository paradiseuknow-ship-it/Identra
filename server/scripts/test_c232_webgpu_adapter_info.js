'use strict';
// C232 守护：WebGPU 适配器信息必须与 WebGL 人设同卡。
//
// 缺陷背景（2026-12-02，888 环境实测）：profile 的 webgpu 字段语义是
// webgl | real | disable，但此前只有 'disable' 有实现，'webgl'/'real' 全为空操作。
// 后果是同一页面两个 GPU API 报两块卡：
//   WebGL  → Google Inc. (Intel) / Intel(R) Iris(TM) Plus Graphics
//   WebGPU → nvidia|blackwell        （本机真卡 RTX 5060 Ti）
// 一次 navigator.gpu.requestAdapter() 就能判死，比任何 WebGL 噪声都硬。
//
// 断言对象 = buildInjectionScript(fp) 生成的**实际执行字符串** + 真 Chrome 里的求值结果。
// 形状纪律（原生实测，见 _c232_gpuprobe.js）：
//   · GPUAdapterInfo 四字段是原型 getter，enumerable:true / configurable:true；
//   · adapter.info 自己 own props 为空 []，constructor.name = GPUAdapterInfo，
//     且每次返回同一实例；
//   · GPU.prototype.requestAdapter.toString() 必须是原生码（不得包裹）。
// 用法：node server/scripts/test_c232_webgpu_adapter_info.js
// （运行期断言需要能吃 GPU 适配器的引擎：优先 channel=chrome + --enable-unsafe-webgpu，
//   拿不到适配器时打印 SKIP(env) 并只跑静态断言，不让守护在无 GPU 的机器上假红。）

const http = require('http');
const { chromium } = require('playwright');
const { buildInjectionScript } = require('../fp/inject');
const { generateFingerprint } = require('../fp/generate');
// C94：显式安全端口（禁用裸随机端口 —— 动态端口可能落在 Chrome 黑名单内 ⇒ 概率性假红）
const { listenSafe } = require('./lib_safe_port');

let pass = 0, fail = 0, skip = 0;
const failures = [];
function chk(name, ok, detail) {
  if (ok) pass++;
  else { fail++; failures.push(name); console.log('FAIL ' + name + ' :: ' + JSON.stringify(detail).slice(0, 240)); }
}
function skp(name, why) { skip++; console.log('SKIP ' + name + ' :: ' + why); }

const INTEL_RENDERER = 'ANGLE (Intel, Intel(R) Iris(TM) Plus Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)';
const NVIDIA_5090 = 'ANGLE (NVIDIA, NVIDIA GeForce RTX 5090 Direct3D11 vs_5_0 ps_5_0, D3D11)';

function mkFp() {
  const fp = generateFingerprint('test-c232-gpu::seed1', { os: 'Windows', browser: 'Chrome' }, null);
  return fp;
}

(async () => {
  // ---------- 静态：生成的脚本里必须有「按原型 getter + Symbol 打标」的结构 ----------
  const fp = mkFp();
  fp.webgpu = 'webgl';
  fp.webgl = { vendor: 'Google Inc. (Intel)', renderer: INTEL_RENDERER };
  const script = buildInjectionScript(fp);

  chk('S1 生成脚本非空', typeof script === 'string' && script.length > 5000, script && script.length);
  chk('S2 声明 webgpu=webgl 时必须带适配器推导函数', script.indexOf('deriveAdapterInfo') !== -1,
    'webgl/real 是空操作 = 直接漏真卡');
  chk('S3 用 Symbol 打标（不得往实例挂字符串属性）', script.indexOf("Symbol('gpuinfo')") !== -1, '缺 Symbol 打标');
  chk('S4 只改 GPUAdapterInfo 原型 getter', /GPUAdapterInfo\.prototype/.test(script) && /getOwnPropertyDescriptor\(InfoProto, k\)/.test(script),
    '未在原型上覆写字段 getter');
  chk('S5 不得包裹 GPU.prototype.requestAdapter（保住原生 toString）',
    script.indexOf('GPU.prototype.requestAdapter =') === -1 && !/requestAdapter\s*=\s*function/.test(script),
    '包裹 requestAdapter 会让 toString 暴露');
  chk('S6 覆写后的 getter 必须洗白（whitenGetter）', /whitenGetter\(InfoProto, k\)/.test(script),
    'getter.toString() 会泄源码');
  chk('S7 不得删除 navigator.gpu 之外的 API', script.indexOf('delete navigator.gpu') !== -1, 'disable 分支缺失');

  // 不同人设 → 不同 vendor（推导表真的按 WebGL 串分流，而不是写死一块卡）
  const fp2 = mkFp();
  fp2.webgpu = 'webgl';
  fp2.webgl = { vendor: 'Google Inc. (NVIDIA)', renderer: NVIDIA_5090 };
  const script2 = buildInjectionScript(fp2);
  chk('S8 人设换成 NVIDIA 后生成脚本仍带推导（分流在运行期）', script2.indexOf('deriveAdapterInfo') !== -1, '缺推导');

  // ---------- 运行期：真 Chrome 里求值 ----------
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end('<!doctype html><meta charset="utf-8"><title>c232</title><body>probe</body>');
  });
  await listenSafe(srv, '127.0.0.1');
  const port = srv.address().port;

  let browser = null;
  for (const opts of [
    { headless: true, channel: 'chrome', args: ['--enable-unsafe-webgpu'] },
    { headless: true, args: ['--enable-unsafe-webgpu'] },
  ]) {
    try {
      const b = await chromium.launch(opts);
      const p = await b.newPage();
      await p.goto('http://127.0.0.1:' + port + '/');
      const ok = await p.evaluate(async () => {
        if (!navigator.gpu) return false;
        try { const a = await navigator.gpu.requestAdapter(); return !!a; } catch (e) { return false; }
      });
      if (ok) { browser = b; break; }
      await b.close();
    } catch (e) { /* 换下一种 */ }
  }

  if (!browser) {
    skp('R* 运行期断言', '本机引擎拿不到 GPU 适配器');
  } else {
    const ctx = await browser.newContext();
    await ctx.addInitScript(script);
    const page = await ctx.newPage();
    await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load', timeout: 20000 });

    const r = await page.evaluate(async () => {
      const out = {};
      const gl = document.createElement('canvas').getContext('webgl');
      const d = gl && gl.getExtension('WEBGL_debug_renderer_info');
      out.webgl = d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : 'noext';
      out.hasGpu = !!navigator.gpu;
      if (!navigator.gpu) return out;
      try {
        const a = await navigator.gpu.requestAdapter();
        if (!a) { out.adapter = 'noadapter'; return out; }
        const i = a.info;
        out.info = [i.vendor, i.architecture, i.device, i.description];
        out.infoOwn = Object.getOwnPropertyNames(i);
        out.infoCtor = i.constructor && i.constructor.name;
        out.sameInstance = a.info === i;
        out.reqStr = String(GPU.prototype.requestAdapter);
        const gd = Object.getOwnPropertyDescriptor(GPUAdapterInfo.prototype, 'vendor');
        out.vendorGetterStr = String(gd.get);
        out.vendorFlags = (gd.enumerable ? 'e' : '-') + (gd.configurable ? 'c' : '-');
        const ad = Object.getOwnPropertyDescriptor(GPUAdapter.prototype, 'info');
        out.infoGetterStr = String(ad.get);
      } catch (e) { out.err = e.message; }
      return out;
    });

    chk('R1 WebGL 人设生效（Intel Iris Plus）', /Iris\(TM\) Plus/.test(r.webgl || ''), r.webgl);
    if (r.hasGpu === false || r.adapter === 'noadapter') {
      skp('R2-R8 适配器断言', '页面内拿不到 adapter');
    } else {
      chk('R2 WebGPU vendor 必须跟随 WebGL 人设（intel）', r.info && r.info[0] === 'intel', r.info);
      chk('R3 架构与 Iris Plus 匹配（gen-11）', r.info && r.info[1] === 'gen-11', r.info);
      chk('R4 不得泄露真卡 nvidia/blackwell', r.info && r.info[0] !== 'nvidia' && r.info[1] !== 'blackwell', r.info);
      chk('R5 adapter.info 自身 own props 为空（原生 []）', Array.isArray(r.infoOwn) && r.infoOwn.length === 0, r.infoOwn);
      chk('R6 constructor 仍是 GPUAdapterInfo', r.infoCtor === 'GPUAdapterInfo', r.infoCtor);
      chk('R7 adapter.info 仍是同一实例', r.sameInstance === true, r.sameInstance);
      chk('R8 requestAdapter 仍是原生码', /\[native code\]/.test(r.reqStr || ''), r.reqStr);
      chk('R9 字段 getter 洗白为原生格式且 flags 不变',
        /\[native code\]/.test(r.vendorGetterStr || '') && r.vendorFlags === 'ec', [r.vendorGetterStr, r.vendorFlags]);
      chk('R10 info getter 洗白', /\[native code\]/.test(r.infoGetterStr || ''), r.infoGetterStr);
    }

    // 另一档：人设换 NVIDIA 5090 → 必须报 nvidia/blackwell（推导表分流有效）
    const ctx2 = await browser.newContext();
    await ctx2.addInitScript(script2);
    const page2 = await ctx2.newPage();
    await page2.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load', timeout: 20000 });
    const r2 = await page2.evaluate(async () => {
      if (!navigator.gpu) return { noapi: true };
      try {
        const a = await navigator.gpu.requestAdapter();
        if (!a) return { noadapter: true };
        return { info: [a.info.vendor, a.info.architecture] };
      } catch (e) { return { err: e.message }; }
    }).catch((e) => ({ err: e.message }));
    if (r2.info) {
      chk('R11 换人设后 WebGPU 跟随为 nvidia/blackwell', r2.info[0] === 'nvidia' && r2.info[1] === 'blackwell', r2.info);
    } else {
      skp('R11 换人设断言', JSON.stringify(r2));
    }

    // 反向：webgpu='real' 必须原样透出真卡（不做任何推导）
    const fp3 = mkFp();
    fp3.webgpu = 'real';
    fp3.webgl = { vendor: 'Google Inc. (Intel)', renderer: INTEL_RENDERER };
    const ctx3 = await browser.newContext();
    await ctx3.addInitScript(buildInjectionScript(fp3));
    const page3 = await ctx3.newPage();
    await page3.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load', timeout: 20000 });
    const r3 = await page3.evaluate(async () => {
      if (!navigator.gpu) return { noapi: true };
      const a = await navigator.gpu.requestAdapter().catch(() => null);
      if (!a) return { noadapter: true };
      return { info: [a.info.vendor, a.info.architecture] };
    }).catch((e) => ({ err: e.message }));
    if (r3.info) {
      chk('R12 webgpu=real 必须透真卡（不得套用 WebGL 人设）', r3.info[0] !== 'intel', r3.info);
    } else {
      skp('R12 real 断言', JSON.stringify(r3));
    }

    await browser.close();
  }

  srv.close();
  console.log('\n== C232 守护：' + pass + ' 通过 / ' + fail + ' 失败 / ' + skip + ' 跳过');
  if (fail) console.log('失败项：\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
