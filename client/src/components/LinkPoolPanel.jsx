import React, { useCallback, useEffect, useMemo, useState } from 'react';
import api from '../api';

function fmtWhen(ts) {
  if (!ts) return '从未访问';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// C271：任务链接池管理面板
//   · 按分组（A/B/C… 任意命名）批量导入网址（多行文本框，自动过滤空行并校验 http/https）
//   · 按分组筛选查看 所属分组 / 累计访问次数 / 最后访问时间 / 启用开关
//   · 提供一键重置计数与删除
export default function LinkPoolPanel({ notify, requestConfirm }) {
  const [links, setLinks] = useState([]);
  const [groups, setGroups] = useState([]);
  const [filter, setFilter] = useState(''); // '' = 全部
  const [impGroup, setImpGroup] = useState('');
  const [impText, setImpText] = useState('');
  const [busy, setBusy] = useState(false);
  const [importResult, setImportResult] = useState(null);
  const [selected, setSelected] = useState(() => new Set());

  const load = useCallback(async () => {
    try {
      const d = await api.listAutoBrowseLinks();
      setLinks(Array.isArray(d.links) ? d.links : []);
      setGroups(Array.isArray(d.groups) ? d.groups : []);
    } catch (e) {
      notify?.(e.message || String(e), false);
    }
  }, [notify]);

  useEffect(() => { load(); }, [load]);

  // 分组被删空后（当前筛选分组不在汇总里）自动回到「全部」
  useEffect(() => {
    if (filter && !groups.some((g) => g.name === filter)) setFilter('');
  }, [groups, filter]);

  const visible = useMemo(
    () => (filter ? links.filter((l) => l.taskGroup === filter) : links),
    [links, filter]
  );

  const shownSelected = useMemo(
    () => visible.filter((l) => selected.has(l.id)).length,
    [visible, selected]
  );

  const doImport = async () => {
    const group = impGroup.trim();
    if (!group) return notify?.('请填写任务分组（如 A / B / C）', false);
    if (!impText.trim()) return notify?.('请粘贴至少一条网址（每行一条）', false);
    setBusy(true);
    setImportResult(null);
    try {
      const r = await api.importAutoBrowseLinks({ group, urls: impText });
      setImportResult(r);
      const parts = [`新增 ${r.added} 条`];
      if (r.skipped) parts.push(`重复跳过 ${r.skipped} 条`);
      if (r.invalid) parts.push(`无效 ${r.invalid} 条`);
      notify?.(`分组 ${group}：${parts.join('，')}`, r.added > 0 || r.skipped > 0);
      if (r.added > 0) setImpText('');
      await load();
    } catch (e) {
      notify?.(e.message || String(e), false);
    } finally {
      setBusy(false);
    }
  };

  const toggleEnabled = async (l) => {
    try {
      await api.updateAutoBrowseLink(l.id, { enabled: l.enabled === false });
      await load();
    } catch (e) {
      notify?.(e.message || String(e), false);
    }
  };

  const removeOne = (l) => {
    const run = async () => {
      try {
        await api.deleteAutoBrowseLink(l.id);
        setSelected((s) => { const n = new Set(s); n.delete(l.id); return n; });
        await load();
        notify?.('已删除');
      } catch (e) { notify?.(e.message || String(e), false); }
    };
    if (requestConfirm) requestConfirm(`删除分组 ${l.taskGroup} 的链接：\n${l.url}`, run, '删除');
    else run();
  };

  const removeSelected = () => {
    const ids = visible.filter((l) => selected.has(l.id)).map((l) => l.id);
    if (!ids.length) return notify?.('请先勾选要删除的链接', false);
    const run = async () => {
      try {
        const r = await api.bulkDeleteAutoBrowseLinks({ ids });
        setSelected(new Set());
        await load();
        notify?.(`已删除 ${r.removed} 条`);
      } catch (e) { notify?.(e.message || String(e), false); }
    };
    if (requestConfirm) requestConfirm(`删除选中的 ${ids.length} 条链接？`, run, '删除');
    else run();
  };

  const resetCounts = (group) => {
    const run = async () => {
      try {
        const r = await api.resetAutoBrowseCounts(group ? { group } : {});
        await load();
        notify?.(`已重置 ${r.changed} 条链接的访问计数`);
      } catch (e) { notify?.(e.message || String(e), false); }
    };
    const label = group ? `分组 ${group}` : '全部';
    if (requestConfirm) requestConfirm(`将${label}链接的访问次数清零？`, run, '重置');
    else run();
  };

  const toggleSelectAll = () => {
    const ids = visible.map((l) => l.id);
    const allSelected = ids.length > 0 && ids.every((id) => selected.has(id));
    setSelected((s) => {
      const n = new Set(s);
      if (allSelected) ids.forEach((id) => n.delete(id));
      else ids.forEach((id) => n.add(id));
      return n;
    });
  };

  const totalVisits = visible.reduce((a, l) => a + (Number(l.visitCount) || 0), 0);
  const allShownSelected = visible.length > 0 && visible.every((l) => selected.has(l.id));

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-slate-100">任务链接池</h2>
          <p className="text-xs text-slate-500 mt-1 leading-relaxed">
            启动环境时，从每个选中的任务分组各抽 1 条链接（组内访问次数最少者优先，自动均衡），
            随机排序后在同一个标签页依次访问，单页停留 30–60 秒并周期性平滑滚动。
          </p>
        </div>
        <button onClick={load} className="text-xs px-3 py-1.5 rounded bg-edge hover:bg-slate-700 text-slate-300 shrink-0">刷新</button>
      </div>

      {/* 批量导入 */}
      <div className="border border-edge rounded-lg p-4 bg-panel/40 space-y-3">
        <div className="text-sm font-semibold text-slate-200">批量导入网址</div>
        <div className="flex flex-wrap items-end gap-3">
          <label className="block">
            <div className="text-xs text-slate-400 mb-1">任务分组</div>
            <input
              className="inp w-40"
              list="linkpool-group-options"
              placeholder="如 A / B / C"
              value={impGroup}
              onChange={(e) => setImpGroup(e.target.value)}
            />
            <datalist id="linkpool-group-options">
              {groups.map((g) => <option key={g.name} value={g.name} />)}
            </datalist>
          </label>
          <div className="text-xs text-slate-500 pb-2">可输入新分组名创建分组（支持任意名称）</div>
        </div>
        <textarea
          className="inp w-full font-mono text-xs"
          rows={5}
          placeholder={'每行一条网址，例如：\nhttps://example.com/page-a\nhttps://example.com/page-b'}
          value={impText}
          onChange={(e) => setImpText(e.target.value)}
        />
        <div className="flex items-center gap-3">
          <button
            onClick={doImport}
            disabled={busy}
            className="px-4 py-2 rounded bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-sm text-white"
          >
            {busy ? '导入中…' : '导入到该分组'}
          </button>
          <div className="text-xs text-slate-500">自动过滤空行；仅接受 http:// 或 https://；同组内重复链接自动跳过。</div>
        </div>
        {importResult && (
          <div className="text-xs text-slate-400 bg-raised rounded p-2 leading-relaxed">
            最近一次导入：新增 <span className="text-emerald-400">{importResult.added}</span> 条
            {importResult.skipped ? `，重复跳过 ${importResult.skipped} 条` : ''}
            {importResult.invalid ? `，无效 ${importResult.invalid} 条` : ''}
            {importResult.errors && importResult.errors.length > 0 && (
              <div className="mt-1 text-amber-400 break-all">无效行：{importResult.errors.slice(0, 5).join('、')}</div>
            )}
          </div>
        )}
      </div>

      {/* 分组筛选 */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => setFilter('')}
          className={`px-3 py-1.5 rounded text-xs border ${filter === '' ? 'border-sky-500 text-sky-400 bg-sky-500/10' : 'border-edge text-slate-400 hover:text-slate-200'}`}
        >
          全部（{links.length}）
        </button>
        {groups.map((g) => (
          <button
            key={g.name}
            onClick={() => setFilter(g.name)}
            className={`px-3 py-1.5 rounded text-xs border ${filter === g.name ? 'border-sky-500 text-sky-400 bg-sky-500/10' : 'border-edge text-slate-400 hover:text-slate-200'}`}
          >
            {g.name}（{g.total} · 启用 {g.enabled} · 访问 {g.visits}）
          </button>
        ))}
      </div>

      {/* 操作条 */}
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={removeSelected} disabled={shownSelected === 0}
          className="px-3 py-1.5 rounded text-xs bg-edge hover:bg-red-900/40 text-slate-300 disabled:opacity-40">
          删除所选{shownSelected ? `（${shownSelected}）` : ''}
        </button>
        <button onClick={() => resetCounts(filter || null)}
          className="px-3 py-1.5 rounded text-xs bg-edge hover:bg-slate-700 text-slate-300">
          一键重置计数{filter ? `（分组 ${filter}）` : '（全部）'}
        </button>
        <div className="text-xs text-slate-500 ml-auto">当前显示 {visible.length} 条 · 累计访问 {totalVisits} 次</div>
      </div>

      {/* 列表 */}
      <div className="border border-edge rounded-lg overflow-hidden">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-slate-500 border-b border-edge bg-panel/60">
              <th className="text-left px-3 py-2 w-8">
                <input type="checkbox" checked={allShownSelected} onChange={toggleSelectAll} className="accent-sky-500" />
              </th>
              <th className="text-left px-3 py-2 w-16">分组</th>
              <th className="text-left px-3 py-2">网址</th>
              <th className="text-right px-3 py-2 w-24">访问次数</th>
              <th className="text-left px-3 py-2 w-32">最后访问</th>
              <th className="text-center px-3 py-2 w-16">启用</th>
              <th className="text-right px-3 py-2 w-16">操作</th>
            </tr>
          </thead>
          <tbody>
            {visible.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-8 text-center text-slate-600">
                  还没有链接 —— 在上方选择分组并粘贴网址批量导入
                </td>
              </tr>
            )}
            {visible.map((l) => (
              <tr key={l.id} className="border-b border-edge/60 last:border-b-0 hover:bg-panel/40">
                <td className="px-3 py-2">
                  <input
                    type="checkbox"
                    checked={selected.has(l.id)}
                    onChange={(e) => setSelected((s) => {
                      const n = new Set(s);
                      if (e.target.checked) n.add(l.id); else n.delete(l.id);
                      return n;
                    })}
                    className="accent-sky-500"
                  />
                </td>
                <td className="px-3 py-2">
                  <span className="px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-400">{l.taskGroup}</span>
                </td>
                <td className="px-3 py-2">
                  <a href={l.url} target="_blank" rel="noreferrer" title={l.url}
                    className="text-slate-300 hover:text-sky-400 break-all line-clamp-2">{l.url}</a>
                </td>
                <td className="px-3 py-2 text-right tabular-nums text-slate-300">{Number(l.visitCount) || 0}</td>
                <td className="px-3 py-2 text-slate-500">{fmtWhen(l.lastVisitedAt)}</td>
                <td className="px-3 py-2 text-center">
                  <input
                    type="checkbox"
                    checked={l.enabled !== false}
                    onChange={() => toggleEnabled(l)}
                    className="accent-emerald-500"
                    title={l.enabled !== false ? '启用中（点击关闭）' : '已停用（点击启用）'}
                  />
                </td>
                <td className="px-3 py-2 text-right">
                  <button onClick={() => removeOne(l)} className="text-slate-500 hover:text-red-400">删除</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
