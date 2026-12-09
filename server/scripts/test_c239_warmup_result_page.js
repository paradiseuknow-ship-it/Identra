#!/usr/bin/env node
'use strict';
// C239 守护测试：预热结果页（快照时间 + 复用同一 tab + 清理旧快照页）。
//
// 真跑（不是静态断言）：
//   · resultHtml(...)      —— 直接调被测实现，断言快照时间行与文案
//   · showResultPage(...)  —— 用**真实 Playwright context**，注入 fake session，
//     连续调用，断言 tab 数量不增长、内容被原地更新、更早的旧快照页被关闭。
//     这三点正是修复的核心（用户原话：「这个页面只有重新打开才能刷新」）。
//
// 隔离：FPB_DATA_DIR 指向临时目录，绝不污染生产 data/。
// 运行：node server/scripts/test_c239_warmup_result_page.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c239-warmup-'));
process.env.FPB_DATA_DIR = TMP;

const warmup = require('../warmup');
const bm = require('../browserManager');
const { chromium } = require('playwright');

const results = [];
function t(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}
async function ta(name, fn) {
  try { await fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}
const pad = (n) => String(n).padStart(2, '0');
const fmtLocal = (ts) => {
  const d = new Date(ts);
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
};

const REPORT = {
  cookies: { before: 10, after: 30, domainsBefore: 3, domainsAfter: 9, newDomains: ['a.com', 'b.com'] },
  fingerprint: { drift: {} },
  env: { launchSummary: { ip: '203.0.113.9', ipType: 'residential', isp: 'ISP', country: 'FR', city: 'Paris' } },
  country: 'FR',
  sites: [
    { name: 'S1', ok: true, seconds: 30, cookies: [10, 20], notes: [] },
    { name: 'S2', ok: true, seconds: 40, cookies: [20, 30], notes: [] },
  ],
};
const T1 = new Date('2026-12-09T11:22:33').getTime();
const T2 = new Date('2026-12-09T14:05:06').getTime();
const mkState = (finishedAt) => ({
  status: 'done',
  startedAt: finishedAt - 60000,
  finishedAt,
  result: warmup.normalizeResult(REPORT),
});

(async () => {
  // ================= A. resultHtml =================
  const html = warmup.resultHtml('p_test', mkState(T1));
  t('resultHtml: 含「快照时间」行', () => assert.ok(html.indexOf('快照时间') >= 0, '缺少快照时间'));
  t('resultHtml: 快照时间 == finishedAt 的本地时间', () => {
    assert.ok(html.indexOf(fmtLocal(T1)) >= 0, '应包含 ' + fmtLocal(T1));
  });
  t('resultHtml: tip 声明这是快照', () => assert.ok(/快照/.test(html)));
  t('resultHtml: tip 声明再次预热会原地更新', () => assert.ok(html.indexOf('原地更新') >= 0));
  t('resultHtml: 站点表格渲染（S1/S2）', () => {
    assert.ok(html.indexOf('S1') >= 0 && html.indexOf('S2') >= 0);
  });
  t('resultHtml: Cookie 总量行（10 → 30）', () => assert.ok(html.indexOf('10 → 30') >= 0));
  t('resultHtml: 新增域名行', () => assert.ok(html.indexOf('a.com') >= 0));

  // ================= B. showResultPage（真跑） =================
  let browser = null;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const orig = bm.getSession;
    bm.getSession = () => ({ context });
    try {
      await warmup.showResultPage('p_test', mkState(T1));
      const p1 = context.pages();
      await ta('showResultPage: 首次调用只开 1 个 tab', () => {
        assert.strictEqual(p1.length, 1, '实际 ' + p1.length + ' 个 tab');
      });
      await ta('showResultPage: tab 标题为「Cookie 预热结果」', async () => {
        assert.strictEqual(await p1[0].title(), 'Cookie 预热结果');
      });
      await ta('showResultPage: 首次内容含第一次快照时间', async () => {
        const h = await p1[0].content();
        assert.ok(h.indexOf(fmtLocal(T1)) >= 0, '首次内容应含 ' + fmtLocal(T1));
      });

      // 第二次预热 ⇒ 必须**原地更新**，不得新开 tab
      await warmup.showResultPage('p_test', mkState(T2));
      const p2 = context.pages();
      await ta('showResultPage: 第二次调用后 tab 数仍为 1（不堆新页）', () => {
        assert.strictEqual(p2.length, 1, '实际 ' + p2.length + ' 个 tab');
      });
      await ta('showResultPage: 内容被原地更新为新快照时间', async () => {
        const h = await p2[0].content();
        assert.ok(h.indexOf(fmtLocal(T2)) >= 0, '应含新时间 ' + fmtLocal(T2));
        assert.ok(h.indexOf(fmtLocal(T1)) < 0, '不应再含旧时间 ' + fmtLocal(T1));
      });

      // 存在多个历史结果页时：保留最新一张、关掉更早的
      const stale1 = await context.newPage();
      await stale1.setContent('<title>Cookie 预热结果</title>OLD1');
      const stale2 = await context.newPage();
      await stale2.setContent('<title>Cookie 预热结果</title>OLD2');
      await warmup.showResultPage('p_test', mkState(T2));
      const p3 = context.pages();
      await ta('showResultPage: 多张旧结果页时收敛为 1 张', () => {
        assert.strictEqual(p3.length, 1, '实际 ' + p3.length + ' 个 tab');
      });
      await ta('showResultPage: 保留的是最新那张旧页（其余被关）', () => {
        assert.strictEqual(p3[0], stale2);
      });
      await ta('showResultPage: 保留页内容已是最新快照', async () => {
        const h = await p3[0].content();
        assert.ok(h.indexOf(fmtLocal(T2)) >= 0);
        assert.ok(h.indexOf('OLD2') < 0, '旧内容应被覆盖');
      });
    } finally {
      bm.getSession = orig;
    }
  } catch (e) {
    results.push({ name: 'showResultPage 真跑环境', ok: false, err: '无法启动 Chromium: ' + (e && e.message) });
  } finally {
    if (browser) { try { await browser.close(); } catch (e) {} }
  }

  // ================= C. 静态委托断言 =================
  const src = fs.readFileSync(path.join(__dirname, '..', 'warmup.js'), 'utf8');
  const seg = src.slice(src.indexOf('async function showResultPage'), src.indexOf('function apiBase'));
  t('委托: showResultPage 按 title 认领既有结果页', () => {
    assert.ok(seg.indexOf("'Cookie 预热结果'") >= 0);
    assert.ok(seg.indexOf('.pages()') >= 0);
  });
  t('委托: 无既有结果页时才 newPage', () => {
    assert.ok(/if \(!page\) page = await s\.context\.newPage\(\)/.test(seg));
  });
  t('委托: 更早的旧结果页会被关闭', () => {
    assert.ok(/old\[i\]\.close\(\)/.test(seg));
  });
  t('委托: 仍然原地 setContent（内容会刷新）', () => {
    assert.ok(seg.indexOf('page.setContent(resultHtml(profileId, state)') >= 0);
  });

  // ================= 汇总 =================
  const failed = results.filter((r) => !r.ok);
  console.log('\nC239 · 预热结果页（快照时间 + tab 复用）守护测试');
  results.forEach((r) => console.log((r.ok ? '  ✓ ' : '  ✗ ') + r.name + (r.ok ? '' : '  → ' + r.err)));
  console.log('\n通过 ' + (results.length - failed.length) + '/' + results.length);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  if (failed.length) { console.error('\n失败 ' + failed.length + ' 项'); process.exit(1); }
  console.log('全部通过');
})();
