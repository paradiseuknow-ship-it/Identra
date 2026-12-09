'use strict';

// C250：环境体检（Profile Integrity）的**编排策略层**（依赖注入，IO/网络由调用方提供）。
//
// 为什么抽出来（可离线守护）：
//   端点里原先把「解析出口 → 生成指纹 → 补解析 → 体检」四步写死在一个路由函数内，
//   于是**无法离线验证它到底探了几次出口**。而 C250 要防的正是「重复探测」：
//   修复前体检端点在首次解析失败后又用 resolveEgressGeo 再探一遍
//   （失败不缓存 ⇒ 每次都真探），实测单次点击 **38.5s**，界面像卡死。
//
// 本层的行为契约（守护断言锚点）：
//   ① 出口**最多探一次**：首次解析已得出结论（ok / unresolved）就不再补探；
//      只有「第一次根本没探」（status='not-needed'，即 mode 全非 ip）才补那一次
//      —— 这正是 C195 要求的「mode 全非 ip 时必须走 resolveEgressGeo」场景。
//   ② unresolved 时**如实回传失败原因**（凭据过期 / 不可达…），不做第二次探测掩盖它。
//   ③ 指纹回退语义保持 C201：仅 status='unresolved' 且有存储指纹时回退存储指纹，
//      其余按原样再生（形状校验）。
//   ④ 出口探测预算由调用方给（体检用短预算；启动路径不受影响）。
//
// deps: {
//   resolveIpGeoDetailed(override, proxy, opts) -> Promise<{ geo, status, error, ip }>
//   resolveEgressGeo(proxy, opts)               -> Promise<{ geo }>
//   generateFingerprint(seed, override, geo)     -> fp
//   seedFromProfile(profile)                     -> seed
//   alignUaToEngine(ua, version)                -> ua
//   runIntegrityCheck(profile, opts)            -> report
//   getChromeVersion()                          -> string|null
//   proxies                                     -> 代理列表（透传给体检）
// }

async function runProfileIntegrity({
  profile,
  proxyForProfile,
  budgetMs,
  deps,
}) {
  const d = deps || {};
  const mergedOverride = { os: profile.os, browser: profile.browser, ...(profile.fingerprintOverride || {}) };

  // ---- ① 首次出口解析（唯一一次真正的探测）----
  let geoR;
  try {
    geoR = await d.resolveIpGeoDetailed(mergedOverride, proxyForProfile, { budgetMs });
  } catch (e) {
    geoR = { geo: null, status: 'unresolved', error: String(e.message || e).slice(0, 300), ip: null };
  }
  if (!geoR) geoR = { geo: null, status: 'unresolved', error: '出口解析无返回', ip: null };
  const ipGeo = geoR.geo || null;

  // ---- ② 指纹：优先用真实出口；unresolved 时回退存储指纹（C201）----
  let fp;
  if (ipGeo) {
    fp = d.generateFingerprint(d.seedFromProfile(profile), mergedOverride, ipGeo);
  } else if (geoR.status === 'unresolved' && profile.fingerprint) {
    // 浅克隆：防路由内 UA 对齐写穿存储对象
    fp = Object.assign({}, profile.fingerprint);
  } else {
    fp = d.generateFingerprint(d.seedFromProfile(profile), mergedOverride, null);
  }

  // ---- ③ 出口↔指纹比对所需的地理 ----
  // C250：只有「第一次根本没探过出口」（not-needed）才补这一次。
  // unresolved 说明刚才已经探过且失败 ⇒ 再探一遍是纯粹的双倍等待。
  let ipGeoForCheck = ipGeo;
  if (!ipGeoForCheck && geoR.status === 'not-needed') {
    try {
      const r = await d.resolveEgressGeo(proxyForProfile, { strict: false, cache: true, budgetMs });
      ipGeoForCheck = (r && r.geo) || null;
    } catch (e) {
      ipGeoForCheck = null;
    }
  }

  // ---- ④ 镜像启动时的 UA 对齐（C198：冻结格式，与 launch 同一实现）----
  const realVer = d.getChromeVersion();
  if (realVer && fp && fp.userAgent && /Chrome\/\d+(\.\d+)*/.test(fp.userAgent)) {
    fp.userAgent = d.alignUaToEngine(fp.userAgent, realVer);
  }

  const report = d.runIntegrityCheck(profile, {
    fp,
    engineVersion: realVer,
    proxies: d.proxies,
    proxy: proxyForProfile,
    ipGeo: ipGeoForCheck,
  });

  return {
    report,
    ipGeoStatus: {
      status: geoR.status,
      error: geoR.error || null,
      ip: geoR.ip || null,
    },
  };
}

module.exports = { runProfileIntegrity };
