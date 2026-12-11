'use strict';

const net = require('net');
const https = require('https');
const tls = require('tls');
const { lookupIp } = require('./geoip');
const { startShim } = require('./socksShim');
const { SocksClient } = require('socks');
const { deriveCredentialExpiry } = require('./proxyCredentialExpiry');

// C186：socks 库 v2.x 的 ProxyInfo 认证字段名是 userId，不是 username。
// 传错字段的后果是**静默**的：库读到 userId 缺失 ⇒ 用户名恒为空 ⇒ 只发密码 ⇒
// 上游认证失败（SOCKS5 应答 rep=0x02 NotAllowed）⇒ 上游被误判成"不支持 SOCKS5 转发"
// ⇒ 自动降级 http ⇒ 启动前的出口 IP 探测彻底失败 ⇒ 环境启动被阻断。
// 两处调用统一走这一处构造，避免相同语义再漂移出第二种写法。
function socksProxyInfo(parts) {
  return {
    host: parts.host,
    port: parts.port,
    type: 5,
    userId: parts.username || '',
    password: parts.password || '',
  };
}

function proxyToParts(proxy) {
  if (!proxy || !proxy.server) return null;
  const type = (proxy.type || 'http').toLowerCase();
  const server = String(proxy.server).replace(/^[a-z0-9]+:\/\//i, '');
  const [host, port] = server.split(':');
  return { type, host, port: Number(port), username: proxy.username || '', password: proxy.password || '' };
}

// C58：失败路径统一静默销毁 socket —— 旧实现只放弃 Promise 不销毁连接，
// 对死代理每次检测（getEgressIp 2 协议×2 重试 + detectProxyProtocol 复检）可悬挂泄漏最多 8 个 fd。
function destroyQuietly(sock) {
  try { if (sock) sock.destroy(); } catch (e) { /* 已销毁/非法态忽略 */ }
}

// 出口探测的时间预算（C228）。
// 真机事故：代理「接受 TCP 但永不回应」时，旧实现的 2 协议 x 2 次 x 2 策略 x 15s 超时
// 让「点启动」在界面上卡 **132 秒** 才报错 —— 用户完全无法区分「代理挂了」和「产品坏了」。
const EGRESS_TOTAL_BUDGET_MS = 30 * 1000;   // 单次启动的出口探测总预算
// C259：单次尝试的预算按**真机实测**标定。同一条住宅 SOCKS5 链路实测（2026-12-11）：
//   建隧道(TCP+握手+认证+CONNECT) p50 4.6s；隧道内取出口 IP：icanhazip 4.8s、
//   ip-api 7.6s、ipify 9.8s。旧值 8s 正好切在「最快可用源 4.8s、最常用源 9.8s」之间 ⇒
//   单次尝试注定超窗 ⇒ 可用代理被判死。现在给到 14s，并配单策略上限 6s 保证多源能轮到。
const EGRESS_ATTEMPT_MS = 16 * 1000;        // 单次尝试（含多源 × 各自策略）的预算
// C259b：单策略上限 6s → 10s。实测这条住宅链路上「TCP+握手+认证+CONNECT」p50 4.6s、
//   波动时 6s+，而 6s 上限正好切在波动区 ⇒ 同一个代理、同一份代码，第 1 次判死
//   （17.4s / SocksClient timed out）、第 2 次通过（5.7s）。「一次可用一次不可用」
//   就是这么来的 —— 不是代理坏了，是我们给它留的握手时间不够。
const EGRESS_STRATEGY_MS = 10 * 1000;       // 单源单策略上限（避免最慢的源吃掉整段预算）
const EGRESS_MIN_ATTEMPT_MS = 3000;         // 剩余预算低于此值就不再发起新尝试

function egressBudgetMs() {
  const v = Number(process.env.FPB_EGRESS_BUDGET_MS);
  return Number.isFinite(v) && v >= 3000 ? v : EGRESS_TOTAL_BUDGET_MS;
}

// 在已建立的 TCP socket 上发一次 HTTP CONNECT 等待网关应答。
// C58：非 200 判定必须等完整三位状态码 —— 旧负向前瞻 /HTTP\/1\.[01] (?!200)/ 在
// TCP 分包（先到 "HTTP/1.1 2"）时把合法 200 误判为拒绝。
function waitForConnect(socket, pattern, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      socket.removeListener('data', onData);
      reject(new Error('proxy connect timeout'));
    }, timeoutMs);
    const onData = (d) => {
      buf += d.toString();
      if (pattern.test(buf)) { clearTimeout(timer); socket.removeListener('data', onData); resolve(); }
      else {
        const m = buf.match(/HTTP\/1\.[01] (\d{3})/); // 仅完整三位状态码参与失败判定
        if (m && m[1] !== '200') {
          clearTimeout(timer); socket.removeListener('data', onData);
          reject(new Error('proxy CONNECT rejected (' + m[1] + ')'));
        }
      }
    };
    socket.on('data', onData);
    socket.on('error', (e) => { clearTimeout(timer); socket.removeListener('data', onData); reject(e); });
  });
}

// 在已建立的 socket（TCP 或 TLS）上发一次 HTTPS/HTTP GET 并取回响应体
function httpGetOverSocket(socket, host, path, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const timer = setTimeout(() => {
      if (!done) { done = true; reject(new Error('http timeout')); }
    }, timeoutMs);
    const onData = (d) => {
      if (done) return;
      buf += d.toString();
      const sep = buf.indexOf('\r\n\r\n');
      if (sep >= 0) {
        done = true;
        clearTimeout(timer);
        const head = buf.slice(0, sep);
        const body = buf.slice(sep + 4);
        const m = head.match(/HTTP\/1\.[01] (\d+)/);
        if (m && m[1] !== '200') { socket.removeListener('data', onData); return reject(new Error('HTTP ' + m[1])); }
        socket.removeListener('data', onData);
        resolve(body.trim());
      }
    };
    socket.on('data', onData);
    socket.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } });
    socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: Mozilla/5.0\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
  });
}

// 建立到目标主机的 TLS 隧道（在已有 socket 上）。
// C58：握手失败时同时销毁底层 socket，避免半开连接悬挂泄漏。
// 在已建立的 socket（TCP 或 TLS）上建立 TLS 隧道。
// C246：此前**完全没有超时** —— TLS 握手在「代理接受 TCP 但不回应握手」时会**无限挂起**，
// 把整段出口探测（乃至界面的「检测」按钮）永久卡死，且 C228 的预算约束不到它
//（预算只在**尝试之间**检查，不覆盖进行中的握手）。
// 现在给握手本身设上限：超时即销毁底层 socket 并失败。
function tlsOver(socket, servername, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    const timer = setTimeout(() => {
      done(reject, new Error('tls handshake timeout'));
      destroyQuietly(socket);
    }, timeoutMs);
    const tlsSock = tls.connect({ socket, servername }, () => {
      clearTimeout(timer);
      tlsSock.removeListener('error', reject);
      done(resolve, tlsSock);
    });
    tlsSock.once('error', (e) => { clearTimeout(timer); destroyQuietly(socket); done(reject, e); });
  });
}

// 走代理取出口 IP（不经过 Chromium）。
// 采用标准做法：CONNECT 到 443 后 TLS + HTTPS GET；80 明文回退（部分住宅代理只放行 443）。
//
// C259：**出口 IP 查询改为多源**。真机实测（2026-12-11，同一条住宅 SOCKS5 链路，出口
// 91.53.238.198 德国），各源单次耗时差距极大：
//   icanhazip.com 4.8s · ip-api.com 7.6s · api.ipify.org 9.8s · ipinfo.io 9.3s
//   ifconfig.me 16.2s · api.myip.com 超时(20s)
// 而旧实现只认 ipify 且单次尝试预算 8s ⇒ **9.8s 的源永远超窗** ⇒ 一个完全可用的代理
// 被反复判成「出口不可达」。实测同一代理：并发 16 条全通、隧道内真取到 HTTP 200、
// 10 轮时序 10/10 成功 ⇒ 问题从来不在代理，在这个单点目标。
// 现在按实测速度排序，先快后慢，第一个成功即停。
const EGRESS_SOURCES = [
  {
    host: 'icanhazip.com', path: '/',
    strategies: [{ port: 443, useTls: true }],
    parse: (b) => { const t = String(b).trim(); return /^\d{1,3}(\.\d{1,3}){3}$/.test(t) ? t : null; },
  },
  {
    host: 'ip-api.com', path: '/json',
    strategies: [{ port: 80, useTls: false }],
    parse: (b) => { const j = JSON.parse(b); return j && j.status === 'success' ? j.query : null; },
  },
  {
    host: 'api.ipify.org', path: '/?format=json',
    strategies: [{ port: 443, useTls: true }, { port: 80, useTls: false }],
    parse: (b) => { const j = JSON.parse(b); return j && j.ip ? j.ip : null; },
  },
];
// 兼容既有引用（quickEgress 等处仍按单目标用 ipify）
const IPIFY = { host: EGRESS_SOURCES[2].host, port: 443, path: EGRESS_SOURCES[2].path };

async function fetchEgressIpViaProxy(proxy, opts) {
  const o = opts || {};
  const parts = proxyToParts(proxy);
  if (!parts) throw new Error('no proxy');
  let authHeader = '';
  if (parts.username) {
    const auth = Buffer.from(parts.username + ':' + parts.password).toString('base64');
    authHeader = `Proxy-Authorization: Basic ${auth}\r\n`;
  }

  // C228：单次尝试有独立预算（EGRESS_ATTEMPT_MS），外层还有总 deadline 兜底。
  // C256：**阶段预算按真实延迟结构分配** —— 旧实现把 attempt 预算按策略数硬均分后再
  // 拿同一个数当「socks 握手 / TLS / HTTP GET」三段超时，是「把慢误判成死」的根因：
  //   真机（2026-12-11，环境 666，出口 91.32.53.244 德国）分层实测：
  //     TCP 到代理 0.43s → SOCKS5 应答 05 02 → 认证 01 00 → CONNECT 05 00 全链路 2.7s
  //     curl 经该代理取出口 IP：http 3.71s / https 4.07s
  //   三段延迟**极不均衡**：握手占 3–4s，TLS+GET 合计 < 1.5s。
  //   旧式 8000/2 = 4000ms 正好切在握手延迟的波动区间 ⇒ 一个**可用**的代理被反复
  //   判成「代理出口不可达」，用户因此反复换 IP（换多少个都同样被判死）。
  // 现在：握手拿策略预算的主份额，TLS 与 GET 用「策略截止时间的剩余量」，
  // 既不碎片化也不突破 attempt 预算（strategyMs 上限 = attemptBudget）。
  const attemptBudget = o.budgetMs || EGRESS_ATTEMPT_MS;
  // C256：attempt 级截止时间 —— 所有策略**共享**它，否则策略 2 会按 0.8×attemptBudget
  // 重新开一份预算（真机实测：给 9000ms 预算却跑了 12816ms，超预算 3.8s）。
  // C259：现在它也由**所有源**共享 —— 多源是为了「一个目标站坏了不影响判定」，
  // 不是为了无限制地多跑几轮。
  const attemptDeadline = Date.now() + attemptBudget;
  let lastErr;
  const triedSources = [];
  // C263：字节层证据（每个 attempt 只取一次）。取到后 attemptKind 优先用它，
  // 这样「库文案说隧道异常、字节说认证被拒」时以字节为准。
  let layerEvidence = null;
  // C261：**凭据被拒是确定性失败，与「换哪个目标源」无关** —— 同凭据对同一上游，
  //   换源重试只会重复被拒。实测（2026-12-12，住宅 SOCKS5 凭据被上游拒）：
  //   旧实现在同一上游上白连 **4 次**（每次 1.5s+），既拖长判定，也会让上游
  //   把「反复认证失败」当风控信号（越试越封）。C250 只在协议层做了早停，漏了源层。
  let authRejectedInSources = false;
  for (const src of EGRESS_SOURCES) {
    for (const s of src.strategies) {
      const remainAttempt = attemptDeadline - Date.now();
      // 剩余不足以再做一次有意义的手握 ⇒ 不再开新策略/新源（宁可快速说清，不拖满）。
      if (remainAttempt < 1500) break;
      // C256：握手占策略预算的主份额（80%）。80 明文策略无 TLS，握手就是全部成本；
      // 443 策略给 TLS/GET 留 20%（实测该段 < 1.5s，够用）。
      // C259：再叠一层**单策略上限**（EGRESS_STRATEGY_MS），否则最慢的源会把 attempt
      // 预算整段吃掉，后面的源一次都轮不到。
      const strategyCap = Math.min(Math.floor(attemptBudget * 0.8), remainAttempt);
      const strategyMs = Math.max(1500, Math.min(strategyCap, EGRESS_STRATEGY_MS));
      const strategyDeadline = Date.now() + strategyMs;
      // 到策略截止的剩余量；兜底 1200ms 以免下游拿到 0/负值直接失败。
      const leftMs = () => Math.max(1200, strategyDeadline - Date.now());
      // C58：本策略内创建的所有 socket 记账，失败路径统一销毁（旧实现从不销毁 → 悬挂泄漏）
      let conn = null;
      let socksSock = null;
      let tlsSock = null;
      try {
        let body;
        if (parts.type === 'socks5') {
          const info = await SocksClient.createConnection({
            proxy: socksProxyInfo(parts),
            command: 'connect',
            destination: { host: src.host, port: s.port },
            timeout: leftMs(),
          });
          socksSock = info.socket;
          // C246/C256：TLS 与 GET 只吃策略截止后的剩余，不再各拿满额。
          tlsSock = s.useTls ? await tlsOver(info.socket, src.host, leftMs()) : null;
          const sock = tlsSock || info.socket;
          body = await httpGetOverSocket(sock, src.host, src.path, leftMs());
        } else {
          // HTTP / HTTPS 代理：CONNECT 隧道，再（可选）TLS + GET
          conn = net.connect(parts.port, parts.host);
          await new Promise((res, rej) => {
            // C228：TCP 建连本身也要有上限，否则「SYN 无人应答」会把整个预算吃光。
            conn.setTimeout(leftMs(), () => rej(new Error('proxy tcp connect timeout')));
            conn.once('connect', res);
            conn.once('error', rej);
          });
          conn.write(`CONNECT ${src.host}:${s.port} HTTP/1.1\r\nHost: ${src.host}\r\n${authHeader}\r\n`);
          await waitForConnect(conn, /HTTP\/1\.[01] 200/, leftMs());
          tlsSock = s.useTls ? await tlsOver(conn, src.host, leftMs()) : null;
          body = await httpGetOverSocket(tlsSock || conn, src.host, src.path, leftMs());
        }
        const ip = src.parse(body);
        if (!ip) throw new Error('出口 IP 解析失败(' + src.host + ')');
        // 对外契约不变：调用方统一按 JSON 取 .ip（旧实现返回的是 ipify 的原始响应体）。
        return JSON.stringify({ ip, source: src.host });
      } catch (e) {
        lastErr = e;
        triedSources.push(src.host + ':' + s.port + ' ' + String((e && e.message) || e));
        destroyQuietly(tlsSock);
        destroyQuietly(conn);
        destroyQuietly(socksSock);
        // C263：只在**归因不明**时补一次字节层探测。条件严格限定为 socks5 + 库文案被判成
        // protocol_anomaly —— 因为库正是在这一档把「认证被拒」说成「隧道异常」。
        // 标准认证拒绝路径（库报 Authentication failed）不触发，因此 C261 的
        // 「认证被拒只连一次上游」判据（conns=1）不受影响。
        if (parts.type === 'socks5' && !layerEvidence && attemptKind(e) === 'protocol_anomaly') {
          const left = Math.max(1500, Math.min(3000, attemptDeadline - Date.now()));
          const ev = await probeSocksLayers(parts, { host: src.host, port: s.port }, left);
          layerEvidence = ev;
          e.layerEvidence = ev;
          if (ev && ev.verdict && ev.verdict !== 'tunnel_ok') {
            console.warn('[proxy] 字节层探测纠正归因: ' + ev.verdict + '（' + (ev.note || '') + '）'
              + ' 库原始文案=' + String((e && e.message) || e).slice(0, 80));
          }
        }
        // C261：同凭据换源必然同样被拒 ⇒ 立刻停止本 attempt 的其余源/策略
        if (attemptKind(e) === 'socks_auth_rejected') { authRejectedInSources = true; break; }
      }
    }
    if (authRejectedInSources) break;
  }
  const err = lastErr || new Error('proxy egress failed');
  err.triedSources = triedSources;
  throw err;
}

// C250：认证被拒的判定 —— 「凭据被服务端拒绝」与「协议不匹配 / 网络抖动」必须区分开：
//   · Socks5 Authentication failed          ⇒ 服务端接受了认证方式、但拒绝了这组凭据
//   · HTTP 407 Proxy Authentication Required ⇒ 同义（HTTP 代理侧凭据被拒）
//   这两类是**确定性失败**：同一组凭据对同一个上游重试多少次都是同样结果
//   ⇒ 不再重复消耗时间，直接把原因说给用户（凭据过期 / 填错）。
//   反例（**不能**归入此类）：`no accepted authentication type`（服务端回 0xFF，
//   即该端口不支持用户名密码认证）—— 那是协议不匹配，同端口的 HTTP 代理
//   反而可能能用 ⇒ 必须继续回退。
// C257：把「凭据被拒」与「服务端应答异常」拆成**互不覆盖**的三类证据。
//   旧实现是**单条正则**，把「SOCKS5 认证失败」与「HTTP 407」并成同一类判据 ——
//   于是只要某次尝试的消息里出现 407，整个探测结论就被定成「账号/密码已过期」，
//   即使 SOCKS5 侧的证据明明是「协议应答异常」。
//   真机反例（2026-12-11，环境 AAA888，代理 151.246.214.106:6812）：
//     · SOCKS5 认证**明确通过**（服务端回 `01 00`，对照填错凭证则回 `01 01`）
//     · 但隧道阶段服务端回非标准应答（版本字节 `01` 而非 `05`）⇒ socks 库抛
//       `internal error (this should not happen)` / `Socket closed`
//     · 同一端口改用 HTTP CONNECT 打，回 `407`
//   旧判据把这三条合并成「凭据过期」，而用户换账号/换 IP 全部无效（认证本来是通的）。
//   ⇒ 判据必须建在**证据属于哪一层**上，而不是「消息里出现过 407」。
const SOCKS_AUTH_REJECTED_RE = /Socks5 Authentication failed/i;
const HTTP_AUTH_REJECTED_RE = /\b407\b|Proxy Authentication Required/i;
// 服务端给了非标准/异常应答、对端直接关闭，或**明确拒绝建立隧道**：
// 这些都是「代理主机活着、认证可能已通过、但这一实例转发不了」的形状，
// 不是凭据问题（凭据错的话服务端会走规范的认证拒绝路径，见上面 01 01 对照），
// 也不是「不可达」（TCP 明明通了）。
const PROTOCOL_ANOMALY_RE = /SocksClient internal error|Socket closed|no accepted authentication type|proxy rejected connection|CONNECT rejected(?!.*\b407\b)/i;

// C263 真实缺陷（2026-12-12）：归因建在**库的错误文案**上，而那句话不区分阶段。
//   真机取证（住宅 SOCKS5 51.79.193.11:8999，手工走协议字节）：
//     L1 TCP OK 410ms → L2 greeting 应答 `05 02`（要求用户名密码）
//     → L3 认证应答 `01 01` ⇒ **认证被拒**
//   而同一时刻 `socks` 库报的是 `Socks5 proxy rejected connection - Failure`，
//   正好命中 PROTOCOL_ANOMALY_RE ⇒ 被判为 protocol_anomaly ⇒ 界面告诉用户
//   「认证已通过、但无法建立隧道，请更换端口或新建会话」——
//   而正确动作是「核对账号状态 / 换凭据」。用户因此被反复引去换 IP、换端口、新建会话。
//   ⚠ 为什么不能只补一条正则：库在**认证被拒**与**CONNECT 被拒**两种情况下报同一条文案，
//   任何基于文案的判据都必然在其中一种场景说反话。判据必须建在**协议字节**上（C257 教训）。
// 本函数只做一件事：手工握手取字节，回答「到底卡在哪一层」。不建隧道、不取数据。
//   verdict: tcp_failed | credentials_rejected | connect_rejected | tunnel_ok
function probeSocksLayers(parts, target, timeoutMs) {
  return new Promise((resolve) => {
    const out = { verdict: null, method: null, authRep: null, rep: null, note: '' };
    const t = Math.max(1200, Number(timeoutMs) || 3000);
    let sock = null;
    let settled = false;
    let buf = Buffer.alloc(0);
    let stage = 'greet';
    let timer = null;
    const finish = (verdict, note) => {
      if (settled) return;
      settled = true;
      out.verdict = verdict;
      if (note) out.note = note;
      if (timer) clearTimeout(timer);
      try { if (sock) sock.destroy(); } catch (e) {}
      resolve(out);
    };
    const sendConnect = () => {
      const th = Buffer.from(String(target && target.host || 'example.com'), 'utf8');
      const port = Number(target && target.port) || 443;
      sock.write(Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, th.length]), th,
        Buffer.from([(port >> 8) & 0xff, port & 0xff]),
      ]));
    };
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      if (stage === 'greet') {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05) return finish('connect_rejected', 'greeting 版本字节非 0x05: ' + buf[0]);
        out.method = buf[1];
        buf = buf.slice(2);
        if (out.method === 0xff) return finish('credentials_rejected', '代理拒绝所有可用认证方法（05 FF）');
        if (out.method === 0x02) {
          const u = Buffer.from(String(parts.username || ''), 'utf8');
          const pw = Buffer.from(String(parts.password || ''), 'utf8');
          stage = 'auth';
          sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([pw.length]), pw]));
          return;
        }
        stage = 'connect';
        sendConnect();
        return;
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        out.authRep = buf[1];
        buf = buf.slice(2);
        if (out.authRep !== 0x00) {
          const hh = out.authRep.toString(16).padStart(2, '0');
          return finish('credentials_rejected', '认证应答 01 ' + hh);
        }
        stage = 'connect';
        sendConnect();
        return;
      }
      if (stage === 'connect') {
        if (buf.length < 2) return;
        out.rep = buf[1];
        if (out.rep === 0x00) return finish('tunnel_ok', 'CONNECT 成功');
        return finish('connect_rejected', 'CONNECT 应答 REP=' + out.rep);
      }
    };
    const onErr = (e) => {
      // 认证已通过之后的断开 ⇒ 隧道建立失败；之前 ⇒ 连不上/握手不可用。
      if (stage === 'connect') return finish('connect_rejected', 'CONNECT 阶段被断开 ' + ((e && e.code) || ''));
      finish('tcp_failed', 'TCP/握手错误 ' + ((e && e.code) || ''));
    };
    try {
      sock = net.connect({ host: parts.host, port: parts.port });
    } catch (e) {
      return finish('tcp_failed', 'connect 抛出 ' + ((e && e.code) || ''));
    }
    timer = setTimeout(() => finish(stage === 'connect' ? 'connect_rejected' : 'tcp_failed', '阶段超时 ' + t + 'ms'), t);
    if (timer.unref) timer.unref();
    sock.setTimeout(t, () => finish(stage === 'connect' ? 'connect_rejected' : 'tcp_failed', 'socket 超时 ' + t + 'ms'));
    sock.once('connect', () => sock.write(Buffer.from([0x05, 0x02, 0x00, 0x02])));  // 声明：无认证 + 用户名密码
    sock.once('error', onErr);
    sock.once('close', () => {
      if (!settled) onErr({ code: 'CLOSED' });
    });
    sock.on('data', onData);
  });
}

function attemptKind(err, evidence) {
  // C263：**字节证据优先**。理由见 probeSocksLayers 的注释 —— `socks` 库对
  // 「认证被拒」与「CONNECT 被拒」报同一句话，只靠它的文案必然把两者的归因弄反。
  const ev = evidence || (err && err.layerEvidence);
  if (ev && ev.verdict) {
    if (ev.verdict === 'credentials_rejected') return 'socks_auth_rejected';
    if (ev.verdict === 'connect_rejected') return 'protocol_anomaly';
    if (ev.verdict === 'tcp_failed') return 'unreachable';
    // tunnel_ok 表示探测时隧道居然通了（偶发）⇒ 不据此改写归因，交回文案判据。
  }
  const s = String((err && err.message) || err || '');
  if (SOCKS_AUTH_REJECTED_RE.test(s)) return 'socks_auth_rejected';
  if (HTTP_AUTH_REJECTED_RE.test(s)) return 'http_auth_rejected';
  if (PROTOCOL_ANOMALY_RE.test(s)) return 'protocol_anomaly';
  return 'unreachable';
}
function isAuthRejected(err) {
  // 保留旧名字给「立即停止重试」用：只有**确定性**的凭据拒绝才算。
  const k = attemptKind(err);
  return k === 'socks_auth_rejected' || k === 'http_auth_rejected';
}

// 直连出口 IP 探测：多源回退（STEP 18 实证修复）——原单源 api.ipify.org 在部分网络（如 CN 直连）
// 被连接重置，导致「基于 IP」指纹模式的直连分支恒失败；按可达性顺序多源回退，单请求 6s 超时防悬挂。
const EGRESS_IP_SOURCES = [
  'https://api.ipify.org?format=json',
  'https://api.ip.sb/jsonip',
  'https://api.myip.com',
];
function fetchJsonUrl(url, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? require('https') : require('http');
    const req = mod.get(url, (r) => {
      if (r.statusCode !== 200) { r.resume(); return reject(new Error('HTTP ' + r.statusCode)); }
      let b = '';
      r.on('data', (d) => (b += d));
      r.on('end', () => resolve(b.trim()));
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('timeout ' + timeoutMs + 'ms')); });
  });
}
function parseEgressIp(body) {
  try { return JSON.parse(body).ip || null; } catch (e) { return null; }
}
async function fetchEgressIpDirect(opts) {
  // C250：直连探测也吃**总预算**（deadline）。
  // 旧实现无预算：3 源 × 3 轮 × 6s ≈ 最坏 54s（探测源全不可达时）。
  // 注释里声称的「整段探测有总预算」此前只对有代理的分支成立 ⇒ 直连分支是预算黑洞。
  const o = opts || {};
  const deadline = Number.isFinite(o.deadline) && o.deadline > 0 ? o.deadline : 0;
  let lastErr = null;
  for (const src of EGRESS_IP_SOURCES) {
    const remain = deadline ? deadline - Date.now() : 6000;
    if (remain < 1000) break;   // 预算耗尽 ⇒ 不再发起新请求
    try {
      const body = await fetchJsonUrl(src, Math.min(6000, remain));
      const ip = parseEgressIp(body);
      if (ip) return body;
    } catch (e) { lastErr = e; /* 换下一个源 */ }
  }
  throw new Error('所有出口 IP 探测源均不可达: ' + EGRESS_IP_SOURCES.join(', ')
    + (lastErr ? '（最后错误 ' + String(lastErr.message || lastErr) + '）' : ''));
}

// 解析出口公网 IP（带重试）。
// 关键：配置了代理时，必须基于【代理的出口 IP】，否则会拿到本机直连真实 IP，
// 导致"基于 IP"的时区/语言/地理位置与本机所在地对齐，而非代理所在地。
// 因此：有代理时【绝不回退直连】——代理解析失败就报错，而不是退而取本机 IP。
async function getEgressIp(proxy, opts) {
  const o = opts || {};
  if (!proxy) {
    // 无代理：直连取本机出口
    // C250：直连分支此前**没有任何预算** —— 3 轮 × 3 源 × 6s ≈ 最坏 54s，
    // 注释里声称的「整段探测有总预算」只对有代理的分支成立。
    // 现在直连分支共享同一份总预算（与代理分支一致，可用 opts.budgetMs 覆盖）。
    const startedAt = Date.now();
    const totalBudget = Number.isFinite(o.budgetMs) && o.budgetMs >= 3000
      ? o.budgetMs
      : egressBudgetMs();
    const deadline = startedAt + totalBudget;
    let lastErr;
    for (let i = 0; i < 3; i++) {
      const remain = deadline - Date.now();
      if (remain < 1000) break;   // 预算耗尽 ⇒ 不再重试
      try {
        const body = await fetchEgressIpDirect({ deadline });
        const ip = JSON.parse(body).ip;
        if (ip) return ip;
      } catch (e) {
        lastErr = e;
        const left = deadline - Date.now();
        if (left > 1000) await new Promise((r) => setTimeout(r, Math.min(800, left - 1000)));
      }
    }
    throw lastErr || new Error('无法解析出口 IP');
  }

  // 有代理：自动尝试 socks5→http（或 http→socks5），只走代理，绝不回退直连。
  // C228：整段探测有**总预算**（默认 30s，FPB_EGRESS_BUDGET_MS 可调）。代理半死时
  // 宁可快速失败并说清每种协议各自的失败原因，也不要让用户在「启动中」干等两分钟。
  // C246：预算可由调用方指定（opts.budgetMs）—— 界面「检测」用更短的预算。
  const preferred = (proxy.type || 'http').toLowerCase();
  const order = preferred === 'socks5' ? ['socks5', 'http'] : ['http', 'socks5'];
  const startedAt = Date.now();
  const totalBudget = Number.isFinite(o.budgetMs) && o.budgetMs >= 3000
    ? o.budgetMs
    : egressBudgetMs();
  const deadline = startedAt + totalBudget;
  const attempts = [];
  let lastErr = null;
  let authRejected = false;   // C250：凭据被拒 ⇒ 确定性失败，不再重试
  // C257：一旦出现过「协议异常」证据，后面的 407 就不能再单独断定「凭据过期」——
  // 否则会用后一条 HTTP 分支的 407 覆盖先前 SOCKS5 分支的「认证通过但隧道异常」。
  let sawProtocolAnomaly = false;
  for (const type of order) {
    for (let i = 0; i < 2; i++) {
      const remain = deadline - Date.now();
      if (remain < EGRESS_MIN_ATTEMPT_MS) break;
      const attemptStart = Date.now();
      try {
        const body = await fetchEgressIpViaProxy({ ...proxy, type }, { budgetMs: Math.min(remain, EGRESS_ATTEMPT_MS) });
        const ip = JSON.parse(body).ip;
        if (ip) return ip;
        attempts.push({ type, ms: Date.now() - attemptStart, err: '返回体无 ip 字段', kind: 'no_ip_field' });
      } catch (e) {
        lastErr = e;
        const kind = attemptKind(e);
        attempts.push({ type, ms: Date.now() - attemptStart, err: String((e && e.message) || e), kind });
        if (kind === 'protocol_anomaly') sawProtocolAnomaly = true;
        // C250：凭据被拒（Socks5 Authentication failed / HTTP 407）是**确定性失败** ——
        // 同一组凭据对同一个上游重试多少次都是同样结果。实测（2026-12-09）三个环境的
        // 代理凭据全部过期：旧实现仍跑满「2 协议 × 2 次」= 19s 才报「出口不可达」，
        // 而「环境体检」端点还会**再探一遍** ⇒ 单次点击 38.5s，界面像卡死。
        // 现在第一次见到凭据被拒就停，把时间还给用户，并把原因直接说清楚。
        // C257：早停条件必须是**确定性凭据证据** —— SOCKS5 认证失败无条件算；
        // HTTP 407 只在「此前没有任何协议异常证据」时才算（否则那 407 更可能是
        // 同一实例在另一协议栈上的连带表现，不能据此让用户去改密码）。
        // 仍委托 isAuthRejected（唯一实现）做「是否属于凭据类拒绝」的初筛。
        const deterministicReject = isAuthRejected(e)
          && (kind === 'socks_auth_rejected' || !sawProtocolAnomaly);
        if (deterministicReject) { authRejected = true; break; }
        const left = deadline - Date.now();
        if (left > EGRESS_MIN_ATTEMPT_MS) {
          await new Promise((r) => setTimeout(r, Math.min(800, left - EGRESS_MIN_ATTEMPT_MS)));
        }
      }
    }
    // C250：凭据被拒后不再换协议重试（同一凭据换协议一样会被拒）
    if (authRejected) break;
  }
  const spent = Date.now() - startedAt;
  const detail = attempts.map((a) => a.type + ' ' + a.err).join('；') || '预算不足，未发起尝试';
  const kinds = attempts.map((a) => a.kind);
  // C257：结论按**证据层级**分三档，互不覆盖：
  //   ① 凭据被拒 —— 服务端走规范认证拒绝路径（SOCKS5 `Authentication failed` / 纯 HTTP 407）
  //   ② 服务端应答异常 —— 出现过非标准应答/对端关闭 ⇒ 代理实例故障，换密码没用
  //   ③ 不可达 —— 其余（TCP 超时、目标不可达…）
  const credentialsRejected = authRejected
    || kinds.includes('socks_auth_rejected')
    || (kinds.includes('http_auth_rejected') && !kinds.includes('protocol_anomaly'));
  const anomaly = !credentialsRejected && (kinds.includes('protocol_anomaly') || sawProtocolAnomaly);
  const conclusion = credentialsRejected ? 'credentials_rejected' : (anomaly ? 'protocol_anomaly' : 'unreachable');
  // C268：这条代理的用户名是否自带到期时间、且已过期（见 proxyCredentialExpiry.js）。
  //   只在「凭据确实被拒」时才看它 —— 时间戳本身不能证明任何事。
  const parts = proxyToParts(proxy);
  const credExp = conclusion === 'credentials_rejected'
    ? deriveCredentialExpiry(parts && parts.username) : null;
  const credExpired = !!(credExp && credExp.expired);
  // 保留最后一条原始错误文案（如 'proxy connect timeout'），既有排障口径继续可检索。
  let msg;
  if (credExpired) {
    // 界面「检测」只保留前 200 个字符，所以「已到期」和到期时刻必须放在最前面。
    msg = '代理凭据已到期（到期时间 ' + credExp.clock + '，已过去约 ' + credExp.minutes + ' 分钟）—— '
      + '这条代理的用户名自带到期时间，时间已过，代理商因此拒绝它（' + detail + '）。'
      + '这不是 IP 被封，也不是临时断开，等待和重试都无效：请到代理商后台重新生成代理凭据并填入后重试';
  } else if (conclusion === 'credentials_rejected') {
    // C261：把「哪一层的凭据被拒」说清 —— SOCKS5 与 HTTP 是两套不同的配置面，
    // 说错层会让用户去排查一份根本不存在的配置（真机：SOCKS5 凭据被拒，界面却报 http 407）。
    // C267：用户说明这类代理不保证持续在线、会临时断开；实测同一凭据空闲时也是时断时续。
    //   所以这里不再把一次被拒直接定性为凭据失效 —— 先告诉用户稍后重试、不用换 IP，
    //   持续被拒再引导去更新凭据。
    msg = kinds.includes('socks_auth_rejected')
      ? '代理凭据被拒（SOCKS5 认证被拒：' + detail + '）—— 代理商当前拒绝了这条代理的用户名/密码。'
        + '这类代理不保证持续在线，可能只是临时中断：稍等后重试即可，不需要换 IP；'
        + '若持续被拒，请更新代理凭据后重试，或到服务商后台核对账号状态'
      : '代理凭据被拒（' + detail + '）—— 代理商当前拒绝了这条代理的账号/密码。'
        + '这类代理不保证持续在线，可能只是临时中断：稍等后重试即可，不需要换 IP；若持续被拒，请更新代理凭据后重试';
  } else if (conclusion === 'protocol_anomaly') {
    // 这一档的价值就在于**明确告诉用户别去改密码、别去换 IP**：认证已通过，
    // 坏的是该端口上代理实例的隧道能力。
    // 文案要求：纯文本（提示条里会出现，不能写 markdown 星号）、**结尾不加句号**
    // （上层会拼「。已阻止启动…」，两个句号会变成 `。。`）。
    msg = '代理服务端应答异常（' + detail + '）—— 认证已通过、但代理无法建立隧道'
      + '（应答不符合 SOCKS5 规范）。这是该代理端口实例的故障，不是账号密码问题，也不是 IP 被封：'
      + '换 IP 或改密码都无效，请更换端口或新建会话，或联系代理服务商';
  } else {
    msg = '代理出口不可达（' + attempts.length + ' 次尝试 / ' + (spent / 1000).toFixed(1) + 's）：' + detail
      + (lastErr && lastErr.message ? '；最后错误 ' + lastErr.message : '')
      // C267：这类代理不保证持续在线 —— 不可达多数是临时断开，先重试，不要据此换 IP。
      + '。这类代理不保证持续在线，可能只是临时断开：稍等后重试即可，不需要换 IP';
  }
  const budgetErr = new Error(msg);
  budgetErr.attempts = attempts;
  budgetErr.budgetMs = totalBudget;
  budgetErr.authRejected = credentialsRejected;
  budgetErr.conclusion = conclusion;
  budgetErr.credExpired = credExpired;
  throw budgetErr;
}

// 出口 IP + 地理位置（时区/语言/经纬度），供"基于 IP"指纹使用。稳定、不依赖再起浏览器。
// C250：接受 opts.budgetMs —— 「体检/预览」这类**用户主动点击**的路径用短预算，
// 避免代理不可用时整段探测拖满 30s（进而让界面看起来像卡死）。
async function getProxyEgressGeo(proxy, opts) {
  const ip = await getEgressIp(proxy, opts);  const geo = await lookupIp(ip);
  if (geo) geo.ip = ip;
  return { ip, geo };
}

// 界面「检测」专用的预算（默认 12s，FPB_PROXY_CHECK_BUDGET_MS 可调）。
// 为什么比启动探测（30s）短：检测是**用户主动点一下**的即时反馈，不是启动流程；
// 实测旧实现（两次 getEgressIp 各 30s 预算）要 **40.3s** 才返回 —— 按钮转 40 秒，
// 用户完全无法区分「代理坏了」和「产品卡了」。
// C259：12s → 18s。12s 是当年「两次 30s 预算相加 40.3s」的修复值，但那时只探 1 个源；
// 现在单次尝试是 14s（多源），检测预算必须 ≥ 一次尝试，否则永远跑不满一次就判失败。
// 「点一下最多等 18s」仍远好于旧 40.3s，且用户能拿到真实原因。
const PROXY_CHECK_BUDGET_MS = 18 * 1000;
function proxyCheckBudgetMs() {
  const v = Number(process.env.FPB_PROXY_CHECK_BUDGET_MS);
  return Number.isFinite(v) && v >= 3000 ? v : PROXY_CHECK_BUDGET_MS;
}

// C250：「环境体检」端点的出口探测预算（默认 12s，FPB_PROFILE_INTEGRITY_BUDGET_MS 可调）。
// 与「检测」按钮同口径：两者都是**用户主动点一下**的即时反馈，不是启动流程。
// 启动路径仍用 30s（不动既有排障语义）。
// C259：12s → 18s（与「检测」按钮同口径，理由同上：必须 ≥ 一次多源尝试 14s）。
const PROFILE_INTEGRITY_BUDGET_MS = 18 * 1000;
function profileIntegrityBudgetMs() {
  const v = Number(process.env.FPB_PROFILE_INTEGRITY_BUDGET_MS);
  return Number.isFinite(v) && v >= 3000 ? v : PROFILE_INTEGRITY_BUDGET_MS;
}

// 自动识别代理实际可用协议。很多端口同时监听 HTTP/SOCKS5，但 SOCKS5 TCP 转发可能不可用，
// 而 HTTP CONNECT 可用（或相反）。先按用户选的类型试，失败再试另一种。
//
// C246：两种协议此前**各自跑一份完整预算**（detectProxyProtocol → getEgressIp ×2，
// 每次 30s）⇒ 最长 60s。现在两轮**共享同一个总预算**（opts.budgetMs），
// 启动路径仍用 30s（不影响既有排障口径），界面检测用 12s。
async function detectProxyProtocol(proxy, opts) {
  const o = opts || {};
  const preferred = (proxy.type || 'http').toLowerCase();
  const fallback = preferred === 'socks5' ? 'http' : 'socks5';
  const types = [preferred, fallback];
  const totalBudget = Number.isFinite(o.budgetMs) && o.budgetMs >= 3000
    ? o.budgetMs
    : egressBudgetMs();
  const deadline = Date.now() + totalBudget;
  let lastErr = null;
  // C261：**确定性凭据证据必须锁定，不得被后续协议尝试覆盖**。
  //   真机（2026-12-12，住宅 SOCKS5 凭据被上游拒绝）现场：
  //     socks5 尝试 → `Socks5 Authentication failed`（7.45s，结论本应为 credentials_rejected）
  //     → 换 http 再试（同一组凭据、同一端口）→ 该网关对 HTTP 文本回 `407`
  //     → 旧实现只留 lastErr ⇒ 最终报「代理凭据被拒（http proxy CONNECT rejected (407)）」。
  //   用户看到的层级是错的（他根本没有 HTTP 代理），会去排查不存在的 HTTP 配置；
  //   而 C257 已证明「407」在同一实例上是低价值证据（SOCKS5 端口对 HTTP 文本的连带应答）。
  //   ⇒ 规则与 getEgressIp 内部一致：SOCKS5 认证被拒无条件锁定；HTTP 407 仅在
  //     「此前没有任何协议异常证据」时才锁定；两者都没有才用 lastErr。
  let lockedAuthErr = null;
  let sawAnomaly = false;
  for (const type of types) {
    const remain = deadline - Date.now();
    // 剩余预算不足以再跑一次完整尝试 ⇒ 停止（而不是又开一份新预算）
    if (remain < EGRESS_MIN_ATTEMPT_MS) break;
    try {
      const ip = await getEgressIp({ ...proxy, type }, { budgetMs: remain });
      if (ip) return { type, ip, error: null };
    } catch (e) {
      lastErr = e;
      const kind = attemptKind(e);
      if (kind === 'socks_auth_rejected') {
        // 同一组凭据对同一上游：换协议重试必然同样被拒 ⇒ 直接锁定并结束（C250 早停的同一条理由）
        if (!lockedAuthErr) lockedAuthErr = e;
        break;
      }
      if (kind === 'http_auth_rejected') {
        if (!lockedAuthErr && !sawAnomaly) lockedAuthErr = e;
      } else if (kind === 'protocol_anomaly') {
        sawAnomaly = true;
      }
    }
  }
  throw lockedAuthErr || lastErr || new Error('proxy 两种协议均检测失败');
}

// 通过代理检测出口 IP，并查询地理位置/时区/语言。
// C246：界面检测用**短预算**（默认 12s，FPB_PROXY_CHECK_BUDGET_MS 可调）——
// 旧实现两份 30s 预算相加，实测要 40.3s 才返回。
async function checkProxyGeo(proxy, opts) {
  const t0 = Date.now();
  const preferred = (proxy.type || 'http').toLowerCase();
  const budgetMs = (opts && opts.budgetMs) || proxyCheckBudgetMs();
  try {
    const { type: detectedType, ip } = await detectProxyProtocol(proxy, { budgetMs });
    const geo = await lookupIp(ip);
    if (geo) geo.ip = ip;
    return { ok: true, ip, detectedType: detectedType !== preferred ? detectedType : undefined, latencyMs: Date.now() - t0, error: null, geo };
  } catch (e) {
    return { ok: false, ip: null, latencyMs: Date.now() - t0, error: String(e.message || e).slice(0, 200), geo: null };
  }
}

// 仅检测连通性（IP 探测）
async function checkProxy(proxy, opts) {
  const t0 = Date.now();
  const preferred = (proxy.type || 'http').toLowerCase();
  const budgetMs = (opts && opts.budgetMs) || proxyCheckBudgetMs();
  try {
    const { type: detectedType, ip } = await detectProxyProtocol(proxy, { budgetMs });
    return { ok: true, ip, detectedType: detectedType !== preferred ? detectedType : undefined, latencyMs: Date.now() - t0, error: null };
  } catch (e) {
    return { ok: false, ip: null, latencyMs: Date.now() - t0, error: String(e.message || e).slice(0, 200) };
  }
}

// ---- 启动前快速判定实际可用协议 ----
// 某些住宅代理端口同时监听 SOCKS5/HTTP，但 SOCKS5 仅完成握手却不转发 TCP，
// 导致真实浏览器走 SOCKS5 时 ERR_SOCKS_CONNECTION_FAILED。这里真正发送一次请求
// 验证「数据能否转发」，优先用户所选（多为 socks5），失败回退 http。
// 单次短超时，避免拖慢启动。
async function quickEgress(parts, type) {
  const TIMEOUT = 8000;
  if (type === 'socks5') {
    const info = await SocksClient.createConnection({
      proxy: socksProxyInfo(parts),
      command: 'connect',
      destination: { host: IPIFY.host, port: IPIFY.port },
      timeout: TIMEOUT,
    });
    try {
      const sock = await tlsOver(info.socket, IPIFY.host, TIMEOUT);
      const body = await httpGetOverSocket(sock, IPIFY.host, IPIFY.path, TIMEOUT);
      return JSON.parse(body).ip;
    } catch (e) { destroyQuietly(info.socket); throw e; }
  }
  // C58：失败路径销毁 conn（旧实现从不销毁 → 启动预检对死代理悬挂泄漏）
  const conn = net.connect(parts.port, parts.host);
  try {
    await new Promise((res, rej) => { conn.once('connect', res); conn.once('error', rej); });
    let auth = '';
    if (parts.username) {
      const a = Buffer.from(parts.username + ':' + parts.password).toString('base64');
      auth = `Proxy-Authorization: Basic ${a}\r\n`;
    }
    conn.write(`CONNECT ${IPIFY.host}:${IPIFY.port} HTTP/1.1\r\nHost: ${IPIFY.host}\r\n${auth}\r\n`);
    await waitForConnect(conn, /HTTP\/1\.[01] 200/, TIMEOUT);
    const sock = await tlsOver(conn, IPIFY.host, TIMEOUT);
    const body = await httpGetOverSocket(sock, IPIFY.host, IPIFY.path, TIMEOUT);
    return JSON.parse(body).ip;
  } catch (e) { destroyQuietly(conn); throw e; }
}

async function resolveProxyType(proxy) {
  const parts = proxyToParts(proxy);
  if (!parts) return (proxy.type || 'http').toLowerCase();
  const preferred = (proxy.type || 'http').toLowerCase();
  const order = preferred === 'socks5' ? ['socks5', 'http'] : ['http', 'socks5'];
  for (const type of order) {
    try {
      const ip = await quickEgress(parts, type);
      if (ip) return type;
    } catch (e) { /* 该协议不可用，试下一个 */ }
  }
  return preferred; // 都连不通则沿用用户所选
}

module.exports = { checkProxy, checkProxyGeo, getEgressIp, getProxyEgressGeo, resolveProxyType, waitForConnect, socksProxyInfo, egressBudgetMs, proxyCheckBudgetMs, profileIntegrityBudgetMs, detectProxyProtocol, tlsOver, isAuthRejected,
  // C263：字节层探测与归因分类器 —— 导出以便守护测试**真实执行**而不是只能静态断言
  // （拒绝"用正则断言代码文本"这种会真空绿的测法）。
  probeSocksLayers, attemptKind };
