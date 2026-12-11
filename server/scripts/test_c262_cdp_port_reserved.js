'use strict';
/**
 * C262 守护：CDP 端口必须挑「**能真的绑定**」的端口，绝不能挑 Windows 保留段。
 *
 * 为什么必须有这条守护（2026-12-12 用户报障）：
 *   现象 = 点启动报
 *     `browserType.launchPersistentContext: Failed to launch the browser process`
 *   而**同一条代理换别的指纹浏览器非常稳定** ⇒ 与代理无关，是启动路径。
 *
 *   实测根因链：
 *     ① warmup 的 pickFreePort 用 **connect 探活**判定"空闲"，
 *        而 Windows 保留段（WinNAT/Hyper-V 动态划定，本机含 9333–9432）里的端口
 *        connect 回 ECONNREFUSED —— 与"空闲"**无法区分** ⇒ 被判为空闲选中；
 *     ② 起点 CDP_PORT_BASE 曾是 **9333**（保留段首个端口），SPAN=60 全在段内
 *        ⇒ 每次预热都选中 9333；
 *     ③ Chrome 绑保留段端口恒回 EACCES ⇒ 开不了 debug 端口
 *        ⇒ 日志「CDP 端点 9333 在限定时间内未就绪」；
 *     ④ 回退分支 kill() 后**立刻**用同一 user-data-dir 起 Playwright，
 *        而旧 Chrome 尚未退出（Windows 用**命名 mutex** 做 ProcessSingleton，
 *        不是磁盘锁文件）⇒ 新实例把命令行转发给旧实例后自身退出
 *        ⇒ Playwright 判"进程启动失败" ⇒ 用户看到那条 launch 错误。
 *
 * 判据设计（双向可咬）：
 *   · 形状：pickFreePort 必须用 canBind；kill 之后必须 waitChildExit 才 throw。
 *   · 行为：ensureCdpPort 返回的端口必须**真能 bind**，且不在已知保留段。
 *   · 反向：把"旧写法"喂给扫描函数，必须被识别为违规（否则是真空绿）。
 */

const net = require('net');
const fs = require('fs');
const path = require('path');

let pass = 0;
const reds = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { reds.push(name + (extra ? '  [' + extra + ']' : '')); console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

// ── 独立取证的两种探测（与被测实现互为对照，不复用它的代码）─────────────────
// bind 探测：绑定成功才算可用 —— 这是 Chrome 的硬需求
function tryBind(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    let done = false;
    const finish = (okFlag, code) => {
      if (done) return;
      done = true;
      try { srv.close(); } catch (e) {}
      resolve({ ok: okFlag, code: code || null });
    };
    srv.once('error', (e) => finish(false, (e && e.code) || 'ERROR'));
    srv.listen(port, '127.0.0.1', () => finish(true, null));
  });
}

// connect 探测：旧实现用来判"空闲"的方式（只回答"有没有人在监听"）
function tryConnect(port) {
  return new Promise((resolve) => {
    let done = false;
    let sock;
    const finish = (busy) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) {}
      resolve(busy);
    };
    try { sock = net.connect({ host: '127.0.0.1', port }); } catch (e) { return resolve(false); }
    sock.setTimeout(700, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

// ── 扫描函数的「旧写法」识别（供 A/D 用正向判据、供 E 做反向咬）───────────────
const OLD_PICK = (s) => /if\s*\(\s*await\s+isPortBusy\(port\)\s*\)\s*continue/.test(s);
const STILL_OLD = (s) => {
  // 声明在这里是为了让 E2 能独立喂字符串验证；与 D2 用的是同一函数 ⇒ 口径一致
  const i = s.indexOf('child.kill()');
  if (i < 0) return false;
  const seg = s.slice(i, i + 700);
  const j = seg.search(/throw\s+new\s+Error/);
  if (j < 0) return false;
  return !/waitChildExit/.test(seg.slice(0, j));
};

(async () => {
  const warmupSrc = fs.readFileSync(path.join(__dirname, '..', 'warmup.js'), 'utf8');
  const bmSrc = fs.readFileSync(path.join(__dirname, '..', 'browserManager.js'), 'utf8');

  // ── A 形状：warmup 挑端口必须用 bind 判据 ────────────────────────────────
  console.log('\n── A 端口挑选的形状 ──');
  ok('A1 存在 canBind（bind 探活）函数', /function\s+canBind\s*\(/.test(warmupSrc));
  ok('A2 pickFreePort 必须用 canBind 判定可挑', /const\s+b\s*=\s*await\s+canBind\(port\)/.test(warmupSrc));

  const baseRaw = (warmupSrc.match(/const\s+CDP_PORT_BASE\s*=\s*(\d+)/) || [])[1];
  const base = Number(baseRaw);
  ok('A3 CDP 端口起点存在且已离开 9333（保留段首端口）', Number.isInteger(base) && base !== 9333, 'base=' + baseRaw);
  ok('A4 起点不在已知保留段内（9333–9432 / 9453–9652 / 9079–9278 / 1059–1258）',
    !((base >= 1059 && base <= 1258) || (base >= 9079 && base <= 9278) || (base >= 9333 && base <= 9652)),
    'base=' + base);
  ok('A5 挑不到端口时不得静默（必须 warn 出原因）',
    /console\.warn\('\[warmup\] 挑不到可绑定的 CDP 端口/.test(warmupSrc));
  ok('A6 isPortBusy 仍保留（它只用于「是否已在监听」的复用判断）',
    /function\s+isPortBusy/.test(warmupSrc) && /if\s*\(await\s+isPortBusy\(cur\)\)/.test(warmupSrc));
  ok('A7 不得再出现旧写法：用 isPortBusy 判"能否挑"', !OLD_PICK(warmupSrc));

  // ── B 根因锚：保留段端口 bind 失败，但 connect 判"空闲" ─────────────────
  console.log('\n── B 根因锚（实测，证明两种探活语义不同）──');
  const CANDIDATES = [9333, 9340, 9350, 9453, 9555, 9100];
  let reserved = null;
  for (const p of CANDIDATES) {
    const b = await tryBind(p);
    if (!b.ok && b.code === 'EACCES') { reserved = { port: p, code: b.code }; break; }
  }
  if (reserved) {
    const busy = await tryConnect(reserved.port);
    ok('B1 保留段端口 bind 必须失败（实测 ' + reserved.port + ' → ' + reserved.code + '）', true);
    ok('B2 ★ 同一端口 connect 探活判"空闲" —— 证明旧判据无法区分「空闲」与「系统禁绑」',
      busy === false, 'connect busy=' + busy);
    ok('B3 这意味着任何以 connect 判空闲的选端口逻辑都会选中保留段（本缺陷的机制）',
      busy === false && reserved.code === 'EACCES');
  } else {
    console.log('  - B 段跳过：本机当前没有落在保留段的候选端口（宿主保留段已漂移）');
  }

  // ── C 行为：ensureCdpPort 给出的端口必须真能绑 ──────────────────────────
  console.log('\n── C 行为：真挑一次，验证可绑性 ──');
  const warmup = require('../warmup');
  const port = await warmup.ensureCdpPort('__c262_probe__');
  ok('C1 ensureCdpPort 必须返回端口（挑不到会让启动无法接管）', Number.isInteger(port), 'port=' + port);
  if (Number.isInteger(port)) {
    const b = await tryBind(port);
    ok('C2 ★ 返回的端口必须**真能绑定**（否则 Chrome 开不了 debug 端口）', b.ok, 'bind=' + b.code);
    ok('C3 返回端口不得落在 9333–9432 保留段', !(port >= 9333 && port <= 9432), 'port=' + port);
    ok('C4 二次调用必须幂等复用同一端口（避免"启动 → 重建会话"）',
      (await warmup.ensureCdpPort('__c262_probe__')) === port);
    warmup.release('__c262_probe__');
  }

  // ── D 形状：browserManager 失败路径必须等实例真的退出 ───────────────────
  console.log('\n── D 启动/回退路径的形状 ──');
  ok('D1 存在 waitChildExit', /function\s+waitChildExit\s*\(/.test(bmSrc));
  ok('D2 ★ kill 之后必须先等退出、再抛错（否则回退撞 ProcessSingleton）', !STILL_OLD(bmSrc));
  ok('D3 沿用外部端口前必须做 canBindPort 校验', /const\s+b\s*=\s*await\s+canBindPort\(port\)/.test(bmSrc));
  ok('D4 存在 canBindPort', /function\s+canBindPort\s*\(/.test(bmSrc));
  ok('D5 不可绑时必须换端口并留 warn（不得静默沿用）',
    /指定 CDP 端口 .* 无法绑定/.test(bmSrc));

  // ── E 反向咬：把旧写法喂给扫描函数，必须被识别为违规 ─────────────────────
  console.log('\n── E 扫描器反向咬（防真空绿）──');
  ok('E1 旧挑端口写法必须被识别为违规',
    OLD_PICK("    if (await isPortBusy(port)) continue;") === true &&
    OLD_PICK("      if (await canBind(port)) continue;") === false);
  ok('E2 kill 后立刻 throw 必须被识别为违规',
    STILL_OLD("try { child.kill(); } catch (e) {}\n    throw new Error('CDP 端点未就绪');") === true);
  ok('E3 kill → waitChildExit → throw 必须被判为合规',
    STILL_OLD("try { child.kill(); } catch (e) {}\n    const exited = await waitChildExit(child, 6000);\n    throw new Error('x');") === false);

  console.log('\n=== 结果: PASS=' + pass + ' FAIL=' + reds.length + ' ===');
  if (reds.length) {
    console.log('失败项:\n - ' + reds.join('\n - '));
    process.exitCode = 1;
  }
})().catch((e) => {
  console.error('守护自身异常: ' + ((e && e.stack) || e));
  process.exitCode = 2;
});
