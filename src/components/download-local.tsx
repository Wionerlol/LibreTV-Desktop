'use client';

import { useEffect, useRef, useState } from 'react';
import type { DownloadTaskEntry } from '@/lib/db';
import { getDesktopDownloadBridge } from '@/lib/desktop-download-target';
import { startViewing, type Viewing } from '@/lib/viewing';
import { verifiedDownloadInput, type DownloadOrigin } from '@/lib/download-selection';

export type { DownloadOrigin } from '@/lib/download-selection';

export type SavedDownload = DownloadTaskEntry & { origin?: DownloadOrigin };

export function LocalPlayer({ task, selected, onBack, backLabel = '返回下载', onOnline }: {
  task: SavedDownload; selected?: Viewing; onBack: () => void; backLabel?: string; onOnline?: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState('');
  const [independent, setIndependent] = useState(false);
  const [ready, setReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const bridge = getDesktopDownloadBridge();
    const element = video.current;
    if (!bridge?.play || !element) return;
    let stopped = false;
    let id: string | null = null;
    let detach: (() => Promise<void>) | undefined;
    const load = async () => {
      setError('');
      setReady(false);
      id = await bridge.play!(task.id, attempt > 0);
      if (!id) {
        if (!stopped) setError('已取消定位，原记录仍保留');
        return;
      }
      if (stopped) return bridge.release?.(id);
      const independent = selected?.sourceKey==='local';
      const input = independent ? undefined : await verifiedDownloadInput(task,selected);
      if (selected && (independent ? selected.vodId!==task.id : !input))
        throw Error('所选位置已变化，请返回重新核对');
      if (stopped) return;
      setIndependent(!input);
      const session = startViewing({...(input ?? {
        sourceKey: 'local', vodId: task.id, title: task.title, mediaUrl: task.id, episodeIndex: 0, totalEpisodes: 1,
        expectedOrigin:selected?.origin, expectedTimeline:selected?.timeline,
      }),localTaskId:task.id},'resume',selected?.id);
      const position = await session.restore();
      if(selected && position!==selected.playbackPosition)throw Error('所选位置已变化，请返回重新核对');
      if (stopped) return;
      document.querySelectorAll('video').forEach(item => { if (item !== element) item.pause(); });
      element.onloadedmetadata = () => {
        if (stopped) return;
        if(selected && position>=element.duration){
          setError('所选位置超出本地文件时长，请返回核对版本');
          return;
        }
        if (position > 0 && position < element.duration) element.currentTime = position;
        detach = session.attach(element, () => setError('观看位置无法保存，请检查本地存储'));
        setReady(true);
        void element.play().catch(() => { /* User can use native controls. */ });
      };
      element.onerror = () => setError(element.error?.code === 2
        ? '无法读取本地文件，请检查磁盘连接或重新定位'
        : '无法解码本地视频，请选择其他版本或重新下载');
      element.src = '/api/local-download/' + id;
    };
    // Strict Mode remount must not open two native handles.
    const timer = setTimeout(() => void load().catch(err => {
      if (!stopped) setError(err instanceof Error ? err.message.split('Error: ').at(-1)! : '读取失败，请重新定位');
    }), 0);
    return () => {
      stopped = true;
      clearTimeout(timer);
      element.onloadedmetadata = element.onerror = null;
      element.pause();
      void detach?.();
      element.removeAttribute('src');
      element.load();
      if (id) void bridge.release?.(id).catch(() => {});
    };
  }, [task, selected, attempt]);

  return <section className="space-y-3">
    <button className="btn-ghost" onClick={onBack}>{backLabel}</button>
    {onOnline && <button className="btn-ghost" onClick={onOnline}>改用在线播放</button>}
    <h3 className="text-content">{task.title}</h3>
    {independent && <p className="text-xs text-muted">无法确认与在线版本的对应关系，本地进度单独保存。</p>}
    <video controls ref={video} className="w-full aspect-video bg-black rounded-xl" />
    {!ready && !error && <p role="status">正在核对本地文件…</p>}
    {error && <p role="alert" className="text-sm">{error}</p>}
    {error && <button className="btn-ghost" onClick={() => setAttempt(n => n + 1)}>重新定位原文件</button>}
  </section>;
}
