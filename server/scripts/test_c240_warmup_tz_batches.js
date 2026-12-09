#!/usr/bin/env node
'use strict';
// C240 守护测试：
//   A. 预热脚本的「达标续跑」选站排除（真跑 Python：pick_sites(exclude=...)）
//   B. 结果页的成熟度显示（真跑 Node：normalizeResult + resultHtml）
//   C. 接线（静态委托断言）：launch 传 maxBatches=3 / 手动不传；spawn 带 --timezone 与 --max-batches
//
// 运行：node server/scripts/test_c240_warmup_tz_batches.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const TOOL_DIR = path.join(__dirname, '..', '..', 'tools', 'cookie_warmup');

const results = [];
function t(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}

// ============ A. Python 侧：选站排除 ============
const PY_CODE = `
import sys
sys.path.insert(0, r'${TOOL_DIR.replace(/\\/g, '\\\\')}')
import sites as S
country, pool = S.country_sites('DE')
assert country == 'DE', 'country=%s' % country
assert pool, 'DE pool empty'
ex = {pool[0].url, pool[1].url}
picked = S.pick_sites(pool, 3, exclude=ex)
urls = [s.url for s in picked]
assert not (set(urls) & ex), 'exclude failed: %s' % urls
p2 = S.pick_sites(pool, 3)
assert len(p2) == 3, 'pick_sites default len=%d' % len(p2)
p3 = S.pick_sites(pool, 3, exclude={s.url for s in pool})
assert p3 == [], 'exclude-all should yield empty, got %d' % len(p3)

# ★ 结构断言：批次循环的缩进必须正确。
# C240 事故：把「逐站浏览」的 for 少缩进了一层 ⇒ for 落在 while True **外面**，
# 于是 while 只选站不跑站（毫秒级空转 5000 万轮），而 break 落在 for 内部。
# 语法完全合法（ast.parse 通过），只有结构断言能抓住。
import ast
tree = ast.parse(open('main.py', encoding='utf-8').read())
whiles = [n for n in ast.walk(tree)
          if isinstance(n, ast.While) and isinstance(n.test, ast.Constant) and n.test.value is True]
assert whiles, '未找到 while True 批次循环'
w = whiles[-1]
fors = [st for st in w.body if isinstance(st, ast.For)]
assert fors, 'for 循环不在 while True 体内（缩进错位）'
calls = [n.func.attr for n in ast.walk(fors[0])
         if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute)]
assert 'browse_site' in calls, 'browse_site 不在批次 for 循环内'
br = [st for st in w.body
      if isinstance(st, ast.Assign) and any(getattr(t, 'id', None) == 'batches_run' for t in st.targets)]
assert br, 'batches_run 赋值不在 while 体内'
# 护栏：本批 0 成功即停 + 累计站点数封顶
body_src = open('main.py', encoding='utf-8').read()
assert '本批 0 站成功' in body_src, '缺少「本批 0 站成功即停」护栏'
assert '累计访问站点数已达上限' in body_src, '缺少累计站点数封顶护栏'
print('PY_OK')
`;

t('Python: pick_sites 排除已访问过的站', () => {
  const py = process.env.FPB_PYTHON || 'python';
  const r = spawnSync(py, ['-c', PY_CODE], { cwd: TOOL_DIR, encoding: 'utf8', timeout: 60000 });
  if (r.error && (r.error.code === 'ENOENT' || r.status === null)) {
    throw new Error('python 不可用（跳过此项）: ' + (r.error && r.error.message));
  }
  assert.ok(String(r.stdout || '').indexOf('PY_OK') >= 0,
    'python 断言未通过: ' + String(r.stdout || '').trim() + ' | ' + String(r.stderr || '').trim());
});

t('Python: --max-batches 默认 1（不改变既有语义）', () => {
  const cfg = fs.readFileSync(path.join(TOOL_DIR, 'config.py'), 'utf8');
  assert.ok(/MAX_WARMUP_BATCHES\s*=\s*1/.test(cfg), 'config.MAX_WARMUP_BATCHES 应为 1');
});

t('Python: main.py 接受 --timezone 与 --max-batches', () => {
  const src = fs.readFileSync(path.join(TOOL_DIR, 'main.py'), 'utf8');
  assert.ok(src.indexOf('"--timezone"') >= 0, '缺少 --timezone 参数');
  assert.ok(src.indexOf('"--max-batches"') >= 0, '缺少 --max-batches 参数');
  assert.ok(src.indexOf('Emulation.setTimezoneOverride') >= 0, '缺少时区覆写实现');
});

// ============ B. Node 侧：结果页成熟度显示 ============
const warmup = require('../warmup');

const report = {
  cookies: { before: 0, after: 36, domainsBefore: 0, domainsAfter: 17, newDomains: ['a.com'] },
  fingerprint: { drift: {} },
  env: { launchSummary: { ip: '203.0.113.9', ipType: 'residential', isp: 'ISP', country: 'DE', city: 'Flensburg' } },
  country: 'DE',
  sites: [{ name: 'S1', ok: true, seconds: 30, cookies: [0, 36], notes: [] }],
  matureAfter: { cookies: 36, domains: 17, threshold: { cookies: 100, domains: 30 }, mature: false },
  batches: 1,
  saturated: false,
};
const r1 = warmup.normalizeResult(report);
t('normalizeResult: 透传 matureAfter', () => {
  assert.ok(r1.matureAfter, 'matureAfter 未透传');
  assert.strictEqual(r1.matureAfter.mature, false);
});
t('normalizeResult: 透传 batches 与 saturated', () => {
  assert.strictEqual(r1.batches, 1);
  assert.strictEqual(r1.saturated, false);
});

const state1 = {
  status: 'done', startedAt: Date.now() - 60000, finishedAt: Date.now(), result: r1,
};
const html1 = warmup.resultHtml('p_test', state1);
t('resultHtml: 未达标时标题写明「尚未达标」', () => {
  assert.ok(html1.indexOf('尚未达标') >= 0, '标题应说明未达标');
});
t('resultHtml: 显示成熟度进度与缺口', () => {
  assert.ok(html1.indexOf('成熟度') >= 0, '缺少成熟度行');
  assert.ok(html1.indexOf('36/100') >= 0, '应显示 cookie 进度 36/100');
  assert.ok(html1.indexOf('17/30') >= 0, '应显示域名进度 17/30');
  assert.ok(html1.indexOf('还差 64 条 cookie') >= 0, '应显示 cookie 缺口');
  assert.ok(html1.indexOf('13 个域名') >= 0, '应显示域名缺口');
});

const r2 = warmup.normalizeResult(Object.assign({}, report, {
  cookies: { before: 0, after: 222, domainsBefore: 0, domainsAfter: 98, newDomains: ['a.com'] },
  matureAfter: { cookies: 222, domains: 98, threshold: { cookies: 100, domains: 30 }, mature: true },
  batches: 3,
}));
const html2 = warmup.resultHtml('p_test', { status: 'done', startedAt: Date.now() - 60000, finishedAt: Date.now(), result: r2 });
t('resultHtml: 达标时标题是「完成」且显示已达标', () => {
  assert.ok(html2.indexOf('Cookie 预热完成') >= 0);
  assert.ok(html2.indexOf('尚未达标') < 0, '达标时不该出现「尚未达标」');
  assert.ok(html2.indexOf('已达标') >= 0);
});
t('resultHtml: 多批次时说明跑了几批', () => {
  assert.ok(html2.indexOf('跑了 3 批') >= 0, '应显示批次');
});

// ============ C. 接线（静态委托断言）============
const warmupSrc = fs.readFileSync(path.join(__dirname, '..', 'warmup.js'), 'utf8');
const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');

t('接线: spawn 预热脚本带 --timezone 与 --max-batches', () => {
  assert.ok(warmupSrc.indexOf("args.push('--timezone'") >= 0, 'spawn 未带 --timezone');
  assert.ok(warmupSrc.indexOf("args.push('--max-batches'") >= 0, 'spawn 未带 --max-batches');
});
t('接线: launch 自动预热传 maxBatches=3', () => {
  const seg = indexSrc.slice(indexSrc.indexOf('warmup.start(p, { cdpPort: (cdp && cdp.port)'), indexSrc.indexOf('warmup.start(p, { cdpPort: cdp.port'));
  assert.ok(/maxBatches:\s*3/.test(seg), 'launch 自动预热应传 maxBatches:3');
});
t('接线: 手动「养 Cookie」不续跑（不传 maxBatches）', () => {
  const seg = indexSrc.slice(indexSrc.indexOf("warmup.start(p, { cdpPort: cdp.port"));
  assert.ok(seg.indexOf('maxBatches') < 0, '手动路径不该传 maxBatches');
});
t('接线: 时区取自 profile 指纹', () => {
  assert.ok(warmupSrc.indexOf('profile.fingerprint.timezone') >= 0);
});
// C248：预热报告的**顶层字段名**是 `profile`（不是 `profileId`）。
// 这个坑踩过一次：集成脚本按 profileId 查报告 ⇒ 永远找不到 ⇒ 误判「预热没产出报告」。
// 报告结构由 tools/cookie_warmup/main.py 落盘，这里钉住它，避免将来改名再踩。
t('接线: 预热报告的顶层字段名是 profile（不是 profileId）', () => {
  const mainPy = fs.readFileSync(path.join(__dirname, '..', '..', 'tools', 'cookie_warmup', 'main.py'), 'utf8');
  assert.ok(/"profile":\s*args\.profile/.test(mainPy), '报告应落盘 "profile": args.profile');
  assert.ok(/"profileId":\s*args\.profile/.test(mainPy) === false, '不应另有 profileId 字段（避免两套命名）');
});

// ============ 汇总 ============
const failed = results.filter((r) => !r.ok);
console.log('\nC240 · 预热时区纠正 + 达标续跑 + 成熟度显示 守护测试');
results.forEach((r) => console.log((r.ok ? '  ✓ ' : '  ✗ ') + r.name + (r.ok ? '' : '  → ' + r.err)));
console.log('\n通过 ' + (results.length - failed.length) + '/' + results.length);
if (failed.length) { console.error('\n失败 ' + failed.length + ' 项'); process.exit(1); }
console.log('全部通过');
