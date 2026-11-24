import React, { useCallback, useEffect, useRef, useState } from 'react';
import { toastBus, applyIncoming } from '../lib/toastBus.mjs';

// C41 —— Toast 宿主：堆叠渲染总线广播的通知（最多 maxVisible 条）。
// 与旧实现的关键差异：每条 toast 拥有独立 timer（id 索引），先发的 timer
// 不再清掉后发的通知；组件卸载时 cleanup 清掉全部 timer（无卸载后 setState）。
//
// C218 —— 正向反馈增强（只做增强，不改既有 103 处调用的观感）：
//   1) 位置改为右上角（原右下角会被控制台底部的操作区/日志抽屉压住）；
//   2) 支持第二行 detail（如「已自动优化对齐：时区 … | 语言 … | 坐标已同步」），
//      无 detail 的通知渲染形状与改造前完全一致（单行、同样内边距）；
//   3) 支持单条自定义停留时长（item.durationMs），缺省仍取宿主 durationMs；
//   4) 增加手动关闭按钮（×），关闭时连同该条 timer 一起清掉。
export default function ToastHost({ bus = toastBus, durationMs = 2500, maxVisible = 4 }) {
  const [items, setItems] = useState([]);
  const timersRef = useRef(new Map());

  // C218：手动关闭。必须同时清 timer——否则被关闭的那条会在原定时点再触发一次
  // setItems 过滤（虽无副作用，但会延迟 timersRef 回收，长期运行累积泄漏）。
  const dismiss = useCallback((id) => {
    const t = timersRef.current.get(id);
    if (t) {
      clearTimeout(t);
      timersRef.current.delete(id);
    }
    setItems((prev) => prev.filter((x) => x.id !== id));
  }, []);

  useEffect(() => {
    const unsub = bus.subscribe((item) => {
      setItems((prev) => applyIncoming(prev, item, maxVisible));
      const t = setTimeout(() => {
        timersRef.current.delete(item.id);
        setItems((prev) => prev.filter((x) => x.id !== item.id));
      }, Number.isFinite(item.durationMs) ? item.durationMs : durationMs);
      timersRef.current.set(item.id, t);
    });
    return () => {
      unsub();
      for (const t of timersRef.current.values()) clearTimeout(t);
      timersRef.current.clear();
    };
  }, [bus, durationMs, maxVisible]);

  if (items.length === 0) return null;
  return (
    <div className="fixed top-5 right-5 z-50 flex flex-col gap-2 items-end">
      {items.map((t) => (
        <div
          key={t.id}
          className={`relative max-w-sm px-4 py-3 pr-9 rounded-lg shadow-lg text-white text-sm ${t.ok ? 'bg-emerald-600' : 'bg-rose-600'}`}
        >
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => dismiss(t.id)}
            className="absolute top-1.5 right-2 leading-none text-base text-white/70 hover:text-white"
          >
            ×
          </button>
          <div className="font-medium leading-snug break-words">{t.msg}</div>
          {t.detail ? (
            <div className="mt-1 text-xs leading-relaxed text-white/90 break-words">{t.detail}</div>
          ) : null}
        </div>
      ))}
    </div>
  );
}
