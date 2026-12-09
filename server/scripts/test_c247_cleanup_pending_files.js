#!/usr/bin/env node
'use strict';
// C247 守护测试：回收区清理的**真实残留文件数**上报（此前把「目录数」当「文件数」报）。
//
// 缺陷：队列接口 `POST /profiles/cleanup-queue` 返回的 `remaining` 是
//       「还有几个**目录**没清完」，前端却把它当**文件数**显示
//       ⇒ 用户看到「本地目录仍有 1 个文件待回收」，实际可能还剩几百个文件。
//
// 断言：真跑队列接口（在隔离数据目录里造多文件环境 → 走产品删除接口 → 推进队列），
//       核对 pendingFiles 与磁盘上的真实文件数一致。
//
// 运行：node server/scripts/test_c247_cleanup_pending_files.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'c247-'));
process.env.FPB_DATA_DIR = TMP;

const results = [];
function t(name, fn) {
  try { fn(); results.push({ name, ok: true }); }
  catch (e) { results.push({ name, ok: false, err: e && e.message ? e.message : String(e) }); }
}

function countFiles(dir) {
  let n = 0;
  const walk = (p) => {
    let es = [];
    try { es = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { return; }
    for (const e of es) { const f = path.join(p, e.name); if (e.isDirectory()) walk(f); else n++; }
  };
  walk(dir);
  return n;
}

// ---------------- A 组：静态断言 ----------------
t('A1 队列接口必须返回 pendingFiles（真实文件数）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  const i = src.indexOf("router.post('/profiles/cleanup-queue'");
  assert.ok(i > 0, '找不到 cleanup-queue 路由');
  const seg = src.slice(i, i + 1200);
  assert.ok(/pendingFiles/.test(seg), '路由未返回 pendingFiles');
});

t('A2 drainCleanupQueue 必须统计真实残留文件数', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
  const i = src.indexOf('function drainCleanupQueue');
  const seg = src.slice(i, i + 1600);
  assert.ok(/pendingFiles/.test(seg), '未计算 pendingFiles');
  assert.ok(/countFilesIn/.test(seg), '未调用 countFilesIn');
});

t('A3 browserManager 必须提供 countFilesIn', () => {
  const bm = require('../browserManager');
  assert.strictEqual(typeof bm.countFilesIn, 'function', '未导出 countFilesIn');
});

t('A4 前端用 pendingFiles 显示，不能把目录数当文件数', () => {
  const src = fs.readFileSync(path.join(ROOT, 'client', 'src', 'App.jsx'), 'utf8');
  const i = src.indexOf('本地目录仍有');
  assert.ok(i > 0, '找不到提示文案');
  const seg = src.slice(Math.max(0, i - 1400), i + 200);
  assert.ok(/pendingFiles/.test(seg), '未使用 pendingFiles');
  assert.ok(!/仍有 \$\{pending\} 个文件/.test(seg), '仍在用目录数当文件数');
});

t('A5 countFilesIn 只数不删（不得触发删除计数）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server', 'browserManager.js'), 'utf8');
  const i = src.indexOf('function countFilesIn');
  assert.ok(i > 0, '找不到 countFilesIn');
  const seg = src.slice(i, i + 900);
  assert.ok(!/rmSync|unlinkSync|rmdirSync/.test(seg), 'countFilesIn 里出现了删除操作');
});

// ---------------- B 组：真跑 ----------------
(async () => {
  const PORT = 8811;
  const env = { ...process.env, PORT: String(PORT), FPB_DATA_DIR: TMP };
  fs.writeFileSync(path.join(TMP, 'profiles.json'), JSON.stringify([{
    id: 'p_c247', name: 'C247 环境', group: 'default', createdAt: Date.now(), proxyMode: 'none',
    fingerprint: { os: 'Windows', timezone: 'Europe/Berlin', language: 'de-DE',
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0',
      screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, pixelRatio: 1 } },
  }], null, 1), 'utf8');
  const dir = path.join(TMP, 'profiles', 'p_c247');
  fs.mkdirSync(path.join(dir, 'Default'), { recursive: true });
  for (let i = 0; i < 120; i++) fs.writeFileSync(path.join(dir, 'f' + i + '.dat'), 'x');

  const backend = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const api = (method, p, body, timeoutMs) => new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const opts = { host: '127.0.0.1', port: PORT, path: p, method };
    if (data) { opts.headers = { 'Content-Type': 'application/json' }; opts.headers['Content-Length'] = Buffer.byteLength(data); }
    const q = http.request(opts, (s) => {
      let b = '';
      s.on('data', (d) => { b += d; });
      s.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve({ __raw: b.slice(0, 200) }); } });
    });
    q.on('error', (e) => resolve({ __err: e.message }));
    q.setTimeout(timeoutMs || 60000, () => { q.destroy(); resolve({ __err: 'timeout' }); });
    if (data) q.write(data);
    q.end();
  });

  try {
    for (let i = 0; i < 60; i++) {
      await sleep(500);
      const r = await api('GET', '/api/profiles', null, 4000);
      if (!r.__err && !r.__raw) break;
    }

    // 删除环境（带本地文件）
    const del = await api('DELETE', '/api/profiles/p_c247', { deleteFiles: true }, 120000);
    t('B1 删除环境成功且返回 cleanupPending（文件数）', () => {
      assert.ok(del && del.ok === true, '删除失败: ' + JSON.stringify(del).slice(0, 200));
      assert.ok(typeof del.cleanupPending === 'number', '缺 cleanupPending');
    });

    // 推进队列一次，核对 pendingFiles 与磁盘真实残留一致
    const q = await api('POST', '/api/profiles/cleanup-queue', {}, 60000);
    t('B2 队列接口返回 pendingFiles 且与产品回收区真实残留一致', () => {
      assert.ok(q && q.ok === true, '队列接口失败: ' + JSON.stringify(q).slice(0, 200));
      assert.ok(typeof q.pendingFiles === 'number', '缺 pendingFiles');
      assert.ok(typeof q.remaining === 'number', '缺 remaining');
      // 磁盘真实残留（产品自己的回收区 .trash/）
      const trashDir = path.join(TMP, '.trash');
      let real = 0;
      if (fs.existsSync(trashDir)) {
        for (const d of fs.readdirSync(trashDir)) real += countFiles(path.join(trashDir, d));
      }
      assert.strictEqual(q.pendingFiles, real, 'pendingFiles=' + q.pendingFiles + ' 与磁盘真实残留 ' + real + ' 不一致');
      // 语义区分：pendingFiles 是文件数，remaining 是目录数
      if (q.remaining > 0 && q.pendingFiles > 0) {
        assert.notStrictEqual(q.pendingFiles, q.remaining, '两者语义应不同（文件数 vs 目录数）');
      }
    });

    t('B2b C248：走回收站时一次删完，不再入队', () => {
      // C248：回收站路径（Shell API 移动）不受 safe-delete 批量计数约束 ⇒
      // 删除一次就完成 ⇒ cleanupPending=0、cleanupQueue=0、无需增量队列。
      assert.strictEqual(del && del.cleanupPending, 0, 'cleanupPending 应为 0，实际 ' + (del && del.cleanupPending));
      assert.strictEqual(del && del.cleanupQueue, 0, 'cleanupQueue 应为 0，实际 ' + (del && del.cleanupQueue));
      const trashDir = path.join(TMP, '.trash');
      const left = fs.existsSync(trashDir) ? fs.readdirSync(trashDir).length : 0;
      assert.strictEqual(left, 0, '产品回收区不应有残留（应进 Windows 回收站），实际 ' + left + ' 个目录');
    });

    t('B3 countFilesIn 与磁盘实际一致', () => {
      const bm = require('../browserManager');
      const trashDir = path.join(TMP, '.trash');
      if (!fs.existsSync(trashDir)) return;
      for (const d of fs.readdirSync(trashDir)) {
        const p = path.join(trashDir, d);
        assert.strictEqual(bm.countFilesIn(p), countFiles(p), 'countFilesIn 与实际不符');
      }
    });

    // ---------------- 输出 ----------------
    const pass = results.filter((r) => r.ok).length;
    const fail = results.filter((r) => !r.ok);
    results.forEach((r) => { if (!r.ok) console.log('FAIL ' + r.name + ' :: ' + r.err); });
    console.log('\nC247: ' + pass + ' passed, ' + fail.length + ' failed');
    if (fail.length) process.exit(1);
  } finally {
    try { backend.kill(); } catch (e) {}
  }
})();
