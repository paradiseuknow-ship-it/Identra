import React, { useEffect, useRef, useState } from 'react';
import api from '../api';
import { useEscapeClose } from '../lib/useEscapeClose.mjs';
import { fmtGeo } from '../ui/kit';

// C238：把「哪天用过」变成人话（本地时区）。
function fmtWhen(ts) {
  if (!ts) return '时间未知';
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// C238：把出口 IP 复用信息拼成一句人话。
function describeIpUsage(u) {
  if (!u || !u.reused) return '';
  const names = (u.usedBy || []).map((x) => x.profileName || x.profileId || '未知环境');
  const uniq = names.filter((v, i) => names.indexOf(v) === i);
  const who = uniq.slice(0, 3).join('、') + (uniq.length > 3 ? ` 等 ${uniq.length} 个环境` : '');
  return `该出口 IP 已被使用 ${u.totalUses} 次（${who}），最近一次 ${fmtWhen(u.lastUsedAt)}`;
}

const OS_OPTIONS = ['Windows', 'macOS', 'Linux', 'Android', 'iOS'];
const BROWSER_OPTIONS = ['Chrome', 'Edge', 'Safari'];
const WEBRTC_OPTIONS = [
  { value: 'proxy', label: '代理UDP（防泄漏）' },
  { value: 'forward', label: '转发' },
  { value: 'replace-udp', label: '替换' },
  { value: 'real', label: '真实' },
  { value: 'disable', label: '禁用' },
];
const TIMEZONE_OPTIONS = [
  { value: 'ip', label: '基于 IP' },
  { value: 'random', label: '随机' },
  { value: 'real', label: '真实' },
  { value: 'custom', label: '自定义' },
];
const GEO_OPTIONS = [
  { value: 'ip', label: '基于 IP' },
  { value: 'random', label: '随机' },
  { value: 'real', label: '真实' },
  { value: 'custom', label: '自定义' },
  { value: 'block', label: '禁止' },
];
const LANG_OPTIONS = [
  { value: 'ip', label: '基于 IP' },
  { value: 'random', label: '随机' },
  { value: 'real', label: '真实' },
  { value: 'custom', label: '自定义' },
];
const RESOLUTION_OPTIONS = [
  { value: 'random', label: '随机' },
  { value: 'predefined', label: '基于 User-Agent' },
  { value: 'custom', label: '自定义' },
];
const INTERFACE_LANG_OPTIONS = [
  { value: 'language', label: '基于语言' },
  { value: 'real', label: '真实' },
  { value: 'custom', label: '自定义' },
];
const WEBGPU_OPTIONS = [
  { value: 'webgl', label: '基于 WebGL' },
  { value: 'real', label: '真实' },
  { value: 'disable', label: '禁用' },
];

const TABS = [
  { key: 'basic', label: '基础设置' },
  { key: 'proxy', label: '代理信息' },
  { key: 'account', label: '账号平台' },
  { key: 'fingerprint', label: '指纹配置' },
  { key: 'advanced', label: '高级设置' },
];

// C70：notify 由 App 注入（应用内 toast）。原生 alert 在自动化/内嵌环境会被静默拦截 = 错误零反馈。
export default function ProfileEditor({ profile, proxies, onClose, onSaved, notify }) {
  useEscapeClose(true, onClose);
  const isNew = !profile?.id;
  const [activeTab, setActiveTab] = useState('basic');
  const [form, setForm] = useState(() => (profile ? normalizeProfile(profile) : emptyProfile()));
  const [fp, setFp] = useState(profile?.fingerprint || null);
  const [vault, setVault] = useState({ email: '', password: '', card: { number: '', expMonth: '', expYear: '', cvv: '', name: '', zip: '' } });
  const [vaultSummary, setVaultSummary] = useState(null); // C98：已保存凭据掩码摘要（明文永不回传，空字段 ≠ 未保存）
  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState(''); // C98：保存失败内联持久化（toast 闪逝 → 用户以为保存成功却数据消失）
  const [regenerating, setRegenerating] = useState(false);
  const [fpError, setFpError] = useState(null);
  const [templates, setTemplates] = useState([]); // C13：新建时的可选模板基线
  const [linkGroups, setLinkGroups] = useState([]); // C271：任务链接池的活跃分组（自动浏览设置用）

  useEffect(() => {
    if (isNew) api.listTemplates().then(setTemplates).catch(() => {});
    else api.getVault(profile.id).then(setVaultSummary).catch(() => {}); // C98：掩码摘要回显
  }, [isNew]);

  // C271：读取链接池活跃分组，供「自动浏览设置」的多选框使用（默认全选）
  useEffect(() => {
    api.listAutoBrowseGroups().then((d) => setLinkGroups(Array.isArray(d.groups) ? d.groups : [])).catch(() => {});
  }, []);

  const sectionRefs = {
    basic: useRef(null),
    proxy: useRef(null),
    account: useRef(null),
    fingerprint: useRef(null),
    advanced: useRef(null),
  };
  const mainRef = useRef(null);

  // C197：预览必须与保存同一代理口径 —— 旧实现只传 proxyId，「直接填写代理」（inline）模式
  // 下 proxyInline 从未进预览请求 ⇒ 后端 resolveProxy 取到 null ⇒ 「基于 IP」按**本机直连**出口
  // 解析（国内直连=Asia/Shanghai/zh-CN），预览与真实运行态（走代理出口）不一致 —— 正是
  // 「生成新指纹却显示 shanghai」的根因。与 buildPayload 的 inline 组装条件严格同口径。
  const inlineProxyForPreview = () => {
    const pi = form.proxyInline;
    if (form.proxyMode !== 'inline' || !pi?.host || !pi?.port) return null;
    return {
      type: pi.type || 'socks5',
      server: `${pi.host}:${pi.port}`,
      username: pi.username || '',
      password: pi.password || '',
    };
  };

  const refreshPreview = async (payload) => {
    // C70：seed 支持显式覆盖 —— 新建态「生成新指纹」先 setField('seed') 再调本函数时，
    // 闭包里的 form.seed 还是旧值（setState 未生效），旧实现会用旧种子生成预览 = 看似无效。
    const seed = payload?.seed || form.seed || (profile?.id || 'preview');
    try {
      const data = await api.previewFp({
        seed,
        proxyId: form.proxyId,
        proxyInline: inlineProxyForPreview(), // C197：inline 断点修复（口径同 buildPayload）
        fingerprintOverride: payload?.fingerprintOverride ?? form.fingerprintOverride,
      });
      setFp(data);
      setFpError(null);
    } catch (e) {
      setFpError(e.message || '预览生成失败');
    }
  };

  useEffect(() => { refreshPreview(); }, []);
  useEffect(() => { refreshPreview(); }, [form.proxyId]);
  // C197：inline 代理字段变化也要重取预览（旧实现只监听 proxyId —— 用户填完新 IP
  // 右侧概要纹丝不动，仍显示直连出口的旧解析）。防抖 300ms：逐键输入 host/port
  // 不该每次都打一次出口解析。
  useEffect(() => {
    const t = setTimeout(() => { refreshPreview(); }, 300);
    return () => clearTimeout(t);
  }, [form.proxyInline]);

  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (visible) setActiveTab(visible.target.dataset.tab);
      },
      { root: main, threshold: [0.25, 0.5, 0.75] }
    );
    Object.values(sectionRefs).forEach((ref) => {
      if (ref.current) observer.observe(ref.current);
    });
    return () => observer.disconnect();
  }, []);

  const setField = (k, v) => setForm((f) => ({ ...f, [k]: v }));
  const setOv = (k, v) => setForm((f) => ({ ...f, fingerprintOverride: { ...f.fingerprintOverride, [k]: v } }));
  const setNested = (prefix, k, v) => setForm((f) => ({ ...f, [prefix]: { ...f[prefix], [k]: v } }));
  const setBehavior = (k, v) => setForm((f) => ({ ...f, launchBehavior: { ...(f.launchBehavior || {}), [k]: v } }));
  const setAutoBrowse = (k, v) => setForm((f) => ({ ...f, autoBrowse: { ...(f.autoBrowse || {}), [k]: v } })); // C271

  const scrollTo = (key) => {
    setActiveTab(key);
    sectionRefs[key].current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // C197b：代理热切换收口 —— 保存后若实例仍在跑且代理已变，自动调一次 launch 完成
  // 重建（后端 launch 对 running 实例按 proxySourceSig 走 relaunch，无需先手动停止）。
  // 旧实现只弹提示让用户去点启动，但列表上运行中的环境**没有启动按钮**（只有
  // 实时画面/停止/Cookie）⇒ 用户被迫手动停止→启动，体验上等于"改了不生效"。
  const applyProxyHotswap = async (saved) => {
    if (!saved || !saved.restartRequired) return;
    try {
      const r = await api.launch(saved.id);
      notify?.(r && r.proxySwitched ? '代理已更新：浏览器已自动重启并应用新代理，无需手动关闭' : '代理已更新，已确认运行状态');
    } catch (e) {
      notify?.('代理已更新，但自动重启失败：' + (e.message || e) + ' —— 请手动「停止」后重新「启动」', false);
    }
  };

  const regenerateFingerprint = async () => {
    setRegenerating(true);
    try {
      if (isNew) {
        const newSeed = 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
        setField('seed', newSeed);
        // C70：显式传新种子 —— 闭包 form.seed 陈旧，refreshPreview 原样读会拿旧值
        await refreshPreview({ seed: newSeed });
      } else {
        // C197a：生成新指纹 = 以**当前表单**（尤其刚改的代理/IP）为基准换 seed 重解析。
        // 旧实现只发 { regenerateSeed: true } ⇒ 服务端用**库内旧代理**（可能是刚过期
        // 的死 IP）解析 ⇒ unresolved 时静默保留旧指纹，用户"换了 IP 点生成"却纹丝不动。
        const updated = await api.updateProfile(profile.id, { ...buildPayload(form), regenerateSeed: true });
        setForm((f) => ({ ...f, seed: updated.seed }));
        setFp(updated.fingerprint);
        await applyProxyHotswap(updated);
      }
    } catch (e) { notify?.('生成失败: ' + e.message, false); } finally {
      setRegenerating(false);
    }
  };

  const save = async () => {
    setBusy(true);
    setSaveError('');
    try {
      // C271：自动浏览参数即时校验（后端同口径，非法会 400）
      const abCfg = form.autoBrowse;
      if (abCfg && (Number(abCfg.minSeconds) < 1 || Number(abCfg.maxSeconds) < 1)) {
        setSaveError('自动浏览：单页停留时间必须 ≥ 1 秒');
        setBusy(false);
        return;
      }
      if (abCfg && Number(abCfg.maxSeconds) < Number(abCfg.minSeconds)) {
        setSaveError('自动浏览：单页停留时间上限不能小于下限');
        setBusy(false);
        return;
      }
      const payload = buildPayload(form);
      let saved;
      if (isNew) saved = await api.createProfile(payload);
      else {
        saved = await api.updateProfile(profile.id, payload);
        // C192/C197b：代理是 Chromium 启动参数，改配置不会热连到已运行的实例。
        // 服务端比对签名回传 restartRequired —— 这里**直接自动热切换**（重启语义
        // 的语义由后端 launch 对 running 实例的 relaunch 承担），不再只弹提示把
        // 动作甩回给用户（列表运行态没有启动按钮，用户只能手动停止→启动）。
        if (saved && saved.restartRequired) {
          await applyProxyHotswap(saved);
        } else if (saved && saved.proxyChanged) {
          notify?.('代理配置已更新，下次启动生效');
        }
      }

      const v = vault;
      if (v.email || v.password || v.card.number || v.card.cvv) {
        await api.setVault(saved.id, {
          email: v.email || undefined,
          password: v.password || undefined,
          card: Object.fromEntries(Object.entries(v.card).map(([k, val]) => [k, val || undefined])),
        });
      }
      onSaved();
    } catch (e) {
      setSaveError(e.message || String(e)); // C98：错误常驻弹层，直到下一次重试
      notify?.('保存失败: ' + e.message, false);
    }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 bg-black/70 flex items-start justify-center overflow-auto p-4 z-50">
      <div className="w-full max-w-6xl bg-panel border border-edge rounded-xl shadow-2xl flex flex-col max-h-[92vh]">
        <div className="flex items-center justify-between px-5 py-3 border-b border-edge shrink-0">
          <h3 className="text-lg font-semibold">{isNew ? '新建配置' : '编辑配置'}</h3>
          <button onClick={onClose} className="text-slate-400 hover:text-white">✕</button>
        </div>

        <div className="border-b border-edge shrink-0 px-5">
          <div className="flex gap-1">
            {TABS.map((t) => (
              <button key={t.key}
                onClick={() => scrollTo(t.key)}
                className={`px-4 py-2.5 text-sm border-b-2 transition-colors ${activeTab === t.key ? 'border-sky-500 text-sky-400 font-medium' : 'border-transparent text-slate-400 hover:text-slate-200'}`}>
                {t.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-1 min-h-0">
          <div ref={mainRef} className="flex-1 overflow-y-auto p-5 space-y-6">
            <div data-tab="basic" ref={sectionRefs.basic}><BasicTab form={form} setField={setField} setOv={setOv} isNew={isNew} templates={templates} /></div>
            <div data-tab="proxy" ref={sectionRefs.proxy}><ProxyTab form={form} setField={setField} proxies={proxies} profileId={profile?.id || null} /></div>
            <div data-tab="account" ref={sectionRefs.account}><AccountTab form={form} setField={setField} setBehavior={setBehavior} vault={vault} setVault={setVault} vaultSummary={vaultSummary} linkGroups={linkGroups} setAutoBrowse={setAutoBrowse} /></div>
            <div data-tab="fingerprint" ref={sectionRefs.fingerprint}><FingerprintTab form={form} setField={setField} setOv={setOv} setNested={setNested} fp={fp} refreshPreview={refreshPreview} /></div>
            <div data-tab="advanced" ref={sectionRefs.advanced}><AdvancedTab form={form} setField={setField} setOv={setOv} /></div>

            {!busy && saveError && (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3">
                <div className="text-xs font-medium text-amber-300 mb-1">保存失败</div>
                <div className="text-xs text-slate-300 leading-relaxed break-words">{saveError}</div>
                <div className="text-[11px] text-slate-500 mt-1.5">数据未保存。若提示环境不存在，请关闭后从环境列表重新打开（列表可能已过期）。</div>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <button onClick={onClose} className="px-4 py-2 rounded bg-edge hover:bg-slate-700">取消</button>
              <button onClick={save} disabled={busy} className="px-4 py-2 rounded bg-sky-600 hover:bg-sky-500 disabled:opacity-50">
                {busy ? '保存中…' : '保存'}
              </button>
            </div>
          </div>

          <div className="w-80 border-l border-edge bg-panel/50 p-4 overflow-y-auto shrink-0 hidden md:block">
            <SummaryPanel fp={fp} form={form} onRegenerate={regenerateFingerprint} regenerating={regenerating} isNew={isNew} onRetry={refreshPreview} fpError={fpError} />
          </div>
        </div>
      </div>
    </div>
  );
}

function SummaryPanel({ fp, form, onRegenerate, regenerating, isNew, onRetry, fpError }) {
  const ov = form.fingerprintOverride;
  const seed = form.seed || (isNew ? '（新建）' : form.seed);
  // C193：预览必须能区分「真的按 IP 生成」与「没解析到、当前是池随机值」。
  // 修复前预览接口在无代理时直接不回解析 ⇒ 概要在各国之间跳，用户以为「基于 IP 失效」。
  const geoState = (fp && fp.ipGeoStatus) || null;
  const ipUnresolved = !!(geoState && geoState.status === 'unresolved');
  const ipMode = (k) => !!ov && ov[k] === 'ip';
  const geoIpMode = !!(ov && ov.geolocation && ov.geolocation.mode === 'ip');
  const tag = (isIp) => (ipUnresolved && isIp ? ' · 指纹池随机' : '');

  const noiseLabel = (k) => {
    const v = ov[k];
    if (v === false) return '真实';
    if (v === true || v === undefined) return '噪音';
    return String(v);
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="text-sm font-semibold text-slate-200">概要</div>
        <div className="flex items-center gap-1">
          <button
            onClick={onRetry}
            title="刷新预览"
            className="text-xs flex items-center gap-1 px-2 py-1 rounded bg-edge hover:bg-slate-700 text-slate-300"
          >
            <span>⟳</span>
            <span>刷新</span>
          </button>
          <button
            onClick={onRegenerate}
            disabled={regenerating}
            className="text-xs flex items-center gap-1 px-2 py-1 rounded bg-sky-600/20 text-sky-400 hover:bg-sky-600/30 disabled:opacity-50"
          >
            <span>↻</span>
            <span>{regenerating ? '生成中…' : '生成新指纹'}</span>
          </button>
        </div>
      </div>

      {!fp ? (
        fpError ? (
          <div className="text-xs text-rose-400 space-y-2">
            <div>预览失败：{fpError}</div>
            <button onClick={onRetry} className="px-2 py-1 rounded bg-edge hover:bg-slate-700">重试</button>
          </div>
        ) : (
          <div className="text-xs text-slate-500">生成中…</div>
        )
      ) : (
        <div className="text-xs space-y-2 text-slate-300">
          {fp.ipGeo && (
            <div className="text-emerald-400 mb-2">
              基于 IP: {fp.ipGeo.ip} · {fp.ipGeo.country} {fp.ipGeo.city}
            </div>
          )}
          {ipUnresolved && (
            <div className="rounded border border-rose-500/40 bg-rose-500/10 p-2 mb-2 space-y-1">
              <div className="font-medium text-rose-300">「基于 IP」未解析到出口位置</div>
              <div className="text-[11px] leading-relaxed text-rose-200/80">
                下面标了「指纹池随机」的项目来自指纹随机池（每次「生成新指纹」都会变，与真实出口不一致）。
                请先配置可用代理（或在「指纹配置」改成自定义/固定值）再保存；否则启动会被阻断。
              </div>
              {geoState.error && <div className="text-[11px] text-rose-300/70 break-words">{geoState.error}</div>}
            </div>
          )}
          <Row label="浏览器" value={`${form.browser} (${form.os})`} />
          <Row label="User-Agent" value={fp.userAgent} multiline />
          <Row label="WebRTC" value={WEBRTC_OPTIONS.find((x) => x.value === (ov.webRtc || 'proxy'))?.label} />
          <Row label="时区" value={`${fp.timezone} (${fp.timezoneOffset >= 0 ? '+' : ''}${fp.timezoneOffset / 60}h)${tag(ipMode('timezoneMode'))}`} />
          <Row label="地理位置" value={`${fmtGeo(fp.geolocation)}${tag(geoIpMode)}`} />
          <Row label="语言" value={`${fp.language}${tag(ipMode('languageMode'))}`} />
          <Row label="界面语言" value={`${fp.interfaceLanguage}${tag(ipMode('languageMode'))}`} />
          <Row label="分辨率" value={`${fp.screen.width}x${fp.screen.height} @ ${fp.screen.pixelRatio}x`} />
          <Row label="字体" value={fp.fonts || '默认'} />
          <Row label="Canvas" value={noiseLabel('canvas')} />
          <Row label="WebGL图像" value={noiseLabel('webglImage')} />
          <Row label="AudioContext" value={noiseLabel('audioContext')} />
          <Row label="媒体设备" value={noiseLabel('mediaDevices')} />
          <Row label="ClientRects" value={noiseLabel('clientRects')} />
          <Row label="SpeechVoices" value={noiseLabel('speechVoices')} />
          <Row label="WebGL元数据" value={`${fp.webgl?.vendor || '-'} / ${fp.webgl?.renderer || '-'}`} multiline />
          <Row label="WebGPU" value={WEBGPU_OPTIONS.find((x) => x.value === (ov.webgpu || 'webgl'))?.label} />
          <Row label="CPU" value={`${fp.hardwareConcurrency} 核`} />
          <Row label="RAM" value={`${fp.deviceMemory} GB`} />
          <Row label="设备名" value={fp.deviceName || '-'} />
          <Row label="MAC" value={fp.mac || '-'} />
          <Row label="Do Not Track" value={fp.doNotTrack === null ? '默认' : fp.doNotTrack ? '开启' : '关闭'} />
          {ov.randomFingerprint && <div className="text-amber-400">每次启动重新生成指纹</div>}
          <div className="pt-2 text-slate-500 border-t border-edge">种子: {seed}</div>
        </div>
      )}
    </div>
  );
}

function Row({ label, value, multiline }) {
  return (
    <div className={multiline ? 'block' : 'flex justify-between gap-2'}>
      <span className="text-slate-500 shrink-0">{label}</span>
      <span className={multiline ? 'block text-slate-300 break-all mt-0.5' : 'text-slate-300 text-right break-all'}>{value || '-'}</span>
    </div>
  );
}

// C70 修复：isNew/templates 此前未从父组件传入（裸标识符 → render 即 ReferenceError，
// 且 ProfileEditor 挂载在面板级 ErrorBoundary 之外 = 整个应用树崩溃，C12+C13 起即坏）。
function BasicTab({ form, setField, setOv, isNew, templates }) {
  return (
    <div className="space-y-4">
      <Section title="基础信息">
        <div className="grid grid-cols-2 gap-4">
          <Field label="名称"><input className="inp" value={form.name} onChange={(e) => setField('name', e.target.value)} /></Field>
          <Field label="分组"><input className="inp" value={form.group} onChange={(e) => setField('group', e.target.value)} /></Field>
          <Field label="标签 (逗号分隔)"><input className="inp" value={form.tags} onChange={(e) => setField('tags', e.target.value)} placeholder="例如: 电商, 美国" /></Field>
          <Field label="指纹种子"><input className="inp" value={form.seed} onChange={(e) => setField('seed', e.target.value)} placeholder="留空自动生成" /></Field>
          {isNew && (
            <Field label="指纹模板 (可选基线)">
              <select className="inp" value={form.templateId || ''} onChange={(e) => setField('templateId', e.target.value || undefined)}>
                <option value="">不使用模板</option>
                {(templates || []).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </Field>
          )}
        </div>
        <div className="mt-3"><Field label="备注"><textarea className="inp w-full" rows={2} value={form.notes} onChange={(e) => setField('notes', e.target.value)} /></Field></div>
      </Section>

      <Section title="浏览器与系统">
        <div className="grid grid-cols-3 gap-4">
          <Field label="操作系统">
            <select className="inp" value={form.os} onChange={(e) => { setField('os', e.target.value); setOv('os', e.target.value); }}>
              {OS_OPTIONS.map((o) => <option key={o} value={o}>{o}</option>)}
            </select>
          </Field>
          <Field label="浏览器">
            <select className="inp" value={form.browser} onChange={(e) => { setField('browser', e.target.value); setOv('browser', e.target.value); }}>
              {BROWSER_OPTIONS.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
          </Field>
          <Field label="运行模式">
            <select className="inp" value={String(form.headless)} onChange={(e) => setField('headless', e.target.value === 'true')}>
              <option value="true">无头 (headless)</option>
              <option value="false">有界面</option>
            </select>
          </Field>
        </div>
      </Section>

      <Section title="Cookie">
        <Field label="导入 Cookie (JSON / Netscape / Name=Value)">
          <textarea className="inp w-full" rows={3} value={form.cookieImport} onChange={(e) => setField('cookieImport', e.target.value)} placeholder="仅保存，启动后自动注入" />
        </Field>
      </Section>
    </div>
  );
}

function ProxyTab({ form, setField, proxies, profileId }) {
  const [result, setResult] = useState(null);
  const [checking, setChecking] = useState(false);
  const inline = (() => {
    const pi = form.proxyInline;
    if (!pi) return { type: 'socks5', host: '', port: '', username: '', password: '' };
    if (pi.host && pi.port) return pi;
    // 兜底：如果 proxyInline 只有 server，拆成 host/port
    if (pi.server) {
      const raw = String(pi.server).replace(/^[a-z0-9]+:\/\//i, '');
      const [host, port] = raw.split(':');
      return { ...pi, host: host || '', port: port || '' };
    }
    return pi;
  })();

  const setInline = (k, v) =>
    setField('proxyInline', { ...inline, [k]: v });

  const checkInline = async () => {
    if (!inline.host || !inline.port) return;
    setChecking(true); setResult(null);
    try {
      const r = await api.checkInlineProxy({
        type: inline.type,
        server: `${inline.host}:${inline.port}`,
        username: inline.username || '',
        password: inline.password || '',
        // C238：告诉服务端「当前是哪个环境」，检测自己代理时排除自己 ——
        // 否则编辑 222 会提示「该 IP 已被 222 使用过」，是在提示它自己。
        profileId: profileId || null,
      });
      // 后端识别出实际可用协议与当前选择不一致时，自动修正类型
      if (r.ok && r.detectedType && r.detectedType !== inline.type) {
        setInline('type', r.detectedType);
      }
      setResult(r);
    } catch (e) {
      setResult({ ok: false, error: e.message });
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-4">
      <Section title="代理绑定">
        <Field label="代理方式">
          <select className="inp" value={form.proxyMode} onChange={(e) => setField('proxyMode', e.target.value)}>
            <option value="inline">直接填写代理</option>
            <option value="saved">使用已保存代理</option>
            <option value="none">不使用代理</option>
          </select>
        </Field>

        {form.proxyMode === 'saved' && (
          <div className="mt-3 grid grid-cols-1 gap-3">
            <Field label="已添加的代理">
              <select className="inp" value={form.proxyId || ''} onChange={(e) => setField('proxyId', e.target.value || null)}>
                <option value="">选择代理…</option>
                {proxies.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.type}://{p.server})</option>)}
              </select>
            </Field>
            <div className="text-xs text-slate-500">新增/检测代理请到「代理管理」页面。</div>
          </div>
        )}

        {form.proxyMode === 'inline' && (
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <Field label="类型">
                <select className="inp" value={inline.type} onChange={(e) => setInline('type', e.target.value)}>
                  <option value="socks5">Socks5</option>
                  <option value="http">HTTP</option>
                  <option value="https">HTTPS</option>
                </select>
              </Field>
              <Field label="主机">
                <input className="inp" value={inline.host} onChange={(e) => setInline('host', e.target.value)}
                  onBlur={(e) => {
                    const parsed = parseProxyString(e.target.value);
                    if (parsed) {
                      setField('proxyInline', { ...inline, ...parsed });
                    }
                  }}
                  placeholder="127.0.0.1 或 整段 IP:端口:用户:密码" />
                <div className="text-xs text-slate-500 mt-1">支持整段粘贴（如 1.2.3.4:1080:user:pass），点击其他位置会自动拆分填入。</div>
              </Field>
              <Field label="端口">
                <input className="inp" value={inline.port} onChange={(e) => setInline('port', e.target.value)} placeholder="1080" />
              </Field>
              <div className="flex items-end">
                <button onClick={checkInline} disabled={checking || !inline.host || !inline.port}
                  className="w-full px-3 py-1.5 rounded bg-sky-600 text-white text-sm hover:bg-sky-500 disabled:opacity-50">
                  {checking ? '检测中…' : '检测'}
                </button>
              </div>
              <Field label="用户名（可选）">
                <input className="inp" value={inline.username} onChange={(e) => setInline('username', e.target.value)} placeholder="留空则无鉴权" />
              </Field>
              <Field label="密码（可选）">
                <input className="inp" type="password" value={inline.password} onChange={(e) => setInline('password', e.target.value)} />
              </Field>
            </div>
            {result && (
              <div className={`text-sm ${result.ok ? 'text-emerald-400' : 'text-rose-400'}`}>
                {result.ok
                  ? `检测通过${result.detectedType && result.detectedType !== inline.type ? `（已自动识别为 ${result.detectedType.toUpperCase()}）` : ''}: ${result.ip} (${result.latencyMs}ms)`
                  : `检测失败: ${result.error}`}
              </div>
            )}
            {/* C238：出口 IP 复用提示 —— 这个 IP 之前被哪个环境用过、哪天用的 */}
            {result && result.ok && result.ipUsage && result.ipUsage.reused && (
              <div className="text-sm text-amber-300 bg-amber-900/30 border border-amber-800/60 rounded px-3 py-2">
                ⚠ {describeIpUsage(result.ipUsage)} —— 建议更换代理出口，避免同一 IP 关联到多个环境
              </div>
            )}
            {result && result.ok && result.ipUsage && !result.ipUsage.reused && (
              <div className="text-xs text-slate-500">该出口 IP 未被其他环境使用过</div>
            )}
          </div>
        )}
      </Section>
    </div>
  );
}

function AccountTab({ form, setField, setBehavior, vault, setVault, vaultSummary, linkGroups, setAutoBrowse }) {
  const saved = vaultSummary && !vaultSummary.locked;
  const hasAnySaved = saved && (vaultSummary.hasEmail || vaultSummary.hasPassword || (vaultSummary.card && vaultSummary.card.numberMasked));
  return (
    <div className="space-y-4">
      {vaultSummary?.locked && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-300">
          凭据库已锁定（解密失败，可能更换了主密钥）。凭据密文仍在，但无法读取摘要；重新保存将覆盖。
        </div>
      )}
      {hasAnySaved && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/[0.06] p-3 text-xs text-slate-300">
          <span className="font-medium text-emerald-400">已保存凭据：</span>
          {vaultSummary.hasEmail ? <span className="ml-2">邮箱 {vaultSummary.emailMasked}</span> : null}
          {vaultSummary.hasPassword ? <span className="ml-2">密码已设置</span> : null}
          {vaultSummary.card?.numberMasked ? <span className="ml-2">卡号 {vaultSummary.card.numberMasked}</span> : null}
          <div className="text-[11px] text-slate-500 mt-1">出于安全设计，明文不会回传前端。下方输入框留空 = 保留已保存值；填入新值 = 覆盖。</div>
        </div>
      )}
      <Section title="账号凭据 (AES 加密)">
        <div className="grid grid-cols-2 gap-4">
          <Field label="邮箱"><input className="inp" value={vault.email} onChange={(e) => setVault({ ...vault, email: e.target.value })} /></Field>
          <Field label="密码"><input className="inp" type="password" value={vault.password} onChange={(e) => setVault({ ...vault, password: e.target.value })} /></Field>
        </div>
      </Section>

      <Section title="支付信息 (AES 加密)">
        <div className="grid grid-cols-2 gap-4">
          <Field label="卡号"><input className="inp" value={vault.card.number} onChange={(e) => setVault({ ...vault, card: { ...vault.card, number: e.target.value } })} /></Field>
          <Field label="持卡人"><input className="inp" value={vault.card.name} onChange={(e) => setVault({ ...vault, card: { ...vault.card, name: e.target.value } })} /></Field>
          <Field label="有效期月 (MM)"><input className="inp" value={vault.card.expMonth} onChange={(e) => setVault({ ...vault, card: { ...vault.card, expMonth: e.target.value } })} /></Field>
          <Field label="有效期年 (YYYY)"><input className="inp" value={vault.card.expYear} onChange={(e) => setVault({ ...vault, card: { ...vault.card, expYear: e.target.value } })} /></Field>
          <Field label="CVV"><input className="inp" value={vault.card.cvv} onChange={(e) => setVault({ ...vault, card: { ...vault.card, cvv: e.target.value } })} /></Field>
          <Field label="账单邮编"><input className="inp" value={vault.card.zip} onChange={(e) => setVault({ ...vault, card: { ...vault.card, zip: e.target.value } })} /></Field>
        </div>
        <div className="text-xs text-slate-500 mt-2">提交后明文不会回传前端，仅保存密文与脱敏摘要。</div>
      </Section>

      <Section title="启动标签页">
        <Field label="起始 URL（每行一个）">
          <textarea className="inp w-full" rows={3} value={form.startupUrls} onChange={(e) => setField('startupUrls', e.target.value)} placeholder="https://www.google.com" />
        </Field>
      </Section>

      <Section title="启动时行为">
        <div className="space-y-3">
          <Toggle label="继续浏览上次打开的网页" checked={form.launchBehavior?.restoreLastSession === true} onChange={(v) => setBehavior('restoreLastSession', v)} />
          <Toggle label="禁止加载视频" checked={form.launchBehavior?.blockVideo === true} onChange={(v) => setBehavior('blockVideo', v)} />
          {/* C223：单环境的「自动养 Cookie」开关（总开关在系统设置里，两者是「与」关系） */}
          <div>
            <Toggle
              label="启动后自动养 Cookie（拟人化浏览高价值站点）"
              checked={form.autoWarmup !== false}
              onChange={(v) => setField('autoWarmup', v)}
            />
            <div className="text-xs text-slate-500 mt-1">
              这里只是<span className="text-slate-400">单环境</span>的许可，总开关在「系统设置 → Cookie 养成」且<span className="text-slate-400">默认关闭</span> —— 总开关没开时这里开着也不会自动执行。
              环境已成熟（Cookie ≥ 100 且域名 ≥ 30）时会自动跳过；只跑一轮不必开任何开关，在该环境上手动点「养 Cookie」即可。
            </div>
          </div>
          <div>
            <Toggle label="隐身窗口模式（有界面但移出屏幕外）" checked={form.launchBehavior?.hiddenWindow === true} onChange={(v) => setBehavior('hiddenWindow', v)} />
            <div className="text-xs text-slate-500 mt-1">
              真实有界面浏览器进程，窗口放到屏幕外不可见：指纹真实度最高（推荐反检测场景使用）。启用后使用指纹固定分辨率、截图稳定；与「使用真实屏幕分辨率」互斥。
            </div>
          </div>
          <div className="flex items-center gap-3">
            <Toggle label="禁止加载大图（省流量）" checked={form.launchBehavior?.blockImages === true} onChange={(v) => setBehavior('blockImages', v)} />
            <input
              type="number"
              min={0}
              className="inp w-20"
              value={form.launchBehavior?.blockImagesThresholdKB ?? 10}
              onChange={(e) => setBehavior('blockImagesThresholdKB', parseInt(e.target.value) || 0)}
              disabled={form.launchBehavior?.blockImages !== true}
            />
            <span className="text-sm text-slate-400">KB 以上的图片不加载（0 = 全部禁止）</span>
          </div>
          <div className="text-xs text-slate-500">仅勾选「禁止加载大图」后生效；验证码 / 反爬挑战图已自动放行，不影响图形验证通过。</div>
          <div className="flex items-center gap-3">
            <span className="text-sm text-slate-300">启动时缓存清理</span>
            <select
              className="inp"
              value={form.launchBehavior?.cacheClearMode || (form.launchBehavior?.clearCacheOnLaunch === true ? 'full' : 'none')}
              onChange={(e) => setBehavior('cacheClearMode', e.target.value)}
            >
              <option value="none">不清理</option>
              <option value="cache">仅清理缓存（保留登录）</option>
              <option value="full">彻底重置（含站点数据）</option>
            </select>
          </div>
          {(form.launchBehavior?.cacheClearMode || (form.launchBehavior?.clearCacheOnLaunch === true ? 'full' : 'none')) === 'full' && (
            <div className="flex items-center gap-3">
              <Toggle label="同时清除 Cookies" checked={form.launchBehavior?.clearCookies === true} onChange={(v) => setBehavior('clearCookies', v)} />
            </div>
          )}
          <div className="text-xs text-slate-500">
            「仅清理缓存」只删 HTTP / Code Cache，保留 LocalStorage、IndexedDB、Service Worker 与 Cookies，登录态不丢；「彻底重置」连站点状态一起清（Cookies 默认保留，除非勾选清除）。
          </div>
        </div>
      </Section>

      {/* C271：自动浏览设置 —— 启动环境后从每个选中的任务分组各抽 1 条链接访问 */}
      <Section title="自动浏览设置">
        <div className="space-y-3">
          <Toggle
            label="启用自动浏览（启动环境后自动访问任务链接池）"
            checked={form.autoBrowse?.enabled === true}
            onChange={(v) => setAutoBrowse('enabled', v)}
          />
          <div className="text-xs text-slate-500 leading-relaxed">
            启用后：每次启动环境，从下面选中的每个任务分组各抽 1 条链接（组内访问次数最少者优先，自动均衡），
            随机顺序在同一个标签页依次访问，单页停留随机时长并周期性平滑滚动，访问完成后累计次数自动 +1。
            链接与分组在导航「Link Pools」页维护。
          </div>

          <div>
            <div className="text-xs text-slate-400 mb-1">指定参与的任务分组（默认全选当前所有活跃分组）</div>
            {(!linkGroups || linkGroups.length === 0) ? (
              <div className="text-xs text-amber-400">链接池里还没有任何分组 —— 请先到「Link Pools」页添加链接。</div>
            ) : (
              <>
                <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                  {linkGroups.map((g) => {
                    const isAllDefault = form.autoBrowse?.groups === null || form.autoBrowse?.groups === undefined;
                    const arr = Array.isArray(form.autoBrowse?.groups) ? form.autoBrowse.groups : linkGroups.map((x) => x.name);
                    const checked = isAllDefault ? true : arr.includes(g.name);
                    return (
                      <label key={g.name} className="flex items-center gap-1.5 text-sm text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          className="accent-sky-500"
                          checked={checked}
                          onChange={(e) => {
                            const cur = isAllDefault ? linkGroups.map((x) => x.name) : arr.slice();
                            const next = e.target.checked
                              ? (cur.includes(g.name) ? cur : [...cur, g.name])
                              : cur.filter((x) => x !== g.name);
                            setAutoBrowse('groups', next);
                          }}
                        />
                        <span>{g.name}</span>
                        <span className="text-[11px] text-slate-500">({g.enabled}/{g.total} 启用)</span>
                      </label>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setAutoBrowse('groups', null)}
                    className="text-[11px] px-1.5 py-0.5 rounded bg-edge hover:bg-slate-700 text-slate-400"
                  >恢复全选</button>
                </div>
                {Array.isArray(form.autoBrowse?.groups) && form.autoBrowse.groups.length === 0 && (
                  <div className="text-xs text-amber-400 mt-1">未选中任何分组 —— 自动浏览不会执行。</div>
                )}
              </>
            )}
          </div>

          <div className="flex items-center gap-3 flex-wrap">
            <span className="text-sm text-slate-300">单页停留时间</span>
            <input
              type="number"
              min={1}
              className="inp w-20"
              value={form.autoBrowse?.minSeconds ?? 30}
              onChange={(e) => setAutoBrowse('minSeconds', Math.max(1, parseInt(e.target.value, 10) || 1))}
            />
            <span className="text-slate-500">~</span>
            <input
              type="number"
              min={1}
              className="inp w-20"
              value={form.autoBrowse?.maxSeconds ?? 60}
              onChange={(e) => setAutoBrowse('maxSeconds', Math.max(1, parseInt(e.target.value, 10) || 1))}
            />
            <span className="text-sm text-slate-400">秒（默认 30 ~ 60）</span>
            {Number(form.autoBrowse?.maxSeconds) < Number(form.autoBrowse?.minSeconds) && (
              <span className="text-xs text-amber-400">最大值必须 ≥ 最小值</span>
            )}
          </div>

          <div className="flex items-center gap-4 flex-wrap">
            <span className="text-sm text-slate-300">执行频率</span>
            <label className="flex items-center gap-1.5 text-sm text-slate-300 cursor-pointer">
              <input
                type="radio"
                name="autoBrowseFreq"
                className="accent-sky-500"
                checked={(form.autoBrowse?.frequency || 'always') === 'always'}
                onChange={() => setAutoBrowse('frequency', 'always')}
              />
              <span>每次打开环境都执行</span>
            </label>
            <label className="flex items-center gap-1.5 text-sm text-slate-300 cursor-pointer">
              <input
                type="radio"
                name="autoBrowseFreq"
                className="accent-sky-500"
                checked={form.autoBrowse?.frequency === 'firstOnly'}
                onChange={() => setAutoBrowse('frequency', 'firstOnly')}
              />
              <span>仅首次打开环境时执行</span>
            </label>
          </div>
        </div>
      </Section>
    </div>
  );
}

function FingerprintTab({ form, setField, setOv, setNested, fp, refreshPreview }) {
  const ov = form.fingerprintOverride;
  const setGeo = (k, v) => setNested('fingerprintOverride', 'geolocation', { ...(ov.geolocation || {}), [k]: v });
  const setScreen = (k, v) => setNested('fingerprintOverride', 'screen', { ...(ov.screen || {}), [k]: v });

  return (
    <div className="space-y-4">
      <Section title="实时指纹预览">
        <button onClick={() => refreshPreview()} className="text-xs px-2 py-1 rounded bg-edge hover:bg-slate-700 mb-2">刷新预览</button>
        {fp?.ipGeo && (
          <div className="text-xs mb-2 text-emerald-400">
            基于 IP 检测: {fp.ipGeo.ip} · {fp.ipGeo.country} {fp.ipGeo.city} · 时区 {fp.ipGeo.timezone} · 语言 {fp.ipGeo.language || '(根据国家推断)'}
          </div>
        )}
        {fp?.ipGeoStatus?.status === 'unresolved' && (
          <div className="text-xs mb-2 rounded border border-rose-500/40 bg-rose-500/10 p-2 text-rose-300 break-words">
            「基于 IP」未解析到出口位置：{fp.ipGeoStatus.error}
          </div>
        )}
        {fp ? (
          <pre className="text-xs bg-black/40 rounded p-3 overflow-auto max-h-48 text-slate-300">
            {JSON.stringify(fp, null, 2)}
          </pre>
        ) : <div className="text-xs text-slate-500">生成中…</div>}
      </Section>

      <Section title="网络与位置">
        <div className="grid grid-cols-2 gap-4">
          <Field label="WebRTC">
            <select className="inp" value={ov.webRtc || 'proxy'} onChange={(e) => setOv('webRtc', e.target.value)}>
              {WEBRTC_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
          <Field label="时区">
            <select className="inp" value={ov.timezoneMode || 'ip'} onChange={(e) => setOv('timezoneMode', e.target.value)}>
              {TIMEZONE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
          {ov.timezoneMode === 'custom' && (
            <Field label="自定义时区"><input className="inp" value={ov.timezone || ''} onChange={(e) => setOv('timezone', e.target.value)} placeholder="Asia/Shanghai" /></Field>
          )}
          <Field label="地理位置">
            <select className="inp" value={(ov.geolocation && ov.geolocation.mode) || 'ip'} onChange={(e) => setGeo('mode', e.target.value)}>
              {GEO_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
          {(ov.geolocation?.mode === 'custom') && (
            <>
              <Field label="纬度"><input className="inp" type="number" step="0.0001" value={ov.geolocation.lat || ''} onChange={(e) => setGeo('lat', parseFloat(e.target.value))} /></Field>
              <Field label="经度"><input className="inp" type="number" step="0.0001" value={ov.geolocation.lng || ''} onChange={(e) => setGeo('lng', parseFloat(e.target.value))} /></Field>
              <Field label="精度 (m)"><input className="inp" type="number" value={ov.geolocation.accuracy || ''} onChange={(e) => setGeo('accuracy', parseFloat(e.target.value))} /></Field>
            </>
          )}
        </div>
      </Section>

      <Section title="语言与区域">
        <div className="grid grid-cols-2 gap-4">
          <Field label="语言">
            <select className="inp" value={ov.languageMode || 'ip'} onChange={(e) => setOv('languageMode', e.target.value)}>
              {LANG_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
          {ov.languageMode === 'custom' && (
            <Field label="自定义语言"><input className="inp" value={ov.language || ''} onChange={(e) => setOv('language', e.target.value)} placeholder="en-US" /></Field>
          )}
          <Field label="界面语言">
            <select className="inp" value={ov.interfaceLanguageMode || 'language'} onChange={(e) => setOv('interfaceLanguageMode', e.target.value)}>
              {INTERFACE_LANG_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
          {ov.interfaceLanguageMode === 'custom' && (
            <Field label="自定义界面语言"><input className="inp" value={ov.interfaceLanguage || ''} onChange={(e) => setOv('interfaceLanguage', e.target.value)} placeholder="en-US" /></Field>
          )}
        </div>
      </Section>

      <Section title="屏幕与字体">
        <div className="grid grid-cols-2 gap-4">
          <Field label="分辨率策略">
            <select className="inp" value={ov.resolutionMode || 'predefined'} onChange={(e) => setOv('resolutionMode', e.target.value)}>
              {RESOLUTION_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
          {ov.resolutionMode === 'custom' && (
            <>
              <Field label="宽度"><input className="inp" type="number" value={ov.screen?.width || ''} onChange={(e) => setScreen('width', parseInt(e.target.value))} /></Field>
              <Field label="高度"><input className="inp" type="number" value={ov.screen?.height || ''} onChange={(e) => setScreen('height', parseInt(e.target.value))} /></Field>
              <Field label="DPR"><input className="inp" type="number" step="0.1" value={ov.screen?.pixelRatio || ''} onChange={(e) => setScreen('pixelRatio', parseFloat(e.target.value))} /></Field>
            </>
          )}
          <Field label="字体"><input className="inp" value={ov.fonts || ''} onChange={(e) => setOv('fonts', e.target.value)} placeholder="留空使用系统默认" /></Field>
        </div>
      </Section>

      <Section title="硬件噪音开关">
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          <Toggle label="Canvas" checked={ov.canvas !== false} onChange={(v) => setOv('canvas', v)} />
          <Toggle label="WebGL 图像" checked={ov.webglImage !== false} onChange={(v) => setOv('webglImage', v)} />
          <Toggle label="AudioContext" checked={ov.audioContext !== false} onChange={(v) => setOv('audioContext', v)} />
          <Toggle label="媒体设备" checked={ov.mediaDevices !== false} onChange={(v) => setOv('mediaDevices', v)} />
          <Toggle label="ClientRects" checked={ov.clientRects !== false} onChange={(v) => setOv('clientRects', v)} />
          <Toggle label="SpeechVoices" checked={ov.speechVoices !== false} onChange={(v) => setOv('speechVoices', v)} />
        </div>
      </Section>

      <Section title="WebGL / WebGPU / 硬件">
        <div className="grid grid-cols-2 gap-4">
          <Field label="WebGL 厂商"><input className="inp" value={ov.webgl?.vendor || ''} onChange={(e) => setOv('webgl', { ...(ov.webgl || {}), vendor: e.target.value })} placeholder="Google Inc. (NVIDIA)" /></Field>
          <Field label="WebGL 渲染器"><input className="inp" value={ov.webgl?.renderer || ''} onChange={(e) => setOv('webgl', { ...(ov.webgl || {}), renderer: e.target.value })} placeholder="ANGLE (...)" /></Field>
          <Field label="WebGPU">
            <select className="inp" value={ov.webgpu || 'webgl'} onChange={(e) => setOv('webgpu', e.target.value)}>
              {WEBGPU_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </Field>
          <Field label="CPU 核心数"><input className="inp" type="number" value={ov.hardwareConcurrency || ''} onChange={(e) => setOv('hardwareConcurrency', parseInt(e.target.value) || undefined)} placeholder="8" /></Field>
          <Field label="RAM (GB)"><input className="inp" type="number" value={ov.deviceMemory || ''} onChange={(e) => setOv('deviceMemory', parseInt(e.target.value) || undefined)} placeholder="8" /></Field>
          <Field label="设备名称"><input className="inp" value={ov.deviceName || ''} onChange={(e) => setOv('deviceName', e.target.value)} /></Field>
          <Field label="MAC 地址"><input className="inp" value={ov.mac || ''} onChange={(e) => setOv('mac', e.target.value)} placeholder="B8:CA:3A:80:8D:32" /></Field>
          <Field label="Do Not Track">
            <select className="inp" value={ov.doNotTrack === null ? '' : String(ov.doNotTrack)} onChange={(e) => setOv('doNotTrack', e.target.value === '' ? null : e.target.value === 'true')}>
              <option value="">默认</option>
              <option value="true">开启</option>
              <option value="false">关闭</option>
            </select>
          </Field>
        </div>
      </Section>
    </div>
  );
}

function AdvancedTab({ form, setField, setOv }) {
  const ov = form.fingerprintOverride;
  return (
    <div className="space-y-4">
      <Section title="启动参数">
        <Field label="额外 Chromium 启动参数（每行一个）">
          <textarea className="inp w-full" rows={4} value={form.launchArgs} onChange={(e) => setField('launchArgs', e.target.value)} placeholder="--disable-notifications" />
        </Field>
      </Section>

      <Section title="浏览器行为">
        <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
          <Toggle label="硬件加速" checked={ov.hardwareAcceleration !== false} onChange={(v) => setOv('hardwareAcceleration', v)} />
          <Toggle label="禁用 TLS 特性" checked={ov.tlsDisabled === true} onChange={(v) => setOv('tlsDisabled', v)} />
          <Toggle label="端口扫描保护" checked={ov.portScanProtection === true} onChange={(v) => setOv('portScanProtection', v)} />
          <Toggle label="随机指纹（每次启动重新生成）" checked={ov.randomFingerprint === true} onChange={(v) => setOv('randomFingerprint', v)} />
        </div>
      </Section>
    </div>
  );
}

// ---- helpers ----

// 解析整段代理字符串，支持：
//   IP:端口:用户:密码
//   socks5://IP:端口:用户:密码
//   用户:密码@IP:端口
//   IP:端口
function parseProxyString(raw) {
  if (!raw) return null;
  let s = raw.trim();
  let type = null;
  const scheme = s.match(/^(socks5|http|https):\/\/(.*)$/i);
  if (scheme) { type = scheme[1].toLowerCase(); s = scheme[2]; }

  if (s.includes('@')) {
    const idx = s.indexOf('@');
    const auth = s.slice(0, idx);
    const hostport = s.slice(idx + 1);
    const ac = auth.split(':');
    const [user, pass] = [ac[0] || '', ac.slice(1).join(':')];
    const hp = hostport.split(':');
    return { type, host: hp[0] || '', port: hp[1] || '', username: user, password: pass };
  }

  const parts = s.split(':');
  if (parts.length >= 4) {
    return {
      type,
      host: parts[0],
      port: parts[1],
      username: parts[2],
      password: parts.slice(3).join(':'),
    };
  }
  if (parts.length === 2) {
    return { type, host: parts[0], port: parts[1], username: '', password: '' };
  }
  return null;
}

function Section({ title, children }) {
  return (
    <div className="border border-edge rounded-lg p-4 bg-panel/40">
      <div className="text-sm font-semibold text-slate-200 mb-3">{title}</div>
      {children}
    </div>
  );
}

function Field({ label, children }) {
  return (
    <label className="block">
      <div className="text-xs text-slate-400 mb-1">{label}</div>
      {children}
    </label>
  );
}

function Toggle({ label, checked, onChange }) {
  return (
    <label className="flex items-center gap-2 cursor-pointer">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="accent-sky-500" />
      <span className="text-sm text-slate-300">{label}</span>
    </label>
  );
}

function emptyProfile() {
  return {
    name: '', group: 'default', tags: '', notes: '', seed: '',
    headless: false, proxyMode: 'inline', proxyId: null, proxyInline: null,
    os: 'Windows', browser: 'Chrome',
    startupUrls: '', cookieImport: '', launchArgs: '',
    // C223：单环境是否「启动后自动养 Cookie」；全局开关在「系统设置 → Cookie 养成」里。
    autoWarmup: true,
    // C271：自动浏览设置（默认关闭；groups: null 表示「默认全选当前所有活跃分组」）
    autoBrowse: { enabled: false, groups: null, minSeconds: 30, maxSeconds: 60, frequency: 'always' },
    launchBehavior: {
      restoreLastSession: false,
      blockVideo: false,
      blockImages: false,
      blockImagesThresholdKB: 10,
      clearCacheOnLaunch: false,
      cacheClearMode: 'none',
      clearCookies: false,
      hiddenWindow: false,
    },
    fingerprintOverride: {
      timezoneMode: 'ip',
      languageMode: 'ip',
      geolocation: { mode: 'ip' },
      webRtc: 'proxy',
    },
  };
}

function normalizeProfile(profile) {
  return {
    name: profile.name || '',
    group: profile.group || 'default',
    tags: Array.isArray(profile.tags) ? profile.tags.join(', ') : (profile.tags || ''),
    notes: profile.notes || '',
    seed: profile.seed || '',
    headless: profile.headless !== false,
    proxyMode: profile.proxyMode === 'custom' ? 'saved' : (profile.proxyMode || 'inline'),
    proxyId: profile.proxyId || null,
    proxyInline: (() => {
      const pi = profile.proxyInline || null;
      if (!pi) return null;
      if (pi.host && pi.port) return pi;
      // 兼容旧存储：server 是 host:port，需要拆回 host/port 才能在表单里显示
      if (pi.server) {
        const raw = String(pi.server).replace(/^[a-z0-9]+:\/\//i, '');
        const [host, port] = raw.split(':');
        return { ...pi, host: host || '', port: port || '' };
      }
      return pi;
    })(),
    os: profile.os || 'Windows',
    browser: profile.browser || 'Chrome',
    startupUrls: Array.isArray(profile.startupUrls) ? profile.startupUrls.join('\n') : (profile.startupUrls || ''),
    cookieImport: profile.cookieImport || '',
    // C223：缺省视为开（与后端 p.autoWarmup !== false 的语义一致，避免「没存过 = 关」的误判）
    autoWarmup: profile.autoWarmup !== false,
    // C271：自动浏览设置 —— groups 为 null 表示「默认全选」；数组（含空数组）表示明确选择
    autoBrowse: (() => {
      const ab = (profile && profile.autoBrowse) || {};
      const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n >= 1 ? Math.round(n) : d; };
      const groups = Array.isArray(ab.groups) ? ab.groups.filter((g) => typeof g === 'string') : null;
      const minSeconds = num(ab.minSeconds, 30);
      const maxSeconds = Math.max(minSeconds, num(ab.maxSeconds, 60));
      return {
        enabled: ab.enabled === true,
        groups,
        minSeconds,
        maxSeconds,
        frequency: ab.frequency === 'firstOnly' ? 'firstOnly' : 'always',
      };
    })(),
    launchArgs: Array.isArray(profile.launchArgs) ? profile.launchArgs.join('\n') : (profile.launchArgs || ''),
    launchBehavior: {
      restoreLastSession: false,
      blockVideo: false,
      blockImages: false,
      blockImagesThresholdKB: 10,
      clearCacheOnLaunch: false,
      cacheClearMode: 'none',
      clearCookies: false,
      hiddenWindow: false,
      ...(profile.launchBehavior || {}),
    },
    fingerprintOverride: (() => {
      const ov = profile.fingerprintOverride || {};
      const geo = { mode: 'ip', ...(ov.geolocation || {}) };
      return {
        timezoneMode: 'ip',
        languageMode: 'ip',
        webRtc: 'proxy',
        ...ov,
        geolocation: geo,
      };
    })(),
  };
}

function buildPayload(form) {
  const parseLines = (s) => s.split('\n').map((x) => x.trim()).filter(Boolean);
  const parseTags = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
  return {
    name: form.name,
    group: form.group,
    tags: parseTags(form.tags),
    notes: form.notes,
    seed: form.seed || undefined,
    templateId: form.templateId || undefined,
    headless: form.headless,
    proxyMode: form.proxyMode,
    proxyId: form.proxyMode === 'saved' ? form.proxyId : null,
    proxyInline: form.proxyMode === 'inline' && form.proxyInline?.host && form.proxyInline?.port
      ? {
          type: form.proxyInline.type || 'socks5',
          server: `${form.proxyInline.host}:${form.proxyInline.port}`,
          username: form.proxyInline.username || '',
          password: form.proxyInline.password || '',
        }
      : null,
    os: form.os,
    browser: form.browser,
    startupUrls: parseLines(form.startupUrls),
    // C223：单环境「启动后自动养 Cookie」（后端缺省开，只有显式 false 才关）
    autoWarmup: form.autoWarmup !== false,
    // C271：自动浏览设置（groups: null → 后端按「全部活跃分组」处理）
    autoBrowse: {
      enabled: form.autoBrowse?.enabled === true,
      groups: Array.isArray(form.autoBrowse?.groups) ? form.autoBrowse.groups : null,
      minSeconds: Math.max(1, Number(form.autoBrowse?.minSeconds) || 30),
      maxSeconds: Math.max(1, Number(form.autoBrowse?.maxSeconds) || 60),
      frequency: form.autoBrowse?.frequency === 'firstOnly' ? 'firstOnly' : 'always',
    },
    launchArgs: parseLines(form.launchArgs),
    launchBehavior: form.launchBehavior || {
      restoreLastSession: false,
      blockVideo: false,
      blockImages: false,
      blockImagesThresholdKB: 10,
      clearCacheOnLaunch: false,
      hiddenWindow: false,
    },
    fingerprintOverride: form.fingerprintOverride,
  };
}
