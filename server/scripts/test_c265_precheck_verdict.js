'use strict';

// C265 守护：代理预检必须区分「链路失败」与「出口身份未知」。
// 真实症状：隧道已通、Google 已返回首页，只有 ipinfo.io 暂时不可达，
// 旧逻辑却输出「建议换 country-xx」，把用户推向无谓换 IP。
// 本套件零浏览器、零外网、零监听端口。

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { derivePrecheckVerdict } = require('../proxyPrecheck');

let pass = 0, fail = 0;
function chk(name, cond, detail) {
  if (cond) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name + ' :: ' + detail); }
}

const reachable = { reachable: true, status: 200, isHome: true, blocked: false };
const base = { ip: '203.0.113.10', type: 'isp', google: reachable };

chk('A1 住宅出口 + Google 可达 ⇒ pass',
  derivePrecheckVerdict(base).level === 'pass', JSON.stringify(derivePrecheckVerdict(base)));

chk('A2 机房出口但 Google 可达 ⇒ warn（不是 unknown，也不是 pass）',
  derivePrecheckVerdict({ ...base, type: 'hosting' }).level === 'warn', '');

const unknown = derivePrecheckVerdict({ ip: null, type: 'unknown', google: reachable });
chk('A3 核心反例：链路通但出口 IP 未知 ⇒ unknown', unknown.level === 'unknown', JSON.stringify(unknown));
chk('A3b unknown 的 code 精确为 egress_unknown', unknown.code === 'egress_unknown', unknown.code);
chk('A3c unknown 不得建议换 IP', unknown.changeIp === false, String(unknown.changeIp));
chk('A3d unknown 文案明确「不是代理失效」', /不是代理失效/.test(unknown.advice), unknown.advice);

chk('A4 Google 验证码/异常流量 ⇒ fail/google_blocked',
  derivePrecheckVerdict({ ...base, google: { reachable: true, blocked: true } }).code === 'google_blocked', '');

const auth = derivePrecheckVerdict({ ip: null, type: 'unknown', google: { reachable: false, error: 'Socks5 Authentication failed' } });
chk('A5 认证被拒 ⇒ fail/auth_rejected', auth.code === 'auth_rejected', JSON.stringify(auth));
chk('A5b 认证被拒不得建议换 IP（应更新凭据）', auth.changeIp === false && /凭据/.test(auth.advice), auth.advice);

chk('A6 普通网络失败 ⇒ fail/google_unreachable',
  derivePrecheckVerdict({ ip: null, type: 'unknown', google: { reachable: false, error: 'timeout' } }).code === 'google_unreachable', '');

const noEvidence = derivePrecheckVerdict(null);
chk('A7 完全无证据 ⇒ unknown/no_evidence（不伪造失败）',
  noEvidence.level === 'unknown' && noEvidence.code === 'no_evidence', JSON.stringify(noEvidence));

const input = { ip: null, type: 'unknown', google: { reachable: true } };
const before = JSON.stringify(input);
derivePrecheckVerdict(input);
chk('A8 纯函数不改写输入', JSON.stringify(input) === before, JSON.stringify(input));

// 反向证明：旧判据确实会把 A3 误判为异常，新判据具有分辨力。
const legacyOk = !!input.ip && input.type !== 'hosting' && input.google.reachable && !input.google.blocked;
chk('B1 旧 ok 对「链路通/IP 未知」为 false（复现误判）', legacyOk === false, '');
chk('B2 新 verdict 对同一事实为 unknown（而非 fail）',
  derivePrecheckVerdict(input).level === 'unknown' && derivePrecheckVerdict(input).level !== 'fail', '');

const root = path.join(__dirname, '..', '..');
const precheckSrc = fs.readFileSync(path.join(root, 'server', 'proxyPrecheck.js'), 'utf8');
const managerSrc = fs.readFileSync(path.join(root, 'server', 'browserManager.js'), 'utf8');
const scriptSrc = fs.readFileSync(path.join(root, 'scripts', 'precheck.js'), 'utf8');

chk('C1 precheckProxy 把 verdict 写入返回形状',
  /result\.verdict\s*=\s*derivePrecheckVerdict\(result\)/.test(precheckSrc), '未接线');
chk('C2 browserManager 按 verdict 上报，不再用 !r.ok 统一建议换国家',
  /const v = r\.verdict;/.test(managerSrc)
  && /v\.level !== 'pass'/.test(managerSrc)
  && !/if \(!r\.ok\)[\s\S]{0,500}建议换 country-xx/.test(managerSrc), '旧分支仍在');
chk('C3 手动预检脚本消费 verdict 的可执行建议',
  /const v = r\.verdict;/.test(scriptSrc) && /v\.advice/.test(scriptSrc), '脚本未接线');

console.log('\n==== C265 结果: ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exit(1);
