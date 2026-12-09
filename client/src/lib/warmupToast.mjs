// C221：Cookie 预热回执的翻译层（纯函数，零 React 依赖）。
// 单独成 .mjs 的原因：这样能被 node 直接 import 做离线断言 —— App.jsx 里的 JSX 无法单独执行，
// 内联版本的「完成后提示」就只能靠肉眼看浏览器，属于不可守护的 UI 逻辑。
//
// 口径（与 buildLaunchToast 一致）：
//   · 只翻译后端给的事实，字段缺失就退回中性文案，绝不虚构数字；
//   · 状态全集 running/starting/done/failed/skipped/cancelled，其中 running/starting 不提示
//     （启动瞬间已经有「已启动 + 体检」的回执，再弹一条只会互相盖掉）；
//   · skipped 不是故障（没装 Python 依赖 / 被配置关掉），仍用红色但文案说「跳过」不吓人；
//   · C223：skipKind='auto_off'（自动开关关闭）不提示 —— 那是配置状态不是事件；
//   · queued（全局并发=1 时的排队）**故意不提示**：启动那一刻已经说过「已在后台开始养 Cookie，
//     完成后提示」，这句在排队场景下依然成立；再补一条「排队中」只会让用户以为出了问题。

export const WARMUP_FINAL_STATES = ['done', 'failed', 'skipped', 'cancelled'];

export function isWarmupRunning(w) {
  return !!w && (w.status === 'running' || w.status === 'starting');
}

// C254：环境卡片上的预热状态**翻译层**（纯函数，零 React 依赖）。
//
// 背景（2026-12-10 用户实测）：环境卡片显示「已停止」，下面却仍挂着一条呼吸动画的
// 「养 Cookie 进行中」。后端那一刻的真相是 status='skipped'（环境已成熟，跳过）+ running=false。
//
// 真因（与后端无关，是渲染条件写错）：卡片当时的条件是
//     {warmupState && warmupState.status && (…amber… 养 Cookie 进行中 …)}
// —— 只要 warmupStates 里有任何一条记录就渲染「进行中」，**完全不看状态值**。
// 而这条记录恰恰是诚实的：C244 的「重开控制台接回预热」会把**终态**（done/skipped/cancelled）
// 写回 warmupStates，好让用户刷新后仍看到本轮结果。两件事凑在一起 ⇒ 终态被演成「进行中」，
// 呼吸点永远在闪，用户以为预热卡死。
//
// 口径（与 buildWarmupToast 同一事实源，只是换成分档显示）：
//   · 「进行中」只属于 running/starting/queued；终态一律有各自的文案与配色，**不脉冲**；
//   · 浏览器已停止而状态仍是 running ⇒ 「已中断」，不许再说进行中（这是这次的原始症状）；
//   · 正在启动（launching）期间不做「中断」判定：那一刻 p.running 还没回填，
//     按 p.running 判会把刚点启动的正常预热误报成中断（同 C227 的乐观 UI 时序）；
//   · skipped 沿用 C222 的两分：skipKind='mature' 是好事（绿），其余是跑不了（灰）。
//
// 返回 { kind, label, detail, tone, pulse } 或 null（null = 卡片上什么都不该显示）
//   tone：amber（进行中）/ emerald（成功类）/ slate（中性、已停）/ rose（失败）
export const WARMUP_TONES = {
  amber: { box: 'bg-amber-500/[0.07] border-amber-900/40', text: 'text-amber-300/90', dot: 'bg-amber-400' },
  emerald: { box: 'bg-emerald-500/[0.07] border-emerald-900/40', text: 'text-emerald-300/90', dot: 'bg-emerald-400' },
  slate: { box: 'bg-slate-500/[0.07] border-slate-700/60', text: 'text-slate-300/90', dot: 'bg-slate-500' },
  rose: { box: 'bg-rose-500/[0.07] border-rose-900/40', text: 'text-rose-300/90', dot: 'bg-rose-400' },
};

function warmupProgress(w) {
  if (w.doneSites == null || w.totalSites == null) return '';
  return ' · ' + w.doneSites + '/' + w.totalSites + ' 站';
}

// C255：终态回执要带**发生时间**。
// 理由（用户 2026-12-10 反馈「还没修复完」）：卡片上留着上一条「养 Cookie 已完成 · 9/9 站」，
// 但那是两小时前的事 —— 不带时间的终态看起来就像「此刻的状态」。事实没变，是"何时"丢了。
// 这里只做**陈述**，不做「过期就不显示」的猜测（历史结果本身有价值，隐藏等于另一种失真）。
export function relTimeShort(ms, now) {
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return '';
  const base = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now();
  const d = Math.max(0, base - t);
  if (d < 60 * 1000) return '刚刚';
  const mins = Math.floor(d / 60000);
  if (mins < 60) return mins + ' 分钟前';
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours + ' 小时前';
  return Math.floor(hours / 24) + ' 天前';
}

export function warmupCardView(w, opts) {
  if (!w || !w.status) return null;
  const o = opts || {};
  const launching = o.launching === true;
  // 缺省视为「浏览器在跑」：调用方没给就绝不自作主张说中断（宁可少说，不可乱说）
  const browserRunning = o.browserRunning === false ? false : true;
  // C255：终态统一追加发生时间 —— 历史结果必须能一眼看出是「何时」，不能伪装成当前状态
  const when = relTimeShort(w.finishedAt, o.now);
  const suffix = when ? ' · ' + when : '';

  if (w.status === 'running' || w.status === 'starting' || w.status === 'queued') {
    if (!launching && !browserRunning) {
      return {
        kind: 'interrupted',
        label: '养 Cookie 已中断（环境已停止）',
        detail: '浏览器已停止，本轮预热没有继续；重新启动后可再养一轮',
        tone: 'slate',
        pulse: false,
      };
    }
    if (w.status === 'queued') {
      return { kind: 'queued', label: '养 Cookie 排队中（等前一个跑完）', detail: w.reason || null, tone: 'amber', pulse: true };
    }
    return {
      kind: 'running',
      label: '养 Cookie 进行中' + warmupProgress(w),
      detail: w.tail && w.tail.length ? w.tail[w.tail.length - 1] : null,
      tone: 'amber',
      pulse: true,
    };
  }

  if (w.status === 'done') {
    const r = w.result || null;
    const ratio = r ? r.okSites + '/' + r.totalSites + ' 站' : '';
    const parts = [];
    if (r) {
      const delta = r.cookieDelta >= 0 ? '+' + r.cookieDelta : String(r.cookieDelta);
      parts.push('Cookie ' + r.cookiesBefore + ' → ' + r.cookiesAfter + '（' + delta + '）');
      if ((r.domainsAfter || 0) - (r.domainsBefore || 0) > 0) parts.push('新增域名 ' + ((r.domainsAfter || 0) - (r.domainsBefore || 0)) + ' 个');
      if (r.fingerprintOk === false) parts.push('⚠️ 指纹出现漂移');
    }
    return {
      kind: 'done',
      label: '养 Cookie 已完成' + (ratio ? ' · ' + ratio : '') + suffix,
      detail: parts.length ? parts.join('｜') : null,
      tone: 'emerald',
      pulse: false,
    };
  }

  if (w.status === 'skipped') {
    if (w.skipKind === 'mature') {
      return { kind: 'skipped_mature', label: '已成熟 · 本轮跳过预热' + suffix, detail: w.reason || null, tone: 'emerald', pulse: false };
    }
    return { kind: 'skipped', label: '养 Cookie 已跳过' + suffix, detail: w.reason || '环境不满足条件', tone: 'slate', pulse: false };
  }

  if (w.status === 'failed') {
    return { kind: 'failed', label: '养 Cookie 未完成' + suffix, detail: w.reason || '未知原因', tone: 'rose', pulse: false };
  }

  if (w.status === 'cancelled') {
    return { kind: 'cancelled', label: '养 Cookie 已取消' + suffix, detail: w.reason || (browserRunning ? null : '浏览器已停止'), tone: 'slate', pulse: false };
  }

  return null;
}

// 返回 { ok, msg, detail, durationMs } 或 null（null = 不该弹提示）
export function buildWarmupToast(w) {
  if (!w || !w.status) return null;
  const r = w.result || null;

  if (w.status === 'done') {
    const parts = [];
    if (r) {
      const delta = r.cookieDelta >= 0 ? '+' + r.cookieDelta : String(r.cookieDelta);
      parts.push('Cookie ' + r.cookiesBefore + ' → ' + r.cookiesAfter + '（' + delta + '）');
      const newDomains = (r.domainsAfter || 0) - (r.domainsBefore || 0);
      if (newDomains > 0) parts.push('新增域名 ' + newDomains + ' 个');
      if (r.fingerprintOk === false) parts.push('⚠️ 指纹出现漂移');
    }
    const ratio = r ? r.okSites + '/' + r.totalSites : '?';
    return {
      ok: true,
      msg: '✅ Cookie 预热完成 · ' + ratio + ' 站',
      detail: parts.length ? parts.join('｜') : null,
      durationMs: 8000,
    };
  }

  if (w.status === 'failed') {
    return {
      ok: false,
      msg: 'Cookie 预热未完成',
      detail: w.reason || '未知原因',
      durationMs: 9000,
    };
  }

  if (w.status === 'skipped') {
    // C223：开关关着导致的跳过 ⇒ **不弹**。这是用户自己的配置状态，不是一次事件；
    // 每次启动都弹「已跳过」只会变成噪音。可发现性由「系统设置 → Cookie 养成」的状态行
    // 与环境卡片上的「启动后不自动养 Cookie」标记承担。
    if (w.skipKind === 'auto_off') return null;
    // C222：skipped 有两种语义，不能同一套颜色 ——
    //   skipKind='mature' ⇒ 环境已经够成熟，跳过是**好事**（绿色正向回执）。
    //   其他 skipped   ⇒ 跑不了（缺 Python 依赖 / 被配置关掉），红色提示但要说明原因。
    if (w.skipKind === 'mature') {
      return {
        ok: true,
        msg: '✅ 环境已成熟，跳过预热',
        detail: w.reason || null,
        durationMs: 6000,
      };
    }
    return {
      ok: false,
      msg: 'Cookie 预热已跳过',
      detail: w.reason || '环境不满足条件',
      durationMs: 7000,
    };
  }

  if (w.status === 'cancelled') {
    return {
      ok: false,
      msg: 'Cookie 预热已取消',
      detail: w.reason || null,
      durationMs: 5000,
    };
  }

  return null;
}
