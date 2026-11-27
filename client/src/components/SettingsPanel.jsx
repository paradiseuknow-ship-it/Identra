import React, { useEffect, useState, useCallback } from 'react';
import api from '../api';
import ProxyPanel from './ProxyPanel';
import { t } from '../lib/i18n';

// C14: 系统设置中心。LLM 配置（key 打码 / 保存 / 清除 / 连通测试）+ env 对账表。
// apiKey 永不明文展示（服务端只回 last4 掩码）；保存后立即生效（无需重启）。
// C93：Proxy 退出一级导航后收敛至此 —— Network 小节内嵌 ProxyPanel（数据面/操作零改动）。

const inputCls = 'w-full bg-[#0F172A] border border-edge rounded px-3 py-2 text-sm text-slate-200 focus:outline-none focus:border-sky-500';

export default function SettingsPanel({ notify, requestConfirm, proxies = [], onReloadProxies }) {
  const [data, setData] = useState(null);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [provider, setProvider] = useState('');
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [pendingRestore, setPendingRestore] = useState(null); // C47：两步恢复确认
  // C223：自动养 Cookie 的全局开关（与 LLM 配置互不影响，读失败也不阻断本页其它区块）
  const [warmupAuto, setWarmupAuto] = useState(null);
  const [warmupSaving, setWarmupSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = await api.getSettings();
      setData(s);
      const l = s.llm || {};
      setModel((l.model && l.model.set && l.model.masked) || '');
      setBaseUrl((l.baseUrl && l.baseUrl.set && l.baseUrl.masked) || '');
      setProvider((l.provider && l.provider.set && l.provider.masked) || '');
    } catch (e) { notify('加载设置失败: ' + e.message, false); }
    try {
      const w = await api.getWarmupSettings();
      setWarmupAuto(w.settings || null);
    } catch (e) { /* 开关读不到只影响这一块，绝不阻断 LLM 配置的展示 */ }
  }, [notify]);

  useEffect(() => { load(); }, [load]);

  async function save(patch, okMsg) {
    setSaving(true);
    try {
      await api.updateSettings(patch);
      setApiKeyInput('');
      notify(okMsg || '已保存并即时生效');
      await load();
    } catch (e) { notify('保存失败: ' + e.message, false); }
    finally { setSaving(false); }
  }

  // C223：切换「启动后自动养 Cookie」。环境变量强制关闭时不做无效尝试（后端也会拒绝被覆盖）。
  async function toggleWarmupAuto() {
    if (!warmupAuto || warmupSaving) return;
    if (warmupAuto.envOverride) {
      notify('已被环境变量 FPB_WARMUP_AUTO=0 强制关闭，界面无法覆盖', false);
      return;
    }
    const next = !warmupAuto.auto;
    setWarmupSaving(true);
    try {
      const r = await api.updateWarmupSettings(next);
      setWarmupAuto(r.settings || null);
      notify(next
        ? '已开启 Cookie 养成：以后每次启动环境都会自动执行'
        : '已关闭 Cookie 养成：启动环境不再自动执行（手动「养 Cookie」仍可用）');
    } catch (e) { notify('保存失败: ' + e.message, false); }
    finally { setWarmupSaving(false); }
  }

  async function runTest() {
    setTesting(true);
    setTestResult(null);
    try {
      const patch = {};
      if (model.trim()) patch.model = model.trim();
      if (baseUrl.trim()) patch.baseUrl = baseUrl.trim();
      if (Object.keys(patch).length) await api.updateSettings(patch); // 测试前先落盘非密字段
      const r = await api.testLlm({});
      setTestResult(r);
      notify(r.ok ? `连通正常 (${r.latencyMs}ms, ${r.model})` : `连通失败: ${r.error}`, r.ok);
    } catch (e) { notify('测试失败: ' + e.message, false); }
    finally { setTesting(false); }
  }

  async function exportBackup() {
    try {
      const snap = await api.exportBackup();
      const blob = new Blob([JSON.stringify(snap, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'identra-backup-' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.json';
      a.click();
      URL.revokeObjectURL(a.href);
      notify('备份已导出（' + Object.keys(snap.files || {}).length + ' 个文件）');
    } catch (e) { notify('备份导出失败: ' + e.message, false); }
  }

  // C66：恢复流程两步确认接线（C47 半成品收尾）。旧实现原生 window.confirm 在
  // 自动化浏览器/部分 WebView 中被静默拦截（恒 false）→ 恢复按钮是死的；且
  // pendingRestore 状态与确认 UI 块从未被赋值/实现（confirmRestore 不存在，纯死代码）。
  // 现流程：选文件 → 本地解析+校验 JSON → 挂起待确认（不触网不发请求）→
  // 显式「确认恢复」按钮才真正调用 restore API；取消/重选即丢弃。
  async function restoreBackup(ev) {
    const file = ev.target.files && ev.target.files[0];
    ev.target.value = ''; // 允许重复选择同一文件
    if (!file) return;
    try {
      const snapshot = JSON.parse(await file.text());
      if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
        notify('备份文件格式无效（需要一个 JSON 对象快照）', false);
        return;
      }
      setPendingRestore({ name: file.name, snapshot });
    } catch (e) {
      notify('备份文件解析失败: ' + e.message, false);
    }
  }

  async function confirmRestore() {
    if (!pendingRestore) return;
    const snapshot = pendingRestore.snapshot;
    setPendingRestore(null);
    try {
      const r = await api.restoreBackup(snapshot);
      notify('恢复完成（' + r.restored.length + ' 个文件）。建议重启服务确保全部模块重新读盘。');
    } catch (e) { notify('恢复失败: ' + e.message, false); }
  }

  if (!data) return <div className="text-slate-400 text-sm p-6">加载中…</div>;

  const llm = data.llm || {};
  const keyInfo = llm.apiKey || { set: false, masked: null };
  const envRows = (data.env || []).filter((r) => r.writable);
  const roRows = (data.env || []).filter((r) => !r.writable);

  return (
    <div className="max-w-4xl mx-auto space-y-4 p-4">
      <EngineView notify={notify} />
      <StorageView notify={notify} />
      <div>
        <h2 className="text-lg font-semibold text-slate-100">系统设置</h2>
        <p className="text-xs text-slate-500 mt-1">保存后立即生效（无需重启）。API key 仅以密文落盘，界面只显示掩码。</p>
      </div>

      {/* LLM 配置 */}
      <div className="bg-panel/60 border border-edge rounded-lg p-4 space-y-3">
        <div className="text-sm font-medium text-slate-200">AI 模型 (DeepSeek)</div>

        <div>
          <label className="text-xs text-slate-400 block mb-1">API Key {keyInfo.set ? <span className="text-emerald-400 ml-2">已配置 · {keyInfo.masked}</span> : <span className="text-amber-400 ml-2">未配置（AI 功能将回退 mock）</span>}</label>
          <div className="flex gap-2">
            <input className={inputCls} type="password" placeholder={keyInfo.set ? '输入新 key 以更换' : 'sk-...'} value={apiKeyInput} onChange={(e) => setApiKeyInput(e.target.value)} />
            <button
              disabled={saving || !apiKeyInput.trim()}
              onClick={() => save({ apiKey: apiKeyInput.trim() }, 'API Key 已保存并生效')}
              className="px-4 py-2 rounded bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-white text-sm whitespace-nowrap">保存</button>
            {keyInfo.set && (
              <button
                disabled={saving}
                onClick={() => save({ apiKey: null }, 'API Key 已清除（让位给 .env / 环境变量）')}
                className="px-4 py-2 rounded border border-edge hover:bg-edge text-slate-300 text-sm whitespace-nowrap">清除</button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs text-slate-400 block mb-1">Model</label>
            <input className={inputCls} placeholder="deepseek-chat" value={model} onChange={(e) => setModel(e.target.value)} />
          </div>
          <div>
            <label className="text-xs text-slate-400 block mb-1">Base URL</label>
            <input className={inputCls} placeholder="https://api.deepseek.com" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
          </div>
        </div>

        <div className="flex items-center gap-3 pt-1">
          <button
            disabled={testing || saving}
            onClick={runTest}
            className="px-4 py-2 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-sm">测试连通</button>
          <button
            disabled={saving || (!model.trim() && !baseUrl.trim())}
            onClick={() => save({ model: model.trim() || null, baseUrl: baseUrl.trim() || null }, '模型配置已保存')}
            className="px-4 py-2 rounded border border-edge hover:bg-edge text-slate-300 text-sm">保存模型配置</button>
          {testResult && (
            <span className={`text-xs ${testResult.ok ? 'text-emerald-400' : 'text-red-400'}`}>
              {testResult.ok ? `✅ ${testResult.model} · ${testResult.latencyMs}ms` : `❌ ${testResult.error}${testResult.message ? ' · ' + testResult.message : ''}`}
            </span>
          )}
        </div>
      </div>

      {/* C223：Cookie 养成全局开关 —— 关掉后启动环境不再自动执行，也不会为其开 CDP 端口 */}
      <div className="bg-panel/60 border border-edge rounded-lg p-4 space-y-3">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-slate-200">Cookie 养成（启动环境后自动执行）</div>
            <div className="text-xs text-slate-500 mt-1 leading-relaxed">
              <span className="text-slate-400">默认关闭。</span>开启后每次启动环境都会接管该浏览器，拟人化浏览 3~4 个本土高权重站点，把真实 Cookie 沉淀进该环境的 profile；
              环境已成熟（Cookie ≥ 100 且域名 ≥ 30）时会自动跳过，不重复访问。
              关闭时点「启动」只启动浏览器，不养 Cookie，也不会为该环境开启 CDP 调试端口。
            </div>
            <div className="text-xs mt-1.5">
              {!warmupAuto
                ? <span className="text-slate-500">读取中…</span>
                : warmupAuto.envOverride
                  ? <span className="text-amber-400">当前：已被环境变量 FPB_WARMUP_AUTO 强制{ warmupAuto.auto ? '开启' : '关闭'}（界面不可覆盖）</span>
                  : (warmupAuto.auto
                      ? <span className="text-emerald-400">当前：开启{warmupAuto.source === 'default' ? '（默认）' : ''} · 启动环境后自动养</span>
                      : <span className="text-slate-400">当前：未开启{warmupAuto.source === 'default' ? '（默认）' : ''} · 启动环境不养 Cookie；需要时可在环境上手动点「养 Cookie」</span>)}
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={!!(warmupAuto && warmupAuto.auto)}
            aria-label="启动环境后自动养 Cookie"
            disabled={!warmupAuto || warmupSaving || !!(warmupAuto && warmupAuto.envOverride)}
            onClick={toggleWarmupAuto}
            className={
              'relative shrink-0 w-12 h-6 rounded-full transition-colors disabled:opacity-40 '
              + (warmupAuto && warmupAuto.auto ? 'bg-emerald-600' : 'bg-slate-600')
            }
          >
            <span
              className={
                'absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white transition-transform '
                + (warmupAuto && warmupAuto.auto ? 'translate-x-6' : 'translate-x-0')
              }
            />
          </button>
        </div>
      </div>

      {/* env 对账 */}
      <div className="bg-panel/60 border border-edge rounded-lg p-4">
        <div className="text-sm font-medium text-slate-200 mb-2">配置对账（设置覆盖 vs 环境变量）</div>
        <table className="w-full text-xs">
          <thead>
            <tr className="text-slate-500 text-left">
              <th className="py-1 pr-2">变量</th>
              <th className="py-1 pr-2">生效值</th>
              <th className="py-1">来源</th>
            </tr>
          </thead>
          <tbody>
            {envRows.map((r) => (
              <tr key={r.env} className="border-t border-edge/50">
                <td className="py-1.5 pr-2 font-mono text-slate-300">{r.env}</td>
                <td className="py-1.5 pr-2 font-mono text-slate-400">{r.effectiveMasked || <span className="text-slate-600">（空）</span>}</td>
                <td className="py-1.5">
                  {r.overriddenBySettings ? <span className="text-sky-400">设置覆盖</span>
                    : r.fromSettings ? <span className="text-slate-500">设置（待生效）</span>
                    : r.fromEnv ? <span className="text-slate-500">环境变量</span>
                    : <span className="text-slate-600">默认值</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* 只读运行参数 */}
      <div className="bg-panel/60 border border-edge rounded-lg p-4">
        <div className="text-sm font-medium text-slate-200 mb-2">运行参数（只读，需改 .env / 环境变量后重启）</div>
        <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs font-mono">
          {roRows.map((r) => (
            <div key={r.env} className="flex justify-between border-b border-edge/30 py-1">
              <span className="text-slate-400">{r.env}</span>
              <span className="text-slate-500">{r.effectiveMasked || '—'}</span>
            </div>
          ))}
        </div>
      </div>
      {/* 数据备份 / 恢复（C22） */}
      <div className="bg-panel/60 border border-edge rounded-lg p-4">
        <div className="text-sm font-medium text-slate-200 mb-1">数据备份 / 恢复</div>
        <div className="text-xs text-slate-500 mb-3">全量快照含 Profile、代理、加密凭据（密文）与 AI 记忆。备份文件请妥善保管——含加密凭据数据，丢失主密钥无法解密。</div>
        <div className="flex gap-2">
          <button onClick={exportBackup}
            className="px-3 py-1.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-xs">导出备份（下载 JSON）</button>
          <label className="px-3 py-1.5 rounded border border-rose-500/40 text-rose-400 hover:bg-rose-500/10 text-xs cursor-pointer">
            恢复备份（全量覆盖）
            <input type="file" accept=".json,application/json" className="hidden" onChange={restoreBackup} />
          </label>
        </div>
        {pendingRestore && (
          <div className="mt-2 flex items-center gap-2 text-xs bg-rose-500/10 border border-rose-500/40 rounded px-2 py-1.5">
            <span className="text-rose-300">待恢复：{pendingRestore.name}（全量覆盖当前数据，旧数据自动快照）</span>
            <button onClick={confirmRestore} className="px-2 py-0.5 rounded bg-rose-600 hover:bg-rose-500 text-white">确认恢复</button>
            <button onClick={() => setPendingRestore(null)} className="px-2 py-0.5 rounded border border-edge text-slate-400">取消</button>
          </div>
        )}
        <div className="text-xs text-slate-600 mt-2">恢复前旧数据自动快照到 data/backups/pre-restore-*；恢复后建议重启服务。</div>
      </div>

      {/* C93 IA：Network 小节 —— Proxy 的唯一一级入口（原侧栏 Proxies 项收敛至此） */}
      <div className="pt-4 border-t border-edge/60">
        <h3 className="text-sm font-medium text-slate-200 mb-3">{t('set.network')}</h3>
        <ProxyPanel
          proxies={proxies}
          onChange={onReloadProxies}
          notify={notify}
          requestConfirm={requestConfirm}
        />
      </div>
    </div>
  );
}


// C47：存储使用与清理（白名单 + dry-run 预览 + 显式确认才真正删除）
const fmtBytes = (n) => {
  if (n == null) return '-';
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
};
function EngineView({ notify }) {
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  // C225：更新失败的可操作说明（reason/hint/elevateCmd）。与 Toast 并存：
  // Toast 一闪而过，而「该怎么做」需要留在页面上让用户照着做。
  const [updateFail, setUpdateFail] = useState(null);
  const load = React.useCallback(async (force) => {
    try { setSt(await api.getEngineStatus(!!force)); }
    catch (e) { notify('内核版本查询失败: ' + e.message, false); }
  }, [notify]);
  React.useEffect(() => { load(false); }, [load]);

  const recheck = async () => {
    setBusy(true);
    try { setSt(await api.checkEngine()); notify('已检查官方最新稳定版'); }
    catch (e) { notify('检查失败: ' + e.message, false); }
    finally { setBusy(false); }
  };
  const doUpdate = async (opts) => {
    const viaTask = !!(opts && opts.viaTask);
    setBusy(true);
    setUpdateFail(null);
    try {
      const r = await api.updateEngine({ viaTask });
      if (r.ok) {
        notify(r.pending
          ? '已交给系统更新任务在后台执行，几分钟后点「检查更新」看结果'
          : '已触发系统 Google 更新器：更新完成后需重启服务与新开环境才生效');
        await load(false);
      } else {
        // 兼容「200 + ok:false」形态（服务端目前用 400，见下面 catch）
        setUpdateFail(r);
        notify('无法自动更新：' + (r.hint || r.error || '未知原因'), false);
        await load(false);
      }
    } catch (e) {
      // C225：服务端 400 携带结构化归因（hint / elevateCmd / reason），
      // 只展示 e.message 会把「该怎么做」丢掉，用户只能看到一行技术摘要。
      const b = (e && e.body) || null;
      setUpdateFail(b && (b.hint || b.error) ? b : { hint: e.message, error: null, reason: null, elevateCmd: null });
      notify('无法自动更新：' + ((b && b.hint) || e.message), false);
      await load(false);
    } finally {
      setBusy(false);
    }
  };

  const badge = (() => {
    if (!st) return null;
    if (st.level === 'up-to-date') return <span className="text-[11px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 ml-2">已是最新</span>;
    if (st.level === 'patch') return <span className="text-[11px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 ml-2">有补丁更新（差 {st.behind && st.behind.patch} 个修订）</span>;
    if (st.level === 'build') return <span className="text-[11px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 ml-2">有构建更新（建议更新）</span>;
    if (st.level === 'major') return <span className="text-[11px] px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-300 ml-2">大版本落后 {st.behind && st.behind.major} 版（必须更新）</span>;
    return <span className="text-[11px] px-1.5 py-0.5 rounded bg-white/[0.06] text-slate-400 ml-2">无法判定（版本读取失败）</span>;
  })();

  return (
    <div className="card p-4">
      <div className="font-medium mb-2 flex justify-between items-center">
        <span>浏览器内核</span>
        <span>
          <button disabled={busy} onClick={recheck} className="text-xs px-2 py-1 bg-white/[0.06] hover:bg-white/[0.1] rounded mr-2 text-slate-300 border border-edge/60 disabled:opacity-50">检查更新</button>
          <button disabled={busy || !st || st.level === 'up-to-date'} onClick={() => doUpdate()} className="text-xs px-2 py-1 bg-sky-600 hover:bg-sky-500 text-white rounded disabled:opacity-40">触发更新</button>
        </span>
      </div>
      {!st && <div className="text-gray-400 text-sm">检测中…</div>}
      {st && (
        <div className="text-sm space-y-1.5">
          <div className="flex flex-wrap items-center">
            <span className="text-slate-400 w-28 shrink-0">当前内核</span>
            <span className="font-mono text-slate-200">{st.current || '未读取到'}</span>
            {badge}
          </div>
          <div className="flex flex-wrap items-center">
            <span className="text-slate-400 w-28 shrink-0">官方稳定版</span>
            <span className="font-mono text-slate-200">{st.latest || '未获取'}</span>
            {st.source && <span className="text-[11px] text-slate-500 ml-2">来源 {st.source}</span>}
          </div>
          <div className="flex flex-wrap">
            <span className="text-slate-400 w-28 shrink-0">检测时间</span>
            <span className="text-xs text-slate-400">{st.checkedAt ? new Date(st.checkedAt).toLocaleString() : '尚未成功检测'}{st.checkIntervalMs ? ' · 每 ' + Math.round(st.checkIntervalMs / 3600000) + ' 小时自动检测' : ''}</span>
          </div>
          {st.error && <div className="text-xs text-amber-300 break-words">最近一次在线检测失败：{st.error}（当前显示的是上次成功结果，不代表已最新）</div>}
          {!st.chromeExists && <div className="text-xs text-rose-300">未找到内核可执行文件：{st.chromePath || '（路径未知）'}</div>}

          {/* C225：更新失败要给出「为什么 + 现在该做什么」，而不是一行被截断的更新器内部日志 */}
          {updateFail && (
            <div className="rounded border border-rose-500/30 bg-rose-500/[0.07] px-2.5 py-2">
              <div className="text-xs text-rose-300 font-medium">未能自动更新内核</div>
              <div className="text-xs text-slate-300 mt-1 leading-relaxed">{updateFail.hint || updateFail.error || '未知原因'}</div>
              {updateFail.elevateCmd && (
                <div className="mt-1.5">
                  <div className="text-[11px] text-slate-400">以管理员执行（复制到 PowerShell 运行，会弹 UAC 确认）：</div>
                  <code className="block text-[11px] font-mono text-slate-200 bg-black/40 rounded px-1.5 py-1 mt-0.5 break-all select-all">{updateFail.elevateCmd}</code>
                </div>
              )}
              {updateFail.error && updateFail.hint && (
                <div className="text-[11px] text-slate-500 mt-1 break-words">技术细节：{updateFail.error}</div>
              )}
              {/* C226：代劳通道改为显式第二步。C225 时它是自动执行的，而它启动的
                  schtasks 在受限环境里会被策略拦截并连带杀掉整个服务 —— 用户点一次
                  「触发更新」，后端直接消失。现在只有用户在这里再点一次才会执行。 */}
              {updateFail.canRetryViaTask && (
                <div className="mt-2 pt-2 border-t border-rose-500/20">
                  <div className="text-[11px] text-slate-400 leading-relaxed">
                    另一条路：让 Windows 自带的更新计划任务
                    <span className="font-mono text-slate-300"> GoogleUpdateTaskMachineUA </span>
                    代劳（以 SYSTEM 身份跑，不需要 UAC）。点下面按钮才会执行。
                  </div>
                  <button
                    disabled={busy}
                    onClick={() => doUpdate({ viaTask: true })}
                    className="mt-1.5 text-[11px] px-2 py-1 rounded bg-white/[0.06] hover:bg-white/[0.12] text-slate-200 border border-edge/60 disabled:opacity-40"
                  >改用系统更新任务重试</button>
                </div>
              )}
              {Array.isArray(updateFail.fallback) && updateFail.fallback.length > 0 && (
                <div className="text-[11px] text-amber-300/80 mt-1 break-words">
                  系统更新任务也未能启动：{updateFail.fallback.map((x) => (x.task || '任务') + (x.detail ? '（' + x.detail + '）' : x.code ? '（错误码 ' + x.code + '）' : '')).join('；')}
                </div>
              )}
              <button onClick={() => setUpdateFail(null)} className="text-[11px] text-slate-500 hover:text-slate-300 mt-1.5">知道了</button>
            </div>
          )}

          {st.update && st.update.lastAttemptAt && (
            <div className="text-xs text-slate-400">
              上次更新尝试：{new Date(st.update.lastAttemptAt).toLocaleString()} ·{' '}
              {st.update.ok
                ? (st.update.pending ? '已交给系统更新任务，后台执行中' : '已触发系统更新器')
                : ('失败（' + (st.update.reason === 'non_admin' ? '权限不足' : st.update.reason === 'locked' ? '更新器被占用' : '未归因') + '）')}
              {st.update.pending && <span className="text-slate-500"> · 完成后请点「检查更新」</span>}
              {!st.update.ok && st.update.canRetryViaTask && <span className="text-slate-500"> · 可改用系统更新任务重试</span>}
              {!st.update.ok && st.update.viaTask && <span className="text-slate-500"> · 系统更新任务也未能启动</span>}
            </div>
          )}

          <div className="text-[11px] text-gray-400 pt-1 border-t border-edge/60">
            内核版本必须与伪造的 UA / Client Hints 一致。
            {st.level === 'patch'
              ? <> 当前只差<b className="text-slate-300">补丁号</b>：UA 的版本号按 C198 冻结为 <span className="font-mono">X.0.0.0</span>，不含补丁号，所以对指纹特征几乎没有影响，主要意义是安全补丁 —— 方便时更新即可，不必焦急。</>
              : (st.level === 'build' || st.level === 'major')
                ? <> 当前落后已跨<b className="text-rose-300">构建号/大版本</b>：UA 主版本会与真实流量分布脱节（旧版本 Chrome 占比过低本身就是特征），属于必须处理的指纹风险。</>
                : <> 内核落后会让版本号成为可识别的特征，所以定期更新内核属于反检测基础维护。</>}
            {st.systemInstall && (
              <> 当前 Chrome 是装在 Program Files 的<b className="text-slate-300">全机安装版</b>，更新需要管理员权限 —— 普通权限点「触发更新」会被系统更新器直接拒绝（退出码 75009）。</>
            )}
            {' '}更新后需重启服务与新开环境才会使用新内核。
          </div>
        </div>
      )}
    </div>
  );
}

function StorageView({ notify }) {
  const [items, setItems] = useState(null);
  const [plan, setPlan] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = React.useCallback(async () => {
    try { setItems((await api.storageStats()).items); } catch (e) { notify('加载存储统计失败: ' + e.message, false); }
  }, [notify]);
  React.useEffect(() => { load(); }, [load]);
  const preview = async () => {
    setBusy(true);
    try {
      const r = await api.storageCleanup({ targets: ['benchmarkLogs', 'browserProfiles'], olderThanDays: 7, dryRun: true });
      setPlan(r);
      notify(r.count ? ('可清理 ' + r.count + ' 项，约 ' + fmtBytes(r.freed)) : '没有可清理项');
    } catch (e) { notify('清理预览失败: ' + e.message, false); }
    setBusy(false);
  };
  const execute = async () => {
    setBusy(true);
    try {
      const r = await api.storageCleanup({ targets: ['benchmarkLogs', 'browserProfiles'], olderThanDays: 7, dryRun: false });
      notify('已清理 ' + r.count + ' 项，释放约 ' + fmtBytes(r.freed));
      setPlan(null); load();
    } catch (e) { notify('清理失败: ' + e.message, false); }
    setBusy(false);
  };
  return (
    <div className="card p-4">
      <div className="font-medium mb-2 flex justify-between items-center">
        <span>存储使用</span>
        <span>
          <button disabled={busy} onClick={preview} className="text-xs px-2 py-1 bg-white/[0.06] hover:bg-white/[0.1] rounded mr-2 text-slate-300 border border-edge/60 disabled:opacity-50">清理预览</button>
          {plan && plan.count > 0 && (
            <button disabled={busy} onClick={execute} className="text-xs px-2 py-1 bg-rose-600 text-white rounded disabled:opacity-50">确认清理（{plan.count} 项 / {fmtBytes(plan.freed)}）</button>
          )}
        </span>
      </div>
      {!items && <div className="text-gray-400 text-sm">统计中…（大目录首次统计可能需要数十秒）</div>}
      {items && (
        <table className="w-full text-sm">
          <thead><tr className="text-left text-gray-500"><th className="py-1">目录</th><th>体积</th><th>文件数</th></tr></thead>
          <tbody>
            {items.map((it) => (
              <tr key={it.key} className="border-t">
                <td className="py-1.5">{it.label}</td>
                <td className="font-mono text-xs">{it.exists ? fmtBytes(it.bytes) : '不存在'}{it.truncated ? '（截断统计）' : ''}</td>
                <td className="text-xs text-gray-500">{it.files}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="text-[11px] text-gray-400 mt-2">清理范围白名单：回归日志（保留最近 3 个）与未运行 profile 的浏览器数据；业务数据集合不参与清理。预览（dry-run）不会删除任何文件。</div>
    </div>
  );
}