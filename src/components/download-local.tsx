'use client';

import { useEffect, useRef, useState } from 'react';
import type { DownloadTaskEntry } from '@/lib/db';
import { getDesktopDownloadBridge } from '@/lib/desktop-download-target';
import { startViewing } from '@/lib/viewing';

export interface DownloadOrigin {
  sourceKey: string;
  vodId: string;
  title: string;
  episodeIndex: number;
  episodeLabel?: string;
  totalEpisodes: number;
}

export type SavedDownload = DownloadTaskEntry & { origin?: DownloadOrigin };

export function LocalPlayer({ task, onBack }: { task: SavedDownload; onBack: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState('');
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
      const session = startViewing(task.origin
        ? { ...task.origin, mediaUrl: task.url, episodeUrls: Object.assign([], { [task.origin.episodeIndex]: task.url }) }
        : { sourceKey: 'local', vodId: task.id, title: task.title, mediaUrl: task.id, episodeIndex: 0, totalEpisodes: 1 });
      const position = await session.restore();
      if (stopped) return;
      document.querySelectorAll('video').forEach(item => { if (item !== element) item.pause(); });
      element.onloadedmetadata = () => {
        if (stopped) return;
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
  }, [task, attempt]);

  return <section className="space-y-3">
    <button className="btn-ghost" onClick={onBack}>返回下载</button>
    <h3 className="text-content">{task.title}</h3>
    <video controls ref={video} className="w-full aspect-video bg-black rounded-xl" />
    {!ready && !error && <p role="status">正在核对本地文件…</p>}
    {error && <p role="alert" className="text-sm">{error}</p>}
    {error && <button className="btn-ghost" onClick={() => setAttempt(n => n + 1)}>重新定位原文件</button>}
  </section>;
}
