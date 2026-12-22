'use client';

import { useRef, useState } from 'react';
import { episodeLabel } from '@/lib/episode-label';
import { nextSelection, planDownloads } from '@/lib/download-selection';
import type { AddDownloadPayload } from './download-manager';

export function DownloadSelection({ payload, existing, onStart, onClose }: {
  payload: AddDownloadPayload;
  existing: Set<string>;
  onStart: (indices: number[]) => Promise<void>;
  onClose: () => void;
}) {
  const episodes = payload.episodes?.length ? payload.episodes : [payload];
  const current = payload.current ?? 0;
  const [selected, select] = useState(() => [current]);
  const [busy, setBusy] = useState(false);
  const anchor = useRef(current);
  const dragging = useRef(false);
  const plan = planDownloads(episodes, selected, existing);
  const valid = plan.filter(row => !row.reason);
  const range = (i: number) => episodes.flatMap((_, n) =>
    n >= Math.min(i, anchor.current) && n <= Math.max(i, anchor.current) ? [n] : []);
  return <section className="space-y-4 text-content">
    <h3>{payload.workTitle ?? payload.title}</h3>
    <p className="text-xs text-muted">{payload.sourceKey || '当前片源'} · {payload.format ?? 'MP4'} · 大小未知</p>
    {episodes.length > 1 && <fieldset disabled={busy} className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {[3, 5, 10].map(n => <button key={n} className="btn-ghost btn-sm"
          onClick={() => select(nextSelection(episodes, current, n))}>接下来 {n} 集</button>)}
        <button className="btn-ghost btn-sm" onClick={() => select(episodes.flatMap((e, i) => e.watched ? [] : [i]))}>全部未看</button>
        <button className="btn-ghost btn-sm" onClick={() => select(episodes.map((_, i) => i))}>全选</button>
        <button className="btn-ghost btn-sm" onClick={() => select([])}>清空</button>
      </div>
      <div className="grid grid-cols-5 gap-2 max-h-64 overflow-auto select-none" onPointerUp={() => { dragging.current = false; }}>
        {episodes.map((ep, i) => <button key={i} aria-pressed={selected.includes(i)} title={ep.title}
          className="p-2 text-xs rounded bg-chip aria-pressed:bg-accent aria-pressed:text-black"
          onPointerDown={e => {
            if (e.button !== 0) return;
            dragging.current = true;
            if (!e.shiftKey) anchor.current = i;
          }}
          onPointerEnter={e => { if (dragging.current && e.buttons === 1) select(range(i)); }}
          onClick={e => {
            if (e.shiftKey) select(range(i));
            else {
              anchor.current = i;
              select(selected.includes(i) ? selected.filter(n => n !== i) : [...selected, i]);
            }
          }}>{episodeLabel(i,ep.episodeLabel,ep.binding)}{existing.has(ep.url) ? ' · 已有' : !ep.url ? ' · 缺源' : ''}</button>)}
      </div>
    </fieldset>}
    <p className="text-sm">选中 {plan.length} 项，新增 {valid.length} 项。开始后逐项选择保存位置，取消的项目不会入队。</p>
    <ul className="text-xs space-y-1 max-h-44 overflow-auto">{plan.map(row =>
      <li key={row.index}>{row.episode.title} {row.reason && ' · 跳过，' + row.reason}</li>)}</ul>
    <div className="flex gap-3">
      <button className="btn-primary" disabled={busy || !valid.length} onClick={() => {
        setBusy(true);
        void onStart(valid.map(row => row.index)).finally(() => setBusy(false));
      }}>开始下载</button>
      <button className="btn-ghost" disabled={busy} onClick={onClose}>取消</button>
    </div>
  </section>;
}
