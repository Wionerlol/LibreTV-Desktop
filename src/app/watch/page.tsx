'use client';

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
// 播放器（artplayer + hls.js）按需加载：拆出独立 chunk，不占首屏 First Load JS
const PlayerShell = dynamic(() => import('@/components/player-shell').then((m) => m.PlayerShell), {
  ssr: false,
  loading: () => (
    <div className="w-full h-full flex items-center justify-center">
      <Spinner size="lg" />
    </div>
  ),
});
import { EmptyState, LoadingState, Spinner } from '@/components/states';
import { SwitchSourceModal } from '@/components/switch-source';
import { enqueueDownload } from '@/components/download-manager';
import { Icon } from '@/components/icon';
import { useAuth } from '@/components/auth';
import { enabledSource, resolveSource, useAppStore } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import { listViewings, startViewing, viewingOrigin } from '@/lib/viewing';
import { consecutiveEpisodes } from '@/lib/preview';
import { decodePreview } from '@/components/player-preview';
import { buildWatchUrl, cn } from '@/lib/utils';
import { canRecover, failoverCandidates } from '@/lib/player-failover';

/**
 * 播放页（唯一入口，替代旧版 watch.html → player.html 跳转链）。
 * 状态全部由 URL 驱动：/watch?source=xx&id=..&index=..&title=..
 * 集数列表由服务端详情接口获取；进度与历史走 IndexedDB。
 */
export default function WatchPage() {
  return (
    <Suspense>
      <WatchContent />
    </Suspense>
  );
}

function WatchContent() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const store = useAppStore();
  const { verified } = useAuth();

  const sourceKey = searchParams.get('source') || '';
  const vodId = searchParams.get('id') || '';
  const directUrl = searchParams.get('url') || '';
  const titleParam = searchParams.get('title') || '';
  const indexParam = parseInt(searchParams.get('index') || '0', 10) || 0;

  const [reversed, setReversed] = useState(false);
  const [panel, setPanel] = useState<'episodes' | 'source' | 'settings' | null>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [immediate, setImmediate] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [returnTo, setReturnTo] = useState<{ href: string; position: number; sameCut: boolean }>();
  const video = useRef<HTMLVideoElement | null>(null);
  const client = useQueryClient();
  const recovery = useRef<AbortController | null>(null);
  const triedRecovery = useRef(false);
  const pending = useRef<AbortController | null>(null);
  const point = useRef<{ url: string; position?: number; paused: boolean } | null>(null);
  useEffect(() => {
    try { setImmediate(localStorage.getItem('libretv-autoplay') === 'immediate'); }
    catch { setFeedback('未能读取连播偏好'); }
  }, []);

  const source = resolveSource(store, sourceKey, {
    url: searchParams.get('sourceUrl') || undefined,
    detail: searchParams.get('detail') || undefined,
  });

  // 详情查询：无 id（纯直连链接分享）时跳过
  const detailQuery = useQuery({
    queryKey: ['detail', sourceKey, vodId, source?.url],
    queryFn: ({ signal }) => api.detail(vodId, source!, signal),
    enabled: Boolean(source && vodId && verified),
    staleTime: 5 * 60_000,
  });

  const episodes = useMemo(() => detailQuery.data?.episodes ?? [], [detailQuery.data]);
  const videoTitle = titleParam || detailQuery.data?.videoInfo?.title || '未知视频';

  const mode = searchParams.get('mode') || searchParams.get('intent');
  const origin = searchParams.get('origin');
  const initial = Number(searchParams.get('position'));
  // An insertion can change every index. Resolve the original identity before mounting a decoder.
  const identity = useMemo(() => ({ origin, episodes, sourceKey, vodId, title: videoTitle }),
    [origin, episodes, sourceKey, vodId, videoTitle]);
  const [resolved, setResolved] = useState<{ identity: typeof identity; index: number }>();
  useEffect(() => {
    if (!origin || !verified || !episodes.length) return;
    let live = true;
    async function locate() {
      const candidates = [indexParam, ...episodes.map((_, i) => i).filter(i => i !== indexParam)];
      for (const i of candidates) {
        if (!live || !episodes[i]) continue;
        const digest = await viewingOrigin({
          sourceKey, vodId, title: videoTitle, episodeIndex: i,
          totalEpisodes: episodes.length, mediaUrl: episodes[i], episodeUrls: episodes,
        });
        if (digest === origin) return i;
      }
      return -1;
    }
    void locate().catch(() => -1).then(index => { if (live) setResolved({ identity, index }); });
    return () => { live = false; };
  }, [identity, origin, verified, episodes, sourceKey, vodId, videoTitle, indexParam]);

  const currentIndex = origin ? resolved?.identity === identity ? resolved.index : -1 :
    directUrl && episodes.includes(directUrl) ? episodes.indexOf(directUrl) : indexParam;
  const currentUrl = origin ? episodes[currentIndex] || '' : directUrl || episodes[currentIndex] || '';
  const viewing = useMemo(() => startViewing({
    sourceKey, vodId, title: videoTitle, pic: detailQuery.data?.videoInfo.cover,
    episodeIndex: currentIndex, totalEpisodes: episodes.length, mediaUrl: currentUrl, episodeUrls: episodes,
  }, mode === 'trial' || mode === 'rewatch' ? mode : 'resume'),
  [sourceKey, vodId, videoTitle, detailQuery.data, episodes, currentIndex, currentUrl, mode]);

  const getRestorePosition = useCallback(async () => {
    if (point.current?.url === currentUrl && point.current.position !== undefined) return point.current.position;
    if (mode === 'rewatch') return 0;
    if (Number.isFinite(initial) && initial > 0) return initial;
    return viewing.restore().catch(() => {
      setFeedback('读取观看记录失败，原有位置已保留');
      return 0;
    });
  }, [currentUrl, initial, mode, viewing]);

  const close = useCallback(() => {
    recovery.current?.abort();
    recovery.current = null;
    pending.current?.abort();
    pending.current = null;
    setPanel(null);
    setCountdown(null);
  }, []);

  const episodeLink = useCallback((index: number) => {
    const sp = new URLSearchParams(searchParams.toString());
    sp.set('index', String(index));
    sp.set('url', episodes[index]);
    sp.delete('position');
    sp.delete('mode');
    sp.delete('intent');
    sp.delete('origin');
    return '/watch?' + sp;
  }, [searchParams, episodes]);

  const goEpisode = useCallback((index: number) => {
    if (!episodes[index]) return;
    close();
    triedRecovery.current = false;
    point.current = null;
    setReturnTo(undefined);
    setFeedback('');
    router.replace(episodeLink(index), { scroll: false });
  }, [close, router, episodes, episodeLink]);

  const prepare = useCallback(async (href: string, sameCut: boolean, auto = false, previous?: number,
    verify?: () => Promise<boolean>) => {
    const target = new URL(href, location.href).searchParams.get('url');
    if (!target) return false;
    if (!video.current) {
      if (verify) return false;
      close();
      router.replace(href, { scroll: false });
      return true;
    }
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const timeout = setTimeout(() => controller.abort(), 8000);
    const original = video.current;
    try {
      // Confirm a frame can be decoded before giving up the current player.
      await decodePreview(target, sameCut ? original.currentTime : 0, controller.signal, store.adFilter);
      if (verify && !await verify()) return false;
      if (controller.signal.aborted || original !== video.current || (auto && !original.ended)) return false;
      if (auto) triedRecovery.current = false;
      point.current = { url: target, position: sameCut ? original.currentTime : previous,
        paused: !auto && original.paused && !original.ended };
      if (!auto && currentUrl) {
        const back = new URLSearchParams(searchParams.toString());
        back.set('url', currentUrl);
        back.delete('position');
        setReturnTo({ href: '/watch?' + back, position: original.currentTime, sameCut });
      }
      setPanel(null);
      setFeedback('');
      router.replace(href, { scroll: false });
      return true;
    } catch {
      if (controller.signal.aborted && pending.current !== controller) return false;
      if (!auto) throw new Error('新源未能解码，已保留原播放。可重试或选择其他来源。');
      setFeedback('下集暂时无法播放，请手动选集或换源');
      return false;
    } finally {
      clearTimeout(timeout);
      if (pending.current === controller) pending.current = null;
    }
  }, [router, searchParams, currentUrl, store.adFilter, close]);

  useEffect(() => () => {
    recovery.current?.abort();
    recovery.current = null;
    pending.current?.abort();
    pending.current = null;
  }, [currentUrl]);

  useEffect(() => {
    if (!returnTo) return;
    const timer = setTimeout(() => setReturnTo(undefined), 15000);
    return () => clearTimeout(timer);
  }, [returnTo]);

  const handleEnded = () => {
    if (!store.autoplayNext || panel || !episodes[currentIndex + 1]) return;
    const labels = detailQuery.data?.episodeInfo;
    if (!consecutiveEpisodes(currentUrl, episodes[currentIndex + 1], labels ?
      [labels[currentIndex]?.label ?? '', labels[currentIndex + 1]?.label ?? ''] : undefined)) {
      setFeedback('无法确认下一集顺序，请手动选集');
      return;
    }
    setCountdown(immediate ? 0 : 5);
  };

  useEffect(() => {
    if (countdown === null || !store.autoplayNext) return;
    const timer = setTimeout(() => {
      if (countdown === 0 && video.current?.ended) void prepare(episodeLink(currentIndex + 1), false, true);
      setCountdown(countdown > 0 && video.current?.ended ? countdown - 1 : null);
    }, countdown === 0 ? 0 : 1000);
    return () => clearTimeout(timer);
  }, [countdown, prepare, episodeLink, currentIndex, store.autoplayNext]);

  useEffect(() => {
    if (!panel && countdown === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.isComposing && e.key === 'Escape') {
        e.stopImmediatePropagation();
        e.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [panel, countdown, close]);

  // Alt+←/→ 集数切换快捷键
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (currentIndex < 0 || !e.altKey || e.isComposing || e.defaultPrevented || panel ||
        (e.target as HTMLElement).closest('input,textarea,select,button,[contenteditable],[role=dialog]')) return;
      if (e.key === 'ArrowLeft' && currentIndex > 0) {
        e.preventDefault();
        goEpisode(currentIndex - 1);
      } else if (e.key === 'ArrowRight' && currentIndex < episodes.length - 1) {
        e.preventDefault();
        goEpisode(currentIndex + 1);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [currentIndex, episodes.length, goEpisode, panel]);

  const orderedEpisodes = reversed ? [...episodes].map((_, i) => episodes.length - 1 - i) : episodes.map((_, i) => i);

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-faint text-sm">等待访问验证...</p>
      </div>
    );
  }

  if (!source) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="text-center max-w-md">
          <h1 className="text-content font-medium mb-2">点播源不存在</h1>
          <p className="text-sm text-muted mb-4">
            该视频来自点播源「{sourceKey}」，但它可能已被删除。请在设置中重新添加后重试。
          </p>
          <Link href="/" className="btn-primary">返回首页</Link>
        </div>
      </div>
    );
  }

  function download() {
    if (!currentUrl) return;
    const name = (index: number) => episodes.length > 1 ? videoTitle + ' 第' + (index + 1) + '集' : videoTitle;
    enqueueDownload({
      url: currentUrl, title: name(currentIndex), format: 'MP4', current: currentIndex,
      sourceKey, vodId, workTitle: videoTitle, pic: detailQuery.data?.videoInfo.cover,
      episodes: episodes.map((url, index) => ({ url, title: name(index) })),
    });
  }
  const open = (next: NonNullable<typeof panel>) => {
    close();
    setFeedback('');
    setPanel(next);
  };
  async function recover(reason: string) {
    if (reason === 'manual') return open('source');
    if (panel || pending.current || recovery.current) return;
    const original = video.current;
    const position = original?.currentTime ?? 0;
    // One attempt across a chain of temporary substitutions. Manual selection
    // remains available and never rewrites the user's source preference here.
    if (!original || triedRecovery.current || mode === 'trial' ||
      !canRecover(original, position, navigator.onLine)) {
      setFeedback('播放中断，请检查网络或手动换源');
      return;
    }
    const controller = new AbortController();
    recovery.current = controller;
    const valid = () => !controller.signal.aborted && video.current === original &&
      canRecover(original, position, navigator.onLine);
    const timeout = setTimeout(() => controller.abort(), 15000);
    let changed = false;
    try {
      // A fatal HLS event can precede the end of the already buffered media.
      await new Promise(resolve => setTimeout(resolve, 1200));
      if (!valid()) return;
      const from = await viewingOrigin({ sourceKey, vodId, title: videoTitle, episodeIndex: currentIndex,
        totalEpisodes: episodes.length, mediaUrl: currentUrl, episodeUrls: episodes });
      const candidates = failoverCandidates(await listViewings(), from, store.selectedKeys);
      if (!valid()) return;
      triedRecovery.current = true;
      for (const candidate of candidates.slice(0, 2)) {
        const provider = enabledSource(candidate.sourceKey);
        if (!provider || !valid()) continue;
        try {
          const fresh = await api.detail(candidate.vodId, provider, controller.signal);
          const urls = fresh.episodes;
          for (let i = 0; i < urls.length && valid(); i++) {
            if (urls[i] === currentUrl || !/^https?:\/\//i.test(urls[i])) continue;
            const digest = await viewingOrigin({ ...candidate, episodeIndex: i, totalEpisodes: urls.length,
              episodeUrls: urls, mediaUrl: urls[i] });
            if (digest !== candidate.origin || !valid()) continue;
            const href = buildWatchUrl({ sourceKey: provider.key, vodId: candidate.vodId,
              title: candidate.title, index: i, episodeUrl: urls[i] });
            changed = await prepare(href, true, false, undefined, async () => {
              const latest = await listViewings();
              const state = useAppStore.getState();
              if (!valid() || enabledSource(provider.key) !== provider ||
                !failoverCandidates(latest, from, state.selectedKeys)
                  .some(row => row.origin === digest && row.timeline === candidate.timeline)) return false;
              client.setQueryData(['detail', provider.key, candidate.vodId, provider.url], fresh);
              return true;
            });
            if (changed) {
              setFeedback('原源失效，已临时切换至同版来源');
              return;
            }
          }
        } catch { /* Keep the old player when a candidate cannot decode. */ }
      }
    } catch { /* A missing or unreadable binding is never permission to switch. */ }
    finally {
      clearTimeout(timeout);
      if (recovery.current === controller) {
        recovery.current = null;
        if (!changed && original === video.current && canRecover(original, position, navigator.onLine)) open('source');
      }
    }
  }
  const overlays = <>
    {panel === 'source' && (
      <SwitchSourceModal currentTitle={videoTitle} currentSourceKey={sourceKey} currentVodId={vodId}
        currentIndex={currentIndex} onClose={close} onSwitch={prepare} />
    )}
    {panel === 'episodes' && (
      <div className="absolute inset-0 z-50 flex items-end justify-end p-3 pb-16" onClick={close}>
        <section role="dialog" aria-label="选集" className="w-80 max-w-full max-h-full overflow-auto rounded-xl bg-black/85 p-4 text-white" onClick={e => e.stopPropagation()}>
          <div className="flex justify-between mb-3">选集<button onClick={close}>关闭</button></div>
          <div className="grid grid-cols-5 gap-2">
            {orderedEpisodes.map(i => <EpisodeButton key={i} index={i} active={i === currentIndex} onClick={() => goEpisode(i)} />)}
          </div>
        </section>
      </div>
    )}
    {countdown !== null && <div className="absolute bottom-16 right-3 z-40 rounded-xl bg-black/80 p-3 text-sm text-white">
      {countdown ? countdown + ' 秒后播放下一集' : '正在准备下一集'}
      <button className="ml-4 underline" onClick={close}>取消</button>
    </div>}
    {(returnTo || feedback) && !panel && <div className="absolute right-3 top-3 z-40 bg-black/75 text-white text-sm p-2 rounded-lg">
      {feedback}
      {feedback && <button className="ml-3 underline" onClick={() => open('source')}>手动换源</button>}
      {returnTo && <button onClick={() => void prepare(returnTo.href, returnTo.sameCut, false, returnTo.position).catch(e => setFeedback(e.message))}>切回原源</button>}
      <button className="ml-4" onClick={() => { setFeedback(''); setReturnTo(undefined); }}>关闭</button>
    </div>}
  </>;

  return (
    <div className="min-h-screen flex flex-col">
      <header className="sticky top-0 z-40 bg-surface/90 backdrop-blur border-b border-line">
        <div className="max-w-7xl mx-auto px-4 h-14 flex items-center gap-3">
          <BackButton />
          <HomeButton />
          <div className="min-w-0">
            <h1 className="text-sm font-medium text-content truncate">{videoTitle}</h1>
            <p className="text-xs text-faint">
              {source.name}
              {episodes.length > 0 && currentIndex >= 0 && ` · 第 ${currentIndex + 1}/${episodes.length} 集`}
            </p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              className="btn-ghost btn-sm"
              onClick={download}
            >
              下载本集
            </button>
            <button className="btn-ghost btn-sm" onClick={() => open('source')}>
              切换资源
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 py-4">
        <div className={cn('grid grid-cols-1 gap-4', episodes.length !== 1 && 'lg:grid-cols-[1fr_300px]')}>
          <div>
            <div className="aspect-video bg-black rounded-lg overflow-hidden">
              {currentUrl ? (
                <PlayerShell
                  url={currentUrl}
                  title={videoTitle}
                  adFilter={store.adFilter}
                  viewing={viewing}
                  pausedOnLoad={point.current?.url === currentUrl && point.current.paused}
                  overlay={overlays}
                  onMedia={el => { video.current = el; }}
                  onOpenEpisodes={() => open('episodes')}
                  onOpenSettings={() => open('settings')}
                  showSettings={panel === 'settings'}
                  onCloseSettings={close}
                  onDownload={() => { close(); download(); }}
                  hasEpisodes={episodes.length > 1}
                  onRequestSwitchSource={reason => void recover(reason)}
                  autoMode={!store.autoplayNext ? 'manual' : immediate ? 'immediate' : 'progressive'}
                  onMode={value => {
                    try {
                      if (value !== 'manual') {
                        localStorage.setItem('libretv-autoplay', value);
                        setImmediate(value === 'immediate');
                      }
                      store.updateSettings({ autoplayNext: value !== 'manual' });
                    } catch { setFeedback('偏好保存失败'); close(); }
                  }}
                  episodeKey={`${sourceKey}:${vodId}:${currentIndex}`}
                  nextUrl={currentIndex + 1 < episodes.length ? episodes[currentIndex + 1] : undefined}
                  nextEpisodeKey={currentIndex + 1 < episodes.length ? `${sourceKey}:${vodId}:${currentIndex + 1}` : undefined}
                  getRestorePosition={getRestorePosition}
                  onEnded={handleEnded}
                  onQuality={(height) => {
                    // 播放实测是最权威的画质来源，回写后搜索列表里该「源 + 影片」直接显示
                    if (!sourceKey || !vodId) return;
                    useAppStore.getState().setQuality({
                      [qualityKey(sourceKey, vodId)]: { height, from: 'play', timestamp: Date.now() },
                    });
                  }}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center">
                  {detailQuery.isLoading || (origin && episodes.length > 0 && resolved?.identity !== identity) ? (
                    <Spinner size="lg" />
                  ) : (
                    <p className="text-faint text-sm">
                      {detailQuery.isError ? '视频加载失败，请尝试其他资源' : origin ? '无法核对原分集，位置已保留。请手动选集独立播放。' : '无可用播放地址'}
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* 操作栏 */}
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <button
                className="btn-ghost btn-sm"
                disabled={currentIndex <= 0}
                onClick={() => goEpisode(currentIndex - 1)}
              >
                上一集
              </button>
              <button
                className="btn-ghost btn-sm"
                disabled={currentIndex < 0 || episodes.length === 0 || currentIndex >= episodes.length - 1}
                onClick={() => goEpisode(currentIndex + 1)}
              >
                下一集
              </button>
              <label className="flex items-center gap-1.5 text-xs text-muted ml-auto cursor-pointer">
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 accent-[#2563eb]"
                  checked={store.autoplayNext}
                  onChange={(e) => store.updateSettings({ autoplayNext: e.target.checked })}
                />
                自动连播
              </label>
            </div>
          </div>

          {/* 剧集侧栏 */}
          {episodes.length !== 1 && <aside className="bg-surface-raised rounded-lg p-3 h-fit">
            <div className="flex items-center justify-between gap-2 mb-2.5">
              <h2 className="text-sm font-semibold text-content">
                剧集列表{episodes.length > 0 && `（${episodes.length}）`}
              </h2>
              {/* 排列开关紧贴它所作用的列表：放在这里才看得出它管的是这一栏的顺序 */}
              {episodes.length > 1 && (
                <button
                  className="btn-ghost btn-sm shrink-0"
                  onClick={() => setReversed((v) => !v)}
                  aria-label={reversed ? '切换为正序排列' : '切换为倒序排列'}
                  title="调整剧集列表的排列顺序"
                >
                  <Icon
                    name="arrowDown"
                    className={cn('w-3.5 h-3.5 transition-transform', reversed && 'rotate-180')}
                  />
                  {reversed ? '正序排列' : '倒序排列'}
                </button>
              )}
            </div>
            {episodes.length === 0 ? (
              detailQuery.isLoading ? (
                <LoadingState />
              ) : (
                <EmptyState variant="plain" title={detailQuery.isError ? '获取剧集失败' : '暂无剧集信息'} />
              )
            ) : (
              <div className="grid grid-cols-5 lg:grid-cols-4 gap-1.5 max-h-[65vh] overflow-y-auto scrollbar-thin pr-1">
                {orderedEpisodes.map((realIndex) => (
                  <EpisodeButton
                    key={realIndex}
                    index={realIndex}
                    active={realIndex === currentIndex}
                    onClick={() => goEpisode(realIndex)}
                  />
                ))}
              </div>
            )}
            <p className="hidden md:block text-[10px] text-faint mt-3 leading-relaxed">
              快捷键：空格 播放/暂停 · ←/→ 快退/快进 5s · ↑/↓ 音量 · F 全屏 · Alt+←/→ 切换集数
            </p>
          </aside>}
        </div>
      </main>

      {!currentUrl && overlays}
    </div>
  );
}

/** 集数按钮：激活时自动滚动进可视区（长剧列表） */
function EpisodeButton({ index, active, onClick }: { index: number; active: boolean; onClick: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  return (
    <button
      ref={ref}
      className={cn('btn btn-sm !px-1', active ? 'episode-active' : 'btn-ghost')}
      onClick={onClick}
    >
      {index + 1}
    </button>
  );
}

function BackButton() {
  const router = useRouter();
  return (
    <button
      className="p-2 -ml-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      onClick={() => {
        if (window.history.length > 1) router.back();
        else router.push('/');
      }}
      aria-label="返回"
    >
      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
      </svg>
    </button>
  );
}

/** 首页按钮：直达首页，避免从外链进入时逐级 back */
function HomeButton() {
  return (
    <Link
      href="/"
      className="p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors"
      aria-label="回首页"
      title="回首页"
    >
      <Icon name="home" className="w-5 h-5" />
    </Link>
  );
}
