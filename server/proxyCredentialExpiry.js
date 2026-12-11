'use strict';

/**
 * 代理凭据自带的到期时间（C268）。纯函数、零依赖，**只用于提示**，不改变任何通过 / 阻止判定。
 *
 * 实测（2026-12-12，同一代理商的 4 条凭据）：用户名以「-<3 位数字>-<10 位数字>」结尾，
 * 末尾 10 位是一个 Unix 秒时间戳，恒等于「环境创建时刻 + 约 2 小时」：
 *   333  创建 02:53 → 时间戳 04:51:45；监视里最后一次认证通过 04:51:04，04:52:04 起连续被拒 68 分钟
 *   222  创建 01:12 → 时间戳 03:10:04；02:56 通过，03:16 起被拒
 *   001  创建 19:59 → 时间戳 21:56:18；其后一直被拒
 *   444  创建 05:46 → 时间戳 07:41
 * 时间戳晚于创建时刻，所以它不可能是「生成时刻」，而是到期时刻。凭据到期后被拒绝，
 * 与 IP 是否被封、浏览器怎么用它都无关。
 *
 * 这只是对**这一家**代理商用户名格式的推断。别的代理商的用户名也可能恰好以 10 位数字结尾，
 * 所以：时间戳超出 [2024, 2036) 视为无效；时间戳未到期时只在「30 分钟内到期」才提示（随机数字
 * 恰好落在未来 30 分钟内的概率约万分之三）；已到期时只在**上游确实拒绝了凭据**的前提下才据此改写结论。
 */

const MIN_S = Date.UTC(2024, 0, 1) / 1000;
const MAX_S = Date.UTC(2036, 0, 1) / 1000;
const SOON_MS = 30 * 60 * 1000;

function nowValue(now) {
  return typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function clockOf(ms) {
  const d = new Date(ms);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function minutesText(ms) {
  return Math.max(1, Math.round(Math.abs(ms) / 60000));
}

/**
 * 从用户名里读出到期时间。读不出（或不可信）返回 null。
 * 前面紧挨数字的 10 位不算（11 位手机号、13 位毫秒时间戳的尾巴会被误读）。
 * @returns {{expiresAt:number, msLeft:number, expired:boolean, expiringSoon:boolean}|null}
 */
function deriveCredentialExpiry(username, now) {
  const m = /(?:^|\D)(\d{10})$/.exec(String(username == null ? '' : username).trim());
  if (!m) return null;
  const s = Number(m[1]);
  if (!(s > MIN_S && s < MAX_S)) return null;
  return expiryState(s * 1000, now);
}

/**
 * 已知到期时刻（毫秒）时的状态。不可信返回 null。
 * @returns {{expiresAt:number, msLeft:number, expired:boolean, expiringSoon:boolean, clock:string, minutes:string}|null}
 */
function expiryState(expiresAt, now) {
  if (!Number.isFinite(expiresAt) || expiresAt <= MIN_S * 1000 || expiresAt >= MAX_S * 1000) return null;
  const msLeft = expiresAt - nowValue(now);
  return {
    expiresAt, msLeft,
    expired: msLeft <= 0,
    expiringSoon: msLeft > 0 && msLeft <= SOON_MS,
    clock: clockOf(expiresAt),
    minutes: String(minutesText(msLeft)),
  };
}

module.exports = { deriveCredentialExpiry, expiryState, SOON_MS };
