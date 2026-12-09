'use strict';
// C243：给外部脚本生成「attach + 自设时区」的一键片段。
//
// 为什么需要这个（全部来自 C243 的实测，不是推断）：
//   ① `Emulation.setTimezoneOverride` 是 **per-session** 的：
//      施加方自己的会话读到 Europe/Berlin，另一个会话读**同一个 target** 仍是宿主时区；
//      产品侧对外部 target 施加 override，外部客户端读数**不变**。
//   ② 因此产品**无法**纠正别人 session 的时区 —— 唯一可行的是让每个客户端自己设。
//   ③ Windows 上 Chrome 忽略 `--timezone-id`（4/4 实测无效）⇒ 启动参数不是解法。
//
// 所以本模块的定位是：**把"客户端自己该做什么"变成一段可直接粘贴的代码**。
// 外部脚本作者不需要知道上面这些结论，照抄即可。
//
// 片段覆盖三种常见形态：
//   · python  —— Playwright Python（预热脚本 main.py 就是这个形态）
//   · node    —— Playwright Node
//   · raw     —— 裸 CDP（不依赖任何 Playwright）
//
// 片段必须自带三件事，缺一不可：
//   1) connect 到正确的 CDP 端口；
//   2) 对**将要使用**的每个 page 施加 timezone override（per-session ⇒ 只对本会话生效）；
//   3) **在导航之前**施加（Chromium 的 override 对已存在的旧文档不追溯生效 —— 这正是
//      C240 里「before=Asia/Shanghai、after=Europe/Berlin」的成因）。

const fs = require('fs');
const path = require('path');

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r?\n/g, '\\n');
}

// 生成 Python 片段
function pythonSnippet(o) {
  const cdp = o.cdpUrl || ('http://127.0.0.1:' + (o.port || 9222));
  const tz = o.timezone || 'Europe/Berlin';
  return [
    '# ── 指纹浏览器 · attach + 时区自设（C243）────────────────────────────',
    '# 为什么必须自己做：CDP 的 Emulation.setTimezoneOverride 是 **per-session** 的，',
    '#   产品进程纠正不了你这个会话的时区（实测：另一会话读同一 target 仍是宿主时区）。',
    '#   且 Chromium 的 override 对**已存在的旧文档**不追溯生效 ⇒ 必须在导航前施加。',
    "from playwright.sync_api import sync_playwright",
    '',
    'CDP = ' + JSON.stringify(cdp),
    'TIMEZONE = ' + JSON.stringify(tz),
    '',
    'with sync_playwright() as pw:',
    '    browser = pw.chromium.connect_over_cdp(CDP)',
    '    ctx = browser.contexts[0] if browser.contexts else browser.new_context()',
    '',
    '    def fix_tz(page):',
    '        """给这个 page 的会话加上时区覆写（必须在导航前调用）。"""',
    '        cdp = ctx.new_cdp_session(page)',
    '        cdp.send("Emulation.setTimezoneOverride", {"timezoneId": TIMEZONE})',
    '        return page',
    '',
    '    page = fix_tz(ctx.new_page())',
    '    page.goto("https://example.com")   # ← 导航前已设好时区',
    '    # ⚠ 不要 browser.close()：connect_over_cdp 的 close 会关掉真实浏览器。',
    '    #   结束脚本时直接让进程退出即可。',
    '    #',
    '    # 复用已有页面时也要先 fix_tz(page) 再 goto。',
  ].join('\n');
}

// 生成 Node 片段
function nodeSnippet(o) {
  const cdp = o.cdpUrl || ('http://127.0.0.1:' + (o.port || 9222));
  const tz = o.timezone || 'Europe/Berlin';
  return [
    '// ── 指纹浏览器 · attach + 时区自设（C243）────────────────────────────',
    '// 为什么必须自己做：CDP 的 Emulation.setTimezoneOverride 是 **per-session** 的，',
    '//   产品进程纠正不了你这个会话的时区（实测：另一会话读同一 target 仍是宿主时区）。',
    '//   且 Chromium 的 override 对**已存在的旧文档**不追溯生效 ⇒ 必须在导航前施加。',
    "const { chromium } = require('playwright');",
    '',
    'const CDP = ' + JSON.stringify(cdp) + ';',
    'const TIMEZONE = ' + JSON.stringify(tz) + ';',
    '',
    'const browser = await chromium.connectOverCDP(CDP);',
    'const ctx = browser.contexts()[0] || await browser.newContext();',
    '',
    '// 给这个 page 的会话加上时区覆写（必须在导航前调用）',
    'async function fixTz(page) {',
    '  const cdp = await ctx.newCDPSession(page);',
    '  await cdp.send("Emulation.setTimezoneOverride", { timezoneId: TIMEZONE });',
    '  return page;',
    '}',
    '',
    'const page = await fixTz(await ctx.newPage());',
    'await page.goto("https://example.com");   // ← 导航前已设好时区',
    '// ⚠ 不要 browser.close()：connectOverCDP 的 close 会关掉真实浏览器。',
  ].join('\n');
}

// 生成裸 CDP 片段
function rawSnippet(o) {
  const cdp = o.cdpUrl || ('http://127.0.0.1:' + (o.port || 9222));
  const tz = o.timezone || 'Europe/Berlin';
  return [
    '// ── 指纹浏览器 · 裸 CDP attach + 时区自设（C243）─────────────────────',
    '// 逐 target 施加 Emulation.setTimezoneOverride（per-session ⇒ 对该 target 生效）。',
    'const CDP = ' + JSON.stringify(cdp) + ';',
    'const TIMEZONE = ' + JSON.stringify(tz) + ';',
    '',
    'const list = await (await fetch(CDP + "/json/list")).json();',
    'for (const t of list.filter((x) => x.type === "page")) {',
    '  const ws = new WebSocket(t.webSocketDebuggerUrl);',
    '  await new Promise((r) => { ws.onopen = r; });',
    '  ws.send(JSON.stringify({',
    '    id: 1, method: "Emulation.setTimezoneOverride",',
    '    params: { timezoneId: TIMEZONE },',
    '  }));',
    '}',
    '// 新建的 target 要重复以上步骤（每个 target 一个会话）。',
    '// ⚠ 不要调用 browser.close()：裸 CDP 下它等价于 Browser.close，',
    '//   会把产品的真实浏览器关掉。结束脚本时直接让进程退出即可。',
  ].join('\n');
}

const LANGS = { python: pythonSnippet, node: nodeSnippet, raw: rawSnippet };

// 汇总：三种语言 + 元信息
function buildAttachHelper(o) {
  const opts = o || {};
  const snippets = {};
  Object.keys(LANGS).forEach((k) => { snippets[k] = LANGS[k](opts); });
  return {
    cdpUrl: opts.cdpUrl || null,
    port: opts.port || null,
    timezone: opts.timezone || null,
    snippets,
    notes: [
      'CDP 的 Emulation.setTimezoneOverride 是 per-session 的：产品进程无法纠正外部会话的时区（实测）。',
      'Chromium 的时区 override 对已存在的旧文档不追溯生效 ⇒ 必须在 goto/navigate 之前施加。',
      '不要调用 browser.close()：connect_over_cdp 的 close 会关掉产品的真实浏览器。',
    ],
  };
}

module.exports = { buildAttachHelper, pythonSnippet, nodeSnippet, rawSnippet, LANGS };
