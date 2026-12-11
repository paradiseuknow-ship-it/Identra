'use strict';

/**
 * 代理出口预检（Pre-check）。
 *
 * 在 Profile 启动前（或手动）用与浏览器完全一致的链路
 *   本机 -> v2ray(hop) -> rola(upstream) -> 目标
 * 验证两件事：
 *   1) 出口 IP 是住宅(isp) 还是 机房/数据中心(hosting) —— 脏 IP 会被 Google 拉黑；
 *   2) www.google.com 的 TLS 是否真能握手成功并返回首页 —— 复现 ERR_SSL_BAD_RECORD_TYPE 类阻断。
 *
 * 设计：best-effort、可超时、失败仅报警不阻断。
 */

const tls = require('tls');
const { openSocks5Chain } = require('./socksShim');
const { deriveCredentialExpiry, expiryState } = require('./proxyCredentialExpiry');

// 命中即判为 hosting（机房/云/数据中心）的组织名或 ASN 关键词。
// 这些是 Google 风控重点照顾的对象，住宅代理池混入它们时极易被拒。
const HOSTING_KEYWORDS = [
  'HOSTING', 'DATA CENTER', 'DATACENTER', 'CLOUD', 'SERVER', 'VPS', 'VDS',
  'AWS', 'AMAZON', 'GOOGLE', 'MICROSOFT', 'AZURE', 'ORACLE', 'OVH',
  'DIGITALOCEAN', 'HETZNER', 'LINODE', 'VULTR', 'CONTABO', 'LEASEWEB', 'M247',
  'DATACAMP', 'CHOOPA', 'GOONET', 'LIMESTONE', 'FRANCEIX', 'QUADRANET',
  'HOSTWINDS', 'RAMNODE', 'BUYVM', 'PRIVATESYSTEMS', 'NFORCE', 'SERVERIUS',
  'AUTONATION', 'NETWORK INNOVATIONS', 'DATA CAMP', 'MICRO HOSTING',
  'DATASTORE', 'ROOT', 'EUROFIBER', 'CORE-BACKBONE', 'NOVOSERV',
];

function classifyType(org, asn) {
  const s = ((org || '') + ' ' + (asn || '')).toUpperCase();
  if (HOSTING_KEYWORDS.some((k) => s.includes(k))) return 'hosting';
  return 'isp';
}

function httpGet(sock, host, path, timeout = 12000) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('timeout')); } }, timeout);
    const onData = (d) => {
      if (done) return;
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf('\r\n\r\n');
      if (i >= 0) {
        done = true; clearTimeout(timer);
        const head = buf.slice(0, i).toString('latin1');
        const body = buf.slice(i + 4).toString('latin1');
        const m = head.match(/HTTP\/1\.[01] (\d+)/);
        sock.removeListener('data', onData);
        resolve({ status: m ? Number(m[1]) : 0, body });
      }
    };
    sock.on('data', onData);
    sock.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
    sock.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: Mozilla/5.0\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
  });
}

async function tlsOver(socket, servername) {
  return new Promise((resolve, reject) => {
    const t = tls.connect({ socket, servername, rejectUnauthorized: false }, () => {
      t.removeListener('error', reject);
      resolve(t);
    });
    t.once('error', reject);
  });
}

function destroyQuietly(sock) {
  try { if (sock) sock.destroy(); } catch (e) { /* 已销毁/非法态忽略 */ }
}

async function getIpInfo(upstream, hop) {
  let socket = null, tlsSock = null;
  try {
    socket = await openSocks5Chain({ host: 'ipinfo.io', port: 443 }, upstream, hop, 20000);
    tlsSock = await tlsOver(socket, 'ipinfo.io');
    const { body } = await httpGet(tlsSock, 'ipinfo.io', '/json', 12000);
    try {
      const j = JSON.parse(body);
      const asn = (j.org && j.org.match(/AS\d+/) || [null])[0];
      return { ip: j.ip || null, country: j.country || null, org: j.org || null, asn, city: j.city || null };
    } catch (e) {
      return null;
    }
  } catch (e) {
    // C58：失败路径销毁链路 socket（旧实现悬挂泄漏），错误上抛由 precheckProxy 兜底
    destroyQuietly(tlsSock);
    destroyQuietly(socket);
    throw e;
  }
}

async function testGoogle(upstream, hop) {
  let socket = null, tlsSock = null;
  try {
    socket = await openSocks5Chain({ host: 'www.google.com', port: 443 }, upstream, hop, 20000);
    tlsSock = await tlsOver(socket, 'www.google.com');
    const { status, body } = await httpGet(tlsSock, 'www.google.com', '/', 12000);
    const isHome = /<title>Google<\/title>/.test(body);
    const blocked = /unusual traffic|our systems have detected|captcha|recaptcha/i.test(body);
    return { reachable: true, status, isHome, blocked };
  } catch (e) {
    // ERR_SSL_BAD_RECORD_TYPE 在 Node 侧多表现为 ERR_SSL 系列错误
    destroyQuietly(tlsSock);
    destroyQuietly(socket);
    return { reachable: false, error: e.code || e.message };
  }
}

/**
 * 把探测事实翻译成可执行结论（C265）。
 *
 * 旧逻辑只有一个 `ok`，且 `ok` 要求「出口 IP 必须解析成功」；于是
 * 「SOCKS5 隧道已通、Google 已返回首页，只是 ipinfo.io 暂时不可达」会被
 * 报成代理异常，还附带「建议换 country-xx」，把用户推向无谓换 IP。
 *
 * 判据必须分开两件事：
 *   1) 链路是否通（Google 是否可达）；
 *   2) 出口身份是否已知（IP / ASN 是否解析成功）。
 * 第二件未知不能推翻第一件已证实的事实。
 */
function baseVerdict(r, exp) {
  const g = r.google || null;
  if (!g) {
    return {
      level: 'unknown', code: 'no_evidence', label: '预检证据不足',
      advice: '没有取得 Google 可达性证据；先重试预检，不要据此判断代理失效。', changeIp: false,
    };
  }
  if (g.reachable) {
    if (g.blocked) {
      return {
        level: 'fail', code: 'google_blocked', label: 'Google 风控拦截',
        advice: '隧道已通，但 Google 返回了验证码或异常流量页面；更换干净住宅出口，不要只改 session 后缀。',
        changeIp: true,
      };
    }
    if (r.type === 'hosting') {
      return {
        level: 'warn', code: 'hosting_egress', label: '出口为机房/数据中心 IP',
        advice: 'Google 当前可达，但机房出口更容易被风控；注册或支付前建议更换干净住宅出口。',
        changeIp: true,
      };
    }
    if (!r.ip) {
      return {
        level: 'unknown', code: 'egress_unknown', label: '链路可用，出口 IP 未知',
        advice: 'SOCKS5 隧道与 Google 均已连通，只是出口 IP 信息服务暂时不可达；这不是代理失效，不建议直接换 IP。',
        changeIp: false,
      };
    }
    return {
      level: 'pass', code: 'healthy', label: '住宅出口且 Google 可达',
      advice: '链路与出口身份均正常，可继续使用。', changeIp: false,
    };
  }

  const err = String((g && g.error) || '').toLowerCase();
  if (/auth|credential|password|username|407/.test(err)) {
    // C268：凭据自带的到期时间已过 ⇒ 这不是临时中断，等待和重试都无效。只在「上游确实拒绝了凭据」
    //   且「到期时间已过」两个事实同时成立时才这样定性；没有到期信息时沿用 C267 的说法。
    if (exp && exp.expired) {
      return {
        level: 'fail', code: 'cred_expired', label: '代理凭据已到期',
        advice: '这条代理的凭据已到期（用户名自带的到期时间是 ' + exp.clock + '，已过去约 ' + exp.minutes + ' 分钟），代理商因此拒绝它。'
          + '这不是 IP 被封，也不是临时断开，等待和重试都无效：请到代理商后台重新生成代理凭据并填入，然后重新启动。',
        changeIp: false,
      };
    }
    return {
      level: 'fail', code: 'auth_rejected', label: '代理认证被拒绝',
      advice: '上游当前拒绝了用户名或密码。这类代理不保证持续在线，可能只是临时中断：稍等后重试即可，不需要换 IP；若持续被拒，请更新代理凭据。',
      changeIp: false,
    };
  }
  return {
    level: 'fail', code: 'google_unreachable', label: 'Google 不可达',
    advice: '代理隧道或 Google TLS/HTTP 请求失败；先检查代理状态与本地跳板，再决定是否更换出口。',
    changeIp: false,
  };
}

/**
 * C268：在外层补上「凭据自带到期时间」这一条提示。
 *   - 被拒且已到期 ⇒ 由 baseVerdict 给出 cred_expired；
 *   - 链路可用但 30 分钟内到期 ⇒ 结论不变，只在建议末尾提醒一句；
 *   - 没有可信的到期时间 ⇒ 与 C267 的结论逐字相同（verdict 上也不多出任何字段）。
 * 到期时刻来自 result.credExpiresAt（由 precheckProxy 从用户名推出），不把用户名本身放进结果。
 */
function derivePrecheckVerdict(result, now) {
  const r = result || {};
  const exp = expiryState(r.credExpiresAt, now);
  const v = baseVerdict(r, exp);
  if (exp) {
    v.credExpiresAt = exp.expiresAt;
    if (!exp.expired && exp.expiringSoon && v.level !== 'fail') {
      v.advice += ' 另：这条代理的凭据将于 ' + exp.clock + ' 到期（约 ' + exp.minutes + ' 分钟后），到期后需到代理商后台重新生成。';
    }
  }
  return v;
}

/**
 * 预检一个 SOCKS5 上游出口。
 * @param {{host:string,port:number,username?:string,password?:string}} upstream rola 上游
 * @param {{host:string,port:number}|null} hop 本机 v2ray 跳（默认 127.0.0.1:10808）
 * @returns {Promise<{ok:boolean,verdict:object,credExpiresAt?:number,ip:?string,country:?string,asn:?string,org:?string,type:string,google:?{reachable:boolean,status?:number,isHome?:boolean,blocked?:boolean,error?:string}}>}
 */
async function precheckProxy(upstream, hop) {
  const result = { ok: false, ip: null, country: null, asn: null, org: null, type: 'unknown', google: null };
  // C58：best-effort 契约 —— getIpInfo 失败（上游连不上/TLS 失败）只降级 ip 字段，
  // 不得中断整次预检（旧实现异常直接穿透，Google 可达性检查被整体跳过）
  let info = null;
  try {
    info = await getIpInfo(upstream, hop);
  } catch (e) {
    info = null;
  }
  if (info) {
    result.ip = info.ip;
    result.country = info.country;
    result.org = info.org;
    result.asn = info.asn;
    result.type = classifyType(info.org, info.asn);
  }
  result.google = await testGoogle(upstream, hop);
  // C268：用户名自带的到期时刻（读不出则不留字段）。
  const credExp = deriveCredentialExpiry(upstream && upstream.username);
  if (credExp) result.credExpiresAt = credExp.expiresAt;
  result.ok = !!result.ip
    && result.type !== 'hosting'
    && result.google
    && result.google.reachable
    && !result.google.blocked;
  // C265：保留 ok 的旧严格语义（向后兼容），新增 verdict 区分「失败」与「未知」。
  result.verdict = derivePrecheckVerdict(result);
  return result;
}

module.exports = { precheckProxy, classifyType, derivePrecheckVerdict };
