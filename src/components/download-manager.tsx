'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { DownloadSelection } from './download-selection';
import { LocalPlayer, type SavedDownload } from './download-local';
import { episodeLabel } from '@/lib/episode-label';
import { projectMarks, markIdentitiesFor } from '@/lib/released';
import { readLibrary, seasonEntry } from '@/lib/library';
import { projectViewings, mediaMatches, resolveMediaOrigin, timeline, viewingDb, type MediaProof } from '@/lib/viewing';
import { downloadProgress, sameDownload, verifiedDownloadInput, type DownloadEpisode } from '@/lib/download-selection';
import { Drawer } from './drawer';
import { Icon } from './icon';
import { useToast } from './toast';
import { db, type DownloadTaskEntry } from '@/lib/db';
import {
  PauseResumeController,
  clearDownloadChunks,
  runDownloadJob,
  supportsChunkCache,
  type DownloadProgress,
} from '@/lib/m3u8-downloader';
import { loadDownloadSettings, saveDownloadSettings } from '@/lib/download-settings';
import { detectSavingCapability, pickSaveTarget, UserCancelledError, type SaveTarget } from '@/lib/download-saver';
import { Switch } from './settings-shared';
import { getDesktopDownloadBridge } from '@/lib/desktop-download-target';

/**
 * 全局下载管理器（UI 采用本站 Drawer 模式）：
 * - 入口：header 下载图标 + 播放页「下载本集」（均派发 window 事件）；
 * - 并发：全局最多同时进行 3 个任务，其余排队（waiting）；
 * - 断点：已下载分片写入 Cache Storage（网络层断点）；
 *   保存目标（FS Access / 内存）活不过页面刷新，恢复时由用户点击「继续」重新选择。
 */

const MAX_CONCURRENT_DOWNLOADS = 3;
/** 进度落库节流间隔：整集动辄上千分片，逐片「写库 + 全量查询 + setState」会把长任务页面拖垮 */
const PROGRESS_PERSIST_INTERVAL_MS = 1000;
const ADD_TASK_EVENT = 'libretv:add-download';
const SHOW_MANAGER_EVENT = 'libretv:show-download-manager';
export const DOWNLOADS_UPDATED_EVENT = 'libretv:downloads-updated';

export interface AddDownloadPayload extends DownloadEpisode {
  episodes?: DownloadEpisode[];
  proof?: MediaProof;
  trial?: boolean;
  current?: number;
  sourceKey?: string;
  vodId?: string;
  pic?: string;
  workTitle?: string;
  url: string;
  title: string;
  format?: 'TS' | 'MP4';
}

/** 运行中的任务句柄（不进持久化） */
interface RunningHandle {
  abort: AbortController;
  pause: PauseResumeController;
  job?: Promise<void>;
}

export function DownloadManager({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const { toast } = useToast();
  const [tasks, setTasks] = useState<SavedDownload[]>([]);
  const [local, setLocal] = useState<SavedDownload>();
  const [selection, setSelection] = useState<AddDownloadPayload>();
  const [filter, setFilter] = useState('全部');
  const [saving, setSaving] = useState(new Set<string>());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const pending = useRef(new Set<SavedDownload>());
  const selectionVersion = useRef(0);
  const close = useCallback(() => {
    selectionVersion.current++;
    if (local) setLocal(undefined);
    else {
      setSelection(undefined);
      onClose();
    }
  }, [local, onClose]);
  const [capability, setCapability] = useState<ReturnType<typeof detectSavingCapability>>('memory');
  const [chunkCache, setChunkCache] = useState(true);
  const [proxy, setProxy] = useState(false);
  const running = useRef(new Map<string, RunningHandle>());
  const queuedTargets = useRef(new Map<string, SaveTarget>());
  const pickingTargets = useRef(new Set<string>());
  const removing = useRef(new Set<string>());

  const refresh = useCallback(() => {
    void db.downloads.orderBy('createdAt').reverse().toArray().then((entries) => {
      window.dispatchEvent(new CustomEvent(DOWNLOADS_UPDATED_EVENT, { detail: {
        active: entries.filter(t => running.current.has(t.id) || queuedTargets.current.has(t.id)).length,
        attention: entries.some(t => t.status !== 'completed' && !running.current.has(t.id) && !queuedTargets.current.has(t.id)),
      } }));
      setTasks(entries.map((entry) => (entry.status === 'downloading' || entry.status === 'waiting') && !running.current.has(entry.id) && !queuedTargets.current.has(entry.id)
        ? { ...entry, status: 'paused' } : entry));
    });
  }, []);

  const updateEntry = useCallback(async (id: string, patch: Partial<DownloadTaskEntry>) => {
    await db.downloads.update(id, { ...patch, updatedAt: Date.now() });
    refresh();
  }, [refresh]);

  // 下载设置在挂载时读取：抽屉关闭时 header / 播放页也会派发入队事件，
  // 若只在打开抽屉时才读，关闭状态下加入的任务会漏掉用户的中转偏好
  useEffect(() => {
    setProxy(loadDownloadSettings().proxy);
  }, []);

  useEffect(() => {
    const bridge = getDesktopDownloadBridge();
    if (!bridge?.reconcile) return;
    let disposed = false;
    void bridge.reconcile().then(async (recoveries) => {
      if (disposed || recoveries.length === 0) return;
      await db.transaction('rw', db.downloads, async () => {
        for (const recovery of recoveries) {
          const id = recovery.taskId;
          const entry = await db.downloads.get(id);
          if (!entry || disposed || running.current.has(id) || queuedTargets.current.has(id) ||
              pickingTargets.current.has(id) || removing.current.has(id)) continue;
          const blocked = recovery.status === 'needs_reconcile';
          if (entry.status === 'completed' && !blocked) continue;
          const status = recovery.status === 'completed' ? 'completed' : blocked ? 'error' : 'paused';
          if (entry.status === status && !!entry.desktopRecoveryBlocked === blocked) continue;
          await db.downloads.update(id, {
            status, desktopRecoveryBlocked: blocked, updatedAt: Date.now(),
            ...(status === 'completed' ? { finished: entry.total, errorNum: 0 } : {}),
          });
        }
      });
      if (!disposed) refresh();
    }).catch(() => {
      if (!disposed) toast('无法核对桌面下载记录，请检查本地存储', 'error');
    });
    return () => { disposed = true; };
  }, [refresh, toast]);

  // —— 任务启动：选目标 → runDownloadJob ——
  const startTask = useCallback(
    async (entry: DownloadTaskEntry, handle: RunningHandle, target: SaveTarget) => {
      const { abort, pause } = handle;

      // 进度：UI 走本地 state 实时刷新，落库按固定间隔节流。整集动辄上千分片，
      // 逐片 updateEntry（写库 + 全量查询 + setState）会让页面越下越卡，
      // 极端情况下长任务被浏览器判定为无响应
      let lastPersistAt = 0;
      const onProgress = (p: DownloadProgress) => {
        if (abort.signal.aborted) return;
        const status = pause.getPaused() ? 'paused' : 'downloading';
        setTasks((prev) => prev.map((t) => (t.id === entry.id ? { ...t, finished: p.current, total: p.total, status } : t)));
        const now = Date.now();
        // 写出状态切换时刷新进度，状态本身由任务控制函数持久化
        if (p.status === 'downloading' && now - lastPersistAt < PROGRESS_PERSIST_INTERVAL_MS) return;
        lastPersistAt = now;
        void db.downloads.update(entry.id, { finished: p.current, total: p.total, updatedAt: now });
      };

      let saved = false;
      try {
        await updateEntry(entry.id, { status: 'downloading' });
        abort.signal.throwIfAborted();
        const output: SaveTarget = {
          ...target,
          async close() {
            setSaving(prev => new Set(prev).add(entry.id));
            await target.close();
          },
        };
        await runDownloadJob({
          taskId: entry.id, url: entry.url, title: entry.title, format: entry.format,
          signal: abort.signal, pause, target: output, onProgress, proxy: loadDownloadSettings().proxy,
        });
        abort.signal.throwIfAborted();
        saved = true;
        await updateEntry(entry.id, { status: 'completed' });
        await clearDownloadChunks(entry.id);
        toast(`《${entry.title}》下载完成`, 'success');
      } catch (err) {
        if (abort.signal.aborted) return;
        const message = err instanceof Error ? err.message : '未知错误';
        setErrors(prev => ({ ...prev, [entry.id]: message }));
        await updateEntry(entry.id, { status: 'error' });
        toast(`《${entry.title}》下载失败：${message}`, 'error');
      } finally {
        try {
          if (!saved) await target.abort();
        } finally {
          setSaving(prev => {
            const next = new Set(prev);
            next.delete(entry.id);
            return next;
          });
          running.current.delete(entry.id);
          refresh();
        }
      }
    },
    [refresh, toast, updateEntry]
  );

  // —— 全局并发调度 ——
  const scheduleNext = useCallback(function schedule() {
    if (running.current.size >= MAX_CONCURRENT_DOWNLOADS) return;
    void db.downloads.orderBy('createdAt').toArray().then((entries) => {
      for (const entry of entries) {
        if (running.current.size >= MAX_CONCURRENT_DOWNLOADS) break;
        if (entry.status !== 'waiting' || running.current.has(entry.id) || removing.current.has(entry.id)) continue;
        const target = queuedTargets.current.get(entry.id);
        // 重启后的队列需从「继续」重选位置，绝不在无目标时开始请求。
        if (!target) continue;
        queuedTargets.current.delete(entry.id);
        const handle: RunningHandle = { abort: new AbortController(), pause: new PauseResumeController() };
        running.current.set(entry.id, handle);
        handle.job = startTask(entry, handle, target).catch(() => {
          toast('下载任务状态无法保存，请检查本地存储', 'error');
        }).finally(schedule);
      }
    }).catch(() => toast('无法读取下载队列，请检查本地存储', 'error'));
  }, [startTask, toast]);

  const add = useCallback(async (detail: AddDownloadPayload, index: number) => {
    const episode = detail.episodes?.[index] ?? detail;
    const format = detail.format ?? 'MP4';
    const id = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const desktop = !!getDesktopDownloadBridge();
    // Browser save pickers require the original click stack.
    const webOrigin = !desktop && detail.sourceKey && detail.vodId &&
      detail.episodes?.filter(item => item.url === episode.url).length === 1 ? {
        sourceKey: detail.sourceKey, vodId: detail.vodId, title: detail.workTitle ?? detail.title,
        episodeIndex: index, episodeLabel: episode.episodeLabel, totalEpisodes: detail.episodes.length,
        proof: detail.proof, independent: detail.trial,
      } : undefined;
    const entry: SavedDownload = {
      id, url: episode.url, title: episode.title, format,
      status: 'waiting', finished: 0, total: 0, errorNum: 0,
      createdAt: Date.now(), updatedAt: Date.now(),
      origin: episode.origin ?? webOrigin,
    };
    if ([...pending.current].some(task => entry.origin ? sameDownload(task,entry) :
      !task.origin && task.url === entry.url)) return;
    pending.current.add(entry);
    let target: SaveTarget | undefined;
    try {
      if (desktop && await db.downloads.filter(t => sameDownload(t,entry)).first()) {
        toast('此版本已有下载记录，请在下载管理中查看', 'info');
        return;
      }
      target = await pickSaveTarget(`${entry.title}.${format.toLowerCase()}`, { taskId: id });
      if (desktop && entry.origin && !entry.origin.independent && !await verifiedDownloadInput(entry)) {
        throw new Error('版本或关联已变化，请重新核对下载范围');
      }
      await db.downloads.add(entry);
      queuedTargets.current.set(id, target);
      refresh();
      scheduleNext();
      if (!detail.episodes || detail.episodes.length <= 1) toast('已加入下载队列', 'success');
    } catch (err) {
      await target?.abort();
      if (err instanceof UserCancelledError) toast('已取消下载', 'info');
      else toast(err instanceof Error ? err.message : '无法加入下载队列，请检查保存位置和本地存储', 'error');
    } finally {
      pending.current.delete(entry);
    }
  }, [refresh, scheduleNext, toast]);

  useEffect(() => {
    const onAdd = (e: Event) => {
      const detail = (e as CustomEvent<AddDownloadPayload>).detail;
      if (!detail?.url || !detail?.title) return;
      if (!getDesktopDownloadBridge()) {
        if (!supportsChunkCache()) toast('当前环境不支持下载缓存（需通过 HTTPS 访问），无法下载', 'error');
        else void add(detail, detail.current ?? 0);
        return;
      }
      const version = ++selectionVersion.current;
      const prepare = async () => {
        if (!detail.sourceKey || !detail.vodId || !detail.episodes?.length) return detail;
        const episodeUrls = detail.episodes.map(item => item.url);
        const [facts, rules] = await viewingDb.transaction('r', viewingDb.facts, viewingDb.rules,
          () => Promise.all([viewingDb.facts.toArray(), viewingDb.rules.toArray()]));
        const rows = projectViewings(facts,rules);
        const revisions = new Map(rules.map(rule => [rule.origin, rule.revisions.at(-1)]));
        const inputs = detail.episodes.map((ep, i) => ({
          sourceKey: detail.sourceKey!, vodId: detail.vodId!, title: detail.workTitle ?? detail.title,
          episodeIndex: i, totalEpisodes: episodeUrls.length, episodeLabel: ep.episodeLabel, proof: detail.proof,
        }));
        const origins = await Promise.all(inputs.map((input, i) => resolveMediaOrigin({
          ...input, mediaUrl: episodeUrls[i], episodeUrls,
        }, rows)));
        const library = readLibrary();
        const sourceId = JSON.stringify([detail.sourceKey,detail.vodId]);
        const entry = seasonEntry(library,sourceId);
        const source = entry?.markIdentities ? projectMarks(entry,origins,
          await markIdentitiesFor(sourceId,detail.proof,inputs.map(ep=>ep.episodeLabel),origins,
            origins.map(o=>revisions.get(o)?.target))) : entry;
        // Legacy progress may predate per-playback evidence. A confirmed
        // catalog association can still rule out a recycled provider ID.
        const known = library.sources?.[sourceId]?.proof;
        const conflict = known && !mediaMatches({
          title: known.title, proof: { year: known.year?.toString(), director: known.directors },
        }, { title: detail.workTitle ?? detail.title, proof: detail.proof });
        const progress = downloadProgress(rows,library);
        const episodes = detail.episodes.map((ep, i) => {
          const independent = !!detail.trial || !!conflict || episodeUrls.indexOf(ep.url) !== episodeUrls.lastIndexOf(ep.url);
          const revision = independent ? undefined : revisions.get(origins[i]);
          const binding = revision?.target;
          const key = revision?.shared?.key ?? timeline(origins[i],binding);
          const title = detail.workTitle && episodeUrls.length > 1
            ? detail.workTitle + ' ' + episodeLabel(i, ep.episodeLabel, binding) : ep.title;
          const origin = { ...inputs[i], binding, expectedOrigin: origins[i], expectedTimeline: key, independent };
          const current = independent ? { watched: false, inProgress: false } :
            progress(key,origins[i],binding === null ? undefined : source);
          return { ...ep, binding, title, origin, ...current };
        });
        return { ...detail, episodes };
      };
      void prepare().then(async result => {
        const entries = await db.downloads.toArray();
        if (version !== selectionVersion.current) return;
        setTasks(entries);
        setSelection(result);
        requestShowDownloadManager();
      }).catch(() => toast('无法读取下载或观看记录，请检查本地存储', 'error'));
    };
    window.addEventListener(ADD_TASK_EVENT, onAdd);
    return () => window.removeEventListener(ADD_TASK_EVENT, onAdd);
  }, [add, toast]);

  // 抽屉打开时：刷新保存能力与任务列表，并启动排队中的任务
  useEffect(() => {
    if (!isOpen) return;
    setCapability(detectSavingCapability());
    setChunkCache(supportsChunkCache());
    // 顺带重读下载设置：多标签页下另一处改了开关也能同步过来
    setProxy(loadDownloadSettings().proxy);
    refresh();
    scheduleNext();
  }, [isOpen, refresh, scheduleNext]);

  const onToggleProxy = (next: boolean) => {
    // 以落库结果为准回写 state：存储不可用（隐私模式）时 UI 不能假装已保存
    setProxy(saveDownloadSettings({ proxy: next }).proxy);
    toast(
      next ? '已开启下载中转，新任务经服务器转发' : '已关闭下载中转，新任务直连源站',
      'info'
    );
  };

  const onPauseResume = async (entry: DownloadTaskEntry) => {
    if (removing.current.has(entry.id)) return;
    const handle = running.current.get(entry.id);
    if (handle) {
      if (handle.abort.signal.aborted) return;
      if (handle.pause.getPaused()) {
        await updateEntry(entry.id, { status: 'downloading' });
        handle.pause.resume();
      } else {
        handle.pause.pause();
        await updateEntry(entry.id, { status: 'paused' });
      }
      return;
    }
    if (entry.status === 'completed' || entry.desktopRecoveryBlocked || pickingTargets.current.has(entry.id)) return;
    if (queuedTargets.current.has(entry.id)) {
      scheduleNext();
      return;
    }

    pickingTargets.current.add(entry.id);
    let target: SaveTarget | undefined;
    try {
      target = await pickSaveTarget(`${entry.title}.${entry.format.toLowerCase()}`, { taskId: entry.id });
      const updated = await db.downloads.update(entry.id, { status: 'waiting', updatedAt: Date.now() });
      if (updated && !removing.current.has(entry.id)) {
        queuedTargets.current.set(entry.id, target);
        target = undefined;
        refresh();
        scheduleNext();
      }
    } catch (err) {
      if (err instanceof UserCancelledError) toast('已取消', 'info');
      else toast('无法打开保存位置，请重新选择', 'error');
    } finally {
      pickingTargets.current.delete(entry.id);
      await target?.abort();
    }
  };

  const onCancel = async (entry: DownloadTaskEntry) => {
    if (removing.current.has(entry.id)) return;
    removing.current.add(entry.id);
    const handle = running.current.get(entry.id);
    const target = queuedTargets.current.get(entry.id);
    queuedTargets.current.delete(entry.id);
    try {
      handle?.abort.abort();
      handle?.pause.destroy();
      await handle?.job;
      await target?.abort();
      await clearDownloadChunks(entry.id);
      await db.downloads.delete(entry.id);
      refresh();
    } catch {
      toast('无法移除下载任务，请检查本地存储', 'error');
      return;
    } finally {
      removing.current.delete(entry.id);
      scheduleNext();
    }
    // 终态（已完成/失败）删的是记录而非终止任务；文件已保存在用户选择的位置，不受影响
    toast(
      entry.status === 'completed' || entry.status === 'error'
        ? `《${entry.title}》已删除下载记录`
        : `《${entry.title}》已取消下载`,
      'info'
    );
  };

  const statusLabel: Record<DownloadTaskEntry['status'], string> = {
    waiting: '排队中',
    downloading: '下载中',
    paused: '已暂停',
    completed: '已保存',
    error: '失败',
  };

  const visible = tasks.filter(task => {
    const active = running.current.has(task.id) || queuedTargets.current.has(task.id);
    if (filter === '已完成') return task.status === 'completed';
    if (filter === '进行中') return active;
    if (filter === '需处理') return !active && task.status !== 'completed';
    return true;
  });
  const groups = new Map<string, SavedDownload[]>();
  for (const task of visible) {
    const key = task.origin ? JSON.stringify([task.origin.sourceKey, task.origin.vodId]) : task.id;
    groups.set(key, [...groups.get(key) ?? [], task]);
  }
  const existing = new Set<string>();
  for (const ep of selection?.episodes ?? []) {
    if (tasks.some(task => sameDownload(task,ep))) existing.add(ep.origin?.expectedOrigin ?? ep.url);
  }
  return (
    <Drawer open={isOpen} onClose={close} title={selection ? '确认下载' : local ? '本地播放' : '下载管理'}
      width={local ? 'max-w-5xl' : 'max-w-lg'}>
      {selection ? <DownloadSelection key={selectionVersion.current} payload={selection} existing={existing}
        onClose={close} onStart={async indices => {
          for (const index of indices) await add(selection, index);
          setSelection(undefined);
          setFilter('全部');
        }} /> : local ? <LocalPlayer task={local} onBack={close} /> : (
      <div className="space-y-3">
        <div className="flex flex-wrap gap-1">
          {['全部', '进行中', '需处理', '已完成'].map(item =>
            <button className="btn-ghost btn-sm aria-pressed:bg-chip" key={item}
              aria-pressed={filter === item} onClick={() => setFilter(item)}>{item}</button>)}
        </div>
        <details><summary className="text-sm text-muted cursor-pointer">下载设置</summary>
        <div className="card p-3 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm text-content">经服务器中转下载</p>
            <p className="text-xs text-faint">
              直连被跨域 / 防盗链 / 混合内容拦下时开启：整集流量（含分片与密钥）经服务器转发，
              带宽由部署者承担。仅对之后开始的任务生效。
            </p>
          </div>
          <Switch checked={proxy} onChange={onToggleProxy} label="经服务器中转下载" />
        </div>
        <p className="text-xs text-faint">
          保存能力：{capability === 'memory' ? '内存聚合（上限 500 MiB）' : '磁盘直写（边下边存）'}
          {capability === 'native' ? ' · 重启后继续未完成的下载时需重新选择保存位置' : chunkCache ? ' · 支持断点续传' : ' · 当前环境无断点缓存（需 HTTPS 访问）'} ·
          同时进行 {Math.min(running.current.size, MAX_CONCURRENT_DOWNLOADS)}/{MAX_CONCURRENT_DOWNLOADS} 个任务
        </p>
        </details>
        {visible.length === 0 && (
          <div className="py-10 text-center text-sm text-faint">
            {tasks.length ? '此分类暂无任务' : '在作品详情或播放页选择下载，保存后可在这里找回。'}
          </div>
        )}
        {[...groups.entries()].map(([key, group]) => (
          <details key={key} open={group.length === 1} className="space-y-2">
            <summary className="cursor-pointer text-sm text-content">{group[0].origin?.title ?? group[0].title}
              {' · '}已保存 {group.filter(row => row.status === 'completed').length}/{group.length}
              {group.some(row => row.status === 'error') && ' · 有失败项'}
            </summary>
            {group.map(t => (
          <div key={t.id} className="card p-3 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm text-content truncate">{t.title}</p>
                {t.desktopRecoveryBlocked && (
                  <p className="text-xs text-faint">无法确认原文件已完整保存。请检查原保存位置，必要时创建新任务。</p>
                )}
                <p className="text-xs text-faint">
                  {t.format.toUpperCase()} · {saving.has(t.id) ? '正在校验／保存' : t.desktopRecoveryBlocked ? '需核对文件' :
                    capability === 'native' && t.status === 'paused' && !running.current.has(t.id) ? '需确认保存位置，将从头下载' : statusLabel[t.status]}
                  {t.status === 'error' && errors[t.id] && ' · ' + errors[t.id]}
                  {t.status === 'downloading' && t.total > 0 ? ` · ${t.finished}/${t.total} 分片` : ''}
                </p>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                {capability === 'native' && t.status === 'completed' && (
                  <button className="btn-ghost btn-sm" onClick={() => setLocal(t)}>本地播放</button>
                )}
                {t.status === 'downloading' && !saving.has(t.id) && (
                  <button
                    type="button"
                    className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                    onClick={() => void onPauseResume(t)}
                  >
                    暂停
                  </button>
                )}
                {!t.desktopRecoveryBlocked && (t.status === 'paused' || t.status === 'waiting' || t.status === 'error') && (
                  <button
                    type="button"
                    className="px-2 py-1 rounded bg-chip hover:bg-hover text-xs text-content transition-colors"
                    onClick={() => void onPauseResume(t)}
                  >
                    继续
                  </button>
                )}
                <button
                  type="button"
                  disabled={saving.has(t.id)}
                  aria-label={t.status === 'completed' ? '移除记录，保留文件' : '取消下载任务'}
                  className="p-1.5 rounded bg-chip hover:bg-hover text-content transition-colors"
                  onClick={() => void onCancel(t)}
                >
                  <Icon name="close" className="w-4 h-4" />
                </button>
              </div>
            </div>
            {(t.status === 'downloading' || t.status === 'paused' || t.status === 'completed') && t.total > 0 && (
              <div className="h-1.5 rounded-full bg-chip overflow-hidden">
                <div
                  className="h-full bg-accent transition-all"
                  style={{ width: `${t.total > 0 ? Math.min(100, Math.round((t.finished / t.total) * 100)) : 0}%` }}
                />
              </div>
            )}
          </div>
            ))}
          </details>
        ))}
      </div>)}
    </Drawer>
  );
}

/** 播放页等处调用：把一集加入下载队列（必须在用户手势内调用） */
export function enqueueDownload(payload: AddDownloadPayload): void {
  window.dispatchEvent(new CustomEvent(ADD_TASK_EVENT, { detail: payload }));
}

/** header 等处调用：打开下载管理器 */
export function requestShowDownloadManager(): void {
  window.dispatchEvent(new CustomEvent(SHOW_MANAGER_EVENT));
}

/** 全局挂载点：根布局渲染一次，监听打开事件 */
export function GlobalDownloadManager() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onShow = () => setOpen(true);
    window.addEventListener(SHOW_MANAGER_EVENT, onShow);
    return () => window.removeEventListener(SHOW_MANAGER_EVENT, onShow);
  }, []);
  return <DownloadManager isOpen={open} onClose={() => setOpen(false)} />;
}

