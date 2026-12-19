import React, { useEffect, useState, useCallback, useRef } from 'react';
import api, { getAuthToken, setAuthToken } from './api';
import { toastBus } from './lib/toastBus.mjs';
import { buildWarmupToast, isWarmupRunning, WARMUP_FINAL_STATES, warmupCardView, WARMUP_TONES } from './lib/warmupToast.mjs';
import { useEscapeClose } from './lib/useEscapeClose.mjs';
import ProfileEditor from './components/ProfileEditor';
import ProxyPanel from './components/ProxyPanel';
import TaskPanel from './components/TaskPanel';
import BrowserViewer from './components/BrowserViewer';
import AiPanel from './components/AiPanel';
import ObservabilityPanel from './components/ObservabilityPanel';
import TemplatesPanel from './components/TemplatesPanel';
import LinkPoolPanel from './components/LinkPoolPanel';
import SettingsPanel from './components/SettingsPanel';
import SchedulesPanel from './components/SchedulesPanel';
import ExecutionPanel from './components/ExecutionPanel';
import IntelligencePanel from './components/IntelligencePanel';
import ErrorBoundary from './components/ErrorBoundary';
import ToastHost from './components/ToastHost';
import GovernancePanel from './components/GovernancePanel';
import ReadinessPanel from './components/ReadinessPanel';
import AuthGate from './components/AuthGate';
import TaskDetail from './components/TaskDetail';
import OverviewPage from './components/OverviewPage';
import NewTaskModal from './components/NewTaskModal';
import { useLocale, t, tFn } from './lib/i18n';
import { IconLogo, IconOverview, IconTasks, IconRuns, IconWindow, IconAI, IconClock, IconLayers, IconPulse, IconMemory, IconGlobe, IconShield, IconSettings, IconPlus } from './ui/icons';

// —— C218：启动成功后的正向回执 ——
// 背景：环境健康时此前只弹一句「已启动」，用户无法确认启动时的体检与「基于 IP 的自动对齐」
// 是否真的执行过（负向告警有、正向确认无 ⇒ 不可观测）。这里把后端 launchSummary 翻译成
// 两行提示：出口是谁 + 对齐了什么。
// 口径：ipType 只做**展示标签**映射，判定完全在后端（launchSummaryOf 已按「意图 mode +
// 结果内容等价」双条件判定）；前端不推断、不猜测，字段缺失一律退回中性文案。
const IP_TYPE_LABEL = {
  residential: '住宅宽带',
  mobile: '移动网络',
  datacenter: '数据中心/机房',
  proxy: '代理/VPN',
  unknown: '接入类型未知',
};

// 返回 { msg, detail } —— 首行「体检通过 · 类型 (运营商 / 国家) · IP」，次行对齐结果。
// 拿不到出口 IP 时返回 null（调用方退回原有「已启动」提示，绝不虚构体检结论）。
function buildLaunchToast(summary) {
  if (!summary || !summary.ip) return null;
  const typeLabel = IP_TYPE_LABEL[summary.ipType] || IP_TYPE_LABEL.unknown;
  const who = [summary.isp, summary.countryCode || summary.country].filter(Boolean).join(' / ');
  const msg = '✅ 环境体检通过 · ' + typeLabel + (who ? ' (' + who + ')' : '') + ' · ' + summary.ip;
  const a = summary.autoAligned || {};
  const parts = [];
  if (a.timezone) parts.push('时区 ' + a.timezone);
  if (a.language) parts.push('语言 ' + a.language);
  if (a.geolocation) parts.push('坐标已同步');
  const detail = parts.length
    ? '已自动优化对齐：' + parts.join(' | ')
    : '使用手动配置参数（已通过一致性校验）';
  return { msg, detail };
}


// —— 导航信息架构（C86 AI Workspace 壳层 + C93 PREMIUM REFINEMENT）——
// 四分组：WORKSPACE / AUTOMATION / INSIGHTS / SYSTEM。
// tab key 全部保持与后端无关的历史 key（panels 数据面零改动）；
// readiness 不进导航 —— 降级为 Workspace Health，从顶栏健康 pill 与 SETUP_REQUIRED 自动引导进入。
// C93：Proxy 退出一级导航 —— 收敛到 Settings → Network 小节（tab key 'proxies' 与路由保留）。
const NAV = [
  {
    group: 'Workspace', items: [
      ['overview', 'Overview', <IconOverview />],
      ['tasks', 'Tasks', <IconTasks />],
      ['execution', 'Runs', <IconRuns />],
      ['profiles', 'Browser Profiles', <IconWindow />],
    ],
  },
  {
    group: 'Automation', items: [
      ['ai', 'AI Operator', <IconAI />],
      ['schedules', 'Schedules', <IconClock />],
      ['templates', 'Templates', <IconLayers />],
      ['linkpool', 'Link Pools', <IconGlobe />],
    ],
  },
  {
    group: 'Insights', items: [
      ['observability', 'Activity', <IconPulse />],
      ['intelligence', 'Memory', <IconMemory />],
    ],
  },
  {
    group: 'System', items: [
      ['governance', 'Governance', <IconShield />],
      ['settings', 'Settings', <IconSettings />],
    ],
  },
];

// 顶栏页标题（第一层：普通用户语言）
const TITLES = {
  overview: ['Overview', '你的 AI 工作台全局视图'],
  tasks: ['Tasks', '自动化任务管理'],
  execution: ['Runs', '执行队列与运行记录'],
  profiles: ['Browser Profiles', '浏览器环境与指纹配置'],
  ai: ['AI Operator', '给 AI 一个目标，它来执行'],
  schedules: ['Schedules', '定时自动执行'],
  templates: ['Templates', '指纹模板库'],
  linkpool: ['Link Pools', '自动浏览任务链接池（按分组均衡抽取）'],
  observability: ['Activity', '执行轨迹与事件流'],
  intelligence: ['Memory', '站点画像与经验记忆'],
  proxies: ['Proxies', '代理资源接入'],
  governance: ['Governance', '密钥、审计与协作'],
  settings: ['Settings', '系统配置'],
  readiness: ['Workspace Health', '环境自检与配置引导'],
};

// C185：批量删除的确认词（前端必须手动输入才允许提交；服务端另有 confirm='DELETE_ALL' 令牌）。
const PURGE_CONFIRM_WORD = '全部删除';

export default function App() {
  const [tab, setTab] = useState('overview');
  const [profiles, setProfiles] = useState([]);
  const [proxies, setProxies] = useState([]);
  const [editing, setEditing] = useState(null); // profile object or 'new'
  const [runLog, setRunLog] = useState([]);
  const [viewingId, setViewingId] = useState(null);
  const [detailId, setDetailId] = useState(null);
  const [confirmState, setConfirmState] = useState(null); // { message, onConfirm, ok }
  const [readiness, setReadiness] = useState(null); // C30 就绪度快照（header 徽标用）
  const [needAuth, setNeedAuth] = useState(false); // C49：多用户模式 401 → 全屏登录门控
  const [hasSession, setHasSession] = useState(!!getAuthToken()); // C49：header 退出登录按钮显隐
  const [authTick, setAuthTick] = useState(0); // C49：登录成功后重跑启动探测（readiness + 列表）
  const [newTaskOpen, setNewTaskOpen] = useState(false); // Goal-first 创建流
  const [focusTaskId, setFocusTaskId] = useState(null); // New Task 成功后跳转 AI Operator 并选中该任务
  const [locale, setLocale] = useLocale(); // C93 中英文切换（订阅在 App 根，切换即全树重渲染）

  // 应用内确认弹窗，替代原生 window.confirm（原生框在某些环境下会被静默拦截导致“点击无反应”）
  // C74：第三参 okLabel —— 非删除类破坏性操作（如撤销 API Key）可自定义确认按钮文案，
  //      不再被硬编码的「确认删除」误导；默认保持「确认删除」（现有调用点均为删除语义）。
  const requestConfirm = (message, onConfirm, okLabel) => setConfirmState({ message, onConfirm, okLabel });
  useEscapeClose(!!confirmState, () => setConfirmState(null)); // C43：Esc 关确认弹窗（取消语义，不触发确认）
  const runConfirm = () => {
    const { onConfirm } = confirmState || {};
    setConfirmState(null);
    if (onConfirm) onConfirm();
  };

  // C41：notify 转发到 ToastHost 总线（签名不变，调用方零改动）。
  const notify = (msg, ok = true) => toastBus.emit(msg, ok);

  const loadProfiles = useCallback(async () => {
    try { setProfiles(await api.listProfiles()); } catch (e) { notify(e.message, false); }
  }, []);

  const loadProxies = useCallback(async () => {
    try { setProxies(await api.listProxies()); } catch (e) { notify(e.message, false); }
  }, []);

  useEffect(() => { loadProfiles(); loadProxies(); }, [loadProfiles, loadProxies]);

  // C30：启动即跑就绪度自检——必需项缺失时自动落到引导页（不再让用户自己猜缺什么）
  // C49：探测 401（多用户模式未登录/会话过期）→ 全屏登录门控；本地单机模式永远 200 不触发。
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await api.systemReadiness();
        if (!alive) return;
        setReadiness(r);
        if (r && r.stage === 'SETUP_REQUIRED') setTab('readiness');
      } catch (e) {
        if (alive && e && e.status === 401) setNeedAuth(true);
        /* 其余自检失败不阻断主流程 */
      }
    })();
    return () => { alive = false; };
  }, [authTick]);

  // C49：登录/注册成功回调——交还控制权并重跑启动加载链
  const handleAuthed = useCallback(() => {
    setNeedAuth(false);
    setHasSession(true);
    setAuthTick((t) => t + 1);
    loadProfiles();
    loadProxies();
  }, [loadProfiles, loadProxies]);

  // C49：退出登录（仅会话模式可见；本地单机无 token 不渲染）
  const doLogout = async () => {
    try { await api.logout(); } catch (e) { /* 会话已失效也照常清本地凭据 */ }
    setAuthToken('');
    setHasSession(false);
    setNeedAuth(true);
  };

  // C20：运行态快照轮询（仅 profiles tab 活跃时，5s 一拍；失败静默——运行态是增强不是关键路径）
  const [runtime, setRuntime] = useState({});
  useEffect(() => {
    if (tab !== 'profiles') return undefined;
    let alive = true;
    const tick = async () => {
      try {
        const r = await api.profileRuntime();
        if (!alive) return;
        const m = {};
        (r.profiles || []).forEach((s) => { m[s.profileId] = s; });
        setRuntime(m);
      } catch (e) { /* 静默 */ }
    };
    tick();
    const h = setInterval(tick, 5000);
    return () => { alive = false; clearInterval(h); };
  }, [tab]);

  // —— C221：Cookie 预热进度轮询 ——
  // 为什么用轮询而不是 SSE：预热是「一次性后台任务」，前端只需要知道终态；轮询实现小、
  // 断线自愈，服务重启后也只是多试几次。间隔 5 秒（预热是分钟级的，没必要更密）。
  // 用 ref 存 timer：同一 profile 再次启动时先清旧轮询，避免两条链并行 → 同一条提示弹两次。
  const warmupPolls = useRef({});
  // C244：正在跑的预热状态（id -> {status, startedAt, tail}）⇒ 卡片上能显示「养 Cookie 进行中…」。
  // 此前预热状态只活在轮询闭包里，界面永远看不到「正在跑」——用户只能刷新页面去猜。
  const [warmupStates, setWarmupStates] = useState({});
  // C244：已探查过的环境 id —— 防止 profiles 变化时重复探查同���个环境
  const probedProfiles = useRef({});
  const stopWarmupPoll = (id) => {
    const t = warmupPolls.current[id];
    if (t) { clearTimeout(t); delete warmupPolls.current[id]; }
  };
  const pollWarmup = (id) => {
    stopWarmupPoll(id);
    let ticks = 0;
    const tick = async () => {
      ticks += 1;
      if (ticks > 330) { delete warmupPolls.current[id]; return; } // ≈27 分钟；服务端另有硬超时兜底
      let r = null;
      try { r = await api.warmup(id); } catch (e) { /* 网络抖动 / 服务重启 ⇒ 静默重试 */ }
      const w = r && r.warmup;
      if (w && WARMUP_FINAL_STATES.indexOf(w.status) >= 0) {
        delete warmupPolls.current[id];
        // 终态：从「进行中」列表里摘掉（失败/取消也要摘，否则卡片永远显示进行中）
        setWarmupStates((m) => { const n = { ...m }; delete n[id]; return n; });
        // 已探查过 ⇒ 允许下次 profiles 变化时重新探（新一轮预热可能又跑起来了）
        delete probedProfiles.current[id];
        const tst = buildWarmupToast(w);
        if (tst) toastBus.emit(tst.msg, tst.ok, { detail: tst.detail, durationMs: tst.durationMs });
        return;
      }
      if (w) {
        setWarmupStates((m) => ({ ...m, [id]: w }));
      }
      warmupPolls.current[id] = setTimeout(tick, 5000);
    };
    warmupPolls.current[id] = setTimeout(tick, 5000);
  };
  useEffect(() => () => {
    // 卸载时清空所有轮询定时器（避免定时器泄漏 / 卸载后 setState）
    Object.keys(warmupPolls.current).forEach((k) => stopWarmupPoll(k));
  }, []);

  // C244：控制台页面重开后，**接回正在跑的预热**。
  // 此前 pollWarmup 只在「刚点启动 / 刚点养 Cookie」时挂上 ⇒ 用户刷新页面（或关掉再打开
  // 控制台）后，正在跑的那一轮预热就没人盯了：既没有进度、也没有完成提示，
  // 用户只能靠反复刷新页面去看结果 —— 这正是「这个页面只有重新打开才能刷新」的另一半。
  //
  // ⚠ 依赖必须挂在 **profiles 加载完成** 上，不能只在挂载时跑一次：
  //   挂载那一刻 profiles 还是空数组（loadProfiles 是异步的）⇒ 探查会扫到 0 个环境，
  //   什么也接不回来。这是我第一版实现的真 bug，由端到端测试抓出（卡片不显示「进行中」）。
  //   所以：profiles 一变（首次加载完成 / 之后有增删）就重新探查一次；
  //   已经挂上轮询的跳过，避免两条链并行。
  useEffect(() => {
    let alive = true;
    (async () => {
      for (const p of profiles || []) {
        if (!alive) return;
        if (probedProfiles.current[p.id]) continue;
        probedProfiles.current[p.id] = true;
        try {
          const r = await api.warmup(p.id);
          if (!alive) return;
          const w = r && r.warmup;
          if (w && isWarmupRunning(w)) {
            // 已经在轮询的不要重复挂（避免两条链并行 → 同一提示弹两次）
            if (!warmupPolls.current[p.id]) pollWarmup(p.id);
          } else if (w && WARMUP_FINAL_STATES.indexOf(w.status) >= 0) {
            // 终态（例如刚跑完）：把状态写进卡片，用户刷新后仍能看到最终结果
            setWarmupStates((m) => ({ ...m, [p.id]: w }));
          }
        } catch (e) { /* 静默：该环境没有预热记录 / 网络抖动 */ }
      }
    })();
    return () => { alive = false; };
  }, [profiles]);

  // —— C271：自动浏览任务链接池「已完成」提示轮询 ——
  // 后端在 launch 响应后异步执行（每个网址新开一个标签页、访问完不关闭），状态只在服务端内存：
  // GET /api/auto-browse/status/:profileId 返回 { running, ..., lastRun }。
  // running 期间每 5s 轮询；结束后读 lastRun：completedAll=true → 弹「自动浏览已完成：已访问 X/Y 条」。
  // since 用于区分本轮与上一轮：只有 finishedAt >= since 才提示，避免本轮被跳过（未启用/无链接/已执行过）却弹旧完成。
  const abPolls = useRef({});
  const stopAutoBrowsePoll = (id) => {
    const t = abPolls.current[id];
    if (t) { clearTimeout(t); delete abPolls.current[id]; }
  };
  const resolveAutoBrowseDone = (lr, since) => {
    if (!lr || lr.completedAll !== true) return null;            // 被关窗等中断：不弹「已完成」
    if (Number.isFinite(since) && since > 0 && !(Number(lr.finishedAt) >= since)) return null; // 上一轮的遗留摘要
    const done = Number(lr.done) || 0;
    const total = Number(lr.total) || 0;
    const failed = Number(lr.failed) || 0;
    const msg = failed > 0
      ? ('自动浏览已完成：已访问 ' + done + '/' + total + ' 条（' + failed + ' 条加载失败已跳过）')
      : ('自动浏览已完成：已访问 ' + done + '/' + total + ' 条');
    return { msg, detail: '浏览器里已新开一个标签页显示「自动浏览已完成」；每个网址各占一个标签页，均保留打开' };
  };
  const pollAutoBrowse = (id, since) => {
    stopAutoBrowsePoll(id);
    let ticks = 0;
    const tick = async () => {
      ticks += 1;
      if (ticks > 720) { delete abPolls.current[id]; return; } // ≈60 分钟；链接很多时足够
      let r = null;
      try { r = await api.autoBrowseStatus(id); } catch (e) { /* 网络抖动 / 服务重启 ⇒ 静默重试 */ }
      if (r && r.running) {
        abPolls.current[id] = setTimeout(tick, 5000);
        return;
      }
      delete abPolls.current[id];
      const done = resolveAutoBrowseDone(r && r.lastRun, since);
      if (done) toastBus.emit(done.msg, true, { detail: done.detail, durationMs: 8000 });
    };
    abPolls.current[id] = setTimeout(tick, 2000);
  };
  useEffect(() => () => {
    Object.keys(abPolls.current).forEach((k) => stopAutoBrowsePoll(k));
  }, []);
  // 控制台刷新/重开后接回正在跑的那一轮自动浏览（同预热：挂到 profiles 加载完成上）
  useEffect(() => {
    let alive = true;
    (async () => {
      for (const p of profiles || []) {
        if (!alive) return;
        if (!(p.autoBrowse && p.autoBrowse.enabled)) continue;
        if (abPolls.current[p.id]) continue;
        try {
          const r = await api.autoBrowseStatus(p.id);
          if (!alive) return;
          if (r && r.running && !abPolls.current[p.id]) pollAutoBrowse(p.id, 0);
        } catch (e) { /* 静默 */ }
      }
    })();
    return () => { alive = false; };
  }, [profiles]);

  // C227：启动/重启是**长动作**（真机实测 41s：先经代理解析出口 IP，再拉起内核），
  // 而此前点击后界面零变化 —— 用户只能看到「点了没反应」，然后怀疑是坏了（2026-11-27 用户实测反馈）。
  // 记住每个 id 的启动开始时间，卡片据此显示「启动中… Ns」；失败原因单独留一份在卡片上，
  // 因为 Toast 一闪而过，而「为什么没起来」正是用户此刻最需要的信息。
  const [launchingAt, setLaunchingAt] = useState({}); // id -> 开始时间戳(ms)
  const [launchErr, setLaunchErr] = useState({});     // id -> 失败原因
  const [launchTick, setLaunchTick] = useState(Date.now()); // 每秒推进，用于渲染「已等 Ns」
  const anyLaunching = Object.values(launchingAt).some(Boolean);
  useEffect(() => {
    if (!anyLaunching) return undefined;
    const t = setInterval(() => setLaunchTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [anyLaunching]);

  const launch = async (id) => {
    const launchStartedAt = Date.now();
    setLaunchingAt((m) => ({ ...m, [id]: launchStartedAt }));
    setLaunchErr((m) => ({ ...m, [id]: null }));
    setLaunchTick(Date.now());
    notify('正在启动：解析代理出口 → 拉起浏览器，通常十几秒（代理慢时更久），请稍候');
    try {
      const r = await api.launch(id);
      // C217：启动瞬间回传的体检结论 —— 机房 IP / 代理池出口是支付被拒（ERT17 / UCF18）的
      // 直接原因，必须在启动那一刻就说清楚，而不是只沉在服务端日志里等用户去点「环境体检」。
      const bad = ((r && r.envHealth && r.envHealth.results) || []).filter((x) => !x.ok);
      if (r && r.envHealth && !r.envHealth.pass && bad.length) {
        const ipIssue = bad.find((x) => /数据中心\/机房|代理\/VPN\/Tor/.test(x.msg));
        notify('已启动，但环境体检有 ' + bad.length + ' 项警告：' + (ipIssue || bad[0]).msg, false);
      } else {
        // C218：健康环境给正向回执（绿色，5 秒，可手动关闭）——两行：出口身份 + 对齐结果。
        // 拿不到摘要（未配代理/地理解析失败/旧缓存无类型）时退回原有「已启动」，不虚构。
        const okToast = buildLaunchToast(r && r.launchSummary);
        if (okToast) toastBus.emit(okToast.msg, true, { detail: okToast.detail, durationMs: 5000 });
        else notify('已启动');
        // C192：代理改过之后点启动，服务端会自动重建会话应用新代理 —— 必须说清楚，
        // 否则用户仍以为"要手动停止再启动才生效"。（与上面的体检回执并存，不互相覆盖）
        if (r && r.proxySwitched) notify('代理已变更，已自动重启并应用新代理');
      }
      // C221：启动后自动养 Cookie（后端已在后台拉起）。这里只报一声并开始轮询终态；
      // 完成/失败时再给一次两行回执（绿色「✅ Cookie 预热完成 · N/M 站」/ 红色原因）。
      if (isWarmupRunning(r && r.warmup)) {
        notify('已在后台开始养 Cookie，完成后提示');
        pollWarmup(id);
      }
      // C271：本次启动若配置了自动浏览，后台会逐条开新标签页访问；开始轮询，整轮完成后提示「已完成」。
      const launchedProf = (profiles || []).find((x) => x.id === id);
      if (launchedProf && launchedProf.autoBrowse && launchedProf.autoBrowse.enabled) pollAutoBrowse(id, launchStartedAt);
      await loadProfiles();
    }
    catch (e) {
      const msg = (e && e.message) || String(e);
      setLaunchErr((m) => ({ ...m, [id]: msg })); // 失败原因留在卡片上，不随 Toast 消失
      notify(msg, false);
    } finally {
      setLaunchingAt((m) => ({ ...m, [id]: null }));
    }
  };
  // C254：停止浏览器后，预热必须**当场**从「进行中」摘下来。
  // 后端 stop 路由已经调 warmup.onBrowserStopped()（取消 Python 子进程 + 释放端口记录），
  // 但对子进程的收割是异步的（3s 后才 SIGKILL），所以 stop 返回那一刻 status 可能仍是 running。
  // 这里立刻读一次真实状态：终态 ⇒ 清掉并停掉轮询；仍在跑 ⇒ 保留记录（卡片按「已中断」显示，
  // 因为 p.running 已是 false），继续盯到终态收尾。绝不因为「点了停止」就假装预热跑完了。
  const settleWarmupAfterStop = async (id) => {
    try {
      const r = await api.warmup(id);
      const w = r && r.warmup;
      if (!w || WARMUP_FINAL_STATES.indexOf(w.status) >= 0) {
        stopWarmupPoll(id);
        setWarmupStates((m) => { const n = { ...m }; delete n[id]; return n; });
        delete probedProfiles.current[id]; // 允许下次重开控制台重新探查（新一轮预热会再跑起来）
      } else {
        setWarmupStates((m) => ({ ...m, [id]: w }));
        pollWarmup(id);
      }
    } catch (e) { /* 静默：读不到就沿用上一份状态，卡片仍按「已中断」显示而不是「进行中」 */ }
  };

  const stop = async (id) => {
    try { await api.stop(id); notify('已停止'); await loadProfiles(); await settleWarmupAfterStop(id); }
    catch (e) { notify(e.message, false); }
  };
  // C223：手动养一轮 Cookie。这是显式意图 ⇒ 带 force 绕过「环境已成熟」判定，
  // 且即使「自动养 Cookie」开关关着也照跑（后端对 manual 来源不做开关拦截）。
  const warmupNow = async (id) => {
    try {
      const r = await api.runWarmup(id, { force: true });
      const w = r && r.warmup;
      // 开关关着 ⇒ 启动没开 CDP 端口，后端为此把环境带端口重启了一次（浏览器窗口会重开）。
      // 必须如实说一声，否则用户只会看到浏览器莫名其妙闪一下。
      if (r && r.relaunchedForCdp) notify('已为该环境开启接管端口（浏览器已重启），正在后台养 Cookie');
      if (isWarmupRunning(w)) { notify('已在后台开始养 Cookie，完成后提示'); pollWarmup(id); }
      else if (w && w.status === 'done') notify('养 Cookie 已完成');
      else if (w && w.reason) notify(w.reason, false);
      else notify('已提交养 Cookie 请求');
    } catch (e) { notify('养 Cookie 失败: ' + e.message, false); }
  };
  // C74：duplicate 补 try/catch（C70 D3 同族）——复制失败此前是 unhandled rejection，
  //      用户零反馈、列表不刷新；对齐 launch/stop 的错误处理口径。
  const duplicate = async (id) => {
    try { await api.duplicateProfile(id); await loadProfiles(); notify('已复制'); }
    catch (e) { notify(e.message, false); }
  };
  // C189：单条删除改为专用弹窗 —— 让用户显式选择「是否一并删除本地数据文件」。
  // 默认勾选：库记录一旦删除，磁盘目录就再无 UI 入口（历史遗留 1181 个目录 / 约 16 GB 的成因），
  // 所以「删环境」的默认语义应当是删干净；留档需求可以取消勾选。
  const [removeTarget, setRemoveTarget] = useState(null); // profile 对象 | null
  const [removeFiles, setRemoveFiles] = useState(true);
  const [removing, setRemoving] = useState(false);
  useEscapeClose(!!removeTarget && !removing, () => setRemoveTarget(null));
  const remove = (id) => {
    const p = profiles.find((x) => x.id === id);
    setRemoveFiles(true);
    setRemoveTarget(p || { id, name: id });
  };
  const runRemove = async () => {
    if (!removeTarget) return;
    setRemoving(true);
    try {
      const r = await api.deleteProfile(removeTarget.id, { deleteFiles: removeFiles });
      setRemoveTarget(null);
      await loadProfiles();
      // C242：本地目录一次删不完（safe-delete 单请求删除数有上限）⇒ 服务端会把它入队，
      // 这里连续推进几次，把残留尽快清掉；用户不需要手动再来一遍。
      // C247：pendingFiles 是**真实残留文件数**；remaining 是「还有几个目录没清完」。
      // 此前把 remaining（目录数）当文件数报 ⇒ 用户看到「仍有 1 个文件待回收」，
      // 实际可能还剩几百个文件。
      let pendingFiles = (r && r.cleanupPending) || 0;
      if (removeFiles && pendingFiles > 0) {
        for (let i = 0; i < 60 && pendingFiles > 0; i++) {
          // eslint-disable-next-line no-await-in-loop
          const c = await api.cleanupProfileQueue({});
          pendingFiles = (c && (c.pendingFiles != null ? c.pendingFiles : c.remaining)) || 0;
          if (!c || !c.deleted) break;
        }
      }
      notify(removeFiles
        ? (pendingFiles > 0
          ? `已删除环境；本地目录仍有 ${pendingFiles} 个文件待回收（可稍后在「清理残留」里继续）`
          : '已删除环境及其本地数据文件')
        : '已删除环境（本地文件已保留）');
    } catch (e) {
      // FILES_IN_USE 时环境**没有**被删（服务端在删库前就中止了），提示用户重试或取消勾选
      notify(e.message, false);
    } finally { setRemoving(false); }
  };

  // C185：「全部环境 → 全部删除」。
  // 批量删除是不可逆面，故不走单条那套两行确认框，改为「手输确认词」闸（前端闸 + 服务端 confirm 令牌双保险）。
  // 服务端另有授权 fail-closed：目标集合必须全部可见且可管理，任一不满足整体 403、零删除。
  const [purgeAll, setPurgeAll] = useState(false);
  const [purgeTyped, setPurgeTyped] = useState('');
  const [purging, setPurging] = useState(false);
  const [purgeFiles, setPurgeFiles] = useState(true); // C189：批量删除时是否一并清盘
  useEscapeClose(purgeAll && !purging, () => { setPurgeAll(false); setPurgeTyped(''); });
  const openPurgeAll = () => { setPurgeTyped(''); setPurgeFiles(true); setPurgeAll(true); };
  const runPurgeAll = async () => {
    if (purgeTyped.trim() !== PURGE_CONFIRM_WORD) return;
    setPurging(true);
    try {
      const r = await api.deleteAllProfiles({ all: true, confirm: 'DELETE_ALL', deleteFiles: purgeFiles });
      setPurgeAll(false); setPurgeTyped('');
      await loadProfiles();
      const extra = [
        r.closed ? `关闭 ${r.closed} 个运行中实例` : '',
        r.filesRemoved ? `清理 ${r.filesRemoved} 个本地数据目录` : '',
        r.failed && r.failed.length ? `${r.failed.length} 项清理告警` : '',
      ].filter(Boolean).join('，');
      notify(`已删除 ${r.deleted} 个环境${extra ? '（' + extra + '）' : ''}`);
    } catch (e) { notify(e.message, false); }
    finally { setPurging(false); }
  };
  const runningCount = profiles.filter((p) => p.running).length;

  // C189：孤儿环境目录（库里没有、盘上残留）——删除环境时若选择「保留文件」或历史遗留，
  // 目录会永久无 UI 入口。这里给一个显式出口：先只读清点，确认后才真删。
  const [orphan, setOrphan] = useState(null); // { orphanCount, ids } | null
  const [purgingOrphan, setPurgingOrphan] = useState(false);
  useEscapeClose(!!orphan && !purgingOrphan, () => setOrphan(null));
  const scanOrphans = async () => {
    try {
      const r = await api.listOrphanProfiles();
      if (!r.orphanCount) return notify('没有残留环境文件');
      setOrphan(r);
    } catch (e) { notify(e.message, false); }
  };
  const runPurgeOrphans = async () => {
    setPurgingOrphan(true);
    try {
      const r = await api.purgeOrphanProfiles({ confirm: 'PURGE_ORPHANS' });
      setOrphan(null);
      const extra = r.failed && r.failed.length ? `，${r.failed.length} 个被占用未清理` : '';
      notify(`已清理 ${r.removed} 个残留目录${extra}`);
    } catch (e) { notify(e.message, false); }
    finally { setPurgingOrphan(false); }
  };

  const exportCookies = async (id) => {
    try {
      const cookies = await api.exportCookies(id);
      const blob = new Blob([JSON.stringify(cookies, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `cookies-${id}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      notify(`已导出 ${cookies.length} 条 Cookie`);
    } catch (e) { notify(e.message, false); }
  };

  const [batch, setBatch] = useState(null); // { count, namePrefix } | null
  const [batching, setBatching] = useState(false);

  const runBatch = async () => {
    const count = Number(batch.count);
    if (!Number.isInteger(count) || count < 1 || count > 50) return notify('count 必须是 1-50 的整数', false);
    setBatching(true);
    try {
      const r = await api.batchCreateProfiles({ count, namePrefix: batch.namePrefix || '批量配置' });
      notify(`批量建号完成: 成功 ${r.created ? r.created.length : 0} / 失败 ${r.errors ? r.errors.length : 0}`);
      setBatch(null);
      await loadProfiles();
    } catch (e) { notify(e.message, false); }
    finally { setBatching(false); }
  };

  const addNew = () => setEditing({ name: '', group: 'default', headless: false, proxyMode: 'inline', proxyId: null, fingerprintOverride: {} });

  const rotate = async (id) => {
    try {
      const r = await api.rotateProfileProxy(id);
      if (r.rotated) notify(`已换线: ${r.from || '无'} → ${r.to && r.to.name}`);
      else notify(`无需换线: ${r.reason || '当前代理健康'}`);
      await loadProfiles();
    } catch (e) { notify(e.message, false); }
  };

  const exportProfiles = async () => {
    try {
      const data = await api.exportProfiles();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `profiles-export-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
      notify('已导出（凭据不在导出文件内）');
    } catch (e) { notify(e.message, false); }
  };

  const importProfiles = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = async () => {
      const file = input.files && input.files[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const items = Array.isArray(parsed) ? parsed : parsed.profiles;
        if (!Array.isArray(items)) throw new Error('文件格式不正确（需要 profiles 数组）');
        const r = await api.importProfiles({ profiles: items });
        notify(`导入完成: 成功 ${r.imported ? r.imported.length : 0} / 失败 ${r.errors ? r.errors.length : 0}`);
        await loadProfiles();
      } catch (e) { notify(e.message, false); }
    };
    input.click();
  };

  const onSaved = () => { setEditing(null); loadProfiles(); };

  // New Task 创建成功：关弹窗 → 进 AI Operator 并聚焦新任务
  const onTaskCreated = (taskId) => {
    setNewTaskOpen(false);
    setFocusTaskId(taskId);
    setTab('ai');
  };

  // C49：多用户模式登录门控全屏接管（放在所有 hook 之后，条件返回合法）
  if (needAuth) return <AuthGate onAuthed={handleAuthed} />;

  const [title, desc] = TITLES[tab] || [tab, ''];
  const failedChecks = readiness && !readiness.ok
    ? readiness.checks.filter((c) => !c.ok && !c.optional).length : 0;

  return (
    <div className="min-h-screen flex bg-ink">
      {/* —— 侧栏 220px：分组导航，空间产生层级 —— */}
      <aside className="w-[220px] shrink-0 h-screen sticky top-0 flex flex-col border-r border-edge/70 bg-[#0D0E13] px-3 pb-4 overflow-y-auto">
        <div className="flex items-center gap-2.5 px-2.5 pt-4 pb-1">
          <IconLogo />
          <div>
            <div className="text-sm font-semibold text-slate-100 leading-tight">Identra</div>
            <div className="text-[10px] text-slate-600">AI Browser Workspace</div>
          </div>
        </div>
        <nav className="flex-1 space-y-0.5">
          {NAV.map((g) => (
            <div key={g.group}>
              <div className="navgroup">{t('navGroup.' + g.group, g.group)}</div>
              {g.items.map(([k, label, icon]) => (
                <button key={k} onClick={() => setTab(k)}
                  className={`navitem ${tab === k ? 'navitem-active' : ''}`}>
                  <span className="text-slate-500 shrink-0 [&>svg]:block">{icon}</span>
                  {t('nav.' + k, label)}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <div className="px-2.5 pt-3 text-[10px] text-slate-700 border-t border-edge/50 mt-3">
          Generic AI Browser Operator
        </div>
      </aside>

      <div className="flex-1 min-w-0 flex flex-col min-h-screen">
        {/* —— 顶栏：页标题 + Workspace Health pill + New Task + 会话 —— */}
        <header className="h-14 shrink-0 flex items-center gap-3 px-8 border-b border-edge/70 bg-ink/80 backdrop-blur sticky top-0 z-30">
          <div className="min-w-0">
            <span className="text-sm font-medium text-slate-200">{t('title.' + tab, title)}</span>
            <span className="text-xs text-slate-600 ml-2.5 hidden md:inline">{t('desc.' + tab, desc)}</span>
          </div>
          <div className="ml-auto flex items-center gap-2.5">
            <button onClick={() => setLocale(locale === 'zh' ? 'en' : 'zh')}
              title="中文 / English"
              className="btn btn-ghost text-xs px-2 w-8 justify-center">
              {t('c.lang')}
            </button>
            {readiness && (
              <button onClick={() => setTab('readiness')}
                title={failedChecks ? `点击查看：${readiness.checks.filter((c) => !c.ok && !c.optional).map((c) => c.label).join('、')}` : '全部必需项就绪'}
                className={`pill ${readiness.ok ? 'text-emerald-400 bg-emerald-500/10 hover:bg-emerald-500/15' : 'text-amber-400 bg-amber-500/10 hover:bg-amber-500/15'} transition-colors`}>
                <span className={`w-1.5 h-1.5 rounded-full ${readiness.ok ? 'bg-emerald-400' : 'bg-amber-400'}`} />
                {readiness.ok ? 'All systems operational' : tFn('top.healthIssues', failedChecks)}
              </button>
            )}
            <button onClick={() => setNewTaskOpen(true)} className="btn btn-primary px-3.5 py-1.5 text-[13px]">
              <IconPlus size={13} /> {t('top.newTask', 'New Task')}
            </button>
            {hasSession && (
              <button onClick={doLogout} title="结束当前会话并返回登录页"
                className="btn btn-ghost text-xs">{t('top.logout', '退出')}</button>
            )}
          </div>
        </header>

        {/* —— 内容区：max-w 1400 + 40–64px 页边距 —— */}
        <main className="flex-1 overflow-auto">
          <div className="max-w-page mx-auto px-10 py-8">
            <ErrorBoundary key={tab} name={tab}>
              {tab === 'overview' && (
                <OverviewPage
                  profiles={profiles}
                  readiness={readiness}
                  onNewTask={() => setNewTaskOpen(true)}
                  onNavigate={setTab}
                />
              )}
              {tab === 'profiles' && (
                <ProfilesTab
                  profiles={profiles} proxies={proxies} runtime={runtime}
                  onAdd={addNew} onEdit={setEditing} onLaunch={launch} onStop={stop}
                  onDuplicate={duplicate} onRemove={remove} onView={setViewingId}
                  onRotate={rotate} onExport={exportProfiles} onImport={importProfiles}
                  onExportCookies={exportCookies} onRemoveAll={openPurgeAll} onPurgeOrphans={scanOrphans}
                  onWarmup={warmupNow}
                  warmupStates={warmupStates}
                  notify={notify} onBatch={() => setBatch({ count: 5, namePrefix: '批量配置' })}
                  launchingAt={launchingAt} launchErr={launchErr} launchTick={launchTick}
                  onDismissLaunchErr={(id) => setLaunchErr((m) => ({ ...m, [id]: null }))}
                />
              )}
              {tab === 'templates' && <TemplatesPanel notify={notify} requestConfirm={requestConfirm} />}
              {tab === 'linkpool' && <LinkPoolPanel notify={notify} requestConfirm={requestConfirm} />}
              {tab === 'proxies' && <ProxyPanel proxies={proxies} onChange={loadProxies} notify={notify} requestConfirm={requestConfirm} />}
              {tab === 'tasks' && <TaskPanel profiles={profiles} notify={notify} onLog={setRunLog} requestConfirm={requestConfirm} />}
              {tab === 'ai' && (
                <AiPanel
                  profiles={profiles} notify={notify}
                  onViewDetail={setDetailId}
                  onGoToSettings={() => setTab('settings')}
                  onOpenBrowser={setViewingId}
                  focusTaskId={focusTaskId}
                />
              )}
              {tab === 'schedules' && <SchedulesPanel profiles={profiles} notify={notify} requestConfirm={requestConfirm} onViewDetail={setDetailId} />}
              {tab === 'execution' && <ExecutionPanel notify={notify} />}
              {tab === 'intelligence' && <IntelligencePanel notify={notify} />}
              {tab === 'readiness' && <ReadinessPanel notify={notify} onNavigate={setTab} onRefresh={setReadiness} />}
              {tab === 'governance' && <GovernancePanel notify={notify} requestConfirm={requestConfirm} />}
              {tab === 'observability' && <ObservabilityPanel onViewDetail={setDetailId} />}
              {/* C93 修复：settings tab 此前从未挂载（C86 重构遗漏，点击 Settings 渲染空白）；
                  C93 IA：Proxy 收敛进 Settings → Network 小节（proxies 数据面与 loadProxies 复用） */}
              {tab === 'settings' && (
                <SettingsPanel
                  notify={notify}
                  requestConfirm={requestConfirm}
                  proxies={proxies}
                  onReloadProxies={loadProxies}
                />
              )}
            </ErrorBoundary>
          </div>
        </main>
      </div>

      {editing && (
        <ProfileEditor
          profile={editing}
          proxies={proxies}
          onClose={() => setEditing(null)}
          onSaved={onSaved}
          notify={notify}
        />
      )}

      {viewingId && (
        <BrowserViewer profileId={viewingId} onClose={() => setViewingId(null)} />
      )}

      {detailId && (
        <TaskDetail taskId={detailId} onClose={() => setDetailId(null)} />
      )}

      {newTaskOpen && (
        <NewTaskModal
          profiles={profiles}
          notify={notify}
          onClose={() => setNewTaskOpen(false)}
          onCreated={onTaskCreated}
        />
      )}

      <ToastHost />
      {/* C74：批量建号弹窗从 ProfilesTab 移回 App —— batch/batching/setBatch/runBatch/loadProfiles
          全部是 App 作用域，ProfilesTab 从未收到这些标识符 → 弹窗块渲染即 ReferenceError
          （配置管理 tab 整页被 C40 ErrorBoundary 掩成错误卡，SSR 探针实录 batch is not defined）。
          「批量」按钮经既有 onBatch prop 打开，状态所有权与渲染位置对齐。 */}
      {batch && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => !batching && setBatch(null)}>
          <div className="w-96 card p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="font-medium mb-4 text-slate-100">{t('c.batchTitle')}</div>
            <div className="space-y-3 text-sm">
              <label className="block">
                <span className="label">{t('c.count')}</span>
                <input type="number" min="1" max="50" className="inp w-full" value={batch.count}
                  onChange={(e) => setBatch({ ...batch, count: e.target.value })} />
              </label>
              <label className="block">
                <span className="label">{t('c.prefix')}</span>
                <input className="inp w-full" value={batch.namePrefix}
                  onChange={(e) => setBatch({ ...batch, namePrefix: e.target.value })} />
              </label>
              <div className="text-xs text-slate-500">{t('c.batchNote')}</div>
            </div>
            <div className="flex justify-end gap-2 mt-5">
              <button onClick={() => setBatch(null)} disabled={batching} className="btn btn-outline">{t('c.cancel')}</button>
              <button onClick={runBatch} disabled={batching} className="btn btn-primary">
                {batching ? t('c.creating') : t('c.create')}
              </button>
            </div>
          </div>
        </div>
      )}
      {confirmState && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-80 card p-5 shadow-2xl">
            <div className="text-sm text-slate-200 mb-5">{confirmState.message}</div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setConfirmState(null)} className="btn btn-outline">{t('c.cancel')}</button>
              <button onClick={runConfirm} className="btn btn-danger">{confirmState.okLabel || t('c.confirmDelete')}</button>
            </div>
          </div>
        </div>
      )}
      {removeTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-[440px] card p-5 shadow-2xl border-rose-900/40">
            <div className="text-sm font-semibold text-rose-300 mb-1">删除环境</div>
            <div className="text-xs text-slate-400 leading-relaxed mb-3">
              将删除「<b className="text-slate-100">{removeTarget.name || removeTarget.id}</b>」
              {removeTarget.running && <>（该环境正在运行，会先被关闭）</>}
              及其已保存的登录凭据，<b className="text-rose-300">删除后不可恢复</b>。
            </div>
            <label className="flex items-start gap-2.5 mb-2 p-3 rounded border border-edge bg-black/20 cursor-pointer">
              <input type="checkbox" className="mt-0.5 accent-rose-500" checked={removeFiles} disabled={removing}
                onChange={(e) => setRemoveFiles(e.target.checked)} />
              <span className="text-xs text-slate-300 leading-relaxed">
                同时删除本地数据文件（Cookie / 缓存 / 登录态）
                <span className="block text-[11px] text-slate-500 mt-0.5">
                  取消勾选＝只从列表中移除，磁盘目录保留（之后只能靠「清理残留」回收）
                </span>
              </span>
            </label>
            <div className="text-[11px] text-slate-500 mb-4">
              需要留存请先「导出」环境配置与 Cookie。
            </div>
            <div className="flex justify-end gap-2">
              <button onClick={() => setRemoveTarget(null)} disabled={removing} className="btn btn-outline">{t('c.cancel')}</button>
              <button onClick={runRemove} disabled={removing} className="btn btn-danger">
                {removing ? '删除中…' : '确认删除'}
              </button>
            </div>
          </div>
        </div>
      )}
      {orphan && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-[440px] card p-5 shadow-2xl border-amber-900/40">
            <div className="text-sm font-semibold text-amber-300 mb-1">清理残留环境文件</div>
            <div className="text-xs text-slate-400 leading-relaxed mb-3">
              发现 <b className="text-slate-100">{orphan.orphanCount}</b> 个残留目录：其环境记录已不在列表中，
              磁盘上的数据目录仍然留存（Cookie / 缓存 / 登录态）。清理后这些目录被
              <b className="text-rose-300">永久删除</b>，不会影响列表中的任何环境。
            </div>
            {Array.isArray(orphan.ids) && orphan.ids.length > 0 && (
              <div className="mb-3 max-h-24 overflow-auto rounded border border-edge bg-black/30 p-2 font-mono text-[11px] text-slate-500">
                {orphan.ids.slice(0, 12).map((x) => <div key={x}>{x}</div>)}
                {orphan.orphanCount > 12 && <div>…共 {orphan.orphanCount} 个{orphan.truncated ? '（仅列出前 200 个）' : ''}</div>}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button onClick={() => setOrphan(null)} disabled={purgingOrphan} className="btn btn-outline">取消</button>
              <button onClick={runPurgeOrphans} disabled={purgingOrphan} className="btn btn-danger">
                {purgingOrphan ? '清理中…' : `确认清理 ${orphan.orphanCount} 个`}
              </button>
            </div>
          </div>
        </div>
      )}
      {purgeAll && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
          <div className="w-[440px] card p-5 shadow-2xl border-rose-900/40">
            <div className="text-sm font-semibold text-rose-300 mb-1">删除全部环境</div>
            <div className="text-xs text-slate-400 leading-relaxed mb-3">
              将删除当前可见的 <b className="text-slate-100">{profiles.length}</b> 个环境
              {runningCount > 0 && <>（其中 <b className="text-amber-300">{runningCount}</b> 个正在运行，会先被关闭）</>}。
              环境本身与已保存的登录凭据一并清除，<b className="text-rose-300">删除后不可恢复</b>。
              若需要留存，请先「导出」。
            </div>
            <label className="flex items-start gap-2.5 mb-3 p-3 rounded border border-edge bg-black/20 cursor-pointer">
              <input type="checkbox" className="mt-0.5 accent-rose-500" checked={purgeFiles} disabled={purging}
                onChange={(e) => setPurgeFiles(e.target.checked)} />
              <span className="text-xs text-slate-300 leading-relaxed">
                同时删除本地数据文件（Cookie / 缓存 / 登录态）
                <span className="block text-[11px] text-slate-500 mt-0.5">
                  取消勾选＝只清空列表，磁盘目录全部保留（可用「清理残留」回收）
                </span>
              </span>
            </label>
            <label className="block mb-4">
              <span className="label">输入「{PURGE_CONFIRM_WORD}」以确认</span>
              <input autoFocus className="inp w-full" value={purgeTyped} disabled={purging}
                placeholder={PURGE_CONFIRM_WORD}
                onChange={(e) => setPurgeTyped(e.target.value)} />
            </label>
            <div className="flex justify-end gap-2">
              <button onClick={() => { setPurgeAll(false); setPurgeTyped(''); }} disabled={purging} className="btn btn-outline">取消</button>
              <button onClick={runPurgeAll} disabled={purging || purgeTyped.trim() !== PURGE_CONFIRM_WORD} className="btn btn-danger">
                {purging ? '删除中…' : '确认删除全部'}
              </button>
            </div>
          </div>
        </div>
      )}
      {runLog.length > 0 && (
        <div className="fixed bottom-5 left-5 max-w-md max-h-60 overflow-auto bg-black/80 border border-edge rounded p-3 text-xs font-mono text-green-300">
          {runLog.map((l, i) => <div key={i}>{l}</div>)}
        </div>
      )}
    </div>
  );
}

// C74：具名导出 ProfilesTab —— 守护测试（test_c74）SSR 探针需零浏览器渲染运行中配置态；
// 对 Vite 构建零影响（default 导出 App 不变）。
// UI 重构：Browser Profiles 成为清晰核心资源 —— 分组卡 + 运行态前置 + 指纹细节收敛到一行摘要。
export function ProfilesTab({ profiles, proxies, runtime, onAdd, onEdit, onLaunch, onStop, onDuplicate, onRemove, onView, onRotate, onExport, onImport, onExportCookies, onBatch, onRemoveAll, onPurgeOrphans, onWarmup, warmupStates, notify,
  launchingAt, launchErr, launchTick, onDismissLaunchErr }) {
  const [integrity, setIntegrity] = useState(null); // { id, report } | null
  const [checkingId, setCheckingId] = useState(null);

  const fmtUptime = (ms) => {
    if (!ms || ms < 0) return '0s';
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm' + (s % 60) + 's';
    const h = Math.floor(m / 60);
    return h + 'h' + (m % 60) + 'm';
  };

  const runIntegrity = async (p) => {
    setCheckingId(p.id);
    try {
      const report = await api.profileIntegrity(p.id);
      setIntegrity({ id: p.id, name: p.name, report });
      // C250：出口解析失败的真实原因（如代理凭据过期）直接告诉用户，
      // 否则面板只有一句无指向性的「出口 IP 地理未解析」，用户不知道该换什么。
      if (report && report.ipGeoStatus && report.ipGeoStatus.status === 'unresolved' && report.ipGeoStatus.error) {
        notify('出口解析失败：' + report.ipGeoStatus.error, false);
      }
    } catch (e) { notify(e.message, false); }
    finally { setCheckingId(null); }
  };

  const groups = profiles.reduce((acc, p) => {
    const g = p.group || 'default';
    (acc[g] = acc[g] || []).push(p);
    return acc;
  }, {});

  return (
    <div className="fade-up">
      <div className="flex items-center justify-between mb-5">
        <h2 className="text-lg font-semibold text-slate-100">全部环境（{profiles.length}）</h2>
        <div className="flex gap-2">
          <button onClick={onImport} className="btn btn-outline text-xs">导入</button>
          <button onClick={onExport} className="btn btn-outline text-xs">导出</button>
          <button onClick={onBatch} className="btn btn-outline text-xs" title="同模板基线 + 每号独立 seed（同形不同样）">批量创建</button>
          {profiles.length > 0 && (
            <button onClick={onRemoveAll} className="btn btn-outline text-xs border-rose-900/50 hover:text-rose-300 hover:border-rose-800"
              title="删除全部环境（不可恢复，需输入确认词）">全部删除</button>
          )}
          {/* C189：库里没有、盘上残留的环境数据目录（删除时选择「保留文件」或历史遗留会产生） */}
          <button onClick={onPurgeOrphans} className="btn btn-outline text-xs"
            title="清点并清理不在列表中的残留环境数据目录">清理残留</button>
          <button onClick={onAdd} className="btn btn-primary text-xs">+ 新建 Profile</button>
        </div>
      </div>

      {profiles.length === 0 && (
        <div className="card flex flex-col items-center text-center px-6 py-14">
          <div className="text-sm text-slate-300">还没有 Browser Profile</div>
          <div className="text-xs text-slate-500 mt-1.5 max-w-sm">Profile 是 AI 工作的浏览器环境：指纹、代理、Cookie 都由它承载。创建一个，或批量生成一组。</div>
          <div className="mt-4 flex gap-2">
            <button onClick={onAdd} className="btn btn-primary text-xs">新建 Profile</button>
            <button onClick={onBatch} className="btn btn-outline text-xs">批量创建</button>
          </div>
        </div>
      )}

      {Object.entries(groups).map(([g, items]) => {
        const running = items.filter((p) => p.running).length;
        return (
          <div key={g} className="mb-7">
            <div className="flex items-center gap-2.5 mb-3">
              <span className="text-[13px] font-medium text-slate-300">{g}</span>
              <span className="text-xs text-slate-500">{items.length} profiles</span>
              {running > 0 && (
                <span className="inline-flex items-center gap-1.5 text-xs text-emerald-400">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />{running} running
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {items.map((p) => <ProfileCard key={p.id} p={p} rt={runtime && runtime[p.id]} fmtUptime={fmtUptime}
                onView={onView} onStop={onStop} onExportCookies={onExportCookies} onLaunch={onLaunch}
                onEdit={onEdit} onDuplicate={onDuplicate} onRotate={onRotate} onRemove={onRemove}
                onWarmup={onWarmup}
                warmupState={warmupStates && warmupStates[p.id]}
                launchingAt={launchingAt && launchingAt[p.id]} launchErr={launchErr && launchErr[p.id]}
                launchTick={launchTick} onDismissLaunchErr={onDismissLaunchErr}
                runIntegrity={runIntegrity} checkingId={checkingId} />)}
            </div>
          </div>
        );
      })}

      {integrity && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setIntegrity(null)}>
          <div className="w-[560px] max-h-[70vh] overflow-auto card p-5 shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-3">
              <div className="font-medium text-slate-100">
                环境体检 — {integrity.name}
                <span className={`ml-2 pill text-xs ${integrity.report.pass ? 'bg-emerald-500/10 text-emerald-300' : 'bg-amber-500/10 text-amber-300'}`}>
                  {integrity.report.status}
                </span>
              </div>
              <button onClick={() => setIntegrity(null)} className="text-slate-400 hover:text-slate-200">✕</button>
            </div>
            <div className="space-y-1 text-xs font-mono">
              {(integrity.report.results || []).map((r, i) => (
                <div key={i} className="flex items-start gap-2">
                  <span className={r.ok ? 'text-emerald-400' : 'text-amber-400'}>{r.ok ? '✓' : '⚠'}</span>
                  <span className="text-slate-500 w-20 shrink-0">{r.area}</span>
                  <span className="text-slate-300">{r.msg}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function ProfileCard({ p, rt, fmtUptime, onView, onStop, onExportCookies, onLaunch, onEdit, onDuplicate, onRotate, onRemove, onWarmup, warmupState, runIntegrity, checkingId,
  launchingAt, launchErr, launchTick, onDismissLaunchErr }) {
  // C227：启动中的秒数与阶段提示 —— 真机上这段可能持续 40s+，不给进度用户就当它死了
  const launching = !!launchingAt;
  const waitedSec = launching ? Math.max(0, Math.floor(((launchTick || Date.now()) - launchingAt) / 1000)) : 0;
  const launchPhase = waitedSec < 3
    ? '正在建立代理连接并解析出口 IP'
    : (waitedSec < 15 ? '正在拉起浏览器内核' : '代理出口解析较慢，仍在进行（未超时）');
  // C254：预热回执的文案/配色/是否脉冲，全部由纯函数翻译（可离线守护）。
  // 传 p.running 是为了咬住「浏览器已停止却仍说进行中」这一症状；launching 期间不判中断。
  const warmupView = warmupCardView(warmupState, { browserRunning: !!p.running, launching, now: Date.now() });
  return (
    <div className={`card card-hover p-4 ${p.running ? 'border-emerald-900/40' : ''} ${launching ? 'border-sky-900/50' : ''}`}>
      <div className="flex items-start justify-between">
        <div className="min-w-0">
          <div className="font-medium text-slate-100 truncate">{p.name}</div>
          <div className="text-xs text-slate-500 mt-0.5">{p.fingerprint ? `${p.fingerprint.os} · ${p.fingerprint.timezone}` : p.id}</div>
        </div>
        <span className={`pill shrink-0 ${launching ? 'bg-sky-500/10 text-sky-300' : (p.running ? 'bg-emerald-500/10 text-emerald-400' : 'text-slate-400')}`}>
          <span className={`w-1.5 h-1.5 rounded-full ${launching ? 'bg-sky-400 animate-pulse' : (p.running ? 'bg-emerald-400' : 'bg-slate-600')}`} />
          {launching ? '启动中…' : (p.running ? '运行中' : '已停止')}
        </span>
      </div>
      {/* C227：启动中的进度回执（替代「点了没反应」的沉默） */}
      {launching && (
        <div className="mt-3 rounded-lg bg-sky-500/[0.07] border border-sky-900/40 px-3 py-2 text-xs">
          <div className="text-sky-300/90 flex items-center gap-1.5">
            <span className="w-1.5 h-1.5 rounded-full bg-sky-400 animate-pulse" />
            正在启动 · 已等 {waitedSec}s
          </div>
          <div className="text-slate-400 mt-0.5">{launchPhase}</div>
        </div>
      )}
      {/* C244：预热的实时/终态回执；C254：**「进行中」只属于真正在跑的那一轮** ——
          旧条件是 `warmupState && warmupState.status`，任何一条记录（含已成熟跳过、已完成、
          已取消）都渲染成呼吸的「养 Cookie 进行中」，于是「已停止 + 进行中」同时出现。 */}
      {warmupView && (
        <div className={`mt-3 rounded-lg px-3 py-2 text-xs border ${WARMUP_TONES[warmupView.tone].box}`}>
          <div className={`flex items-center gap-1.5 ${WARMUP_TONES[warmupView.tone].text}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${WARMUP_TONES[warmupView.tone].dot} ${warmupView.pulse ? 'animate-pulse' : ''}`} />
            {warmupView.label}
          </div>
          {warmupView.detail && (
            <div className="text-slate-400 mt-0.5 truncate" title={warmupView.detail}>
              {warmupView.detail}
            </div>
          )}
        </div>
      )}
      {/* C227：失败原因常驻在卡片上（Toast 一闪而过，而「为什么没起来」是当下最需要的信息） */}
      {!launching && launchErr && (
        <div className="mt-3 rounded-lg bg-rose-500/[0.07] border border-rose-900/40 px-3 py-2 text-xs">
          <div className="text-rose-300">启动失败</div>
          <div className="text-slate-300 mt-0.5 leading-relaxed break-words">{launchErr}</div>
          <button onClick={() => onDismissLaunchErr && onDismissLaunchErr(p.id)} className="text-[11px] text-slate-500 hover:text-slate-300 mt-1">知道了</button>
        </div>
      )}
      {p.running && rt && (
        <div className="mt-3 rounded-lg bg-emerald-500/[0.07] border border-emerald-900/40 px-3 py-2 text-xs space-y-0.5">
          <div className="text-emerald-300/90">运行 {fmtUptime(rt.uptimeMs)}
            <span className="text-slate-500 ml-2">页签 {rt.pagesCount || 1}</span>
            {rt.proxyId && <span className="text-slate-500 ml-2" title="本次会话使用的代理">代理 {rt.proxyId}</span>}
          </div>
          {rt.currentUrl && <div className="text-slate-400 truncate" title={rt.currentUrl}>{rt.currentUrl}</div>}
        </div>
      )}
      {p.fingerprint && (
        <div className="mt-3 text-[11px] text-slate-500 truncate" title={`${p.fingerprint.screen.width}x${p.fingerprint.screen.height} @ ${p.fingerprint.screen.pixelRatio}x · ${p.fingerprint.language}`}>
          {p.fingerprint.screen.width}×{p.fingerprint.screen.height} · {p.fingerprint.language} · {p.fingerprint.userAgent.slice(0, 40)}…
        </div>
      )}
      {/* C223：单环境关掉「自动养 Cookie」时留一个显式标记 ——
          否则用户只看到「启动之后什么都没发生」，会怀疑是预热坏了 */}
      {p.autoWarmup === false && (
        <div className="mt-2 text-[11px] text-amber-400/90" title="该环境启动后不会自动养 Cookie；可在「编辑」里改单环境开关，或在系统设置里改总开关">
          启动后不自动养 Cookie
        </div>
      )}
      <div className="mt-2 text-[11px] text-slate-500">
        {p.vault?.locked ? (
          <span className="text-amber-400" title="数据以其他主密钥加密，重新录入后自动恢复">凭据已锁定（主密钥不匹配）— 编辑可重新录入</span>
        ) : (
          <>凭据：{p.vault?.hasEmail ? '邮箱' : '—'} · {p.vault?.hasPassword ? '密码' : '—'}{p.vault?.card ? ` · 卡尾 ${p.vault.card.numberMasked?.slice(-4)}` : ''}</>
        )}
      </div>
      <div className="mt-3.5 flex flex-wrap gap-1.5 text-xs">
        {p.running ? (
          <>
            <button onClick={() => onView(p.id)} className="btn btn-accent px-2.5 py-1 text-xs">实时画面</button>
            <button onClick={() => onLaunch(p.id)} disabled={launching} className="btn btn-outline px-2.5 py-1 text-xs disabled:opacity-50" title="重启浏览器实例：代理配置已变更时自动重建会话应用新代理（C197）">{launching ? '重启中… ' + waitedSec + 's' : '重启'}</button>
            <button onClick={() => onStop(p.id)} disabled={launching} className="btn btn-outline px-2.5 py-1 text-xs hover:text-rose-300 disabled:opacity-50">停止</button>
            <button onClick={() => onExportCookies(p.id)} className="btn btn-outline px-2.5 py-1 text-xs" title="导出运行中浏览器的全部 Cookie（JSON）">Cookie</button>
            <button onClick={() => onWarmup(p.id)} className="btn btn-outline px-2.5 py-1 text-xs" title="立即养一轮 Cookie：手动执行不受自动开关影响，且强制跳过「已成熟」判定">养 Cookie</button>
          </>
        ) : (
          <button onClick={() => onLaunch(p.id)} disabled={launching} className="btn btn-primary px-2.5 py-1 text-xs disabled:opacity-50">{launching ? '启动中… ' + waitedSec + 's' : '启动'}</button>
        )}
        <button onClick={() => onEdit(p)} className="btn btn-ghost px-2.5 py-1 text-xs">编辑</button>
        <button onClick={() => onDuplicate(p.id)} className="btn btn-ghost px-2.5 py-1 text-xs">复制</button>
        {p.proxyId && (
          <button onClick={() => onRotate(p.id)} className="btn btn-ghost px-2.5 py-1 text-xs" title="把保存代理换到同池健康替补">换线</button>
        )}
        <button onClick={() => runIntegrity(p)} disabled={checkingId === p.id}
          className="btn btn-ghost px-2.5 py-1 text-xs disabled:opacity-50"
          title="指纹一致性体检（启动态镜像）">
          {checkingId === p.id ? '体检中…' : '体检'}
        </button>
        <button onClick={() => onRemove(p.id)} className="btn btn-ghost px-2.5 py-1 text-xs hover:text-rose-300">删除</button>
      </div>
    </div>
  );
}
