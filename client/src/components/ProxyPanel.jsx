import React, { useState, useEffect, useCallback } from 'react';
import api from '../api';

const HEALTH_STYLE = {
  healthy: 'bg-emerald-600/30 text-emerald-300',
  unchecked: 'bg-slate-700 text-slate-300',
  degraded: 'bg-amber-600/30 text-amber-300',
  dead: 'bg-rose-600/30 text-rose-300',
};
const HEALTH_LABEL = { healthy: '健康', unchecked: '未检', degraded: '降级', dead: '失效' };

// C238：把「哪天用过」变成人话（本地时区）。
function fmtWhen(ts) {
  if (!ts) return '时间未知';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// C238：把复用信息拼成一句人话。
function describeIpUsage(u) {
  if (!u || !u.reused) return '';
  const names = (u.usedBy || []).map((x) => x.profileName || x.profileId || '未知环境');
  const uniq = names.filter((v, i) => names.indexOf(v) === i);
  const who = uniq.slice(0, 3).join('、') + (uniq.length > 3 ? ` 等 ${uniq.length} 个环境` : '');
  return `该出口 IP 已被使用 ${u.totalUses} 次（${who}），最近一次 ${fmtWhen(u.lastUsedAt)}`;
}

export default function ProxyPanel({ proxies, onChange, notify, requestConfirm }) {
  const emptyForm = { name: '', type: 'socks5', server: '', username: '', password: '', refreshUrl: '', ipLookupChannel: 'ipify' };
  const [form, setForm] = useState(emptyForm);
  const [editing, setEditing] = useState(null); // C37: 正在编辑的代理 id（null = 新增模式）
  const [checking, setChecking] = useState(null);
  const [geoChecking, setGeoChecking] = useState(null);
  // C238：最近一次检测得到的出口 IP 复用信息（proxyId → ipUsage）。
  // 服务端只在「检测」时**查询**历史、不写入历史（观测 ≠ 使用）。
  const [ipUsageMap, setIpUsageMap] = useState({});
  const [health, setHealth] = useState(null);

  const loadHealth = useCallback(async () => {
    try { setHealth(await api.proxyHealth()); } catch { /* 健康度加载失败不阻塞主列表 */ }
  }, []);
  useEffect(() => { loadHealth(); }, [loadHealth]);

  const healthOf = (id) => health && health.items && health.items.find((x) => x.id === id);

  // C70：补 try/catch —— 原实现 createProxy 抛错即 unhandled rejection，用户零反馈且表单不明所以
  const add = async () => {
    if (!form.server) return notify('请填写 server', false);
    try {
      await api.createProxy(form);
      setForm(emptyForm);
      onChange(); notify('已添加代理');
    } catch (e) { notify('添加失败: ' + e.message, false); }
  };

  // C37: 编辑代理（PUT /proxies/:id；id/归属/健康字段由服务端剥离）。
  // C81：password 留空 = 保持不变（不提交该字段，服务端 undefined 语义=不动）。
  const saveEdit = async () => {
    if (!form.server) return notify('请填写 server', false);
    try {
      const payload = {
        name: form.name, type: form.type, server: form.server, username: form.username,
        refreshUrl: form.refreshUrl, ipLookupChannel: form.ipLookupChannel,
      };
      if (form.password) payload.password = form.password;
      await api.updateProxy(editing, payload);
      setEditing(null); setForm(emptyForm);
      onChange(); notify('代理已更新');
    } catch (e) { notify('更新失败: ' + e.message, false); }
  };

  const startEdit = (p) => {
    setEditing(p.id);
    setForm({
      name: p.name || '', type: p.type || 'socks5', server: p.server || '',
      username: p.username || '',
      // C81：列表返回的 password 是 '••••••'+尾2 掩码，回填后原样提交会把掩码串当真实
      // 密码落盘（服务端 C81 已有掩码拦截兜底，此处客户端侧不再回填，语义=留空保持不变）。
      password: '',
      refreshUrl: p.refreshUrl || '', ipLookupChannel: p.ipLookupChannel || 'ipify',
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const cancelEdit = () => { setEditing(null); setForm(emptyForm); };

  // C37: 代理出口地理位置检测（POST /proxies/:id/check-geo → {ok, ip, geo:{country,city,...}}）
  const checkGeo = async (id) => {
    setGeoChecking(id);
    try {
      const r = await api.checkProxyGeo(id);
      // C238：Geo 检测同样带出复用信息
      setIpUsageMap((m) => ({ ...m, [id]: r.ipUsage || null }));
      if (r.ok) {
        const g = r.geo || {};
        const geo = `出口 Geo: ${r.ip} · ${g.country || '?'}${g.city ? ' ' + g.city : ''}${r.detectedType ? ' (实际协议 ' + r.detectedType + ')' : ''} ${r.latencyMs}ms`;
        if (r.ipUsage && r.ipUsage.reused) {
          notify(`${geo} — ⚠ ${describeIpUsage(r.ipUsage)}`, false);
        } else {
          notify(geo);
        }
      } else {
        notify('Geo 检测失败: ' + (r.error || 'unknown'), false);
      }
    } catch (e) { notify(e.message, false); }
    finally { setGeoChecking(null); }
  };

  const check = async (id) => {
    setChecking(id);
    try {
      const r = await api.checkProxy(id);
      // C238：出口 IP 是否被其他环境用过（服务端只查不写）
      setIpUsageMap((m) => ({ ...m, [id]: r.ipUsage || null }));
      if (!r.ok) {
        notify('检测失败: ' + r.error);
      } else if (r.ipUsage && r.ipUsage.reused) {
        notify(`检测通过: ${r.ip} (${r.latencyMs}ms) — ⚠ ${describeIpUsage(r.ipUsage)}`, false);
      } else {
        notify(`检测通过: ${r.ip} (${r.latencyMs}ms) · 该出口 IP 未被其他环境使用过`);
      }
      onChange(); loadHealth();
    } catch (e) { notify(e.message, false); }
    finally { setChecking(null); }
  };

  // C70：删除回调同样补 try/catch（失败静默 + 列表不刷新）
  const remove = (id) => {
    requestConfirm('确认删除该代理？删除后无法恢复。', async () => {
      try { await api.deleteProxy(id); onChange(); notify('已删除'); }
      catch (e) { notify('删除失败: ' + e.message, false); }
    });
  };

  return (
    <div>
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold text-slate-100">代理接入（{proxies.length}）</h2>
        {health && (
          <div className="flex items-center gap-2 text-xs">
            <span className="text-slate-500">池健康度 ({health.total}):</span>
            {['healthy', 'unchecked', 'degraded', 'dead'].map((k) => (
              health.summary[k] > 0 && (
                <span key={k} className={`px-2 py-0.5 rounded ${HEALTH_STYLE[k]}`}>
                  {HEALTH_LABEL[k]} {health.summary[k]}
                </span>
              )
            ))}
          </div>
        )}
      </div>
      <div className="rounded-lg border border-edge bg-panel p-4 mb-4">
        <div className="text-sm font-medium text-slate-300 mb-2">{editing ? '编辑代理（保存后生效）' : '新增代理'}</div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
          <input className="inp" placeholder="名称" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <select className="inp" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
            <option value="socks5">Socks5</option>
            <option value="http">HTTP</option>
            <option value="https">HTTPS</option>
          </select>
          <select className="inp" value={form.ipLookupChannel} onChange={(e) => setForm({ ...form, ipLookupChannel: e.target.value })}>
            <option value="ipify">ipify</option>
            <option value="ip2location">IP2Location</option>
            <option value="custom">自定义</option>
          </select>
          <input className="inp" placeholder="刷新 URL (可选)" value={form.refreshUrl} onChange={(e) => setForm({ ...form, refreshUrl: e.target.value })} />
          <input className="inp" placeholder="server (host:port)" value={form.server} onChange={(e) => setForm({ ...form, server: e.target.value })} />
          <input className="inp" placeholder="用户名(可选)" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} />
          <input className="inp" type="password" placeholder={editing ? '留空保持原密码' : '密码(可选)'} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        </div>
        {editing ? (
          <div className="mt-3 flex gap-2">
            <button onClick={saveEdit} className="px-3 py-1.5 rounded bg-emerald-600 text-white text-sm hover:bg-emerald-500">保存修改</button>
            <button onClick={cancelEdit} className="px-3 py-1.5 rounded border border-edge text-slate-300 text-sm hover:bg-edge">取消</button>
          </div>
        ) : (
          <button onClick={add} className="mt-3 px-3 py-1.5 rounded bg-sky-600 text-white text-sm hover:bg-sky-500">添加</button>
        )}
      </div>

      <div className="space-y-2">
        {proxies.map((p) => (
          <div key={p.id} className="flex items-center justify-between rounded border border-edge bg-panel px-4 py-2 text-sm">
            <div>
              <span className="font-medium">{p.name}</span>
              <span className="text-slate-500 ml-2">{p.type} · {p.server}</span>
              {p.lastCheck && (
                <span className={`ml-2 ${p.lastCheck.ok ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {p.lastCheck.ok ? `✓ ${p.lastCheck.ip} ${p.lastCheck.latencyMs}ms` : `✗ ${p.lastCheck.error}`}
                </span>
              )}
              {healthOf(p.id) && (
                <span className={`ml-2 px-1.5 py-0.5 rounded text-xs ${HEALTH_STYLE[healthOf(p.id).status] || HEALTH_STYLE.unchecked}`}>
                  {HEALTH_LABEL[healthOf(p.id).status] || '未检'}
                  {healthOf(p.id).checked ? ` · ${healthOf(p.id).checked}次` : ''}
                </span>
              )}
              {/* C238：出口 IP 被别的环境用过的标记（检测后出现） */}
              {ipUsageMap[p.id] && ipUsageMap[p.id].reused && (
                <span
                  className="ml-2 px-1.5 py-0.5 rounded text-xs bg-amber-900/40 text-amber-300"
                  title={describeIpUsage(ipUsageMap[p.id])}
                >
                  ⚠ IP 复用 · {ipUsageMap[p.id].totalUses}次 · 最近 {fmtWhen(ipUsageMap[p.id].lastUsedAt)}
                </span>
              )}
            </div>
            <div className="flex gap-2">
              <button onClick={() => checkGeo(p.id)} disabled={geoChecking === p.id}
                className="px-2 py-1 rounded bg-edge hover:bg-slate-700 disabled:opacity-50" title="检测出口 IP 地理位置（IP/国家/城市）">
                {geoChecking === p.id ? 'Geo…' : 'Geo'}
              </button>
              <button onClick={() => check(p.id)} disabled={checking === p.id}
                className="px-2 py-1 rounded bg-edge hover:bg-slate-700 disabled:opacity-50">
                {checking === p.id ? '检测中…' : '检测'}
              </button>
              <button onClick={() => startEdit(p)} disabled={editing === p.id}
                className="px-2 py-1 rounded bg-edge hover:bg-slate-700 disabled:opacity-50" title="编辑该代理">编辑</button>
              <button onClick={() => remove(p.id)} className="px-2 py-1 rounded bg-edge hover:bg-rose-700 text-rose-300">删除</button>
            </div>
          </div>
        ))}
        {proxies.length === 0 && <div className="text-slate-500 text-sm">暂无代理</div>}
      </div>
    </div>
  );
}


