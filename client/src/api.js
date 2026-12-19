const BASE = '/api';
// C49：多用户模式（FPB_API_TOKEN 部署）Web 会话凭据。本地单机模式（loopback 自动挂
// local 用户）永远没有 token，附加一个无效 Bearer 也会被服务端回落到 local 身份，无副作用。
const TOKEN_KEY = 'fpb_session_token';

export function getAuthToken() {
  try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
}
export function setAuthToken(t) {
  try {
    if (t) localStorage.setItem(TOKEN_KEY, t);
    else localStorage.removeItem(TOKEN_KEY);
  } catch (e) { /* localStorage 不可用时静默（会话退化为单次内存态） */ }
}

// C246：可选超时。fetch 默认**永不超时** ⇒ 代理检测这类「可能长时间无响应」的调用
// 会让界面按钮无限转圈（用户只能刷新页面）。
// 用 AbortController 实现：到点主动 abort，并抛出可读错误（前端据此提示「检测超时」）。
async function req(method, url, body, opts) {
  const o = opts || {};
  const timeoutMs = Number(o.timeoutMs) || 0;
  let controller = null;
  let timer = null;
  if (timeoutMs > 0 && typeof AbortController !== 'undefined') {
    controller = new AbortController();
    timer = setTimeout(() => { try { controller.abort(); } catch (e) {} }, timeoutMs);
  }
  const opts2 = { method, headers: {} };
  if (controller) opts2.signal = controller.signal;
  const token = getAuthToken();
  if (token) opts2.headers['Authorization'] = 'Bearer ' + token;
  if (body !== undefined) {
    opts2.headers['Content-Type'] = 'application/json';
    opts2.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(BASE + url, opts2);
  } catch (e) {
    if (timer) clearTimeout(timer);
    // abort 引起的失败要报「超时」而不是「Failed to fetch」
    if (e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))) {
      const err = new Error('请求超时（超过 ' + Math.round(timeoutMs / 1000) + 's），服务端可能仍在处理');
      err.code = 'TIMEOUT';
      throw err;
    }
    throw e;
  }
  if (timer) clearTimeout(timer);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // C189：服务端对可解释失败会同时给机器码（error）与人话说明（detail），
    // 例如「本地数据目录被占用」时 error=FILES_IN_USE + detail=怎么处理。优先展示人话。
    const err = new Error(data.detail || data.error || res.statusText);
    err.status = res.status; // C49：401（未登录/会话过期）等状态码透传给调用方做登录门控
    err.code = data.error;
    // C225：可归因失败（如内核更新 75009 非管理员）会把处置建议放在 hint、
    // 技术摘要放在 error；只留 message 会丢掉 hint，调用方无法给出可操作指引。
    // 挂整个响应体，调用方可按需取用（不影响既有 err.message / err.status 语义）。
    err.body = data;
    throw err;
  }
  return data;
}

export const api = {
  // profiles
  listProfiles: () => req('GET', '/profiles'),
  createProfile: (b) => req('POST', '/profiles', b),
  updateProfile: (id, b) => req('PUT', '/profiles/' + id, b),
  regenerateSeed: (id) => req('PUT', '/profiles/' + id, { regenerateSeed: true }),
  deleteProfile: (id, b) => req('DELETE', '/profiles/' + id, b),
  // C185：「全部删除」——confirm 是服务端强制令牌，缺了服务端直接 400 零删除
  deleteAllProfiles: (b) => req('DELETE', '/profiles', b),
  // C189：孤儿环境目录（库里没有、盘上残留）——清点只读，清理需 confirm='PURGE_ORPHANS'
  listOrphanProfiles: () => req('GET', '/profiles/orphans'),
  purgeOrphanProfiles: (b) => req('DELETE', '/profiles/orphans', b),
  // C242：推进「待清理 profile 目录」队列（跨请求增量删除）
  cleanupProfileQueue: (b) => req('POST', '/profiles/cleanup-queue', b || {}),
  duplicateProfile: (id) => req('POST', '/profiles/' + id + '/duplicate'),
  previewFp: (b) => req('POST', '/profiles/preview-fp', b),

  // C271：自动浏览任务链接池
  listAutoBrowseLinks: (group) => req('GET', '/auto-browse/links' + (group ? '?group=' + encodeURIComponent(group) : '')),
  listAutoBrowseGroups: () => req('GET', '/auto-browse/groups'),
  importAutoBrowseLinks: (b) => req('POST', '/auto-browse/links/import', b),
  updateAutoBrowseLink: (id, b) => req('PATCH', '/auto-browse/links/' + id, b),
  deleteAutoBrowseLink: (id) => req('DELETE', '/auto-browse/links/' + id),
  bulkDeleteAutoBrowseLinks: (b) => req('POST', '/auto-browse/links/bulk-delete', b),
  resetAutoBrowseCounts: (b) => req('POST', '/auto-browse/reset-counts', b || {}),
  autoBrowseStatus: (profileId) => req('GET', '/auto-browse/status/' + profileId),

  // proxies
  listProxies: () => req('GET', '/proxies'),
  createProxy: (b) => req('POST', '/proxies', b),
  updateProxy: (id, b) => req('PUT', '/proxies/' + id, b),
  deleteProxy: (id) => req('DELETE', '/proxies/' + id),
  // C246：代理检测加前端超时（服务端也有 12s 预算 + 20s 兜底，这里再兜一层，
  // 保证按钮不会无限转圈 —— 服务端重启/网络异常时 fetch 可能既不成功也不失败）。
  checkProxy: (id) => req('POST', '/proxies/' + id + '/check', undefined, { timeoutMs: 30000 }),
  checkProxyGeo: (id) => req('POST', '/proxies/' + id + '/check-geo', undefined, { timeoutMs: 30000 }),
  checkInlineProxy: (b) => req('POST', '/proxies/check-inline', b, { timeoutMs: 30000 }),
  proxyHealth: () => req('GET', '/proxies/health'),
  rotateProfileProxy: (profileId) => req('POST', '/proxies/rotate', { profileId }),

  // profiles 迁移 / 体检（CAP-C1 / integrity）
  exportProfiles: () => req('GET', '/profiles/export'),
  importProfiles: (b) => req('POST', '/profiles/import', b),
  batchCreateProfiles: (b) => req('POST', '/profiles/batch', b),

  // templates（CAP-A1 指纹模板库）
  listTemplates: () => req('GET', '/templates'),
  createTemplate: (b) => req('POST', '/templates', b),
  updateTemplate: (id, b) => req('PUT', '/templates/' + id, b),
  deleteTemplate: (id) => req('DELETE', '/templates/' + id),
  checkTemplate: (id) => req('GET', '/templates/' + id + '/check'),
  // C250：体检加前端超时（服务端也有 12s 预算 + 出口解析失败快返），
  // 保证按钮不会无限转圈 —— 服务端重启/网络异常时 fetch 可能既不成功也不失败。
  profileIntegrity: (id) => req('GET', '/profiles/' + id + '/integrity', undefined, { timeoutMs: 30000 }),

  // settings（C14 运行时设置中心）
  getSettings: () => req('GET', '/settings'),
  updateSettings: (b) => req('PUT', '/settings', b),
  testLlm: (b) => req('POST', '/settings/test', b),
  // profiles 运行态快照（C20）
  profileRuntime: () => req('GET', '/profiles/runtime'),
  // 数据备份（C22）
  // C30 系统就绪度自检（只读）
  systemReadiness: () => req('GET', '/settings/readiness'),
  storageStats: () => req('GET', '/system/storage'),
  storageCleanup: (b) => req('POST', '/system/storage/cleanup', b),
  exportBackup: () => req('GET', '/backup/export'),
  restoreBackup: (snapshot) => req('POST', '/backup/restore', snapshot),

  // schedules（C17 定时调度，挂 /api/ai/schedules）
  listSchedules: () => req('GET', '/ai/schedules'),
  createSchedule: (b) => req('POST', '/ai/schedules', b),
  updateSchedule: (id, b) => req('PUT', '/ai/schedules/' + id, b),
  deleteSchedule: (id) => req('DELETE', '/ai/schedules/' + id),
  triggerSchedule: (id) => req('POST', '/ai/schedules/' + id + '/trigger'),

  // execution engine（C23 执行引擎：scheduler + worker 池 + 队列 + 资源池）
  executionStatus: () => req('GET', '/ai/execution/scheduler/status'),
  executionQueue: () => req('GET', '/ai/execution/queue'),
  executionWorkers: () => req('GET', '/ai/execution/workers'),
  executionResources: () => req('GET', '/ai/execution/resources'),
  workerStart: (b) => req('POST', '/ai/execution/workers/start', b || {}),
  workerStop: (id) => req('POST', '/ai/execution/workers/' + id + '/stop', {}),
  schedulerCtl: (action) => req('POST', '/ai/execution/scheduler/' + action, {}),
  // C29：执行引擎补齐（提交执行 / 崩溃恢复 / 资源池获取释放）+ 动作契约与策略调试
  executionSubmit: (b) => req('POST', '/ai/execution/submit', b),
  executionRecovery: (b) => req('POST', '/ai/execution/recovery', b || {}),
  resourceAcquire: (b) => req('POST', '/ai/execution/resources/acquire', b),
  resourceRelease: (b) => req('POST', '/ai/execution/resources/release', b),
  // C33：僵尸资源回收（心跳超时/终态任务的残留绑定）
  resourceRecover: (b) => req('POST', '/ai/execution/resources/recover', b),
  schemaValidate: (b) => req('POST', '/ai/schema/validate', b),
  policyDecide: (b) => req('POST', '/ai/policy/decide', b),

  // intelligence（C24 智能记忆：站点画像 / 流记忆 / 失败知识，只读出口）
  intelSites: () => req('GET', '/ai/intelligence/sites'),
  intelSiteDetail: (site) => req('GET', '/ai/intelligence/sites/' + encodeURIComponent(site)),
  intelFlows: () => req('GET', '/ai/intelligence/flows'),
  intelFailures: () => req('GET', '/ai/intelligence/failures'),
  // C28 决策与评估：Router 决策试算 / 环境推荐 / 环境评分 / 经验健康看板 / 站点×环境矩阵
  intelDecision: (b) => req('POST', '/ai/intelligence/decision', b),
  intelRecommend: (b) => req('POST', '/ai/intelligence/profile-recommend', b),
  intelProfiles: () => req('GET', '/ai/intelligence/profiles'),
  intelRecordOutcome: (id, b) => req('POST', '/ai/intelligence/profiles/' + id + '/record', b),
  intelEvaluation: (site) => req('GET', '/ai/intelligence/evaluation/report' + (site ? '?site=' + encodeURIComponent(site) : '')),
  intelMatrix: (sites) => req('GET', '/ai/intelligence/site-profile-matrix' + (sites ? '?sites=' + encodeURIComponent(sites) : '')),
  intelExportPack: (b) => req('POST', '/ai/intelligence/export', b),
  intelImportPack: (b) => req('POST', '/ai/intelligence/import', b),

  // 治理中心（C26）：API Key / 审计日志 / 工作空间与成员（/api/auth 挂载点）
  // C49：会话身份（register/login 公开端点；logout 自管）。多用户模式下 AuthGate 消费。
  login: (b) => req('POST', '/auth/login', b),
  register: (b) => req('POST', '/auth/register', b),
  logout: () => req('POST', '/auth/logout', {}),
  me: () => req('GET', '/auth/me'),
  apiKeys: () => req('GET', '/auth/api-keys'),
  createApiKey: (b) => req('POST', '/auth/api-keys', b),
  revokeApiKey: (id) => req('DELETE', '/auth/api-keys/' + id),
  auditLog: (qs) => req('GET', '/auth/audit' + (qs || '')),
  auditExport: (qs) => req('GET', '/auth/audit/export' + (qs || '')),
  workspaces: () => req('GET', '/auth/workspaces'),
  createWorkspace: (b) => req('POST', '/auth/workspaces', b),
  workspaceMembers: (id) => req('GET', '/auth/workspaces/' + id + '/members'),
  addWorkspaceMember: (id, b) => req('POST', '/auth/workspaces/' + id + '/members', b),

  // browser（C67：browser 操作族全量收口 api.js —— 此前 human-* / evaluate / navigate
  // /screenshot 无 api 导出，BrowserViewer 用内联裸 fetch 不带 Bearer token，
  // C49 多用户部署（FPB_API_TOKEN）下全部 401。统一走 req() 附带会话凭据。
  // 例外：/stream 是 EventSource（无法附带 header），保留内联，边界记录于 BrowserViewer。）
  launch: (id) => req('POST', '/browser/' + id + '/launch'),
  stop: (id) => req('POST', '/browser/' + id + '/stop'),
  // C221：启动后自动 Cookie 预热的进度查询 / 手动重跑 / 取消
  warmup: (id) => req('GET', '/browser/' + id + '/warmup'),
  // C223：第二个参数既兼容旧的「只传站数」，也接受 {sites, force} —— 手动重跑可以强制绕过成熟判定。
  runWarmup: (id, opts) => req('POST', '/browser/' + id + '/warmup',
    typeof opts === 'number' ? { sites: opts } : (opts || {})),
  cancelWarmup: (id) => req('POST', '/browser/' + id + '/warmup/cancel'),
  // C223：自动养 Cookie 的全局开关（系统设置里读写）
  getWarmupSettings: () => req('GET', '/warmup/settings'),
  updateWarmupSettings: (auto) => req('PUT', '/warmup/settings', { auto }),
  // C194：内核版本检测 / 定期检查 / 触发官方更新器
  getEngineStatus: (force) => req('GET', '/system/engine' + (force ? '?force=1' : '')),
  checkEngine: () => req('POST', '/system/engine/check'),
  // C226：viaTask 只在用户显式点「改用系统更新任务」时传 true（默认不碰 schtasks）
  updateEngine: (opts) => req('POST', '/system/engine/update', opts && opts.viaTask ? { viaTask: true } : undefined),
  navigate: (id, url) => req('POST', '/browser/' + id + '/navigate', { url }),
  screenshot: (id) => req('GET', '/browser/' + id + '/screenshot'),
  humanMove: (id, x, y) => req('POST', '/browser/' + id + '/human-move', { x, y }),
  humanClick: (id, selector) => req('POST', '/browser/' + id + '/human-click', { selector }),
  humanType: (id, selector, text) => req('POST', '/browser/' + id + '/human-type', { selector, text }),
  humanScroll: (id, deltaY) => req('POST', '/browser/' + id + '/human-scroll', { deltaY }),
  humanGoogleSearch: (id, query) => req('POST', '/browser/' + id + '/human-google-search', { query }),
  evaluateJs: (id, script) => req('POST', '/browser/' + id + '/evaluate', { script }),

  // vault
  setVault: (id, b) => req('POST', '/vault/' + id, b),
  getVault: (id) => req('GET', '/vault/' + id),

  // tasks
  listTasks: () => req('GET', '/tasks'),
  createTask: (b) => req('POST', '/tasks', b),
  updateTask: (id, b) => req('PUT', '/tasks/' + id, b),
  deleteTask: (id) => req('DELETE', '/tasks/' + id),

  // automation
  runAutomation: (b) => req('POST', '/automation/run', b),
  previewAutomation: (b) => req('POST', '/automation/preview', b),

  // cookies
  exportCookies: (id) => req('GET', '/cookies/' + id + '/export'),

  // AI Browser Operator
  aiListTasks: () => req('GET', '/ai/tasks'),
  aiGetTask: (id) => req('GET', '/ai/tasks/' + id),
  aiStartTask: (id) => req('POST', '/ai/tasks/' + id + '/start'),
  aiPauseTask: (id) => req('POST', '/ai/tasks/' + id + '/pause'),
  aiCancelTask: (id) => req('POST', '/ai/tasks/' + id + '/cancel'),
  aiResumeTask: (id) => req('POST', '/ai/tasks/' + id + '/resume'),
  // C175：人工授权跨域凭据 origin（resume=true 时任务若在 PAUSED_FOR_HUMAN 连带恢复）
  aiAuthorizeOrigin: (id, origin, resume) => req('POST', '/ai/tasks/' + id + '/authorize-origin', { origin, resume: !!resume }),
  aiRetryTask: (id) => req('POST', '/ai/tasks/' + id + '/retry'),
  aiTaskEvents: (id) => req('GET', '/ai/tasks/' + id + '/recent-events'),
  aiHealth: () => req('GET', '/ai/health'),
  // Phase 1.4：Chat / Session / Stats / Snapshot / Approval
  aiChat: (b) => req('POST', '/ai/chat', b),
  aiSessions: () => req('GET', '/ai/sessions'),
  aiLLMStats: () => req('GET', '/ai/llm/stats'),
  aiSnapshots: (id) => req('GET', '/ai/tasks/' + id + '/snapshots'),
  aiApprove: (id) => req('POST', '/ai/tasks/' + id + '/approve'),
  aiReject: (id) => req('POST', '/ai/tasks/' + id + '/reject'),
  aiModify: (id, b) => req('POST', '/ai/tasks/' + id + '/modify', b),

  // Phase 4.3 Observability（agent 路由挂载于 /api/ai）
  aiDashboard: () => req('GET', '/ai/observability/dashboard'),
  aiTrace: (taskId) => req('GET', '/ai/observability/trace/' + taskId),
  aiReplay: (taskId) => req('GET', '/ai/tasks/' + taskId + '/replay'),
  // C27 任务取证：结构化诊断 / 修复尝试 / 执行详情
  aiDiagnosis: (id) => req('GET', '/ai/tasks/' + id + '/diagnosis'),
  aiRepairs: (id) => req('GET', '/ai/tasks/' + id + '/repairs'),
  aiExecutionDetail: (id) => req('GET', '/ai/tasks/' + id + '/execution'),
  // C35：凭据引用（credentialRef）治理 —— 引用注册表，明文只在 Profile 编辑器 vault 维护
  listSecrets: () => req('GET', '/ai/secrets'),
  createSecret: (b) => req('POST', '/ai/secrets', b),
  deleteSecret: (id) => req('DELETE', '/ai/secrets/' + id),
  // C35：崩溃/重启后手动恢复单个 AI 任务（RUNNING/HEALING/RECOVERING 状态可用）
  aiRecoverTask: (id) => req('POST', '/ai/tasks/' + id + '/recover', {}),
};

export default api;
