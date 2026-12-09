#!/usr/bin/env node
'use strict';
// C243 守护测试：attach 模式的时区处理 + 外部脚本「自设时区」片段生成。
//
// 核心断言全部基于**实测事实**（不是推断）：
//   ① `Emulation.setTimezoneOverride` 是 per-session 的 —— 产品纠正不了外部会话；
//      因此产品侧必须提供「让客户端自己设」的现成改法。
//   ② Windows 上 Chrome 忽略 `--timezone-id` ⇒ 启动参数不是解法（保留仅作 POSIX 增强）。
//   ③ 片段必须自带三件事：正确的 CDP 端点、导航前施加覆写、别调 browser.close()。
//
// 真跑：emulationHelper 的三个生成器 + warmup 的进度解析 + 前端源码断言。
// 运行：node server/scripts/test_c243_attach_timezone.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c243-tz-'));
process.env.FPB_DATA_DIR = TMP;

const helper = require('../emulationHelper');
const bm = require('../browserManager');
const warmup = require('../warmup');

const results = [];
function t(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}

// ---------------- A 组：启动参数（时区作为跨平台增强） ----------------
t('A1 attach 参数带上 --timezone-id', () => {
  const a = bm.buildAttachArgs('C:/tmp/ud', { timezoneId: 'Europe/Berlin', args: [] }, 45001);
  assert.ok(a.includes('--timezone-id=Europe/Berlin'), a.join(' '));
});
t('A2 无 timezoneId 时不得凭空生成该参数', () => {
  const a = bm.buildAttachArgs('C:/tmp/ud', { args: [] }, 45002);
  assert.ok(!a.some((x) => x.startsWith('--timezone-id')), a.join(' '));
});
t('A3 非法时区字符串不得进参数（避免 Chrome 启动异常）', () => {
  for (const bad of ['../../etc', 'Europe/Berlin; rm -rf', 'a b', '', '   ']) {
    const a = bm.buildAttachArgs('C:/tmp/ud', { timezoneId: bad, args: [] }, 45003);
    assert.ok(!a.some((x) => x.startsWith('--timezone-id')), 'bad=' + JSON.stringify(bad) + ' → ' + a.join(' '));
  }
});
t('A4 时区参数不得破坏既有参数约定（user-data-dir / 调试端口 / 代理）', () => {
  const a = bm.buildAttachArgs('C:/tmp/ud', {
    timezoneId: 'Europe/Berlin',
    proxy: { server: 'socks5://127.0.0.1:51234' },
    args: ['--profile-directory=Default'],
  }, 45004);
  assert.ok(a.includes('--user-data-dir=C:/tmp/ud'), a.join(' '));
  assert.ok(a.includes('--remote-debugging-port=45004'), a.join(' '));
  assert.ok(a.includes('--proxy-server=socks5://127.0.0.1:51234'), a.join(' '));
  assert.ok(a.includes('--profile-directory=Default'), a.join(' '));
  assert.ok(!/--enable-automation/.test(a.join(' ')), '不得出现 automation 开关');
});

// ---------------- B 组：外部脚本片段（真跑生成器） ----------------
const OPTS = { cdpUrl: 'http://127.0.0.1:9333', port: 9333, timezone: 'Europe/Berlin' };

t('B1 三种语言的片段都生成且非空', () => {
  const h = helper.buildAttachHelper(OPTS);
  ['python', 'node', 'raw'].forEach((k) => {
    assert.ok(h.snippets[k] && h.snippets[k].length > 60, k + ' 片段过短');
  });
});
t('B2 片段必须带正确的 CDP 端点与目标时区', () => {
  const h = helper.buildAttachHelper(OPTS);
  Object.keys(h.snippets).forEach((k) => {
    assert.ok(h.snippets[k].indexOf('9333') >= 0, k + ' 缺 CDP 端口');
    assert.ok(h.snippets[k].indexOf('Europe/Berlin') >= 0, k + ' 缺时区');
  });
});
t('B3 片段必须说明「在导航前施加」与「不要 browser.close()」', () => {
  const h = helper.buildAttachHelper(OPTS);
  Object.keys(h.snippets).forEach((k) => {
    assert.ok(/close\(\)/.test(h.snippets[k]), k + ' 未警告 browser.close()');
    assert.ok(/connect_over_cdp|connectOverCDP|\/json\/list/.test(h.snippets[k]), k + ' 缺 attach 写法');
  });
  assert.ok(/navigate|导航前|新文档/.test(h.notes.join(' ')), 'notes 缺「导航前施加」提示');
});
t('B4 时区缺失时不得编造（留空由调用方补）', () => {
  const h = helper.buildAttachHelper({ cdpUrl: 'http://127.0.0.1:9333', port: 9333, timezone: null });
  assert.strictEqual(h.timezone, null, '不应凭空填时区');
});
t('B5 备注里必须写明 per-session 这一根因', () => {
  const h = helper.buildAttachHelper(OPTS);
  const s = h.notes.join(' ');
  assert.ok(/per-session/.test(s), 'notes 缺 per-session 根因说明');
});

// ---------------- C 组：路由接线 ----------------
t('C1 attach-helper 路由已注册且做了鉴权', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.ok(src.indexOf("'/browser/:id/attach-helper'") > 0, '路由缺失');
  const i = src.indexOf("'/browser/:id/attach-helper'");
  const seg = src.slice(i, i + 900);
  assert.ok(/guardProfile\(res, req\.identityUser, p, 'profile:use'\)/.test(seg), '缺鉴权');
});
t('C2 emulationHelper 已 require 进服务端', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  assert.ok(/require\('\.\/emulationHelper'\)/.test(src), '未 require');
});

// ---------------- D 组：前端重开接回（C244） ----------------
t('D1 前端会在 profiles 加载后探查各环境预热状态并重新挂轮询', () => {
  const src = fs.readFileSync(path.join(ROOT, 'client', 'src', 'App.jsx'), 'utf8');
  assert.ok(/api\.warmup\(/.test(src), '未调用 api.warmup');
  assert.ok(/pollWarmup\(p\.id\)/.test(src), '未重新挂轮询');
  assert.ok(/isWarmupRunning\(w\)/.test(src), '未按运行态判定');
  // ⚠ 关键：探查必须依赖 **profiles**（异步加载完成），不能只在挂载时跑一次 ——
  //   挂载那一刻 profiles 还是空数组 ⇒ 探查扫到 0 个环境，什么也接不回来。
  //   （第一版就是这么写的，被端到端测试抓出来：卡片不显示「进行中」。）
  const i = src.indexOf('probedProfiles.current[p.id] = true');
  assert.ok(i > 0, '未标记已探查环境');
  const seg = src.slice(Math.max(0, i - 3000), i + 4000);
  assert.ok(/\}, \[profiles\]\)/.test(seg), '探查 effect 未依赖 profiles');
  assert.ok(/useEffect\(\(\) => \{/.test(seg), '未用 useEffect');
});
t('D2 前端把预热状态渲染到卡片上', () => {
  const src = fs.readFileSync(path.join(ROOT, 'client', 'src', 'App.jsx'), 'utf8');
  assert.ok(/warmupStates/.test(src), '缺 warmupStates');
  assert.ok(/养 Cookie 进行中/.test(src), '卡片未显示进行中');
  assert.ok(/warmupState=\{warmupStates && warmupStates\[p\.id\]\}/.test(src), '卡片未接收状态');
});
t('D3 轮询到终态时要把「进行中」从状态里摘掉', () => {
  const src = fs.readFileSync(path.join(ROOT, 'client', 'src', 'App.jsx'), 'utf8');
  assert.ok(/delete n\[id\]/.test(src), '终态未清理状态');
});

// ---------------- E 组：后端进度解析 ----------------
t('E1 publicState 暴露 doneSites / totalSites', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'warmup.js'), 'utf8');
  assert.ok(/doneSites:/.test(src), '缺 doneSites');
  assert.ok(/totalSites:/.test(src), '缺 totalSites');
});
t('E2 进度解析能认出脚本的站点标记行', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'warmup.js'), 'utf8');
  assert.ok(/doneSites = done/.test(src), '未解析站点序号');
});

// ---------------- 输出 ----------------
const pass = results.filter((r) => r.ok).length;
const fail = results.filter((r) => !r.ok);
results.forEach((r) => { if (!r.ok) console.log('FAIL ' + r.name + ' :: ' + r.err); });
console.log('\nC243: ' + pass + ' passed, ' + fail.length + ' failed');
if (fail.length) process.exit(1);
