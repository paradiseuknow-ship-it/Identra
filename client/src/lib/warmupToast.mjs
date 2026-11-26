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
