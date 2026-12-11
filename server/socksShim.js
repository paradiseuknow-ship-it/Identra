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
 *   可用 options.handshakeTimeoutMs 或环境变量 FPB_SHIM_HANDSHAKE_MS 覆盖。
 */

const net = require('net');

// C260：原 30000。实测隧道建立 4.5–7.3s（p50 4.6s），12s ≈ p95 的 1.7 倍，够宽容又不堆积。
const DEFAULT_HANDSHAKE_MS = 12 * 1000;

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
async function openSocks5Chain(target, upstream, hopProxy, timeout = DEFAULT_HANDSHAKE_MS) {
  const first = hopProxy || upstream;
  const socket = new net.Socket();
  await new Promise((resolve, reject) => {
    socket.once('connect', () => { socket.setTimeout(0); resolve(); });
    socket.once('error', reject);
    socket.setTimeout(timeout, () => { socket.destroy(); reject(new Error('SOCKS connect timeout')); });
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
  const stats = { conns: 0, active: 0, peakActive: 0, ok: 0, failed: 0, timeouts: 0, failReasons: {} };

  const server = net.createServer((client) => {
    stats.conns++;
    stats.active++;
    if (stats.active > stats.peakActive) stats.peakActive = stats.active;
    client.once('close', () => { stats.active--; });
    serveClient(client, upstream, options, handshakeMs, stats);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port, endpoint: `127.0.0.1:${port}`, stats });
    });
  });
}

// 单个 Chromium 连接的握手状态机（累积缓冲，能处理合并/分片/粘连）
function serveClient(client, upstream, options, handshakeMs, stats) {
  let buf = Buffer.alloc(0);
  let stage = 'greet';
  let settled = false;

  const bump = (why) => { stats.failReasons[why] = (stats.failReasons[why] || 0) + 1; };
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

  function tryConnect(hop, host, port) {
    return openSocks5Chain({ host, port }, upstreamProxy, hop, handshakeMs);
  }

  function setupPipe(remote, leftover) {
    if (settled) { try { remote.destroy(); } catch (_) {} return; }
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
    tryConnect(hopProxy, host, port)
      .then((remote) => setupPipe(remote, leftover))
      .catch((e) => {
        const why = String((e && e.message) || e);
        bump(why.slice(0, 60));
        if (hopProxy) {
          // hop 失败时回退直连 upstream（兼容未启动 v2ray 的场景）
          tryConnect(null, host, port)
            .then((remote) => setupPipe(remote, leftover))
            .catch(() => fail(0x01, 'upstream_failed'));
        } else {
          fail(0x01, 'upstream_failed');
        }
      });
  }

  client.on('data', onData);
  client.on('error', () => {});
}

module.exports = { startShim, openSocks5Chain, socksHandshake, readSocks5Request, DEFAULT_HANDSHAKE_MS };
