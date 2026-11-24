'use strict';

// Profile Integrity：启动前的内部一致性体检。
// 目的不是增加指纹能力，而是防止开发/运营过程中把 Profile 搞"脏"——例如 UA 与引擎版本错位、
// 时区配置写错、代理配置失效、指纹生成不确定等。只报警不改行为（WARNING 不阻断启动）。
//
// 分层（与产品模型对齐）：
//   fingerprint —— "这个环境是谁"：UA / Client Hints / locale / timezone / viewport / 确定性
//   storage     —— "这个环境经历过什么"：userDataDir 是否就绪
//   network     —— "这个环境从哪里连接"：proxy 配置是否有效

const fs = require('fs');
const path = require('path');
const { generateFingerprint, seedFromProfile } = require('./fp/generate');
const { dataRoot } = require('./dataRoot');

// C59：跟随数据根（FPB_DATA_DIR 隔离测试下与 browserManager 的 profiles 根对齐；
// 原实现硬编码 ../data/profiles，隔离模式下检查错目录——C47 同类边界）
function profileDataDir(profileId) {
  return path.join(dataRoot(), 'profiles', profileId);
}

// 提取 UA 里的 Chrome 大版本（如 151.0.7922.138 -> 151）
function uaChromeMajor(ua) {
  if (!ua) return null;
  const m = ua.match(/Chrome\/(\d+)(\.\d+)*/);
  return m ? parseInt(m[1], 10) : null;
}

// C195：大圆距离（km）——出口 IP 坐标 vs 指纹 geolocation 坐标的矛盾度量
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
    + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * R * Math.asin(Math.sqrt(a));
}

// locale 主子标签（zh-CN / zh_CN / zh → zh）：地区变体允许不同（en-US 界面 + en-GB 出口不算矛盾），
// 主语言不同才是「语言与出口地区不一致」的有效信号
function localeMainTag(l) {
  return l ? String(l).split(/[-_]/)[0].toLowerCase() : '';
}

// 校验 IANA 时区名是否真实有效：无效时 Intl 会抛 RangeError
function isTzValid(tz) {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format();
    return true;
  } catch (e) {
    return false;
  }
}

const LOCALE_RE = /^[a-z]{2,3}([-_][A-Za-z0-9]{2,8})?$/;

// 主入口：返回 { pass, status, results, summary }
// opts: { fp, engineVersion, proxies, proxy, ipGeo }
//   ipGeo —— 出口 IP 地理解析结果（geoip.lookupIp 归一化形态）或 null。
//   null 时第 7 项（出口↔指纹一致性）跳过；网络解析由调用方负责（本模块纯同步本地计算）。
function runIntegrityCheck(profile, opts = {}) {
  const { fp, engineVersion, proxies, proxy } = opts;
  const results = [];
  const note = (area, ok, msg) => results.push({ area, ok, msg });
  const ok = (area, msg) => note(area, true, msg);
  const warn = (area, msg) => note(area, false, msg);

  const override = {
    os: profile.os,
    browser: profile.browser,
    ...(profile.fingerprintOverride || {}),
  };

  // ---- fingerprint 层 ----
  // 1) UA ↔ browser version：伪造 UA 的大版本必须与本机引擎一致
  const uaMajor = uaChromeMajor(fp && fp.userAgent);
  if (engineVersion) {
    const engineMajor = parseInt(String(engineVersion).split('.')[0], 10);
    if (uaMajor && uaMajor === engineMajor) {
      ok('fingerprint', `UA ${uaMajor} ↔ 引擎 ${engineMajor} 一致`);
    } else {
      warn('fingerprint', `UA Chrome/${uaMajor || '?'} ↔ 引擎 Chrome/${engineMajor} 不一致（应自动对齐，可能引擎版本读取失败）`);
    }
  } else {
    note('fingerprint', true, '引擎版本不可读，跳过 UA↔引擎校验（UA 沿用指纹池版本）');
  }

  // 2) UA 格式 + Client Hints 一致性（三者均由同一 fp.userAgent 派生，校验格式是否合法）
  // C198：Chrome UA Reduction —— 真 Chrome 的 UA 字符串小版本冻结为 N.0.0.0（实证对照：
  // 真 Chrome 157 报 Chrome/157.0.0.0），完整版本号只在 UA-CH uaFullVersion/fullVersionList。
  // 旧判据要求 UA 含完整 N.N.N.N 版本 = 与真实 Chrome 相反的格式告警面。
  if (fp && fp.userAgent && /Chrome\/\d+\.0\.0\.0/.test(fp.userAgent)) {
    ok('fingerprint', `UA 格式合法(Reduction 冻结格式): ${fp.userAgent}`);
  } else if (fp && fp.userAgent && /Chrome\/\d+(\.\d+)+/.test(fp.userAgent)) {
    warn('fingerprint', `UA 格式异常(小版本未冻结,真实 Chrome 为 N.0.0.0): ${fp.userAgent.match(/Chrome\/[\d.]+/)[0]}`);
  } else {
    warn('fingerprint', `UA 格式异常(无可识别 Chrome 版本): ${(fp && fp.userAgent) || '空'}`);
  }

  // 3) locale ↔ language：Playwright locale / Accept-Language / navigator.language 同一来源，校验格式
  if (fp && fp.language && LOCALE_RE.test(fp.language)) {
    ok('fingerprint', `language/locale 合法: ${fp.language}`);
  } else {
    warn('fingerprint', `language/locale 格式异常: ${(fp && fp.language) || '空'}`);
  }

  // 4) timezone 有效
  if (fp && fp.timezone && isTzValid(fp.timezone)) {
    ok('fingerprint', `timezone 有效: ${fp.timezone}`);
  } else {
    warn('fingerprint', `timezone 无效或缺失: ${(fp && fp.timezone) || '空'}`);
  }

  // 5) viewport / screen 有效
  const sc = fp && fp.screen;
  const vpOk = sc && Number.isInteger(sc.width) && Number.isInteger(sc.height)
    && sc.width > 0 && sc.height > 0 && sc.width <= 16384 && sc.height <= 16384
    && sc.pixelRatio > 0 && sc.pixelRatio <= 10;
  if (vpOk) {
    ok('fingerprint', `viewport/screen 有效: ${sc.width}x${sc.height} @ ${sc.pixelRatio}x`);
  } else {
    warn('fingerprint', `viewport/screen 异常: ${sc ? sc.width + 'x' + sc.height : '缺失'}`);
  }

  // 6) fingerprint 生成确定性（同 seed → 同 fp 稳定字段）
  const randomFp = profile.fingerprint && profile.fingerprint.randomFingerprint === true;
  if (randomFp) {
    note('fingerprint', true, 'randomFingerprint 开启：指纹每次启动重新生成（预期行为，跳过确定性校验）');
  } else {
    try {
      const a = generateFingerprint(seedFromProfile(profile), override, null);
      const b = generateFingerprint(seedFromProfile(profile), override, null);
      const stable = (f) => JSON.stringify([
        f.screen, f.hardwareConcurrency, f.deviceMemory, f.noiseSeed,
        f.webgl, f.fonts, f.mac, f.deviceName, f.platform, f.vendor,
      ]);
      if (stable(a) === stable(b)) {
        ok('fingerprint', '生成确定性 PASS（同 seed → 同 fp）');
      } else {
        warn('fingerprint', '生成不确定：同 seed 两次生成结果不一致，检查 seed / randomFingerprint 配置');
      }
    } catch (e) {
      note('fingerprint', true, '确定性校验异常(已忽略): ' + String(e.message || e).slice(0, 120));
    }
  }

  // ---- storage 层 ----
  const udDir = profileDataDir(profile.id);
  if (fs.existsSync(udDir)) {
    ok('storage', `userDataDir 就绪: data/profiles/${profile.id}`);
  } else {
    note('storage', true, 'userDataDir 尚未创建（首次启动将自动创建）');
  }

  // ---- network 层 ----
  // 7) 出口 IP ↔ 指纹一致性（C195，防关联核心交叉信号）。
  //    只对「非 ip 来源」的维度比对：mode='ip' 的维度生成时已用出口值对齐，比对恒等、无信息量。
  //    opts.ipGeo 由调用方注入（geoip.lookupIp 归一化形态：{ timezone, language, country, city, lat, lng, ip }），
  //    本模块保持纯同步本地计算，不做网络（模板自检离线路径传 null ⇒ 跳过，不误报）。
  //    与其余体检项一致：WARNING 只报警不阻断启动。
  {
    // C201：区分「代理已配置但出口未解析」（须 warn，调用方须传 proxy）与
    // 「无代理/离线自检」（保持 OK note）。
    const geo = opts.ipGeo || null;
    const fpMode = {
      timezone: fp && fp.timezoneMode,
      language: fp && fp.languageMode,
      geo: fp && fp.geolocation && fp.geolocation.mode,
    };
    if (!geo) {
      // C201：出口未解析必须二态区分，不能一律 note-ok——2026-11-13 实证：会话轮换型
      // 代理过期（407 认证拒绝），体检仍全绿 PASS，用户带着死代理实测被 todetect/iphey/
      // pixelscan 三站判「语言↔IP 不一致」。代理已配置 ⇒ 一致性根本无法验证，必须 warn；
      // 无代理/离线自检（模板聚合、profileMetrics 等不传 proxy 的调用方）保持 OK note。
      if (proxy && proxy.server) {
        warn('network', '出口 IP 地理未解析：代理已配置但出口查询失败（不可达/认证被拒/会话过期）——出口↔指纹一致性无法验证，测试前请先确认代理可用');
      } else {
        note('network', true, '出口 IP 地理未解析，跳过出口↔指纹一致性体检（离线自检或无代理）');
      }
    } else if (fpMode.timezone === 'ip' && fpMode.language === 'ip' && fpMode.geo === 'ip') {
      note('network', true, '时区/语言/坐标均为「基于 IP」，生成时已对齐出口，无需一致性比对');
    } else {
      const where = `${geo.country || '?'}${geo.city ? '/' + geo.city : ''}（出口 ${geo.ip || '?'}）`;
      let mismatch = 0;
      // 7a) 时区：IP↔时区矛盾是风控最强信号（Stripe Radar / PX 一级特征）
      if (fpMode.timezone !== 'ip' && fp && fp.timezone && geo.timezone && fp.timezone !== geo.timezone) {
        warn('network', `时区与出口 IP 地理不一致：指纹 ${fp.timezone} vs 出口 ${where} 应为 ${geo.timezone} —— 防关联强信号，建议时区改「基于 IP」或手动对齐`);
        mismatch++;
      }
      // 7b) 语言主子标签：弱信号（英文界面 + 非英语出口在真实用户中常见），提示但不阻断
      if (fpMode.language !== 'ip' && fp && fp.language && geo.language
        && localeMainTag(fp.language) && localeMainTag(geo.language)
        && localeMainTag(fp.language) !== localeMainTag(geo.language)) {
        warn('network', `语言与出口 IP 地区不一致：指纹 ${fp.language} vs 出口 ${where} 惯用 ${geo.language} —— 弱信号（英文界面用户常见），请确认是否有意为之`);
        mismatch++;
      }
      // 7c) 坐标距离：Geolocation API 坐标距出口 IP 过远可被风控交叉识别。
      //     'block' 模式是显式禁止地理位置（lat/lng=0 无语义），跳过。
      const fpCoord = fp && fp.geolocation;
      if (fpMode.geo !== 'ip' && fpMode.geo !== 'block' && fpCoord
        && Number.isFinite(fpCoord.lat) && Number.isFinite(fpCoord.lng)
        && Number.isFinite(geo.lat) && Number.isFinite(geo.lng)) {
        const km = Math.round(haversineKm(fpCoord.lat, fpCoord.lng, geo.lat, geo.lng));
        if (km > 500) {
          warn('network', `地理位置坐标距出口 IP ${km} km（阈值 500）：指纹 (${fpCoord.lat.toFixed(2)},${fpCoord.lng.toFixed(2)}) vs 出口 ${where} —— Geolocation 与 IP 矛盾可被风控识别，建议坐标改「基于 IP」`);
          mismatch++;
        }
      }
      if (mismatch === 0) {
        ok('network', `出口 IP ↔ 指纹一致性 PASS：出口 ${where}，时区/语言/坐标无矛盾`);
      }
    }
  }

  // 8) 出口 IP 接入类型（C217）：机房 / 代理池是支付与注册类站点的**一级**风控信号。
  //    2026-11-24 实证：Google 机房 IP（74.125.208.x）在 Stripe/OpenPay 上一律
  //    ERT17 + [UCF18] Your card was declined；换成 Orange/Vodafone 住宅宽带后同一张卡通过。
  //    设计约束：只消费调用方已注入的 ipGeo 字段（纯同步，不新增网络）；字段缺失
  //    （旧缓存 / ipapi.co 兜底源）保持 OK note —— 不误报，也不改变既有 pass/status 语义。
  {
    const geo = opts.ipGeo || null;
    if (geo) {
      const asPart = geo.asn ? String(geo.asn).split(/\s+/)[0] : '';
      const who = String(geo.isp || geo.org || '未知运营商') + (asPart ? ' / ' + asPart : '');
      if (geo.ipType === 'datacenter') {
        warn('network', `出口 IP 属于数据中心/机房：${who} —— 支付/注册类站点（Stripe Radar、OpenPay 等）通常直接拒付，建议更换住宅宽带 IP`);
      } else if (geo.ipType === 'proxy') {
        warn('network', `出口 IP 被地理库标记为代理/VPN/Tor：${who} —— 高风险，支付类站点常直接拦截`);
      } else if (geo.ipType === 'mobile') {
        ok('network', `出口 IP 为移动网络：${who}（可用，但移动出口常被多用户共享）`);
      } else if (geo.ipType === 'residential') {
        ok('network', `出口 IP 为住宅宽带：${who}`);
      } else {
        note('network', true, '出口 IP 接入类型未知（地理库未返回 hosting/proxy 标记），跳过 IP 质量判定');
      }
    }
  }

  // proxy 有效性：保存代理必须能在代理库中找到；内联代理必须有 server(host:port) 或 host/port。
  // 兼容系统两种存储：server 带 scheme（socks5://h:p）与不带（h:p）。
  const parseServer = (s) => {
    if (!s) return null;
    let str = String(s);
    const scheme = str.match(/^([a-z0-9]+):\/\//i);
    if (scheme) str = str.slice(scheme[0].length);
    const m = str.match(/^([^:@/\s]+):(\d{1,5})/);
    return m && m[1] && m[2] ? { host: m[1], port: m[2] } : null;
  };

  if (!proxy && !profile.proxyInline && profile.proxyMode !== 'saved') {
    note('network', true, '未配置代理（直连模式）');
  } else {
    const eff = proxy || profile.proxyInline;
    if (eff && eff.host && eff.port) {
      ok('network', `proxy 配置有效: ${eff.host}:${eff.port}`);
    } else if (eff && eff.server) {
      const parsed = parseServer(eff.server);
      if (parsed) {
        ok('network', `proxy 配置有效: ${parsed.host}:${parsed.port} (${eff.type || '?'})`);
      } else {
        warn('network', `proxy server 格式异常: ${eff.server}`);
      }
    } else if (profile.proxyMode === 'saved') {
      const found = (proxies || []).find((x) => x.id === profile.proxyId);
      if (found && found.server) {
        const parsed = parseServer(found.server);
        if (parsed) ok('network', `proxy 配置有效: ${parsed.host}:${parsed.port}`);
        else warn('network', `代理库中 server 格式异常: ${found.server}`);
      } else {
        warn('network', `proxyMode=saved 但代理库中找不到 proxyId=${profile.proxyId || '(空)'}`);
      }
    } else {
      warn('network', '代理配置不完整（缺少 server 或 host/port）');
    }
  }

  // ---- 汇总 ----
  const failed = results.filter((r) => !r.ok);
  const summary = {
    fingerprint: results.filter((r) => r.area === 'fingerprint' && !r.ok).length === 0 ? 'OK' : 'WARNING',
    storage: results.filter((r) => r.area === 'storage' && !r.ok).length === 0 ? 'OK' : 'WARNING',
    network: results.filter((r) => r.area === 'network' && !r.ok).length === 0 ? 'OK' : 'WARNING',
    integrity: failed.length === 0 ? 'PASS' : 'WARNING',
  };
  return { pass: failed.length === 0, status: failed.length === 0 ? 'PASS' : 'WARNING', results, summary };
}

// 启动时日志输出（非阻塞，仅供开发期观察）
function logIntegrity(profileId, report) {
  if (!report) return;
  console.log(`[integrity] profile=${profileId} 层=${report.summary.fingerprint}/${report.summary.storage}/${report.summary.network} 总体=${report.status}`);
  for (const r of report.results) {
    if (!r.ok) console.warn(`[integrity]   ⚠ ${r.area}: ${r.msg}`);
  }
}

module.exports = { runIntegrityCheck, logIntegrity, profileDataDir, haversineKm };
