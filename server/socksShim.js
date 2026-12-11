'use strict';

/**
 * 本地 SOCKS5 中转器（shim）。
 *
 * 问题：Chromium / Playwright 的代理不支持 SOCKS5 用户名/密码认证
 * （会报 "Browser does not support socks5 proxy authentication"）。
 * 解决：在本机起一个「无认证」的 SOCKS5 代理，Chromium 连它；
 *       本 shim 再以账号密码向上游真实 SOCKS5 代理发起认证并中继流量。
 *
 * C260：客户端侧握手改为**累积式状态机**。
 *   旧实现是「两次链式 once(data)」——先等 greeting、再等 CONNECT 请求，
 *   它隐含假设两条 SOCKS5 报文一定分两个 TCP 段到达。实测（2026-12-12）该假设不成立：
 *   把两条请求合并进同一个 write 时，第一个回调把整段数据取走，
 *   第二个回调永远等不到下一次 data ⇒ 连接挂到 timeout（旧值 30s）才断。
 *   浏览器侧表现就是「打不开 / 一直转圈」，且**不报代理错误**（它只是超时），极难归因。
 *   现在改为：一个 data 监听器 + 累积缓冲，按 SOCKS5 报文格式逐字节推进，
 *   无论合并、分片、粘连都能正确解析。
 *
 * C260 同时把握手预算从 30s 收到 12s（实测该线路建隧道 4.5–7.3s，30s 只会让卡住的隧道堆积），
//   可用 options.handshakeTimeoutMs 或环境变量 FPB_SHIM_HANDSHAKE_MS 覆盖。
 *
 * C266：上游连接的路径顺序与生命周期。
 *   ① 浏览器在握手完成前断开 ⇒ 立刻取消上游连接，不再留下无人认领的隧道（旧实现 20/20 泄漏）；
 *      关闭 shim 时回收名下全部上游隧道。
 *   ② 路径顺序：hop 是**隐式默认**（未设置 SOCKS5_HOP，默认 127.0.0.1:10808）时先直连上游，
 *      失败再走 hop；hop 由用户**显式配置**时仍 hop 优先（C266 前的顺序，零变化）。
 *      实测依据（2026-12-12，同一上游）：直连建隧道 2.2–2.8s，经 hop 5.3–6.0s——
 *      每条浏览器连接都被默认 hop 多拖约 3s；而直连的 TCP 握手存在间歇性丢包
 *      （同一时刻经 hop 的握手稳定）⇒ 两条路径各有失效场景，必须互为回退。
 *   ③ 直连 TCP 连续 3 次连不上（握手包被丢/被拒）⇒ 本会话后续改为 hop 优先，
 *      避免每条连接都先白等一次直连超时。
 *   ④ 临时断开自动重试（C267）：这类代理不保证持续在线。两条路径都没建成时，在建隧道预算内
 *      自动重试；连续被拒达到上限时停止重试，直到下一次成功（不给代理商加压）。
 */

const net = require('net');
const { deriveCredentialExpiry, expiryState } = require('./proxyCredentialExpiry');
// C260：原 30000。实测隧道建立 4.5–7.3s（p50 4.6s），12s ≈ p95 的 1.7 倍，够宽容又不堆积。
const DEFAULT_HANDSHAKE_MS = 12 * 1000;

// C266：隐式 hop 下，先尝试的那一次直连只给这么长的 TCP 握手时间（实测直连握手 0.14–1.5s）。
const DIRECT_TCP_CONNECT_MS = 3 * 1000;
// C266：直连连续这么多次在 TCP 阶段失败，本会话后续改为 hop 优先。
const DIRECT_TCP_FAIL_STREAK_TO_HOP = 3;
// C267：临时断开的自动重试——最多再来这么多轮；只在建隧道预算的前一部分时间内发起，
//   保证重试本身还在 12s 的握手计时之内（超时后不再为这条连接新建上游连接）。
const TRANSIENT_RETRY_ROUNDS = 2;
const TRANSIENT_RETRY_TIME_FRACTION = 0.6;
const TRANSIENT_RETRY_BACKOFF_MS = [400, 900];
// C267：自上一次认证成功以来连续被拒这么多次，就停止自动重试，直到下一次成功
//   （等于单条连接的认证次数上限 1 + 2 轮重试：凭据失效时只多花第 1 条连接的时间）。
const AUTH_REJECT_FAST_FAIL_N = 3;

// 在已有 socket 上完成 SOCKS5 握手并 CONNECT 到 target（支持用户名密码认证）
// 返回 { socket, leftover }
// 注：本函数只用于**我们主动发起**的上游链路，自己逐条 write 请求，
// 不存在「greet 与 CONNECT 合并成一段」的外部输入问题，故保持原回调式实现（无堆积风险）。
function socksHandshake(socket, auth, targetHost, targetPort, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('SOCKS5 handshake timeout')); }, timeout);
    const hasAuth = auth && auth.username && auth.password;
    const methods = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    let state = 'greet';
    let pending = Buffer.alloc(0);

    function onError(err) { clearTimeout(timer); socket.destroy(); reject(err); }
    socket.once('error', onError);

    function sendConnect() {
      const host = Buffer.from(targetHost, 'utf8');
      const req = Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, host.length]),
        host,
        Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])
      ]);
      socket.write(req);
    }

    function consume(buf) {
      if (state === 'greet') {
        if (buf.length < 2) return buf;
        const method = buf[1];
        const rest = buf.slice(2);
        if (method === 0x00) {
          state = 'connect';
          sendConnect();
        } else if (method === 0x02 && hasAuth) {
          state = 'auth';
          const u = Buffer.from(auth.username, 'utf8');
          const p = Buffer.from(auth.password, 'utf8');
          const authReq = Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]);
          socket.write(authReq);
        } else {
          clearTimeout(timer); socket.destroy(); reject(new Error('SOCKS5 auth method not accepted: ' + method)); return rest;
        }
        return rest;
      }
      if (state === 'auth') {
        if (buf.length < 2) return buf;
        if (buf[0] !== 0x01 || buf[1] !== 0x00) {
          clearTimeout(timer); socket.destroy(); reject(new Error('SOCKS5 auth failed')); return buf.slice(2);
        }
        state = 'connect';
        sendConnect();
        return buf.slice(2);
      }
      if (state === 'connect') {
        if (buf.length < 10) return buf;
        const rep = buf[1];
        if (rep !== 0x00) {
          clearTimeout(timer); socket.destroy(); reject(new Error('SOCKS5 connect failed: ' + rep)); return buf;
        }
        const atyp = buf[3];
        let offset = 4;
        if (atyp === 0x01) offset += 6;
        else if (atyp === 0x03) offset += 1 + buf[4] + 2;
        else if (atyp === 0x04) offset += 18;
        clearTimeout(timer);
        socket.removeListener('error', onError);
        socket.removeListener('data', onData);
        const leftover = buf.slice(offset);
        // 把 connect reply 之后已经收到的数据（如 TLS Server Hello）重新注入 socket 流，
        // 避免 pipe 后续监听时丢失首段数据导致 TLS/应用层握手失败。
        if (leftover.length > 0) {
          setImmediate(() => { try { socket.emit('data', leftover); } catch (_) {} });
        }
        resolve(socket);
        return leftover;
      }
      return buf;
    }

    function onData(data) { pending = consume(Buffer.concat([pending, data])); }
    socket.on('data', onData);
    socket.write(methods);
  });
}

// 建立一条完整 SOCKS5 链路：本机 -> hopProxy?(无认证) -> upstream(认证) -> target
// C266：onSocket(socket) 在本机 socket 创建后**立刻**回调——调用方据此拿到握手中的 socket，
//   才能在浏览器提前断开时当场销毁它（此前要等 Promise 结束才拿得到，期间无法取消）。
// C266：connectMs 是「TCP 连到第一跳」这一段的超时；缺省沿用 timeout。
async function openSocks5Chain(target, upstream, hopProxy, timeout = DEFAULT_HANDSHAKE_MS, onSocket = null, connectMs = 0) {
  const first = hopProxy || upstream;
  const socket = new net.Socket();
  if (typeof onSocket === 'function') onSocket(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', () => { socket.setTimeout(0); resolve(); });
    socket.once('error', reject);
    socket.setTimeout(connectMs > 0 ? Math.min(connectMs, timeout) : timeout, () => { socket.destroy(); reject(new Error('SOCKS connect timeout')); });
    socket.connect(Number(first.port), first.host);
  });

  // 第一跳：到 hopProxy 或 upstream 的 gateway
  const firstAuth = hopProxy ? null : { username: upstream.username || '', password: upstream.password || '' };
  const firstTarget = hopProxy
    ? { host: upstream.host, port: Number(upstream.port) }
    : { host: target.host, port: Number(target.port) };
  await socksHandshake(socket, firstAuth, firstTarget.host, firstTarget.port, timeout);

  // 第二跳（若存在 hopProxy）：在 hopProxy 隧道内再做 upstream 的认证到最终 target
  if (hopProxy) {
    await socksHandshake(socket, { username: upstream.username, password: upstream.password }, target.host, target.port, timeout);
  }

  return socket;
}

// ── 客户端请求解析（C260）──────────────────────────────────────────────────
// 输入为「从 VER 开始」的累积缓冲。返回：
//   { state: 'need' }                          字节不够，继续等
//   { state: 'ok', host, port, consumed }      解析成功，consumed = 本请求占用字节数
//   { state: 'bad_version' | 'bad_atyp' | 'bad_cmd' }
function readSocks5Request(buf) {
  if (buf.length < 4) return { state: 'need' };
  if (buf[0] !== 0x05) return { state: 'bad_version' };
  const cmd = buf[1];
  const atyp = buf[3];
  let need;
  if (atyp === 0x01) need = 10;                       // VER CMD RSV ATYP + 4B IP + 2B PORT
  else if (atyp === 0x03) {
    if (buf.length < 5) return { state: 'need' };
    need = 5 + buf[4] + 2;                            // + 1B LEN + LEN + 2B PORT
  } else if (atyp === 0x04) need = 22;                // + 16B IPv6 + 2B PORT
  else return { state: 'bad_atyp' };
  if (buf.length < need) return { state: 'need' };
  if (cmd !== 0x01) return { state: 'bad_cmd' };       // 只支持 CONNECT

  let host, offset;
  if (atyp === 0x01) {
    host = Array.from(buf.slice(4, 8)).join('.');
    offset = 8;
  } else if (atyp === 0x03) {
    const len = buf[4];
    host = buf.slice(5, 5 + len).toString('utf8');
    offset = 5 + len;
  } else {
    const parts = [];
    for (let i = 4; i < 20; i += 2) parts.push(buf.readUInt16BE(i).toString(16));
    host = parts.join(':');
    offset = 20;
  }
  return { state: 'ok', host, port: buf.readUInt16BE(offset), consumed: need };
}

function socks5Reply(rep) {
  return Buffer.from([0x05, rep, 0x00, 0x01, 0, 0, 0, 0, 0, 0]);
}

// 启动本地 SOCKS5 服务端（无认证），解析 Chromium 的请求后通过上游带认证 SOCKS5 转发
// options.hopProxy: 可选中间 SOCKS5 代理（如本机 v2ray），先经它再连 upstream
// options.handshakeTimeoutMs: 建链预算（默认 12s，可被 FPB_SHIM_HANDSHAKE_MS 覆盖）
function startShim(upstream, options = {}) {
  const handshakeMs = Number(
    options.handshakeTimeoutMs || process.env.FPB_SHIM_HANDSHAKE_MS || DEFAULT_HANDSHAKE_MS
  );
  // C260：可观测计数。没有它就无法回答「浏览器到底同时开了多少条隧道」（C259 遗留的疑点）。
  // C266：补上游侧计数。active 只数浏览器一侧的连接，看不见「浏览器已断、上游还挂着」的隧道；
  //   upstreams = 当前真实存在的上游 socket 数（含握手中的），aborted = 握手中浏览器已断开的条数。
  const stats = {
    conns: 0, active: 0, peakActive: 0, ok: 0, failed: 0, timeouts: 0, failReasons: {},
    upstreams: 0, peakUpstreams: 0, aborted: 0,
  };
  // C266：本 shim 名下全部上游 socket（握手中的 + 已建立的）。
  const tunnels = new Set();
  // C266：路径顺序状态（见文件头 ②③）。preferHop=true 即 hop 优先再回退直连。
  const ctx = {
    preferHop: options.hopExplicit === true,
    directTcpFailStreak: 0,
    // C266：归因留痕。此前上游拒绝凭据时产品侧没有任何记录，事后无法区分
    //   「代理商拒绝了这条代理的账号密码」与「本机网络/浏览器出问题」。
    authRejects: 0,
    authEverOk: false,             // 本次会话是否至少认证成功过一次
    consecutiveAuthRejects: 0,     // 自上次认证成功以来连续被拒的次数
    credExpiresAt: (() => {       // C268：用户名自带的到期时刻（读不出为 null），只用于日志
      const e = deriveCredentialExpiry(upstream && upstream.username);
      return e ? e.expiresAt : null;
    })(),
    note(why) {
      if (!/auth failed/i.test(String(why || ''))) return;
      ctx.authRejects++;
      ctx.consecutiveAuthRejects++;
      if (ctx.consecutiveAuthRejects === AUTH_REJECT_FAST_FAIL_N) {
        // C268：凭据自带的到期时间已过 ⇒ 明说「重试无效、需重新生成」，不再让人以为稍等就会恢复。只影响这一行日志。
        const exp = expiryState(ctx.credExpiresAt);
        console.warn(`[shim] 上游连续拒绝认证 ${ctx.consecutiveAuthRejects} 次 —— 已停止自动重试；`
          + (exp && exp.expired
            ? `该凭据自带的到期时间 ${exp.clock} 已过，等待和重试都无效，需到代理商后台重新生成凭据（不需要换 IP）`
            : '这是代理商一侧中断了该代理，稍后重试或重新启动环境即可，不需要换 IP'));
      }
      if ([1, 3, 10, 50, 200].includes(ctx.authRejects)) {
        console.warn(`[shim] 上游拒绝认证（用户名或密码被拒）累计 ${ctx.authRejects} 次，同期建成 ${stats.ok} 条 —— `
          + '这是代理商一侧拒绝了该代理的凭据，不是本机网络问题，也不是浏览器把出口 IP「用坏」了');
      }
    },
  };
  stats.authRejects = 0;
  stats.retried = 0;    // C267：做过自动重试的连接数
  stats.recovered = 0;  // C267：重试后建成的连接数
  stats.order = ctx.preferHop ? 'hop-first' : 'direct-first';
  stats.flippedToHop = 0;
  function trackUpstream(sk) {
    tunnels.add(sk);
    stats.upstreams = tunnels.size;
    if (stats.upstreams > stats.peakUpstreams) stats.peakUpstreams = stats.upstreams;
    sk.once('close', () => { tunnels.delete(sk); stats.upstreams = tunnels.size; });
    return sk;
  }
  function destroyTunnels() {
    for (const sk of Array.from(tunnels)) { try { sk.destroy(); } catch (_) {} }
  }

  const server = net.createServer((client) => {
    stats.conns++;
    stats.active++;
    if (stats.active > stats.peakActive) stats.peakActive = stats.active;
    client.once('close', () => { stats.active--; });
    serveClient(client, upstream, options, handshakeMs, stats, trackUpstream, ctx);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      // C266：close() 只停止接受新连接，已建立/握手中的上游隧道原本无人回收（会一直挂到对端超时）。
      //   把「关闭 shim」定义为同时回收名下全部上游隧道——browserManager 既有调用点无需改动。
      const rawClose = server.close.bind(server);
      server.close = function closeShimAndTunnels(...args) {
        destroyTunnels();
        return rawClose(...args);
      };
      resolve({ server, port, endpoint: `127.0.0.1:${port}`, stats });
    });
  });
}

// 单个 Chromium 连接的握手状态机（累积缓冲，能处理合并/分片/粘连）
function serveClient(client, upstream, options, handshakeMs, stats, trackUpstream, ctx) {
  let buf = Buffer.alloc(0);
  let stage = 'greet';
  let settled = false;
  // C266：握手期间浏览器先断开的处理。实测复现（2026-12-12）：浏览器发出 CONNECT 后立刻取消
  //   20 条连接，旧实现 20 条上游隧道全部泄漏——隧道建好后才去 pipe 一个已关闭的连接，
  //   而该连接的 close 事件早已发过，之后再没有人去销毁它。
  let clientGone = false;
  const pendingUpstreams = []; // 本连接握手中的上游 socket
  function onClientGone() {
    if (clientGone) return; // end 与 close 会先后各来一次，只按一条连接计
    clientGone = true;
    if (settled) return;
    stats.aborted++;
    for (const sk of pendingUpstreams.splice(0)) { try { sk.destroy(); } catch (_) {} }
  }
  client.on('close', onClientGone);
  client.on('end', onClientGone);

  const bump = (why) => { stats.failReasons[why] = (stats.failReasons[why] || 0) + 1; try { ctx.note(why); if (ctx.authRejects !== stats.authRejects) stats.authRejects = ctx.authRejects; } catch (_) {} };
  const timer = setTimeout(() => {
    stats.timeouts++;
    fail(0x01, 'handshake_timeout');
  }, handshakeMs);

  function fail(rep, why) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    stats.failed++;
    bump(why);
    try { client.write(socks5Reply(rep)); } catch (_) {}
    try { client.destroy(); } catch (_) {}
  }

  function onData(d) {
    buf = Buffer.concat([buf, d]);
    // 循环推进：一个 data 段里可能同时含 greet 与 request（C260 修复的核心场景）
    for (;;) {
      if (stage === 'greet') {
        // greeting 是 VER NMETHODS [METHODS...] —— 必须按 NMETHODS 消费，
        // 否则 Chromium 的 `05 01 00` 会剩下一个 0x00 被误当成 CONNECT 请求首字节。
        if (buf.length < 2) return;
        if (buf[0] !== 0x05) { try { client.destroy(); } catch (_) {} return; }
        const nmethods = buf[1];
        if (buf.length < 2 + nmethods) return;
        const methods = buf.slice(2, 2 + nmethods);
        // 我们只支持「无认证」(0x00)；客户端若只提供带认证方法，按 RFC 回 0xFF 并断开。
        if (!methods.includes(0x00)) {
          try { client.write(Buffer.from([0x05, 0xff])); } catch (_) {}
          try { client.destroy(); } catch (_) {}
          return;
        }
        try { client.write(Buffer.from([0x05, 0x00])); } catch (_) { return; }
        buf = buf.slice(2 + nmethods);
        stage = 'request';
        continue;
      }
      if (stage === 'request') {
        const r = readSocks5Request(buf);
        if (r.state === 'need') return;
        if (r.state === 'bad_version') { fail(0x07, 'bad_version'); return; }
        if (r.state === 'bad_atyp') { fail(0x08, 'bad_atyp'); return; }
        if (r.state === 'bad_cmd') { fail(0x07, 'unsupported_cmd'); return; }

        // 请求之后可能粘连了一小段客户端首包（SOCKS5 上不应出现，但别丢）
        const leftover = buf.slice(r.consumed);
        stage = 'connecting';
        client.removeListener('data', onData);
        // removeListener 后若仍有数据会暂存于流缓冲，pipe 时自动恢复；显式 pause 更稳。
        try { client.pause(); } catch (_) {}
        startConnect(r.host, r.port, leftover);
        return;
      }
      return;
    }
  }

  const upstreamProxy = {
    host: upstream.host,
    port: Number(upstream.port),
    username: upstream.username || '',
    password: upstream.password || '',
  };
  const hopProxy = options.hopProxy && options.hopProxy.host ? options.hopProxy : null;

  function tryConnect(hop, host, port, onSocket) {
    // C266：隐式 hop 下「先直连」的那一次，TCP 握手只给 DIRECT_TCP_CONNECT_MS
    //   （实测直连握手 0.14–1.5s）；丢握手包时不必干等整个建隧道预算才回退 hop。
    const connectMs = hop === null && hopProxy && !ctx.preferHop ? DIRECT_TCP_CONNECT_MS : 0;
    return openSocks5Chain({ host, port }, upstreamProxy, hop, handshakeMs, onSocket, connectMs);
  }

  // C266：直连在 TCP 阶段就连不上（握手包被丢 / 被拒 / 路由不可达）。
  function isDirectTcpFailure(e) {
    if (!e) return false;
    if (/^(ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL)$/.test(String(e.code || ''))) return true;
    return /connect timeout/i.test(String(e.message || e));
  }

  function setupPipe(remote, leftover) {
    // C266：握手期间浏览器已断开 ⇒ 这条隧道没有任何接收方，立即销毁（旧实现在此把它泄漏掉）。
    if (settled || clientGone) { try { remote.destroy(); } catch (_) {} return; }
    settled = true;
    clearTimeout(timer);
    stats.ok++;
    try { client.write(socks5Reply(0x00)); } catch (_) {}
    if (leftover && leftover.length) { try { remote.write(leftover); } catch (_) {} }
    client.pipe(remote);
    remote.pipe(client);
    client.on('error', () => {});
    remote.on('error', () => {});
    client.on('close', () => remote.destroy());
    remote.on('close', () => client.destroy());
  }

  function startConnect(host, port, leftover) {
    // C266：握手中的上游 socket 立刻登记；浏览器已断开则当场销毁，不再白建一条无人认领的隧道。
    const onSocket = (sk) => {
      if (clientGone) { try { sk.destroy(); } catch (_) {} return; }
      trackUpstream(sk);
      pendingUpstreams.push(sk);
      sk.once('close', () => {
        const i = pendingUpstreams.indexOf(sk);
        if (i >= 0) pendingUpstreams.splice(i, 1);
      });
    };
    const abortedNow = () => {
      if (clientGone && !settled) { settled = true; clearTimeout(timer); return true; }
      return false;
    };
    // C266：先走首选路径，失败再走另一条（只有一条时失败即失败）。
    //   隐式 hop：直连 → hop；显式 hop 或直连连续连不上：hop → 直连。
    // 每一轮按当时的偏好取一次顺序；本轮内各级沿用同一个数组（顺序在途中可能被翻转，
    // 若每级重新取，翻转后的数组会让同一轮重复去撞同一条路径）。
    const currentOrder = () => (hopProxy ? (ctx.preferHop ? [hopProxy, null] : [null, hopProxy]) : [null]);
    // C267：两条路径都没建成时的「临时断开」重试。
    //   用户说明（2026-12-12）：这类代理不保证持续在线，会临时断开。实测同一凭据在空闲状态下
    //   20 次连接有 4 次被拒、其余正常 —— 如果把每一次失败都直接交给网页，表现就是页面时好时坏。
    //   判据（避免对确实失效的凭据反复重试、加重代理商侧的拒绝）：
    //     · 自上一次认证成功以来连续被拒达到上限 ⇒ 停止重试，直到下一次成功
    //       （凭据确实失效时：第 1 条连接用满重试额度，之后每条只认证 1 次，不给代理商加压）；
    //     · 其余失败（握手包被丢、连接被拒、连接被重置、偶发认证被拒）⇒ 在建隧道预算内重试。
    const startedAt = Date.now();
    let round = 0;
    const run = (i, lastWhy, roundOrder) => {
      if (settled || clientGone) return;
      const order = roundOrder || currentOrder();
      if (i >= order.length) {
        const authFail = /auth failed/i.test(String(lastWhy || ''));
        const hardAuthFail = authFail && ctx.consecutiveAuthRejects >= AUTH_REJECT_FAST_FAIL_N;
        const elapsed = Date.now() - startedAt;
        if (!hardAuthFail && round < TRANSIENT_RETRY_ROUNDS && elapsed < handshakeMs * TRANSIENT_RETRY_TIME_FRACTION) {
          round++;
          if (round === 1) stats.retried++;
          setTimeout(() => { if (!abortedNow()) run(0, ''); }, TRANSIENT_RETRY_BACKOFF_MS[Math.min(round, TRANSIENT_RETRY_BACKOFF_MS.length) - 1]);
          return;
        }
        if (!abortedNow()) fail(0x01, 'upstream_failed');
        return;
      }
      const hop = order[i];
      tryConnect(hop, host, port, onSocket)
        .then((remote) => {
          ctx.authEverOk = true;
          ctx.consecutiveAuthRejects = 0;
          if (round > 0) stats.recovered++;
          if (hop === null) ctx.directTcpFailStreak = 0;
          return setupPipe(remote, leftover);
        })
        .catch((e) => {
          if (abortedNow()) return;
          const why = String((e && e.message) || e);
          bump(why.slice(0, 60));
          if (hop === null && hopProxy && isDirectTcpFailure(e)) {
            ctx.directTcpFailStreak++;
            if (ctx.directTcpFailStreak >= DIRECT_TCP_FAIL_STREAK_TO_HOP && !ctx.preferHop) {
              ctx.preferHop = true;
              stats.flippedToHop++;
              stats.order = 'hop-first';
            }
          }
          run(i + 1, why, order);
        });
    };
    run(0, '');
  }

  client.on('data', onData);
  client.on('error', () => {});
}

module.exports = { startShim, openSocks5Chain, socksHandshake, readSocks5Request, DEFAULT_HANDSHAKE_MS };
