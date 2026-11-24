'use strict';

// 根据国家代码推语言（覆盖主流市场）
const COUNTRY_LANG = {
  US: 'en-US', GB: 'en-GB', CA: 'en-CA', AU: 'en-AU', NZ: 'en-NZ', IE: 'en-IE', ZA: 'en-ZA', SG: 'en-SG', IN: 'en-IN',
  CN: 'zh-CN', TW: 'zh-TW', HK: 'zh-HK', MO: 'zh-HK',
  JP: 'ja-JP', KR: 'ko-KR',
  DE: 'de-DE', AT: 'de-DE', CH: 'de-CH',
  FR: 'fr-FR', BE: 'fr-BE', LU: 'fr-FR',
  ES: 'es-ES', MX: 'es-MX', AR: 'es-AR', CL: 'es-CL', CO: 'es-CO', PE: 'es-PE', VE: 'es-VE',
  IT: 'it-IT', PT: 'pt-PT', BR: 'pt-BR',
  RU: 'ru-RU', UA: 'uk-UA', BY: 'be-BY', KZ: 'ru-RU',
  NL: 'nl-NL', SE: 'sv-SE', NO: 'nb-NO', DK: 'da-DK', FI: 'fi-FI', PL: 'pl-PL',
  CZ: 'cs-CZ', SK: 'sk-SK', HU: 'hu-HU', RO: 'ro-RO', BG: 'bg-BG', HR: 'hr-HR', SI: 'sl-SI',
  GR: 'el-GR', TR: 'tr-TR', IL: 'he-IL', AE: 'ar-AE', SA: 'ar-SA', EG: 'ar-EG',
  TH: 'th-TH', VN: 'vi-VN', ID: 'id-ID', MY: 'ms-MY', PH: 'en-PH',
};

function countryToLanguage(code) {
  if (!code) return null;
  return COUNTRY_LANG[code.toUpperCase()] || null;
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? require('https') : require('http');
    const req = mod.get(url, { timeout: 8000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

// C217：出口 IP 的接入类型判定 —— 「这个 IP 能不能拿去支付/注册」最有效的一级信号。
// ip-api 免费版直接返回 hosting / proxy / mobile 三个布尔；实测（2026-11-24）：
// 机房 IP（Google 74.125.208.x）在 Stripe/OpenPay 上一律 ERT17 + UCF18 拒付，
// 换成住宅宽带（Orange/Vodafone）后同一张卡可通过。故把这三个标记归一化成一维
// ipType 供体检消费，避免每个消费方各自解释三个布尔。
// 优先级：hosting > proxy > mobile > residential（机房同时被标 proxy 时按更严重的机房算）。
function classifyIpType(d) {
  if (!d) return 'unknown';
  if (d.hosting === true) return 'datacenter';
  if (d.proxy === true) return 'proxy';
  if (d.mobile === true) return 'mobile';
  // 明确收到「非机房且非代理」才判住宅；字段缺失一律 unknown（不猜，避免误报高质量）。
  if (d.hosting === false && d.proxy === false) return 'residential';
  return 'unknown';
}

function normalizeIpApi(d) {
  const lang = countryToLanguage(d.countryCode);
  return {
    ip: d.query,
    country: d.country,
    countryCode: d.countryCode,
    region: d.regionName,
    city: d.city,
    zip: d.zip,
    lat: d.lat,
    lng: d.lon,
    timezone: d.timezone,
    offset: Math.round(d.offset / 60), // ip-api 返回秒，转成分钟
    language: lang,
    isp: d.isp,
    org: d.org,
    asn: d.as || null,
    asName: d.asname || null,
    ipType: classifyIpType(d),
    isHosting: d.hosting === true,
    isProxy: d.proxy === true,
    isMobile: d.mobile === true,
  };
}

function parseUtcOffset(str) {
  if (!str) return 0;
  const m = String(str).match(/^([+-])(\d{2}):(\d{2})$/);
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  const hours = parseInt(m[2], 10);
  const mins = parseInt(m[3], 10);
  return sign * (hours * 60 + mins);
}

function normalizeIpapiCo(d) {
  const offsetMin = parseUtcOffset(d.utc_offset);
  const lang = countryToLanguage(d.country_code);
  return {
    ip: d.ip,
    country: d.country_name,
    countryCode: d.country_code,
    region: d.region,
    city: d.city,
    zip: d.postal,
    lat: parseFloat(d.latitude),
    lng: parseFloat(d.longitude),
    timezone: d.timezone,
    offset: offsetMin,
    language: lang,
    isp: d.org,
    org: d.org,
    // C217：ipapi.co 兜底源不提供 hosting/proxy/mobile 标记 ⇒ 明确 unknown，
    // 与 normalizeIpApi 保持同一字段形状（消费方无需判断字段是否存在）。
    asn: d.asn || null,
    asName: null,
    ipType: 'unknown',
    isHosting: null,
    isProxy: null,
    isMobile: null,
  };
}

async function lookupIp(ip) {
  // 1) ip-api.com（免费，限非商业/低速）
  try {
    // C217：追加 asname/hosting/proxy/mobile —— ip-api 免费版即支持，无需付费 Key。
    // 这三个布尔是 IP 质量判定（机房/代理/移动/住宅）的唯一来源，缺了就只能盲猜。
    const data = await fetchJson(`http://ip-api.com/json/${ip}?fields=status,message,country,countryCode,region,regionName,city,zip,lat,lon,timezone,offset,isp,org,as,asname,hosting,proxy,mobile,query`);
    if (data && data.status === 'success') return normalizeIpApi(data);
  } catch (e) {}

  // 2) ipapi.co
  try {
    const data = await fetchJson(`https://ipapi.co/${ip}/json/`);
    if (data && data.ip && !data.error) return normalizeIpapiCo(data);
  } catch (e) {}

  return null;
}

module.exports = { lookupIp, countryToLanguage, COUNTRY_LANG, classifyIpType };
