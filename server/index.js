'use strict';

// 全局异常守卫：单个浏览器会话的弹窗处理/会话断开等异步拒绝，绝不能拖垮整个服务进程。
// 此前出现过 ProtocolError(Page.handleJavaScriptDialog) 在会话已关闭时 reject 未被捕获，
// 触发 unhandledRejection 导致 node 进程退出、7788 端口随之中断（"窗口一关服务也挂"的底层原因）。
process.on('unhandledRejection', (reason) => {
  console.error('[uncaught] unhandledRejection:', (reason && reason.message) || reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaught] uncaughtException:', (err && err.message) || err);
});

require('./loadEnv'); // C15：.env 加载器（必须早于一切读 env 的模块：settings/browserManager/vault…）

const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');

const db = require('./db');
const browserManager = require('./browserManager');
const screencastManager = require('./screencastManager');
const vault = require('./vault');
const profilesBulkDelete = require('./profilesBulkDelete'); // C185：批量删除策略层（可离线守护）
const profilesOrphans = require('./profilesOrphans'); // C189：孤儿环境目录清点/清理策略层
const backup = require('./backup');
const settings = require('./settings'); // C14：运行时设置中心（保存即改 process.env，无需重启）
settings.applyToEnv(); // 启动时应用已保存的覆盖（settings 已设置的字段优先于 .env）
const { generateFingerprint, seedFromProfile } = require('./fp/generate');
const ipGeoResolve = require('./fp/ipGeo'); // C193：「基于 IP」解析唯一实现（与启动路径同源）
const { alignUaToEngine } = require('./fp/uaVersion'); // C198：UA 冻结格式对齐（与 launch 同一实现）
const engineInfo = require('./engineInfo'); // C194：内核版本检测 / 定期检查 / 触发更新
const { runIntegrityCheck } = require('./integrity');
const profileIntegrity = require('./profileIntegrity'); // C250：体检编排策略层（可离线守护）
const { runWorkflow } = require('./automation/engine');
const { registrationTemplate, checkoutTemplate } = require('./automation/templates');
const { checkProxy, checkProxyGeo, proxyCheckBudgetMs, profileIntegrityBudgetMs } = require('./proxyChecker');
const { requireAuth, assertStartupSecurity } = require('./auth');
const identity = require('./identity'); // CAP-O1：User/Workspace/RBAC 身份层（叠加于机器级边界之上）
const audit = require('./audit'); // CAP-O2：独立安全审计流
const fpTemplates = require('./fpTemplates'); // CAP-A1：指纹模板库
const proxyPool = require('./proxyPool'); // CAP-B1：代理池健康度与轮换
const ipUsage = require('./ipUsage'); // C238：出口 IP 使用历史（复用检测）
const emulationHelper = require('./emulationHelper'); // C243：外部脚本 attach + 时区自设片段
const deletedProfilesQueue = require('./deletedProfilesQueue'); // C242：待清理 profile 目录队列
const warmup = require('./warmup'); // C221：启动后自动 Cookie 预热（外部 Python 进程编排）
const autoBrowse = require('./autoBrowse'); // C271：启动后自动浏览任务链接池（均衡抽取 + 拟人停留）

// C246：给「代理检测」这类**用户主动点击**的动作加兜底超时。
// 为什么需要：底层探测已有 12s 预算，但 socket 层若出现「已连接但永不回应」的极端情况
// （如 TLS 握手挂起），理论上仍可能超出预算 ⇒ 请求悬挂 ⇒ 界面按钮无限转圈。
// 这里在路由层再加一道硬闸：**无论如何必须在 timeoutMs 内响应**，并如实说明是超时。
// 逃生阀：FPB_PROXY_CHECK_TIMEOUT_MS 可调；设 0 关闭（不建议）。
function withTimeout(promise, timeoutMs, label) {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const e = new Error((label || '操作') + '超时（超过 ' + (ms / 1000).toFixed(0) + 's），已中止');
      e.code = 'PROXY_CHECK_TIMEOUT';
      reject(e);
    }, ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

const app = express();
const PORT = process.env.PORT || 8787;
// STEP 0.5 §2.4：默认只监听本机。对外部署必须显式设置 FPB_BIND + FPB_API_TOKEN。
const BIND = process.env.FPB_BIND || '127.0.0.1';
// 远程 JS 执行（/api/browser/:id/evaluate）默认关闭：开启等于把浏览器会话的任意代码执行权交给调用方，
// 仅允许在受控的本机调试场景显式开启（FPB_ALLOW_EVALUATE=1）。
const EVALUATE_ENABLED = process.env.FPB_ALLOW_EVALUATE === '1';

// 优先使用配置内联代理，否则按 proxyId 从已保存列表解析
function resolveProxy(profile, proxies) {
  if (profile.proxyInline && profile.proxyInline.server) return profile.proxyInline;
  if (profile.proxyId && proxies) return proxies.find((x) => x.id === profile.proxyId) || null;
  return null;
}

// CAP-O1 §6：Profile 资源归属守卫（第一批 workspace-scoped 资源）。
// legacy 资源（无 workspaceId）= 本地默认工作区，仅 local 用户可访问 —— 模式 A 行为不变。
function guardProfile(res, user, profile, permission) {
  try {
    identity.assertCanAccessResource(user, profile, permission);
    return true;
  } catch (e) {
    res.status(e.status || 403).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e) });
    return false;
  }
}
// CAP-O2：Proxy / WorkflowTask / Vault 等其余 workspace-scoped 资源共用同一归属守卫
const guardResource = guardProfile;

// CAP-O2：统一审计埋点。detail 只放业务标识（name/id/count）；敏感字段由 audit.redact 兜底。
// C84：实现委托到 audit.logRequest 共享原语（agent/index.js 的 aiAudit 同源），此处仅保留签名。
function auditReq(req, action, resourceType, resourceId, detail) {
  return require('./audit').logRequest(req, action, resourceType, resourceId, detail);
}

// 判断是否需要基于 IP 解析指纹，并返回检测结果
//
// C193 真缺陷（A 类，双口径）：本函数旧实现在 **proxy 为 null 时直接 return null** ——
// 于是「新建配置（还没填代理）」或「代理未填」时，预览/编辑器把「基于 IP」的时区、语言、
// 经纬度全部落到指纹池随机值（每次换 seed 就换一个国家），而真实启动走的
// browserManager.resolveLaunchIpGeo 无代理时**会解解析本机出口、失败则阻断启动**。
// 同一语义两套行为 ⇒ 预览看到的和跑起来的是两个指纹（也正是「右侧各国乱跳」的来源）。
// 现在两条路径统一委托 fp/ipGeo.js；本函数只保留「拿 geo」的旧签名，另暴露详细状态供 UI 明示。
//
// C250：opts.budgetMs —— 出口探测预算（毫秒）。「体检/预览」是用户主动点击的动作，
// 代理不可用时不必拖满启动路径的 30s（实测「环境体检」单次点击耗时 38.5s，界面像卡死）。
// 不传则用启动路径的默认预算（行为不变）。
async function resolveIpGeoDetailed(override, proxy, opts) {
  const o = opts || {};
  try {
    return await ipGeoResolve.resolveForOverride(override, proxy, {
      strict: false,
      cache: true,
      budgetMs: o.budgetMs,
    });
  } catch (e) {
    return { geo: null, status: 'unresolved', error: String(e.message || e).slice(0, 300), reason: 'exception', ip: null };
  }
}

async function resolveIpGeo(override, proxy) {
  const r = await resolveIpGeoDetailed(override, proxy);
  return r.geo;
}

// STEP 0.5 §2.4：CORS 白名单化。此前为 cors()（= Access-Control-Allow-Origin: *），
// 任意站点都能跨域读写本机服务。默认只放通本机前端（含 Vite dev server 5173）。
const DEFAULT_ORIGINS = [
  `http://localhost:${PORT}`,
  `http://127.0.0.1:${PORT}`,
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];
const CORS_ORIGINS = (process.env.FPB_CORS_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const ALLOWED_ORIGINS = CORS_ORIGINS.length ? CORS_ORIGINS : DEFAULT_ORIGINS;

app.use(cors({
  origin(origin, cb) {
    // 无 Origin 头：同源请求 / 服务端代理 / curl，放行（由鉴权中间件负责身份判定）
    if (!origin) return cb(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return cb(null, true);
    return cb(null, false);
  },
  credentials: true,
}));
app.use(express.json({ limit: '5mb' }));

// ---------------- Profiles ----------------
const router = express.Router();

// CAP-C1：Profile 构建共享入口 —— 单建（POST /profiles）与批量导入（/profiles/import）
// 走同一套默认值 / 指纹生成，杜绝两套构造逻辑漂移。
// CAP-A1：支持 templateId —— 模板基线合并（显式 input 覆盖模板，模板覆盖全局默认），
// 模板可见性走同一 workspace 归属守卫。
async function buildNewProfile(input, user) {
  let tpl = null;
  if (input.templateId) {
    tpl = fpTemplates.getTemplates().find((t) => t.id === input.templateId) || null;
    if (!tpl) { const e = new Error('模板不存在: ' + input.templateId); e.status = 404; throw e; }
    if (!identity.canAccessResource(user, tpl, 'profile:use')) { const e = new Error('无权使用该模板（跨工作区）'); e.status = 403; throw e; }
  }
  const eff = fpTemplates.mergeTemplateIntoInput(input, tpl);
  const id = 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const profile = {
    id,
    name: eff.name || '未命名配置',
    group: eff.group || 'default',
    tags: eff.tags || [],
    notes: eff.notes || '',
    seed: eff.seed || id,
    headless: eff.headless === false ? false : true, // 默认无头（网页查看）；选"有界面"才弹窗
    proxyMode: eff.proxyMode === 'saved' || eff.proxyMode === 'none' || eff.proxyMode === 'inline' ? eff.proxyMode : 'inline',
    proxyId: eff.proxyMode === 'saved' ? (eff.proxyId || null) : null,
    // CAP-B1：自动轮换开关必须落盘（否则创建时传入恒被丢弃，显式/启动轮换全部失效）
    proxyAutoRotate: eff.proxyAutoRotate === true,
    proxyInline: eff.proxyMode === 'inline' ? (eff.proxyInline || null) : null,
    os: eff.os || 'Windows',
    browser: eff.browser || 'Chrome',
    startupUrls: eff.startupUrls || [],
    launchArgs: eff.launchArgs || [],
    launchBehavior: eff.launchBehavior || {
      restoreLastSession: false,
      blockVideo: false,
      blockImages: false,
      blockImagesThresholdKB: 10,
      clearCacheOnLaunch: false,
      cacheClearMode: 'none',
      clearCookies: false,
    },
    lastSessionUrls: eff.lastSessionUrls || [],
    fingerprintOverride: eff.fingerprintOverride || {},
    // C271：自动浏览任务链接池配置（默认关闭）+「仅首次打开环境时执行」的执行标记
    autoBrowse: autoBrowse.normalizeConfig(eff.autoBrowse),
    hasExecuted: false,
    templateId: eff.templateId || null,
    // CAP-A1：创建时对模板的显式覆盖键清单（模板自检的漂移豁免依据——
    // 之后任何绕过模板流程的 override 改动都会被 template check 判为漂移）
    templateOverrides: tpl ? Object.keys(input.fingerprintOverride || {}) : undefined,
    fingerprint: null,
    createdAt: Date.now(),
    ...identity.stamp(user), // CAP-O1：workspaceId + createdBy/updatedBy 归属盖章
  };
  // 生成并缓存指纹（把 profile 级 os/browser 合并进 override）
  const mergedOverride = { os: profile.os, browser: profile.browser, ...profile.fingerprintOverride };
  const ipGeo = await resolveIpGeo(mergedOverride, resolveProxy(profile, db.getProxies()));
  profile.fingerprint = generateFingerprint(seedFromProfile(profile), mergedOverride, ipGeo);
  return profile;
}

router.get('/profiles', (req, res) => {
  // C245：运行态用**批量判定**（一次进程枚举）而不是逐环境探测 ——
  // 逐个调 isRunning 会对每个环境做一次进程存活探测，几十个环境 + 5s 轮询下开销明显。
  const all = db.getProfiles();
  const runningMap = browserManager.isRunningBatch(all.map((p) => p.id));
  const list = all.map((p) => ({ ...p, running: !!runningMap[p.id], vault: vault.getMaskedSummary(p.id) }));
  // CAP-O1：列表按身份过滤（模式 A 下恒等于本地用户视角，行为不变）
  res.json(identity.filterByWorkspace(list, req.identityUser));
});

router.post('/profiles', async (req, res) => {
  // CAP-O2：创建属管理能力（与 import 一致）——MEMBER（仅 profile:use）不可创建
  const u = req.identityUser;
  try { identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'profile:manage'); }
  catch (e) { return res.status(e.status || 403).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e) }); }
  try {
    // CAP-A1：buildNewProfile 可能抛 404（模板不存在）/ 403（跨工作区模板）——
    // async handler 的 rejection Express 不接，必须显式 try/catch，否则请求悬挂超时
    const profile = await buildNewProfile(req.body || {}, u);
    db.upsertProfile(profile);
    auditReq(req, 'profile.create', 'profile', profile.id, { name: profile.name });
    res.json(profile);
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

// CAP-A1：批量建号——同一模板基线 + 每号独立 seed（「同形不同样」：稳定字段由模板钉住，
// 噪声字段由各 profile 独立派生）。强制忽略调用方传入的 seed，杜绝整批克隆同一指纹。
router.post('/profiles/batch', async (req, res) => {
  const u = req.identityUser;
  try {
    identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'profile:manage');
    const body = req.body || {};
    const count = Number(body.count);
    if (!Number.isInteger(count) || count < 1 || count > fpTemplates.BATCH_MAX) {
      throw fpTemplates.err400('count 必须是 1-' + fpTemplates.BATCH_MAX + ' 的整数');
    }
    const namePrefix = String(body.namePrefix || '批量配置').slice(0, 60);
    const created = [];
    const errors = [];
    for (let i = 0; i < count; i++) {
      try {
        const profile = await buildNewProfile({
          ...body,
          name: namePrefix + ' ' + (i + 1),
          group: body.group || 'batch',
          seed: undefined, // 强制独立 seed
        }, u);
        db.upsertProfile(profile);
        created.push({ id: profile.id, name: profile.name, seed: profile.seed });
      } catch (e) {
        errors.push({ index: i, error: String(e.message || e).slice(0, 160) });
      }
    }
    auditReq(req, 'profile.batch_create', 'profile', null, { count: created.length, templateId: body.templateId || null, failed: errors.length });
    res.json({ ok: true, createdCount: created.length, created, errors });
  } catch (e) {
    res.status(e.status || 400).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e).slice(0, 200) });
  }
});

// CAP-C1：批量导出。?ids=a,b,c（逐 id 校验可见性，任一不可访问整体 403——授权不 fail-open）；
// 不带 ids → 导出当前身份可见的全部。导出文件剥离指纹缓存（导入按 seed 重算）与归属字段（导入方重新盖章）；
// 保留 seed（指纹连续性）。Vault 凭据与 Profile 天然隔离（CAP-O1 §7），不在导出文件内。
router.get('/profiles/export', (req, res) => {
  const all = db.getProfiles();
  const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean);
  let selected;
  if (ids.length) {
    selected = [];
    for (const id of ids) {
      const p = all.find((x) => x.id === id);
      if (!p) return res.status(404).json({ ok: false, error: 'profile 不存在: ' + id });
      if (!identity.canAccessResource(req.identityUser, p, 'profile:use')) {
        return res.status(403).json({ ok: false, error: '无权导出 profile: ' + id });
      }
      selected.push(p);
    }
  } else {
    selected = identity.filterByWorkspace(all, req.identityUser);
  }
  const profiles = selected.map((p) => {
    const { fingerprint, workspaceId, createdBy, updatedBy, ...rest } = p;
    return rest;
  });
  res.setHeader('Content-Disposition', 'attachment; filename="fpb-profiles-export.json"');
  auditReq(req, 'profile.export', 'profile', null, { count: profiles.length, ids: profiles.map((p) => p.id) });
  res.json({ format: 'fpb-profiles', version: 1, exportedAt: new Date().toISOString(), count: profiles.length, profiles });
});

// CAP-C1：批量导入。创建属管理能力（profile:manage）——MEMBER（仅 profile:use）不可导入。
// 新 id / 重新盖章 / 名称冲突去重（不静默覆盖）；单条失败不影响其余（逐条 fail-open）。
router.post('/profiles/import', async (req, res) => {
  const u = req.identityUser;
  if (!u) return res.status(401).json({ ok: false, error: '未登录' });
  try {
    identity.assertCan(u.id, u.currentWorkspaceId, 'profile:manage');
  } catch (e) {
    return res.status(e.status || 403).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
  const body = req.body || {};
  const items = Array.isArray(body.profiles) ? body.profiles : Array.isArray(body) ? body : null;
  if (!items || !items.length) return res.status(400).json({ ok: false, error: 'profiles 数组必填' });
  if (items.length > 200) return res.status(400).json({ ok: false, error: '单次导入上限 200 条' });
  const existingNames = new Set(identity.filterByWorkspace(db.getProfiles(), u).map((p) => p.name));
  const imported = [];
  const errors = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    try {
      let name = String(item.name || '导入配置').slice(0, 120);
      if (existingNames.has(name)) {
        name = name + ' (导入)';
        let n = 2;
        while (existingNames.has(name)) { name = name.replace(/ \(导入\)( \d+)?$/, '') + ' (导入) ' + n; n++; }
      }
      existingNames.add(name);
      const profile = await buildNewProfile({ ...item, name }, u);
      db.upsertProfile(profile);
      imported.push({ id: profile.id, name: profile.name, sourceId: item.id || null });
    } catch (e) {
      errors.push({ index: i, error: String(e.message || e).slice(0, 160) });
    }
  }
  auditReq(req, 'profile.import', 'profile', null, { count: imported.length, failed: errors.length });
  res.json({ ok: true, importedCount: imported.length, imported, errors });
});

// Profile 运行态快照（C20）：全部运行中 Profile 的实时信息（C20 前用户只能看到 running 布尔）。
// 注意必须注册在 /profiles/:id 之前，否则 'runtime' 会被当作 id 吞掉。
router.get('/profiles/runtime', (req, res) => {
  const nameById = new Map(db.getProfiles().map((p) => [p.id, p.name]));
  const snapshots = browserManager.runtimeSnapshots().map((s) => ({ ...s, name: nameById.get(s.profileId) || s.profileId }));
  res.json({ profiles: snapshots, at: Date.now() });
});

// C189：孤儿环境目录清点（只读）。
// 「孤儿」＝ profilesRoot 下的直接子目录 − 库内 profile id 全量集合。历史上删除只删库记录
// 不删目录，堆出过 1181 个目录 / 约 16 GB 无 UI 入口的残留，故给一个可持续的出口。
// 注意必须注册在 /profiles/:id 之前，否则 'orphans' 会被当作 id 吞掉。
function listProfileDirs() {
  try {
    return fs.readdirSync(browserManager.PROFILES_ROOT, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch (e) {
    return []; // 目录还不存在＝没有任何环境数据，等同「无孤儿」
  }
}

router.get('/profiles/orphans', (req, res) => {
  const r = profilesOrphans.scanOrphans({
    identityUser: req.identityUser,
    db,
    assertCan: identity.assertCan,
    listProfileDirs,
  });
  res.status(r.status).json(r.body);
});

// C242：推进待清理队列（跨请求增量删除）。前端在删除环境后循环调用，
// 直到 remaining 归零；也可用它单独回收「库里已删、目录还在」的历史残留。
// 必须注册在 /profiles/:id 之前，否则 'cleanup-queue' 会被当作 id 吞掉。
// C248：async —— 清理走 Windows 回收站（Shell API），是异步操作。
router.post('/profiles/cleanup-queue', (req, res) => {
  try {
    try {
      identity.assertCan(req.identityUser && req.identityUser.id,
        req.identityUser && req.identityUser.currentWorkspaceId, 'profile:manage');
    } catch (e) {
      return res.status(e.status || 403).json({ ok: false, error: String(e.message || e).slice(0, 120) });
    }
    const budget = Math.max(1, Math.min(200, Number((req.body || {}).budget) || PROFILE_CLEANUP_BUDGET));
    const r = drainCleanupQueue(budget);
    // C250：这是**真删本地文件**的 mutation ⇒ 必须有审计（此前零审计，C83 守护对账失败）。
    // 审计要素：删了多少个目录 / 还剩多少目录 / 真实残留文件数（供事后追责与复盘）。
    auditReq(req, 'profile.cleanup_queue', 'profile', null, {
      budget, deleted: r.deleted, remaining: r.remaining, pendingFiles: r.pendingFiles,
    });
    // C247：pendingFiles = 真实残留文件数（remaining 是「还有几个目录没清完」，
    // 两者语义不同，前端要报的是文件数）。
    res.json({
      ok: true, deleted: r.deleted, remaining: r.remaining, pendingFiles: r.pendingFiles,
      pending: deletedProfilesQueue.list().slice(0, 50),
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

// C82：浮动 async handler 守卫（Express 4 不接 rejection → 任何 await 抛错 = 请求悬挂至超时）。
// 与 C65 cookie 两路由同族，本轮水平复审全量清退：路由层永远回 JSON，不悬挂。
router.get('/profiles/:id', async (req, res) => {
  try {
    const p = db.getProfile(req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
    const mergedOverride = { os: p.os, browser: p.browser, ...p.fingerprintOverride };
    const geoState = await resolveIpGeoDetailed(mergedOverride, resolveProxy(p, db.getProxies()));
    // C193：解析失败时**不覆盖**库里已有的指纹。旧实现在这里必定落库一份「池随机」指纹，
    // 等于把"基于 IP"伪装成成功，与启动态（严格解析或阻断）彻底脱节。
    if (geoState.status === 'ok' || geoState.status === 'not-needed') {
      p.fingerprint = generateFingerprint(seedFromProfile(p), mergedOverride, geoState.geo);
      db.upsertProfile(p);
    } else if (!p.fingerprint) {
      p.fingerprint = generateFingerprint(seedFromProfile(p), mergedOverride, null);
      db.upsertProfile(p);
    }
    res.json({
      ...p,
      running: browserManager.isRunning(p.id),
      vault: vault.getMaskedSummary(p.id),
      ipGeoStatus: { status: geoState.status, error: geoState.error || null, ip: geoState.ip || null },
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

// Profile Integrity：按需体检（开发期排查"脏 Profile"，非阻塞）
//
// C250：本端点是**用户主动点击**的动作 ⇒ 出口探测用短预算（默认 12s，可由
// FPB_PROFILE_INTEGRITY_BUDGET_MS 调整），不必拖满启动路径的 30s。
// 编排逻辑抽到 server/profileIntegrity.js（可离线守护），本路由只做接线与权限。
router.get('/profiles/:id/integrity', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  try {
    const out = await profileIntegrity.runProfileIntegrity({
      profile: p,
      proxyForProfile: resolveProxy(p, db.getProxies()),
      budgetMs: profileIntegrityBudgetMs(),
      deps: {
        resolveIpGeoDetailed,
        resolveEgressGeo: (proxy, opts) => ipGeoResolve.resolveEgressGeo(proxy, opts),
        generateFingerprint,
        seedFromProfile,
        alignUaToEngine,
        runIntegrityCheck,
        getChromeVersion: () => browserManager.getChromeVersion(),
        proxies: db.getProxies(),
      },
    });
    // C250：把出口解析的真实失败原因带回前端（凭据过期 / 不可达…），
    // 否则用户只看到「出口 IP 地理未解析」这种无指向性的告警。
    res.json({ id: p.id, ...out.report, ipGeoStatus: out.ipGeoStatus });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});

router.put('/profiles/:id', async (req, res) => {
  try {
    const p = db.getProfile(req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardProfile(res, req.identityUser, p, 'profile:manage')) return;
  // C271：自动浏览设置校验（停留时间上限不得小于下限等）—— 非法直接 400，不落库
  if (req.body.autoBrowse !== undefined) {
    const abErrs = autoBrowse.validateConfig(req.body.autoBrowse);
    if (abErrs.length) return res.status(400).json({ ok: false, error: abErrs.join('；') });
  }
  if (req.body.regenerateSeed) {
    p.seed = 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
  }
  // C192：代理相关字段（模式 / 具体代理 / 内联地址凭据）变化必须让用户看得见。
  // 代理是 Chromium 的启动参数，改配置不会热连到运行中的实例——旧行为静默保存成功，
  // 页面继续走已失效的旧代理。这里在落库前取旧签名，落库后比对并回传 restartRequired。
  const prevProxySig = browserManager.proxySignature(browserManager.proxySourceOf(p, db.getProxies()));
  const mode = req.body.proxyMode === 'saved' || req.body.proxyMode === 'none' || req.body.proxyMode === 'inline' ? req.body.proxyMode : p.proxyMode;
  Object.assign(p, {
    name: req.body.name ?? p.name,
    group: req.body.group ?? p.group,
    tags: req.body.tags ?? p.tags,
    notes: req.body.notes ?? p.notes,
    seed: req.body.seed ?? p.seed,
    headless: req.body.headless ?? p.headless,
    proxyMode: mode,
    proxyId: mode === 'saved' ? (req.body.proxyId !== undefined ? req.body.proxyId : p.proxyId) : null,
    proxyAutoRotate: req.body.proxyAutoRotate === undefined ? (p.proxyAutoRotate === true) : req.body.proxyAutoRotate === true,
    proxyInline: mode === 'inline' ? (req.body.proxyInline !== undefined ? req.body.proxyInline : p.proxyInline) : null,
    os: req.body.os ?? p.os,
    browser: req.body.browser ?? p.browser,
    startupUrls: req.body.startupUrls ?? p.startupUrls,
    launchArgs: req.body.launchArgs ?? p.launchArgs,
    launchBehavior: req.body.launchBehavior ?? p.launchBehavior,
    // C223：单环境是否「启动后自动养 Cookie」（缺省=开；只有显式 false 才关）。
    autoWarmup: req.body.autoWarmup === undefined ? p.autoWarmup : req.body.autoWarmup !== false,
    fingerprintOverride: req.body.fingerprintOverride ?? p.fingerprintOverride,
    // C271：自动浏览设置 + 「仅首次」执行标记（hasExecuted 可由前端显式重置）
    autoBrowse: req.body.autoBrowse !== undefined ? autoBrowse.normalizeConfig(req.body.autoBrowse) : (p.autoBrowse || autoBrowse.normalizeConfig(null)),
    hasExecuted: req.body.hasExecuted !== undefined ? !!req.body.hasExecuted : p.hasExecuted,
  });
  const mergedOverride = { os: p.os, browser: p.browser, ...p.fingerprintOverride };
  const geoState = await resolveIpGeoDetailed(mergedOverride, resolveProxy(p, db.getProxies()));
  // C193：保存配置本身绝不被网络阻断（用户只是改配置），但绝不能把「池随机」当「基于 IP」落库。
  if (geoState.status === 'ok' || geoState.status === 'not-needed') {
    p.fingerprint = generateFingerprint(seedFromProfile(p), mergedOverride, geoState.geo);
  } else if (!p.fingerprint) {
    p.fingerprint = generateFingerprint(seedFromProfile(p), mergedOverride, null);
  }
  p.updatedBy = req.identityUser ? req.identityUser.id : p.updatedBy; // CAP-O1：归属审计
  db.upsertProfile(p);
  auditReq(req, 'profile.update', 'profile', p.id, { name: p.name });
  const proxyChanged = prevProxySig !== browserManager.proxySignature(browserManager.proxySourceOf(p, db.getProxies()));
  // restartRequired 语义：代理已变更且实例仍在跑 —— 点一次「启动」会自动重建（无需先手动停止）
  const restartRequired = proxyChanged && browserManager.isRunning(p.id);
  res.json({
    ...p,
    proxyChanged,
    restartRequired,
    // C193：把「基于 IP」的解析状态显式回传（前端必须能区分"真的按 IP 生成了"与"没解析到"）
    ipGeoStatus: { status: geoState.status, error: geoState.error || null, ip: geoState.ip || null },
  });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

router.post('/profiles/:id/duplicate', async (req, res) => {
  try {
    const p = db.getProfile(req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardProfile(res, req.identityUser, p, 'profile:manage')) return;
  const id = 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const copy = JSON.parse(JSON.stringify(p));
  copy.id = id;
  copy.name = p.name + ' 副本';
  copy.seed = id;
  copy.lastSessionUrls = [];
  const copyOverride = { os: copy.os, browser: copy.browser, ...copy.fingerprintOverride };
  const ipGeo = await resolveIpGeo(copyOverride, resolveProxy(copy, db.getProxies()));
  copy.fingerprint = generateFingerprint(seedFromProfile(copy), copyOverride, ipGeo);
  copy.createdAt = Date.now();
  copy.workspaceId = p.workspaceId; // 副本留在源工作区
  copy.createdBy = req.identityUser ? req.identityUser.id : copy.createdBy; // CAP-O1：归属审计
  db.upsertProfile(copy);
  auditReq(req, 'profile.duplicate', 'profile', copy.id, { sourceId: p.id, name: copy.name });
  res.json(copy);
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

// C185：「全部环境 → 全部删除」。
// 策略（能力闸 / 确认令牌 / 授权 fail-closed / close→vault→db 顺序 / O(1) 落盘）全在
// server/profilesBulkDelete.js —— 路由只做转发与审计落点，好让这些不可逆面的闸门
// 能被离线守护**真实执行**（test_c185），而不是靠 grep 断言源码文本。
router.delete('/profiles', async (req, res) => {
  const r = await profilesBulkDelete.runBulkDelete({
    identityUser: req.identityUser,
    body: req.body,
    db,
    vault,
    browserManager,
    assertCan: identity.assertCan,
    filterByWorkspace: identity.filterByWorkspace,
    removeProfileData: browserManager.deleteProfileData, // C189：body.deleteFiles 为 true 时清盘
    removeProfileDataAsync: browserManager.deleteProfileDataAsync, // C248：优先送回收站
  });
  try {
    if (r.audit) auditReq(req, r.audit.action, r.audit.resourceType, r.audit.resourceId, r.audit.detail);
  } catch (e) {
    console.warn('[bulk-delete] 审计落点失败(已忽略):', e.message);
  }
  res.status(r.status).json(r.body);
});

// C189：清理孤儿环境目录（不可逆面，但只碰「库里没有」的目录）。
// 必须注册在 /profiles/:id 之前，否则 'orphans' 会被当作 id 吞掉。
// C248：async —— 清理走 Windows 回收站（Shell API），是异步操作。
router.delete('/profiles/orphans', (req, res) => {
  const r = profilesOrphans.runPurgeOrphans({
    identityUser: req.identityUser,
    body: req.body,
    db,
    assertCan: identity.assertCan,
    listProfileDirs,
    deleteProfileData: browserManager.deleteProfileData,
    deleteProfileDataAsync: browserManager.deleteProfileDataAsync,
  });
  try {
    if (r.audit) auditReq(req, r.audit.action, r.audit.resourceType, r.audit.resourceId, r.audit.detail);
  } catch (e) {
    console.warn('[purge-orphans] 审计落点失败(已忽略):', e.message);
  }
  res.status(r.status).json(r.body);
});

// C242：safe-delete 的门槛按**单次请求内累计删除数**计（50）⇒ 一个请求内累计超限必被拦，
// 光「分批」无济于事。真正的解法是**跨请求增量**：本次删不完的目录入队，
// 之后每次删除操作都顺带推进队列（用户无需额外动作），或由前端显式调用清理接口。
// 单次删除预算取 45（留在 50 以内留余量）。
const PROFILE_CLEANUP_BUDGET = 45;

// C248：改为 async —— 回收站路径（Shell API 移动）不受 safe-delete 批量计数约束。
function drainCleanupQueue(budget) {
  let deleted = 0;
  const pending = deletedProfilesQueue.list();
  for (const item of pending) {
    if (deleted >= budget && deleted > 0) break;
    try {
      // C242：dir 传队列里记的路径（回收区里的残留目录），否则找不到它
      // C248：走异步版（优先送 Windows 回收站；失败自动回退逐文件增量删除）
      const r = browserManager.deleteProfileDataAsync(item.id, { budget: budget - deleted, dir: item.path });
      deleted += (r && r.deleted) || 0;
      if (r && r.removed) deletedProfilesQueue.dequeue(item.id);
    } catch (e) {
      // 文件被占用 / 被安全策略拦下 ⇒ 保留在队列里，下次再试（不丢任务）
    }
  }
  // C247：同时报告**残留文件数**（真实数字）与**待清理目录数**。
  // 此前只返回目录数，前端把它当文件数报 ⇒ 用户看到「仍有 1 个文件待回收」
  // 而实际可能还剩几百个文件（语义误导）。
  const pendingItems = deletedProfilesQueue.list();
  let pendingFiles = 0;
  for (const item of pendingItems) {
    try {
      if (item.path && fs.existsSync(item.path)) pendingFiles += browserManager.countFilesIn(item.path);
    } catch (e) { /* 统计失败不影响清理本身 */ }
  }
  return { deleted, remaining: pendingItems.length, pendingFiles };
}

// C242：删除环境的本地目录。返回 partial 时把目录入队，后续请求继续删。
router.delete('/profiles/:id', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:manage')) return;
  // C189：可选「同时删除本地数据文件」（Cookie / LocalStorage / 缓存 / 登录态）。
  // 默认 false ＝ 沿用旧行为（只删库记录）。UI 上默认勾选，但服务端仍以此显式布尔为准。
  const deleteFiles = !!(req.body && req.body.deleteFiles === true);
  try {
    // C249：必须 **await** 关闭浏览器 —— `close()` 是 async（要关 context、杀进程树），
    // 旧代码没 await ⇒ 浏览器还没退完就开始清盘 ⇒ 目录仍被占用
    // ⇒ 回收站搬不动、回退逐文件删除又被批量门槛拦 ⇒ 报「删不掉」。
    // 实测：删除一个正在运行的环境，286/310 文件失败。
    if (browserManager.isRunning(req.params.id)) {
      await browserManager.close(req.params.id);
      // 给 Chrome 进程树一点退出时间（context.close 后子进程可能还占着目录锁）
      await new Promise((r) => setTimeout(r, 400));
    }
    try { vault.deleteProfileSecrets(req.params.id); }
    catch (e) { console.warn('[delete] vault 清理失败(已忽略):', e.message); }
    // 清盘必须在 db 删除之前：记录一旦消失，UI 就再也定位不到这个目录，删除失败只能退化成孤儿目录。
    // 失败 ⇒ 409 且**不删库记录**，用户可关掉浏览器后重试，或取消勾选改为只删记录。
    let cleanupPending = 0;
    if (deleteFiles) {
      // ① 先顺带推进历史待清理队列（预算优先花在旧任务上，避免积压）
      let budget = PROFILE_CLEANUP_BUDGET;
      try {
        const drained = drainCleanupQueue(budget);
        budget -= drained.deleted;
      } catch (e) { /* 队列推进失败不影响本次删除 */ }
      // ② 删当前环境
      try {
        const r = browserManager.deleteProfileDataAsync(req.params.id, { budget });
        if (r && r.partial) {
          // 一次删不完 ⇒ 入队，后续请求接着删（C242：跨 turn 增量）
          // 队列记的是**回收区路径**（若已改名成功），不是原 profile 目录。
          deletedProfilesQueue.enqueue(req.params.id, r.trashPath || r.path);
          cleanupPending = r.remaining;
        }
      } catch (e) {
        const msg = String(e.message || e);
        // C241：区分两种失败原因 —— 「文件真被占用」与「被安全批量门槛拦下」。
        // 旧实现一律报「可能仍被浏览器进程占用」，把安全策略问题说成了占用问题，
        // 用户于是去停浏览器（没用）—— 真因是单次删除文件数超过上限。
        // C248：⚠ 正则必须覆盖 safe-delete 的**实际消息形态**：
        //   实测样本是 `[safe-delete] 操作失败: ERROR ...`（**连字符**），
        //   而守卫的标记是 `[safe-delete][SAFE_DELETE_BULK_CONFIRM_REQUIRED]`
        //   （safe-delete 连字符 + SAFE_DELETE 下划线两种形态都可能出现）。
        //   旧正则只有 `SAFE_DELETE`（下划线）⇒ 连字符形态命中不了
        //   ⇒ 批量拦截仍被误报成「浏览器占用」。两种写法都列上。
        const bulk = /safe[-_]delete|BULK|批量|CONFIRM_REQUIRED|SAFE_DELETE/i.test(msg);
        console.warn('[delete] 本地数据目录清理失败:', msg);
        return res.status(409).json({
          ok: false,
          error: bulk ? 'BULK_DELETE_BLOCKED' : 'FILES_IN_USE',
          detail: bulk
            ? '本地数据目录删除被安全批量策略拦下（单次删除的文件数有上限）：「' + msg.slice(0, 160) + '」。'
              + '该环境未被删除。请稍后重试，或取消勾选「同时删除本地文件」只删除记录（本地目录可单独清理）。'
            : '本地数据目录删除失败（可能仍被浏览器进程占用）：「' + msg.slice(0, 120) + '」。'
              + '该环境未被删除，请先停止浏览器后重试，或取消勾选「同时删除本地文件」。',
        });
      }
    }
    db.deleteProfile(req.params.id);
    auditReq(req, 'profile.delete', 'profile', req.params.id, {
      name: p.name, deleteFiles,
      cleanupPending: cleanupPending,   // C242：还有多少文件待清理（跨请求续删）
    });
    res.json({ ok: true, deleteFiles, cleanupPending, cleanupQueue: deletedProfilesQueue.count() });
  } catch (e) {
    console.error('[delete] 失败:', e);
    res.status(500).json({ error: e.message || '删除失败' });
  }
});

// C242：推进待清理队列的路由注册在下方 orphans 段之后（早于 /profiles/:id，避免被当作 id 吞掉）。


// 仅生成指纹预览（不落库），供编辑器实时预览
router.post('/profiles/preview-fp', async (req, res) => {
  try {
    const seed = req.body.seed || 'preview';
    const override = req.body.fingerprintOverride || {};
    const geoState = await resolveIpGeoDetailed(override, resolveProxy({ proxyId: req.body.proxyId, proxyInline: req.body.proxyInline }, db.getProxies()));
    const fp = generateFingerprint(seed, override, geoState.geo);
    // C193：ipGeoStatus 是预览可信度的唯一判据 —— status='unresolved' 表示「基于 IP」没解析到，
    // 本次预览的时区/语言/坐标来自指纹池（每次换种子都会变），与真实运行态不同。
    res.json({
      ...fp,
      ipGeoStatus: { status: geoState.status, error: geoState.error || null, ip: geoState.ip || null },
    });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

router.use('/', (req, res, next) => next());

// ---------------- 浏览器内核版本（C194） ----------------
// 读状态：任意成员（只读）；强制检测 / 触发更新：profile:manage（影响整机所有环境的引擎）。
// 更新动作只调用系统自带 Google Update，绝不下载/执行第三方二进制。
router.get('/system/engine', async (req, res) => {
  try {
    res.json(await engineInfo.getStatus({ force: req.query.force === '1' }));
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

router.post('/system/engine/check', async (req, res) => {
  try {
    const u = req.identityUser;
    identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'profile:use');
    const st = await engineInfo.checkNow();
    // C83 口径：会写 engine-status.json 的路由属 mutation，必须留审计
    auditReq(req, 'system.engine_check', 'system', 'engine', {
      current: st.current, latest: st.latest, error: st.error ? String(st.error).slice(0, 120) : null,
    });
    res.json(st);
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e).slice(0, 200) });
  }
});

router.post('/system/engine/update', async (req, res) => {
  try {
    const u = req.identityUser;
    identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'profile:manage');
    // C226：代劳通道（schtasks 系统更新任务）只能由用户显式要求 —— 默认绝不自己开计划任务。
    // 成因见 engineInfo.js：在受限环境里启动 schtasks 会把整个服务进程树带走，
    // 于是「点一次触发更新」= 后端消失。默认改为回报 canRetryViaTask，由界面上第二步执行。
    const viaTask = !!(req.body && req.body.viaTask);
    const r = await engineInfo.triggerUpdate({ viaTask });
    // C225：失败可归因（non_admin/locked/unknown），审计要能区分，否则排障只能看 UI
    auditReq(req, 'system.engine_update', 'system', 'engine', {
      ok: r.ok, via: r.via, pending: !!r.pending, reason: r.reason || null, code: r.code === undefined ? null : r.code,
      viaTask: !!viaTask, canRetryViaTask: !!r.canRetryViaTask,
    });
    res.status(r.ok ? 200 : 400).json(r);
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e).slice(0, 200) });
  }
});

// ---------------- Fingerprint Templates (CAP-A1) ----------------
// workspace-scoped：创建/改/删 = profile:manage；读 = 任意成员（filterByWorkspace）。
// GET /templates/:id/check 必须声明在 /templates/:id 之前（C1 教训：防 :id 吞子路径）。
const templateRouter = express.Router();
templateRouter.get('/templates', (req, res) => {
  res.json(identity.filterByWorkspace(fpTemplates.getTemplates(), req.identityUser));
});
templateRouter.post('/templates', (req, res) => {
  const u = req.identityUser;
  try {
    identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'profile:manage');
    const tpl = { ...fpTemplates.createTemplate(req.body || {}), ...identity.stamp(u) };
    fpTemplates.saveTemplates(fpTemplates.getTemplates().concat(tpl));
    auditReq(req, 'template.create', 'fp_template', tpl.id, { name: tpl.name });
    res.status(201).json(tpl);
  } catch (e) {
    res.status(e.status || 400).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e).slice(0, 200) });
  }
});
// 模板级一致性自检：对该模板名下全部可见 profile 跑 integrity 体检并聚合
templateRouter.get('/templates/:id/check', (req, res) => {
  const tpl = fpTemplates.getTemplates().find((t) => t.id === req.params.id);
  if (!tpl) return res.status(404).json({ error: 'not found' });
  if (!guardResource(res, req.identityUser, tpl, 'profile:use')) return;
  const profiles = identity.filterByWorkspace(db.getProfiles(), req.identityUser).filter((p) => p.templateId === tpl.id);
  const engineVersion = browserManager.getChromeVersion();
  const details = profiles.map((p) => {
    try {
      // 自检不做网络依赖（ipGeo=null）：模板体检关注配置一致性，而非出口环境
      const mergedOverride = { os: p.os, browser: p.browser, ...p.fingerprintOverride };
      const fp = generateFingerprint(seedFromProfile(p), mergedOverride, null);
      if (engineVersion && fp.userAgent && /Chrome\/\d+(\.\d+)*/.test(fp.userAgent)) {
        fp.userAgent = alignUaToEngine(fp.userAgent, engineVersion); // C198 冻结格式，与 launch 同一实现
      }
      const report = runIntegrityCheck(p, { fp, engineVersion, proxies: db.getProxies() });
      const failed = report.results.filter((r) => !r.ok).map((r) => r.area + ': ' + r.msg);
      // CAP-A1 模板契约漂移检测：模板钉住的键若与 profile 当前 override 不一致、
      // 且不在创建时显式覆盖清单（templateOverrides）内 → 判漂移（生成器会对非法值
      // 静默回退，fp 层面抓不到，必须在契约层比对）
      const exempt = new Set(p.templateOverrides || []);
      const drift = Object.keys(tpl.fingerprintOverride || {})
        .filter((k) => JSON.stringify((p.fingerprintOverride || {})[k]) !== JSON.stringify(tpl.fingerprintOverride[k]) && !exempt.has(k));
      if (drift.length) failed.push('template: 模板钉住键漂移(未经模板流程): ' + drift.join(','));
      return { profileId: p.id, name: p.name, pass: report.pass && drift.length === 0, status: report.pass && drift.length === 0 ? report.status : 'DRIFT', failed };
    } catch (e) {
      return { profileId: p.id, name: p.name, pass: false, status: 'ERROR', failed: [String(e.message || e).slice(0, 200)] };
    }
  });
  const passCount = details.filter((d) => d.pass).length;
  auditReq(req, 'template.check', 'fp_template', tpl.id, { checked: details.length, pass: passCount, warning: details.length - passCount });
  res.json({ templateId: tpl.id, checked: details.length, pass: passCount, warning: details.length - passCount, details });
});
templateRouter.get('/templates/:id', (req, res) => {
  const tpl = fpTemplates.getTemplates().find((t) => t.id === req.params.id);
  if (!tpl) return res.status(404).json({ error: 'not found' });
  if (!guardResource(res, req.identityUser, tpl, 'profile:use')) return;
  res.json(tpl);
});
templateRouter.put('/templates/:id', (req, res) => {
  try {
    const list = fpTemplates.getTemplates();
    const tpl = list.find((t) => t.id === req.params.id);
    if (!tpl) return res.status(404).json({ error: 'not found' });
    if (!guardResource(res, req.identityUser, tpl, 'profile:manage')) return;
    const body = { ...(req.body || {}) };
    ['id', 'workspaceId', 'createdBy'].forEach((k) => delete body[k]); // 防归属伪造
    fpTemplates.updateTemplate(tpl, body);
    tpl.updatedBy = req.identityUser ? req.identityUser.id : tpl.updatedBy;
    fpTemplates.saveTemplates(list);
    auditReq(req, 'template.update', 'fp_template', tpl.id, { name: tpl.name });
    res.json(tpl);
  } catch (e) {
    res.status(e.status || 400).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});
templateRouter.delete('/templates/:id', (req, res) => {
  const list = fpTemplates.getTemplates();
  const tpl = list.find((t) => t.id === req.params.id);
  if (!tpl) return res.status(404).json({ error: 'not found' });
  if (!guardResource(res, req.identityUser, tpl, 'profile:manage')) return;
  // 已引用该模板的 profile 保留 templateId（成为悬挂引用，指纹不受影响——生成只用 seed+override 快照）
  fpTemplates.saveTemplates(list.filter((t) => t.id !== req.params.id));
  auditReq(req, 'template.delete', 'fp_template', tpl.id, { name: tpl.name });
  res.json({ ok: true });
});

// ---------------- Proxy ----------------
// CAP-O2：proxy 升级为 workspace-scoped 资源——列表按身份过滤；创建需 profile:manage
// （与 Profile 一致）；改/删走统一归属守卫；响应不回显代理明文密码（落盘本就只存密文）。
const proxyRouter = express.Router();
proxyRouter.get('/proxies', (req, res) => res.json(identity.filterByWorkspace(db.getProxiesPublic(), req.identityUser)));
proxyRouter.post('/proxies', (req, res) => {
  const u = req.identityUser;
  try {
    identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'profile:manage');
    const list = db.getProxies();
    const proxy = {
      id: 'px_' + Date.now().toString(36),
      name: req.body.name || 'proxy',
      type: req.body.type || 'http',
      server: req.body.server,
      username: req.body.username || '',
      password: req.body.password || '',
      bypass: req.body.bypass || '',
      refreshUrl: req.body.refreshUrl || '',
    ipLookupChannel: req.body.ipLookupChannel || 'ipify',
    pool: proxyPool.normalizePool(req.body.pool), // CAP-B1：池标签（可选；轮换只在同池内进行）
    ...identity.stamp(u), // CAP-O2：workspaceId + createdBy/updatedBy 归属盖章
    };
    list.push(proxy);
    db.saveProxies(list); // 内部 vault.encrypt：FPB_MASTER_KEY 缺失时 fail-closed 抛错
    auditReq(req, 'proxy.create', 'proxy', proxy.id, { name: proxy.name, server: proxy.server, type: proxy.type });
    res.json({ ...proxy, password: proxy.password ? '••••••' : '' });
  } catch (e) {
    // STEP 14 修复：凭据加密拒绝（如 FPB_MASTER_KEY 缺失）等异常必须返回 JSON，不得裸 500 HTML
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});
proxyRouter.put('/proxies/:id', (req, res) => {
  try {
    const list = db.getProxies();
    const p = list.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardResource(res, req.identityUser, p, 'profile:manage')) return;
    const body = { ...(req.body || {}) };
    // 防归属/健康伪造：归属字段与健康档案均不受客户端控制（健康只能由 check 路由写入）
    ['id', 'workspaceId', 'createdBy', 'lastCheck', 'health'].forEach((k) => delete body[k]);
    // C81 防掩码回写（B 类）：GET 列表返回的 password 是 '••••••'+尾2 掩码（getProxiesPublic），
    // 客户端编辑表单回填该掩码后原样提交 → 此处若不拦截，掩码串会被 vault.encrypt 落盘
    // **永久覆盖真实密码**（下次连接代理 401，凭据静默损坏）。掩码开头 = 客户端未改密码 → 保留原值。
    if (typeof body.password === 'string' && body.password.indexOf('\u2022\u2022\u2022\u2022') === 0) delete body.password;
    if (body.pool !== undefined) body.pool = proxyPool.normalizePool(body.pool);
    Object.assign(p, body);
    p.updatedBy = req.identityUser ? req.identityUser.id : p.updatedBy;
    db.saveProxies(list);
    auditReq(req, 'proxy.update', 'proxy', p.id, { name: p.name });
    res.json({ ...p, password: p.password ? '••••••' : '' });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});
proxyRouter.delete('/proxies/:id', (req, res) => {
  try {
    const list = db.getProxies();
    const p = list.find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardResource(res, req.identityUser, p, 'profile:manage')) return;
    db.saveProxies(list.filter((x) => x.id !== req.params.id));
    auditReq(req, 'proxy.delete', 'proxy', p.id, { name: p.name });
    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});
proxyRouter.post('/proxies/:id/check', async (req, res) => {
  const list = db.getProxies();
  const p = list.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardResource(res, req.identityUser, p, 'profile:use')) return;
  try {
    const result = await withTimeout(
      checkProxy(p, { budgetMs: proxyCheckBudgetMs() }),
      Number(process.env.FPB_PROXY_CHECK_TIMEOUT_MS) || 20 * 1000, '代理检测'
    );
    proxyPool.recordCheck(p, result); // CAP-B1：健康档案（滑动窗口 + 连续计数）
    db.saveProxies(list);
    // C238：这个出口 IP 之前被哪个环境用过、哪天用的。**只查不写**——检测是观测不是使用，
    // 若把检测也记进历史，用户连点两次检测就会自我判成「复用」。
    const ipUsageInfo = result && result.ip
      ? ipUsage.lookup(result.ip, { workspaceId: req.identityUser ? req.identityUser.currentWorkspaceId : '' })
      : null;
    auditReq(req, 'proxy.check', 'proxy', p.id, { ok: !!result.ok, ip: result.ip || null, ipReused: !!(ipUsageInfo && ipUsageInfo.reused) });
    res.json({ ...result, health: proxyPool.metricsOf(p), ipUsage: ipUsageInfo });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});
// CAP-B1：池健康汇总（读 = 任意成员，按可见集过滤）
proxyRouter.get('/proxies/health', (req, res) => {
  const list = identity.filterByWorkspace(db.getProxiesPublic(), req.identityUser);
  const items = list.map((p) => ({
    id: p.id, name: p.name, pool: p.pool || null,
    server: p.server, type: p.type,
    ...proxyPool.metricsOf(p),
  }));
  const summary = { healthy: 0, unchecked: 0, degraded: 0, dead: 0 };
  items.forEach((x) => { summary[x.status] = (summary[x.status] || 0) + 1; });
  res.json({ ok: true, total: items.length, summary, items });
});

// CAP-B1：显式轮换——把 profile 的保存代理换到同池健康替补（profile:manage，因为改的是 profile）
proxyRouter.post('/proxies/rotate', async (req, res) => {
  const u = req.identityUser;
  try {
    const profileId = req.body && req.body.profileId;
    const p = db.getProfile(profileId);
    if (!p) return res.status(404).json({ error: 'profile not found' });
    if (!guardResource(res, u, p, 'profile:manage')) return;
    const proxies = db.getProxies();
    const decision = proxyPool.chooseRotation(p, proxies);
    if (!decision.rotate) {
      return res.json({ ok: true, rotated: false, reason: decision.reason });
    }
    const fromId = p.proxyId;
    p.proxyId = decision.to.id;
    p.updatedBy = u ? u.id : p.updatedBy;
    db.upsertProfile(p);
    auditReq(req, 'proxy.rotate', 'profile', p.id, { from: fromId, to: decision.to.id, reason: decision.reason });
    res.json({ ok: true, rotated: true, from: fromId, to: { id: decision.to.id, name: decision.to.name, pool: decision.to.pool || null } });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});

proxyRouter.post('/proxies/:id/check-geo', async (req, res) => {
  try {
    const p = db.getProxies().find((x) => x.id === req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardResource(res, req.identityUser, p, 'profile:use')) return;
    const result = await withTimeout(
      checkProxyGeo(p, { budgetMs: proxyCheckBudgetMs() }),
      Number(process.env.FPB_PROXY_CHECK_TIMEOUT_MS) || 20 * 1000, '代理 Geo 检测'
    );
    // C238：Geo 检测同样带出复用信息（用户在这条路径上也会看到「这 IP 用过没有」）
    const ipUsageInfo = result && result.ip
      ? ipUsage.lookup(result.ip, { workspaceId: req.identityUser ? req.identityUser.currentWorkspaceId : '' })
      : null;
    res.json({ ...result, ipUsage: ipUsageInfo });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

proxyRouter.post('/proxies/check-inline', async (req, res) => {
  try {
    // C246：短预算（默认 12s）+ 路由层兜底超时（默认 20s）⇒ 检测按钮不会无限转圈。
    const checkTimeout = Number(process.env.FPB_PROXY_CHECK_TIMEOUT_MS) || 20 * 1000;
    const result = await withTimeout(
      checkProxy(req.body || {}, { budgetMs: proxyCheckBudgetMs() }),
      checkTimeout, '代理检测'
    );
    // C238：内联代理（未入代理库）也要能查出「这个 IP 之前用过没有」。
    // body.profileId 是当前正在编辑的环境 ⇒ 排除它自己（别提示它自己用过）。
    const ipUsageInfo = result && result.ip
      ? ipUsage.lookup(result.ip, {
        workspaceId: req.identityUser ? req.identityUser.currentWorkspaceId : '',
        excludeProfileId: (req.body && req.body.profileId) || null,
      })
      : null;
    res.json({ ...result, ipUsage: ipUsageInfo });
  } catch (e) {
    const isTimeout = e && e.code === 'PROXY_CHECK_TIMEOUT';
    res.status(200).json({
      ok: false, ip: null, latencyMs: null,
      error: String((e && e.message) || e).slice(0, 200),
      timedOut: !!isTimeout,
    });
  }
});

// ---------------- Browser control ----------------
const browserRouter = express.Router();
browserRouter.post('/browser/:id/launch', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return; // CAP-O2：使用即需 profile:use
  try {
    // CAP-B1：启动前自动轮换（仅 profile.proxyAutoRotate=true 且当前保存代理已 dead 且同池有替补；
    // 找不到替补保持原代理 fail-open——绝不因健康数据静默改变执行语义）
    const proxies = db.getProxies();
    const rot = proxyPool.chooseRotation(p, proxies);
    if (rot.rotate) {
      p.proxyId = rot.to.id;
      p.updatedBy = req.identityUser ? req.identityUser.id : p.updatedBy;
      db.upsertProfile(p);
      auditReq(req, 'proxy.auto_rotate', 'profile', p.id, { to: rot.to.id, reason: rot.reason });
    }
    // C220：可选 CDP 调试端口 —— 外部 Playwright/Puppeteer 「接管已启动实例」必须知道
    // ws 端点。不传 ⇒ 不开启（args 与旧版完全一致）；传了非法值 ⇒ 400 明确拒绝，
    // 绝不静默忽略（静默忽略会让脚本连一个不存在的端口，却以为「已接管正在跑的那个窗口」）。
    const rawPort = (req.body || {}).cdpPort;
    let cdpPort = null;
    if (rawPort !== undefined && rawPort !== null && rawPort !== '') {
      cdpPort = browserManager.normalizeCdpPort(rawPort);
      if (!cdpPort) return res.status(400).json({ ok: false, error: 'cdpPort 非法：需 1024-65535 的整数' });
    }
    // C221：启动后是否自动养 Cookie。
    // C223：全局开关（系统设置里的「Cookie 养成」）与单环境开关（profile.autoWarmup）一起决定。
    //   优先级：请求体 autoWarmup（显式）> 请求体 noAutoWarmup（脚本自调用）
    //           > 全局开关 ∧ profile.autoWarmup > 默认开。
    //   关掉时连 CDP 调试端口都不开 —— 端口只为「被外部脚本接管」服务，不接管就没必要暴露。
    //   任何情况下预热失败 / 缺依赖都不影响启动结果（预热是增强项）。
    const body = req.body || {};
    const autoState = warmup.getAuto();
    const autoWarmup = body.autoWarmup !== undefined
      ? !!body.autoWarmup
      : (body.noAutoWarmup === true ? false : (autoState.auto && p.autoWarmup !== false));
    if (autoWarmup && !cdpPort) {
      // 端口必须在 launch**之前**定下来：--remote-debugging-port 是启动参数、无法热加。
      // 若等启动完再挑，预热脚本 connect 时端口不一致会让服务端重建会话 —— 等于刚启动
      // 的浏览器被关掉重启一遍（用户看到窗口闪一下）。
      cdpPort = await warmup.ensureCdpPort(p.id);
    }
    await browserManager.launch(p, proxies, { remoteDebuggingPort: cdpPort });
    // C192：本次启动是否因代理配置变更而自动重建过 —— 必须回传，否则用户无法分辨
    // 「用了新代理」还是「仍卡在旧代理的错误页」。
    const proxySwitched = browserManager.consumeProxyRelaunched(p.id);
    // C217：回传启动瞬间的体检结论（含 IP 质量：机房/代理/住宅宽带）。
    // 只读附加字段，不阻断启动、不改变任何既有响应字段语义；前端据此在启动后即时提示。
    const envHealth = browserManager.getLastIntegrity(p.id);
    // C218：回传启动摘要（实际出口 + 基于 IP 的自动对齐结果）。环境健康时前端据此给出
    // 正向回执「体检通过 · 住宅宽带 (Orange / FR) · <ip>」+「已自动优化对齐：…」，
    // 让用户能确认体检与对齐真的执行过。只读附加字段，未启动/无出口信息时为 null。
    const launchSummary = browserManager.getLastLaunchSummary(p.id);
    // C238：记录本次**真实使用**的出口 IP —— 这是「哪天用过」的事实源。
    // 启动成功 ⇒ 出口已解析出来，此刻记录最准。检测不写历史（观测 ≠ 使用）。
    // 查回复用时排除当前环境自己：同一环境反复重启不算「别人用过」。
    let ipUsageInfo = null;
    if (launchSummary && launchSummary.ip) {
      try {
        const wsId = req.identityUser ? req.identityUser.currentWorkspaceId : '';
        ipUsage.record(launchSummary.ip, {
          workspaceId: wsId,
          profileId: p.id,
          profileName: p.name,
          proxyId: p.proxyId || null,
          source: 'launch',
        });
        ipUsageInfo = ipUsage.lookup(launchSummary.ip, { workspaceId: wsId, excludeProfileId: p.id });
      } catch (e) {
        ipUsageInfo = null; // 历史记录失败绝不影响启动结果
      }
    }
    // C220：回传 CDP 端点（含代查的 webSocketDebuggerUrl），外部脚本照此 connect_over_cdp。
    // 未请求端口 / 会话不带端口 ⇒ null，脚本自行走「无端口」分支。
    const cdp = await browserManager.describeCdp(p.id);
    // C221：启动成功 ⇒ 立刻在后台拉起 Cookie 预热（fire-and-forget）。
    // 为什么不 await：预热本身 3~5 分钟，启动响应绝不能被它拖住；前端拿到
    // status='running' 后轮询 GET /browser/:id/warmup 即可（start 内部幂等）。
    let warmupState = warmup.status(p.id);
    if (autoWarmup) {
      // C240：自动预热允许「未达标就续跑」——最多 3 批（9 站），达标即停，
      // 已访问过的站不重复访问（避免同一环境反复访问同一批站的机械规律）。
      // 手动点「养 Cookie」**不续跑**（那是用户明确要的一轮，见下方 source:'manual'）。
      warmup.start(p, { cdpPort: (cdp && cdp.port) || cdpPort, sites: body.warmupSites, maxBatches: 3 })
        .then((st) => { warmupState = st; })
        .catch((e) => console.warn('[warmup] 拉起失败（已忽略，不影响启动）:', e && e.message));
      warmupState = (warmupState && warmupState.status === 'running') ? warmupState : { status: 'starting', running: true };
    } else {
      // C223：开关关着 ⇒ 把「本次不自动养」写成**可观察终态**（skipped/auto_off），
      // 而不是让启动响应带着上一条陈旧状态（可能是上次的 done / cancelled / 缺依赖 skipped）。
      // 否则用户关掉开关后仍会看到「Cookie 预热已完成」，误判开关没生效。
      warmupState = warmup.setAutoOff(p.id, warmup.autoOffReason(p.autoWarmup !== false ? null : false));
    }
    auditReq(req, 'browser.launch', 'profile', p.id, {
      name: p.name,
      proxySwitched,
      envStatus: envHealth ? envHealth.status : null,
      ipType: launchSummary ? launchSummary.ipType : null,
      cdpPort: cdp ? cdp.port : null,
      warmup: autoWarmup ? 'auto' : 'off',
      // C223：审计里单独记「全局开关当时是开还是关」——「这次没预热」可能是单环境关，
      // 也可能是全局关，两者排障方向完全不同。
      warmupAutoEnabled: autoState.auto,
    });
    // C271：启动成功后异步执行「自动浏览任务链接池」（fire-and-forget，绝不拖住启动响应）。
    // autoBrowse.maybeStart 内部已吞掉全部异常，不影响启动结果、也不会产生未捕获异常。
    autoBrowse.maybeStart(p).catch((e) => console.warn('[auto-browse] 启动失败（已忽略）:', e && e.message));
    res.json({ ok: true, running: true, proxySwitched, envHealth, launchSummary, cdp, warmup: warmupState, warmupAuto: autoState.auto, ipUsage: ipUsageInfo });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});
// C220：查询当前会话的 CDP 端点（外部接管脚本用）。
// 语义：会话未开端口 ⇒ cdp:null（脚本据此决定带 cdpPort 重启），浏览器未运行 ⇒ 400。
// 只读接口，不触发启动/重启。
browserRouter.get('/browser/:id/cdp', async (req, res) => {
  try {
    const p = db.getProfile(req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
    if (!browserManager.isRunning(p.id)) return res.status(400).json({ ok: false, error: '浏览器未运行' });
    const cdp = await browserManager.describeCdp(p.id);
    res.json({ ok: true, cdp });
  } catch (e) {
    // Express 4 不捕获 async 抛错 ⇒ 不接住就是请求悬挂（客户端一直转圈，日志里什么都没有）。
    res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
  }
});
// C243：生成「外部脚本 attach + 自设时区」的一键片段。
// 背景（全部实测）：CDP 的 Emulation.setTimezoneOverride 是 per-session 的，
// 产品进程**纠正不了**外部脚本会话的时区（另一会话读同一 target 仍是宿主时区）；
// 且 Windows 上 Chrome 忽略 --timezone-id ⇒ 启动参数不是解法。
// 所以只能把「客户端自己该做什么」变成可粘贴的代码交给脚本作者。
browserRouter.get('/browser/:id/attach-helper', async (req, res) => {
  try {
    const p = db.getProfile(req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
    const cdp = await browserManager.describeCdp(p.id);
    const fp = p.fingerprint || {};
    const helper = emulationHelper.buildAttachHelper({
      cdpUrl: (cdp && (cdp.webSocketDebuggerUrl || cdp.debuggerUrl)) || (cdp && cdp.port ? 'http://127.0.0.1:' + cdp.port : null),
      port: cdp && cdp.port,
      timezone: fp.timezone || null,
    });
    res.json({ ok: true, helper, cdp: cdp || null, running: browserManager.isRunning(p.id) });
  } catch (e) {
    res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
  }
});
// C223：自动养 Cookie 的全局开关（系统设置里读写）。
// 语义：只决定「启动环境后是否自动执行」；关掉后在该环境手动点「养 Cookie」仍可单次执行。
// FPB_WARMUP_AUTO=0 是运维逃生阀，优先级高于这里保存的值（回报里 source='env'，UI 据此禁用开关并说明）。
browserRouter.get('/warmup/settings', (req, res) => {
  try {
    res.json({ ok: true, settings: warmup.getAuto() });
  } catch (e) {
    res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
});
browserRouter.put('/warmup/settings', (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body.auto !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'auto 必须是布尔值（true=启动环境后自动养，false=不自动养）' });
    }
    const settings = warmup.setAuto(body.auto);
    auditReq(req, 'warmup.settings', 'settings', 'runtime', { auto: body.auto, source: settings.source });
    res.json({ ok: true, settings });
  } catch (e) {
    res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
});
// C221：Cookie 预热状态查询 —— 前端启动后轮询到终态才给用户最终提示。
// 语义：从未跑过 ⇒ status='idle'（不是错误）；浏览器已关也照实回答，因为「上次预热结果」
// 是独立于当前浏览器存活的事实，不该因为关了窗口就消失。
browserRouter.get('/browser/:id/warmup', (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  res.json({ ok: true, warmup: warmup.status(p.id), runtime: warmup.runtimeInfo() });
});
// C221：手动再跑一轮预热（不改 profile 的自动开关）。
// 用途：自动预热当时被判 skipped（如依赖刚装好）、或想给当前环境再补一轮 Cookie。
browserRouter.post('/browser/:id/warmup', async (req, res) => {
  try {
    const p = db.getProfile(req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
    if (!browserManager.isRunning(p.id)) {
      return res.status(400).json({ ok: false, error: '浏览器未运行：预热必须接管一个已启动的环境（先启动再预热）' });
    }
    if (warmup.isRunning(p.id)) return res.json({ ok: true, warmup: warmup.status(p.id), alreadyRunning: true });
    warmup.resetProbe(); // 用户可能刚 pip install 完依赖，手动触发时重新探测
    let cdp = await browserManager.describeCdp(p.id);
    let relaunchedForCdp = false;
    if (!cdp || !cdp.port) {
      // C223：总开关/单环境开关关着时，launch **不再**为该环境开调试端口（见 launch 路由的
      // `if (autoWarmup && !cdpPort)`）。但「手动养 Cookie」是用户显式意图、必须能接管浏览器 ——
      // 如果这里直接报错，用户会掉进死循环：要端口 → 得去打开开关 → 打开后还得重启环境。
      // 既然「手动」本身就是一次显式动作，就由产品把这次重启做掉（浏览器会重开，属该操作的固有代价），
      // 并在响应里回传 relaunchedForCdp，让前端如实告知，而不是静默闪一下。
      const proxies = db.getProxies() || [];
      await browserManager.close(p.id);
      const port = await warmup.ensureCdpPort(p.id);
      await browserManager.launch(p, proxies, { remoteDebuggingPort: port });
      cdp = await browserManager.describeCdp(p.id);
      relaunchedForCdp = true;
      if (!cdp || !cdp.port) {
        return res.status(500).json({
          ok: false,
          error: '已为该环境重启以开启 CDP 调试端口，但仍未取得端口，无法接管（请检查内核是否支持 --remote-debugging-port）',
        });
      }
    }
    // C222：force=true 时忽略「环境已成熟」检查（环境重置 / 长期闲置唤醒 / 手动补一轮）。
    // 自动预热（launch 路径）默认不带 force —— 没必要时不该动环境。
    const body = req.body || {};
    // C223：手动触发是用户的显式意图 ⇒ 即使自动开关关着也照跑（start 内部会标注「手动覆盖」）。
    const st = await warmup.start(p, { cdpPort: cdp.port, sites: body.sites, force: body.force === true, source: 'manual' });
    auditReq(req, 'warmup.start', 'profile', p.id, { sites: body.sites || null, force: body.force === true, status: st.status, relaunchedForCdp });
    res.json({ ok: true, warmup: st, relaunchedForCdp });
  } catch (e) {
    // warmup.start 会拉起 python 子进程 / 探测依赖，失败必须回 4xx/5xx JSON，不能让前端轮询空转。
    res.status(500).json({ ok: false, error: String((e && e.message) || e).slice(0, 300) });
  }
});
// C221：取消进行中的预热（只终止脚本，不动浏览器、不清已写入的 Cookie）。
browserRouter.post('/browser/:id/warmup/cancel', (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  const ok = warmup.cancel(p.id);
  // C222：取消是 mutation（会改写预热状态），必须留审计 —— 否则「谁在什么时候中断了哪个环境的预热」事后无法回答。
  auditReq(req, 'warmup.cancel', 'profile', p.id, { cancelled: ok, status: warmup.status(p.id).status });
  res.json({ ok, warmup: warmup.status(p.id) });
});
browserRouter.post('/browser/:id/stop', async (req, res) => {
  try {
    const p = db.getProfile(req.params.id);
    if (!p) return res.status(404).json({ error: 'not found' });
    if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
    await browserManager.close(req.params.id);
    // C221：浏览器一关，进行中的预热就必须停下并释放端口记录 —— 否则脚本会在一个
    // 已经消失的浏览器上继续跑，每站白等 30 秒超时，还把端口标记留着。
    warmup.onBrowserStopped(p.id);
    auditReq(req, 'browser.stop', 'profile', p.id, {});
    res.json({ ok: true, running: false });
  } catch (e) {
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});
browserRouter.get('/browser/status', (req, res) => {
  // C65：workspace 过滤（此前回显全部 profile 的 id+running 状态 = 跨工作区存在性泄漏）
  const all = identity.filterByWorkspace(db.getProfiles(), req.identityUser)
    .map((p) => ({ id: p.id, running: browserManager.isRunning(p.id) }));
  res.json(all);
});
// 网页"云查看"：当前页面截图（base64）
browserRouter.get('/browser/:id/screenshot', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  try {
    const b64 = await browserManager.screenshot(req.params.id);
    res.json({ ok: true, data: b64 });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});
// C42 网页"云直播"：CDP screencast 帧流（SSE）。页面不动不出帧（零带宽）；
// 帧率上限 ≈8fps（FrameHub 节流），无观众自动 stop 释放 CDP session。
browserRouter.get('/browser/:id/stream', (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  if (!browserManager.isRunning(p.id)) return res.status(400).json({ ok: false, error: '浏览器未运行' });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  let unsubscribe = null;
  let heartbeat = null;
  try {
    const hub = screencastManager.getHub(browserManager, p.id);
    unsubscribe = hub.subscribe((frame) => {
      try { res.write(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`); } catch { /* 连接已断 */ }
    });
    res.write(`data: ${JSON.stringify({ ok: true, mode: 'screencast' })}\n\n`);
  } catch (e) {
    res.write(`data: ${JSON.stringify({ ok: false, error: String(e.message || e) })}\n\n`);
  }
  heartbeat = setInterval(() => {
    // C45 缺陷修复（B 类）：浏览器会话停止后旧实现心跳只写 ping → 僵流保活、
    // hub 订阅永不释放、客户端永远显示"实时流已连接"的冻结画面。
    // 修复：心跳时检查浏览器存活，已停止则主动断流（客户端 onerror → 自动降级低速）。
    if (!browserManager.isRunning(p.id)) { cleanup(); return; }
    try { res.write(': ping\n\n'); } catch { /* 忽略 */ }
  }, 15000);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return; // C45：幂等守卫（心跳断流 + res close 双路径只清理一次）
    cleaned = true;
    if (heartbeat) clearInterval(heartbeat);
    if (unsubscribe) unsubscribe(); // 最后一个订阅者离开 → hub 自动 stop + 释放 CDP
    try { res.end(); } catch { /* 已结束 */ }
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
});
// 网页"云查看"：导航到指定网址
browserRouter.post('/browser/:id/navigate', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  try {
    // C83：会话驱动面审计（launch/stop 同族对齐；URL 截断防环形缓冲膨胀）
    auditReq(req, 'browser.navigate', 'profile', p.id, { url: String(req.body.url || '').slice(0, 300) });
    await browserManager.navigate(req.params.id, req.body.url);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});
// 在当前页面执行一段 JS（STEP 0.5 §2.3：默认关闭，需 FPB_ALLOW_EVALUATE=1）。
// 此端点等价于对浏览器会话的无鉴权远程代码执行（new Function），不得默认可用。
browserRouter.post('/browser/:id/evaluate', async (req, res) => {
  // C65：归属守卫补齐（此前 evaluate 绕过 profile 存在性/归属检查，开启 FPB_ALLOW_EVALUATE 时
  // 等于跨工作区任意代码执行；守卫在开关判断之前，身份不过关不暴露端点状态）
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  if (!EVALUATE_ENABLED) {
    return res.status(403).json({
      ok: false,
      error: 'EVALUATE_DISABLED',
      message: '远程 JS 执行已默认关闭。本机调试请设置 FPB_ALLOW_EVALUATE=1 后重启。',
    });
  }
  try {
    const page = await browserManager.getPage(req.params.id);
    const script = String(req.body.script || '');
    // C83：RCE 等价面必审计（只记长度，永不见脚本内容——凭据明文红线同族）
    auditReq(req, 'browser.evaluate', 'profile', p.id, { scriptLen: script.length });
    const result = await page.evaluate((s) => {
      // eslint-disable-next-line no-new-func
      const fn = new Function('return (' + s + ')');
      return fn();
    }, script);
    res.json({ ok: true, result });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});
// 行为层：拟人化鼠标/键盘/滚动（对抗 Google reCAPTCHA / Cloudflare 行为审计）
// C83 审计策略：click/type/search 是低频人工介入动作 → 逐次审计（只记长度，文本可能携带
// vault 解密后的凭据，永不见内容——C81 红线同族）；move/scroll 高频流 → 不逐次审计
//（环形缓冲会被单次拟人滚动冲刷掉关键安全事件），归为边界记录。
// C65：五条 human-* 路由此前零 profile 检查（兄弟路由 navigate/screenshot/stream 全有守卫）
// —— 跨工作区用户可驱动任意运行中会话。统一补 profile 存在性 + 归属守卫。
browserRouter.post('/browser/:id/human-move', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  try {
    const page = await browserManager.getPage(req.params.id);
    await browserManager.humanMove(page, Number(req.body.x), Number(req.body.y), req.body.options || {});
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});
browserRouter.post('/browser/:id/human-click', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  try {
    const page = await browserManager.getPage(req.params.id);
    await browserManager.humanClick(page, req.body.selector, req.body.options || {});
    // C83：人工点击审计（selector 只记长度）
    auditReq(req, 'browser.human_click', 'profile', p.id, { selectorLen: String(req.body.selector || '').length });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});
browserRouter.post('/browser/:id/human-type', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  try {
    const page = await browserManager.getPage(req.params.id);
    await browserManager.humanType(page, req.body.selector, req.body.text, req.body.options || {});
    // C83：人工输入审计（text 可能是 vault 解密凭据 → 只记长度）
    auditReq(req, 'browser.human_type', 'profile', p.id, { selectorLen: String(req.body.selector || '').length, textLen: String(req.body.text || '').length });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});
browserRouter.post('/browser/:id/human-scroll', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  try {
    const page = await browserManager.getPage(req.params.id);
    await browserManager.humanScroll(page, Number(req.body.deltaY) || 300, req.body.options || {});
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});
// 一键拟人 Google 搜索：先处理 EU Cookie 同意 -> 聚焦搜索框 -> 输入 -> 回车
// 用于验证“指纹+网络+行为”三层对齐后，Google 是否仍弹 reCAPTCHA。
browserRouter.post('/browser/:id/human-google-search', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return; // C65：归属守卫补齐
  try {
    const page = await browserManager.getPage(req.params.id);
    await page.goto('https://www.google.com/', { waitUntil: 'domcontentloaded', timeout: 15000 });

    // 1) 若出现 GDPR Cookie 同意浮层，拟人点击“全部拒绝/全部接受”（欧盟首次访问常见）
    // 先用 evaluate 探测真实按钮（最稳定），再用 humanClick 完成拟人点击。
    const consentBtn = await page.evaluate(() => {
      const texts = ['Alle ablehnen', 'Reject all', 'Alle akzeptieren', 'Accept all'];
      const buttons = Array.from(document.querySelectorAll('button, a, [role="button"]'));
      for (const t of texts) {
        const b = buttons.find((el) => (el.innerText || el.textContent || '').includes(t));
        if (b) {
          const rect = b.getBoundingClientRect();
          return { text: t, x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        }
      }
      return null;
    }).catch(() => null);
    if (consentBtn) {
      try {
        await browserManager.humanMove(page, consentBtn.x, consentBtn.y);
        await page.mouse.down();
        await new Promise((r) => setTimeout(r, 60 + Math.random() * 80));
        await page.mouse.up();
        await page.waitForTimeout(1000);
      } catch (_) {}
    }

    // 2) 拟人聚焦搜索框、输入、提交
    await page.waitForSelector('textarea[name="q"], input[name="q"]', { timeout: 8000 });
    await browserManager.humanClick(page, 'textarea[name="q"], input[name="q"]');
    await browserManager.humanType(page, 'textarea[name="q"], input[name="q"]', req.body.query || 'fingerprint browser', { baseDelay: 50, randomDelay: 120 });
    await page.keyboard.press('Enter');
    // C83：人工搜索审计（query 只记长度）
    auditReq(req, 'browser.human_search', 'profile', p.id, { queryLen: String(req.body.query || '').length });
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});

// ---------------- Vault (凭据/支付) ----------------
// CAP-O2：vault 以 profileId 为键 → 守卫挂在对应 Profile 资源上：
//   读掩码摘要 = profile:use；写入凭据 = credential:manage（ADMIN/OWNER）。
const vaultRouter = express.Router();
vaultRouter.get('/vault/:id', (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return;
  res.json(vault.getMaskedSummary(req.params.id) || { hasEmail: false, hasPassword: false, card: null });
});
vaultRouter.post('/vault/:id', (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'credential:manage')) return;
  try {
    const ok = vault.setProfileSecrets(req.params.id, req.body);
    // 审计只记录字段名集合，值由 audit.redact 兜底（双保险）
    auditReq(req, 'vault.set', 'profile', req.params.id, { fields: Object.keys(req.body || {}) });
    res.json({ ok });
  } catch (e) {
    // FPB_MASTER_KEY 缺失等加密拒绝：JSON 错误而非裸 500 HTML
    res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});

// ---------------- Settings (C14: 运行时设置中心) ----------------
// GET = 掩码视图 + env 对账（任何已认证用户可读）；PUT/POST test = workspace:update（ADMIN/OWNER）。
// apiKey 永不明文出站（settings.getMasked 只回 last4 掩码）；testLlm 结果也绝不含 key。
// C47：存储使用与清理治理（白名单 + dryRun 默认 + 防路径逃逸）
const systemStorage = require('./systemStorage');
const storageRouter = express.Router();
storageRouter.get('/system/storage', async (req, res) => {
  try { res.json({ ok: true, items: await systemStorage.collectStats(), root: undefined }); }
  catch (e) { res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) }); }
});
storageRouter.post('/system/storage/cleanup', async (req, res) => {
  try {
    const body = req.body || {};
    const r = await systemStorage.cleanup({
      targets: Array.isArray(body.targets) ? body.targets : [],
      olderThanDays: Number(body.olderThanDays) || 7,
      keepRecent: Number(body.keepRecent) || 3,
      dryRun: body.dryRun !== false, // 默认 dry-run：不显式传 false 不删任何东西
      isRunning: (id) => browserManager.isRunning(id),
    });
    if (!r.ok) return res.status(400).json(r);
    auditReq(req, body.dryRun === false ? 'storage.cleanup' : 'storage.cleanup.dryrun', 'system', 'storage', { freed: r.freed, count: r.count });
    res.json(r);
  } catch (e) { res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) }); }
});

const settingsRouter = express.Router();
settingsRouter.get('/settings', (req, res) => {
  try { res.json(settings.getMasked()); }
  catch (e) { res.status(500).json({ error: String(e.message || e).slice(0, 300) }); }
});
settingsRouter.put('/settings', (req, res) => {
  const u = req.identityUser;
  try { identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'workspace:update'); }
  catch (e) { return res.status(e.status || 403).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e) }); }
  try {
    const masked = settings.updateSettings(req.body || {});
    auditReq(req, 'settings.update', 'settings', 'runtime', { fields: Object.keys(req.body || {}) });
    res.json({ ok: true, settings: masked });
  } catch (e) {
    // FPB_MASTER_KEY 缺失等加密拒绝 → JSON 错误而非裸 500
    res.status(400).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});
settingsRouter.post('/settings/test', (req, res) => {
  const u = req.identityUser;
  try { identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'workspace:update'); }
  catch (e) { return res.status(e.status || 403).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e) }); }
  settings.testLlm(req.body || {}).then((r) => {
    auditReq(req, 'settings.test', 'settings', 'runtime', { ok: r.ok, error: r.error || null });
    res.json(r);
  }).catch((e) => res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) }));
});

// C30：系统就绪度自检（首次运行引导 + 健康体检只读聚合）。
// 只读 GET：所有凭据一律走既有掩码接口（明文永不出站），代理只计数不输出。
settingsRouter.get('/settings/readiness', (req, res) => {
  try {
    const u = req.identityUser || null;
    const llm = (settings.getMasked().llm) || {};
    const profiles = db.getProfiles() || [];
    const tasks = db.getTasks() || [];
    const templates = fpTemplates.getTemplates() || [];
    const proxies = db.getProxies() || [];
    const snapshots = browserManager.runtimeSnapshots() || [];

    // C95：provider 对运行时可选——agent 走 AI_PROVIDER（缺省 auto → 自动解析 DeepSeek），
    // settings.provider 仅在显式覆盖时落盘；且 SettingsPanel 无 provider 输入项，旧判定
    // 要求 provider.set 使「配好 Key 仍恒 SETUP_REQUIRED」（用户实录，真实缺陷）。
    const llmReady = !!(llm.apiKey && llm.apiKey.set);
    const isLocal = !!u && u.status === 'local';
    const kind = !u ? 'none' : (u.__apiKey ? 'apiKey' : (isLocal ? 'local' : 'session'));
    const role = u ? (identity.roleOf(u.id, u.currentWorkspaceId) || null) : null;

    const checks = [
      { key: 'auth', label: '身份会话', ok: !!u, optional: false,
        detail: u ? `${u.username} · ${role || '无角色'} · ${kind === 'apiKey' ? 'API Key' : kind === 'local' ? '本地单机' : '会话登录'}` : '未解析到身份',
        hint: '本机模式自动引导；多用户模式需在治理中心建立账号与角色', panel: 'governance' },
      { key: 'llm', label: 'LLM 凭据', ok: llmReady, optional: false,
        detail: llmReady ? `${(llm.provider && llm.provider.masked) || 'provider: auto (DeepSeek)'} / ${(llm.model && llm.model.masked) || '(默认模型)'} / Key ${(llm.apiKey && llm.apiKey.masked) || ''}` : '缺少 API Key（provider 缺省 auto，自动选择 DeepSeek）',
        hint: '系统设置 → AI 模型：填 API Key 后点「测试连通」', panel: 'settings' },
      { key: 'profile', label: '浏览器配置', ok: profiles.length > 0, optional: false,
        detail: `${profiles.length} 个配置`, hint: '配置管理 → 新建配置，然后启动浏览器', panel: 'profiles' },
      { key: 'template', label: '指纹模板', ok: templates.length > 0, optional: true,
        detail: `${templates.length} 个模板（可选，用于复用指纹基线）`, hint: '指纹模板 → 保存复用基线', panel: 'templates' },
      { key: 'proxy', label: '代理', ok: proxies.length > 0, optional: true,
        detail: `${proxies.length} 条代理（可选，跨境/多地区场景需要）`, hint: '代理管理 → 添加代理并做健康检查', panel: 'proxies' },
      { key: 'task', label: '自动化任务', ok: tasks.length > 0, optional: true,
        detail: `${tasks.length} 个任务（可选，AI 操作员/定时调度需要）`, hint: '自动化任务 → 新建任务', panel: 'tasks' },
    ];
    const blockers = checks.filter((c) => !c.optional && !c.ok);

    res.json({
      ok: blockers.length === 0,
      generatedAt: Date.now(),
      stage: blockers.length === 0 ? 'READY' : 'SETUP_REQUIRED',
      auth: u ? { userId: u.id, username: u.username, workspaceId: u.currentWorkspaceId || null, role, kind } : null,
      llm: { ready: llmReady, provider: (llm.provider && llm.provider.masked) || null, model: (llm.model && llm.model.masked) || null, keyMasked: (llm.apiKey && llm.apiKey.masked) || null, baseUrl: (llm.baseUrl && llm.baseUrl.masked) || null },
      assets: { profiles: profiles.length, templates: templates.length, proxies: proxies.length, tasks: tasks.length, activeSessions: snapshots.length },
      security: { bind: BIND, tokenRequired: !!process.env.FPB_API_TOKEN, evaluateEnabled: EVALUATE_ENABLED, masterKeySet: !!process.env.FPB_MASTER_KEY },
      checks,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});

// ---------------- Backup / Restore（C22 数据备份） ----------------
settingsRouter.get('/backup/export', (req, res) => {
  const u = req.identityUser;
  try { identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'workspace:update'); }
  catch (e) { return res.status(e.status || 403).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e) }); }
  try {
    const snap = backup.collectSnapshot();
    auditReq(req, 'backup.export', 'backup', 'data', { files: Object.keys(snap.files).length });
    res.attachment('identra-backup-' + new Date(snap.createdAt).toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json');
    res.json(snap);
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});

settingsRouter.post('/backup/restore', (req, res) => {
  const u = req.identityUser;
  try { identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'workspace:delete'); } // 恢复=全量覆盖 → 最严格档
  catch (e) { return res.status(e.status || 403).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e) }); }
  try {
    const r = backup.restoreSnapshot(req.body || {});
    auditReq(req, 'backup.restore', 'backup', 'data', { restored: r.restored.length, preRestoreDir: r.preRestoreDir, preRestoreDirs: r.preRestoreDirs });
    res.json({
      ok: true,
      restored: r.restored,
      preRestoreDir: r.preRestoreDir,
      // C116：恢复现在会写两个数据根（db 根 + AI store 根），每个被覆写的根各留一份回滚点。
      // 只透出 db 根会让运维找不到 AI 集合的回滚目录。
      preRestoreDirs: r.preRestoreDirs,
      note: '恢复前旧数据已快照到 pre-restore 目录（两个数据根各一份）；建议重启服务确保全部模块重新读盘',
    });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e).slice(0, 300) });
  }
});

// ---------------- Auto-browse link pool (C271) ----------------
// 任务链接池：按分组（A/B/C…，可扩展任意分组名）管理目标 URL，供启动环境后的「自动浏览」均衡抽取。
const autoBrowseRouter = express.Router();

function autoBrowseRequireManage(req, res) {
  const u = req.identityUser;
  try {
    identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'profile:manage');
    return true;
  } catch (e) {
    res.status(e.status || 403).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e) });
    return false;
  }
}

// 列表（可选 ?group=A 过滤）+ 分组汇总
autoBrowseRouter.get('/auto-browse/links', (req, res) => {
  const group = String(req.query.group || '').trim();
  const all = db.getAutoBrowseLinks();
  const links = group ? all.filter((x) => x.taskGroup === group) : all;
  res.json({ links, groups: autoBrowse.summarizeGroups(all) });
});

autoBrowseRouter.get('/auto-browse/groups', (req, res) => {
  res.json({ groups: autoBrowse.summarizeGroups(db.getAutoBrowseLinks()) });
});

// 批量导入：body { group, urls: string[] | string }（多行文本）—— 自动过滤空行、校验 http/https、同组去重
autoBrowseRouter.post('/auto-browse/links/import', (req, res) => {
  if (!autoBrowseRequireManage(req, res)) return;
  const body = req.body || {};
  const group = String(body.group == null ? '' : body.group).trim().slice(0, 60);
  if (!group) return res.status(400).json({ ok: false, error: '任务分组 group 必填（如 A/B/C）' });
  const rawInput = body.urls !== undefined ? body.urls : body.text;
  const { urls, errors } = autoBrowse.parseImportUrls(rawInput);
  if (!urls.length) {
    return res.status(400).json({
      ok: false,
      error: errors.length ? ('没有有效 URL（仅接受 http:// 或 https://）：' + errors.slice(0, 3).join(', ')) : '没有可导入的 URL',
    });
  }
  const all = db.getAutoBrowseLinks();
  const existing = new Set(all.filter((x) => x.taskGroup === group).map((x) => x.url));
  const added = [];
  const duplicates = [];
  for (const url of urls) {
    if (existing.has(url)) { duplicates.push(url); continue; }
    existing.add(url);
    const item = autoBrowse.newLink(group, url);
    all.push(item);
    added.push(item);
  }
  if (added.length) db.saveAutoBrowseLinks(all);
  auditReq(req, 'auto_browse.import', 'auto_browse_link', null, { group, added: added.length, skipped: duplicates.length, invalid: errors.length });
  res.json({ ok: true, added: added.length, skipped: duplicates.length, invalid: errors.length, errors, links: added, duplicates });
});

// 单条更新：启停开关 / URL / 分组
autoBrowseRouter.patch('/auto-browse/links/:id', (req, res) => {
  if (!autoBrowseRequireManage(req, res)) return;
  const body = req.body || {};
  const cur = db.getAutoBrowseLink(req.params.id);
  if (!cur) return res.status(404).json({ ok: false, error: 'not found' });
  const patch = {};
  if (body.enabled !== undefined) patch.enabled = body.enabled === true;
  if (body.url !== undefined) {
    if (!autoBrowse.isHttpUrl(body.url)) {
      return res.status(400).json({ ok: false, error: 'url 必须是以 http:// 或 https:// 开头的有效地址' });
    }
    patch.url = String(body.url).trim();
  }
  if (body.taskGroup !== undefined) {
    const g = String(body.taskGroup).trim().slice(0, 60);
    if (!g) return res.status(400).json({ ok: false, error: 'taskGroup 不能为空' });
    patch.taskGroup = g;
  }
  if (!Object.keys(patch).length) return res.status(400).json({ ok: false, error: '没有可更新的字段' });
  if (patch.url !== undefined || patch.taskGroup !== undefined) {
    const g = patch.taskGroup !== undefined ? patch.taskGroup : cur.taskGroup;
    const u = patch.url !== undefined ? patch.url : cur.url;
    const dup = db.getAutoBrowseLinks().some((x) => x.id !== cur.id && x.taskGroup === g && x.url === u);
    if (dup) return res.status(409).json({ ok: false, error: '该分组下已存在相同 URL' });
  }
  const updated = db.updateAutoBrowseLink(req.params.id, patch);
  res.json({ ok: true, link: updated });
});

autoBrowseRouter.delete('/auto-browse/links/:id', (req, res) => {
  if (!autoBrowseRequireManage(req, res)) return;
  const n = db.deleteAutoBrowseLink(req.params.id);
  if (!n) return res.status(404).json({ ok: false, error: 'not found' });
  res.json({ ok: true });
});

// 批量删除：{ ids: [...] } 或 { group: 'A' }（按组清空）
autoBrowseRouter.post('/auto-browse/links/bulk-delete', (req, res) => {
  if (!autoBrowseRequireManage(req, res)) return;
  const body = req.body || {};
  const all = db.getAutoBrowseLinks();
  let targets = [];
  if (Array.isArray(body.ids) && body.ids.length) {
    const set = new Set(body.ids.map(String));
    targets = all.filter((x) => set.has(x.id)).map((x) => x.id);
  } else if (body.group) {
    targets = all.filter((x) => x.taskGroup === String(body.group)).map((x) => x.id);
  } else {
    return res.status(400).json({ ok: false, error: '需要 ids 或 group' });
  }
  const removed = db.deleteAutoBrowseLinks(targets);
  res.json({ ok: true, removed });
});

// 一键重置计数：{ ids?, group? }（都不传 = 全部）
autoBrowseRouter.post('/auto-browse/reset-counts', (req, res) => {
  if (!autoBrowseRequireManage(req, res)) return;
  const body = req.body || {};
  const changed = db.resetAutoBrowseCounts({ ids: body.ids, group: body.group });
  res.json({ ok: true, changed });
});

// 自动浏览执行状态（本进程内存态）
autoBrowseRouter.get('/auto-browse/status/:profileId', (req, res) => {
  res.json(autoBrowse.status(req.params.profileId));
});

// ---------------- Tasks (工作流) ----------------
// CAP-O2：workflow task 升级为 workspace-scoped 资源（task:manage = ADMIN/OWNER）
const taskRouter = express.Router();
taskRouter.get('/tasks', (req, res) => res.json(identity.filterByWorkspace(db.getTasks(), req.identityUser)));
taskRouter.post('/tasks', (req, res) => {
  const u = req.identityUser;
  try { identity.assertCan(u && u.id, u && u.currentWorkspaceId, 'task:manage'); }
  catch (e) { return res.status(e.status || 403).json({ ok: false, error: e.status === 401 ? 'UNAUTHORIZED' : String(e.message || e) }); }
  const list = db.getTasks();
  const task = {
    id: 'tk_' + Date.now().toString(36),
    name: req.body.name || '工作流',
    type: req.body.type || 'custom', // registration | checkout | custom
    profileId: req.body.profileId || null,
    config: req.body.config || {},    // 站点选择器/URL
    steps: req.body.steps || [],      // 自定义步骤
    createdAt: Date.now(),
    ...identity.stamp(u),
  };
  list.push(task);
  db.saveTasks(list);
  auditReq(req, 'task.create', 'workflow_task', task.id, { name: task.name, type: task.type });
  res.json(task);
});
taskRouter.put('/tasks/:id', (req, res) => {
  const list = db.getTasks();
  const t = list.find((x) => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'not found' });
  if (!guardResource(res, req.identityUser, t, 'task:manage')) return;
  const body = { ...(req.body || {}) };
  ['id', 'workspaceId', 'createdBy'].forEach((k) => delete body[k]); // 防归属伪造
  Object.assign(t, body);
  t.updatedBy = req.identityUser ? req.identityUser.id : t.updatedBy;
  db.saveTasks(list);
  auditReq(req, 'task.update', 'workflow_task', t.id, { name: t.name });
  res.json(t);
});
taskRouter.delete('/tasks/:id', (req, res) => {
  const list = db.getTasks();
  const t = list.find((x) => x.id === req.params.id);
  if (!t) return res.status(404).json({ error: 'not found' });
  if (!guardResource(res, req.identityUser, t, 'task:manage')) return;
  db.saveTasks(list.filter((x) => x.id !== req.params.id));
  auditReq(req, 'task.delete', 'workflow_task', t.id, { name: t.name });
  res.json({ ok: true });
});

// 兼容别名：AI 任务生命周期也暴露到 /api/tasks/:id/*（与 /api/ai/tasks/:id/* 等价），
// 避免客户端按列表路径调用 404（Phase 12B § API2）。仅代理 AI TaskManager，不影响遗留自动化工作流。
// C65：补归属守卫（任务存在时校验 workspace 归属，与 /api/ai 原生路由同地板 task:read；
// 任务不存在时保持原语义 —— fn 内部抛错 → 400，不在此处新增 404 改变既有契约）。
(() => {
  let aiTaskManager;
  try { aiTaskManager = require('./agent/taskManager'); } catch (e) { aiTaskManager = null; }
  if (!aiTaskManager) return;
  const proxy = (fn) => (req, res) => {
    try {
      const t = aiTaskManager.getTask(req.params.id);
      if (t && !guardResource(res, req.identityUser, t, 'task:read')) return;
      res.json(fn(req.params.id, req.body || {}));
    }
    catch (e) { res.status(400).json({ ok: false, error: String(e.message || e).slice(0, 300) }); }
  };
  taskRouter.post('/tasks/:id/start', proxy((id) => { const r = aiTaskManager.start(id); return { task: r.task, executionId: r.execution.id }; }));
  taskRouter.post('/tasks/:id/pause', proxy((id, body) => aiTaskManager.pauseForHuman(id, (body && body.reason) || 'manual pause', { manual: true })));
  taskRouter.post('/tasks/:id/resume', proxy((id) => aiTaskManager.resume(id)));
  taskRouter.post('/tasks/:id/cancel', proxy((id) => aiTaskManager.cancel(id)));
  taskRouter.post('/tasks/:id/retry', proxy((id) => { const r = aiTaskManager.retry(id); return { task: r.task, executionId: r.execution.id }; }));
})();


// ---------------- Automation run ----------------
const automationRouter = express.Router();
automationRouter.post('/automation/run', async (req, res) => {
  const { profileId, taskId, steps: rawSteps, opts } = req.body;
  const p = db.getProfile(profileId);
  if (!p) return res.status(404).json({ error: 'profile not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return; // CAP-O2

  let steps = rawSteps;
  if (!steps && taskId) {
    const task = db.getTask(taskId);
    if (!task) return res.status(404).json({ error: 'task not found' });
    if (!guardResource(res, req.identityUser, task, 'task:read')) return; // CAP-O2
    steps = task.steps && task.steps.length ? task.steps
      : (task.type === 'registration' ? registrationTemplate(task.config)
        : task.type === 'checkout' ? checkoutTemplate(task.config) : []);
  }
  // C65：删除原死代码块（taskId 二次重查 + 对 p.id 的恒等无操作赋值 —— p 本就来自 getProfile(profileId)）
  if (!steps || !steps.length) return res.status(400).json({ error: 'no steps' });

  // C82：runWorkflow 是设计性抛错契约（launch 失败/任务取消/step 抛错都会 reject，
  // C71 download face 修复正依赖此语义）——handler 必须接住 rejection 回 500 JSON，
  // 否则请求悬挂至客户端超时（UI 零反馈死等）。
  try {
    const result = await runWorkflow(p, steps, { vars: opts?.vars, freshPage: opts?.freshPage !== false });
    // C83：业务关键 mutation 必审计（注册/下单工作流的完整执行轨迹；launch 有审计而 run 无 = 审计链断裂）
    auditReq(req, 'automation.run', 'profile', p.id, { taskId: taskId || null, stepCount: steps.length });
    res.json(result);
  } catch (e) {
    // C83：失败路径同样落审计（人工排查/合规取证两侧都要）
    auditReq(req, 'automation.run.fail', 'profile', p.id, { taskId: taskId || null, stepCount: steps ? steps.length : 0, reason: String(e.message || e).slice(0, 200) });
    res.status(e.status || 500).json({ ok: false, error: String(e.message || e).slice(0, 200) });
  }
});

// 模板生成预览
automationRouter.post('/automation/preview', (req, res) => {
  const { type, config } = req.body;
  if (type === 'registration') return res.json(registrationTemplate(config));
  if (type === 'checkout') return res.json(checkoutTemplate(config));
  res.status(400).json({ error: 'unknown type' });
});

// 简单 Cookie 导入/导出（需该 profile 浏览器正在运行）
// C65：两路由此前零 try/catch（Express 4 不接 async rejection → 恶意/异常输入挂起请求直至超时）；
// import 还不校验数组类型（addCookies(undefined) 必然抛错）。改为先校验后执行 + 失败回 400 JSON。
const cookieRouter = express.Router();
cookieRouter.get('/cookies/:id/export', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return; // CAP-O2
  try {
    const s = browserManager.getSession(req.params.id);
    if (!s) return res.status(409).json({ error: 'profile 未运行' });
    // C83：会话凭据出站面必审计（export = 完整 cookie exfil 面，含登录态；只记数量永不记内容）
    const cookies = await s.context.cookies();
    auditReq(req, 'cookie.export', 'profile', p.id, { count: cookies.length });
    res.json(cookies);
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});
cookieRouter.post('/cookies/:id/import', async (req, res) => {
  const p = db.getProfile(req.params.id);
  if (!p) return res.status(404).json({ error: 'not found' });
  if (!guardProfile(res, req.identityUser, p, 'profile:use')) return; // CAP-O2
  const cookies = Array.isArray(req.body) ? req.body : (req.body && req.body.cookies);
  if (!Array.isArray(cookies)) return res.status(400).json({ ok: false, error: 'cookies 必须是数组' });
  try {
    const s = browserManager.getSession(req.params.id);
    if (!s) return res.status(409).json({ error: 'profile 未运行' });
    await s.context.addCookies(cookies);
    // C83：会话认证态注入面必审计（登录态置换 = 安全敏感操作；只记数量）
    auditReq(req, 'cookie.import', 'profile', p.id, { count: cookies.length });
    res.json({ ok: true, count: cookies.length });
  } catch (e) {
    res.status(400).json({ ok: false, error: String(e.message || e) });
  }
});

// STEP 0.5 §2.1：所有业务 API 之前插入身份边界。静态前端与 SPA fallback 不在此列。
// CAP-O1：身份路由（register/login 公开；me/workspaces 自管权限）挂机器级边界之前；
//          identityResolver 先解析 req.identityUser，requireAuth 对已解析身份放行。
app.use('/api/auth', identity.router);
app.use('/api', identity.identityResolver, requireAuth, identity.enforceApiKeyWriteGuard, router, templateRouter, proxyRouter, browserRouter, vaultRouter, storageRouter, settingsRouter, autoBrowseRouter, taskRouter, automationRouter, cookieRouter);

// AI Browser Operator（Phase 1.1 基础设施）
app.use('/api/ai', identity.identityResolver, requireAuth, identity.enforceApiKeyWriteGuard, require('./agent'));

// 静态前端（生产构建）
const clientDist = path.join(__dirname, '..', 'client', 'dist');
if (require('fs').existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res) => res.sendFile(path.join(clientDist, 'index.html')));
}

// STEP 0.5 §2.4：启动期安全自检 —— 把「匿名 + 对外暴露」的非法组合挡在启动之前，不静默降级。
const _secProblems = assertStartupSecurity({ bind: BIND, corsWildcard: false });
if (_secProblems.length && process.env.FPB_ALLOW_INSECURE !== '1') {
  console.error('\n[security] 启动被拒绝 —— 检测到不安全的配置组合：');
  _secProblems.forEach((p, i) => console.error(`  ${i + 1}. ${p}`));
  console.error('\n若你完全清楚风险且仍需启动，设置 FPB_ALLOW_INSECURE=1 显式确认。\n');
  process.exit(1);
}

app.listen(PORT, BIND, () => {
  const auth = require('./auth');
  console.log(`[server] 指纹浏览器后端已启动: http://${BIND}:${PORT}`);
  console.log(
    `[security] 身份模式=${auth.mode === 'token' ? 'token（全部请求需鉴权）' : 'local（仅 loopback 放行）'}` +
      ` / 绑定=${BIND} / CORS 白名单=${ALLOWED_ORIGINS.length} 条 / 远程JS执行=${EVALUATE_ENABLED ? '⚠️ 开启' : '关闭'}`
  );
  console.log(`[server] 首次运行请先执行: npx playwright install chromium`);
  // 启动时清理上次崩溃遗留的孤儿 chrome 进程，防止 SingletonLock 冲突 / 内存占用。
  // C245：这次清理**真的会执行**了（此前因数组上误用 .size 而恒为空转），
  // 所以必须如实报告清了多少 —— 后端重启意味着所有会话内存态清零，
  // 残留的浏览器已无法接管（还占着 profile 目录锁，不杀就再也起不来同名环境）。
  try {
    const cl = browserManager.cleanupOrphanedChromium();
    if (cl && cl.killedPids && cl.killedPids.length) {
      console.log(`[cleanup] 已强杀 ${cl.killedPids.length} 个残留 chrome 进程`
        + `（后端重启前的会话已失效；这些进程仍占着 profile 目录锁）`);
    } else if (cl && cl.orphanDirs) {
      console.log(`[cleanup] 发现 ${cl.orphanDirs} 个无对应会话的环境目录（无残留进程）`);
    }
  } catch (e) {
    console.warn('[cleanup] 残留浏览器清理失败(忽略):', e && e.message);
  }
  // 启动定时僵尸进程扫描（默认 5 分钟），强杀非活跃 profile 的残留 chrome 进程
  browserManager.startZombieKiller();

  // C194：内核版本定期检测（启动 30s 后首检，之后每 24h；FPB_DISABLE_ENGINE_CHECK=1 可关）。
  // 定时器全部 unref —— 绝不阻止进程退出。
  try {
    if (engineInfo.startScheduler()) console.log('[engine] 内核版本定期检测已启用（默认 24h 周期，启动 30s 后首检）');
  } catch (e) {
    console.warn('[engine] 定期检测启动失败(忽略):', e.message);
  }

  // Phase 12B §I6/§I7/§T18：周期清理与优雅关闭
  const lock = require('./agent/lock');
  const recoveryManager = require('./agent/recovery/recoveryManager');
  const _timers = [];
  _timers.push(setInterval(() => { try { lock.pruneExpired(); } catch (e) {} }, 5 * 60 * 1000)); // 惰性锁定时清理
  _timers.push(setInterval(() => { try { recoveryManager.scanStaleTasks(30 * 60 * 1000); } catch (e) {} }, 10 * 60 * 1000)); // stale 任务恢复

  let _shuttingDown = false;
  async function gracefulShutdown(signal) {
    if (_shuttingDown) return;
    _shuttingDown = true;
    console.log('[server] 收到 ' + signal + '，开始优雅关闭：清理定时任务与孤儿浏览器...');
    _timers.forEach((t) => { try { clearInterval(t); } catch (e) {} });
    try { browserManager.cleanupOrphanedChromium(); } catch (e) {}
    process.exit(0);
  }
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
});

module.exports = app;
