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
import { db } from '@/lib/db';
import { LocalPlayer, type SavedDownload } from '@/components/download-local';
import { getDesktopDownloadBridge } from '@/lib/desktop-download-target';
import { enqueueDownload } from '@/components/download-manager';
import { Icon } from '@/components/icon';
import { useAuth } from '@/components/auth';
import { readQuality, enabledSource, resolveSource, useAppStore } from '@/lib/store';
import { qualityKey } from '@/lib/quality';
import { listViewings, linkEquivalent, startViewing, viewingDb, viewingOrigin } from '@/lib/viewing';
import { readLibrary } from '@/lib/library';
import { SeasonLink, nextSeasonHref, playbackConflict } from '@/components/season-link';
import { atSeasonEnd, episodeLabel, episodeNavigation } from '@/lib/episode-label';
import { useLiveQuery } from 'dexie-react-hooks';
import { decodePreview } from '@/components/player-preview';
import { buildWatchUrl, cn, formatTime } from '@/lib/utils';
import { canRecover, canRecoverStartup, failoverCandidates } from '@/lib/player-failover';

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
  const [checkingSeason, setCheckingSeason] = useState(false);
  const [seasonHref, setSeasonHref] = useState('');
  const [immediate, setImmediate] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [suggestion, suggest] = useState<{origin:string; height:number; url:string}>();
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

  const origin = searchParams.get('origin');
  // 详情查询：无 id（纯直连链接分享）时跳过
  const detailQuery = useQuery({
    queryKey: ['detail', sourceKey, vodId, source?.url],
    queryFn: ({ signal }) => api.detail(vodId, source!, signal),
    enabled: Boolean(source && vodId && verified),
    // An origin link may be reopened after the provider has reused its ID.
    // Wait for fresh evidence before mounting a decoder or restoring seconds.
    staleTime: origin ? 0 : 5 * 60_000,
    refetchOnWindowFocus: false,
  });

  const episodes = useMemo(() => detailQuery.data?.episodes ?? [], [detailQuery.data]);
  const videoTitle = titleParam || detailQuery.data?.videoInfo?.title || '未知视频';

  const mode = searchParams.get('mode') || searchParams.get('intent');
  const resumeEvent = searchParams.get('resumeEvent') || undefined;
  const initial = Number(searchParams.get('position'));
  // An insertion can change every index. Resolve the original identity before mounting a decoder.
  const identity = useMemo(() => ({ origin, episodes, sourceKey, vodId, title: videoTitle }),
    [origin, episodes, sourceKey, vodId, videoTitle]);
  const [local, setLocal] = useState<{origin:string;task:SavedDownload}>();
  const localTask=local && local.origin===origin ? local.task : undefined;
  const [resolved, setResolved] = useState<{ identity: typeof identity; index: number; prior?:{ title:string; episodeLabel?:string } }>();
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
    void Promise.all([locate(),viewingDb.facts.where('origin').equals(origin).toArray()]).then(([index,rows])=>{
      const prior=rows.filter(row=>row.eligible).sort((a,b)=>b.sequence-a.sequence)[0];
      if(live)setResolved({identity,index,prior});
    }).catch(()=>{if(live)setResolved({identity,index:-1});});
    return () => { live = false; };
  }, [identity, origin, verified, episodes, sourceKey, vodId, videoTitle, indexParam]);

  const currentIndex = origin ? resolved?.identity === identity ? resolved.index : -1 :
    directUrl && episodes.includes(directUrl) ? episodes.indexOf(directUrl) : indexParam;
  const checkingOrigin = !!origin && detailQuery.isFetching;
  const conflict = useMemo(() => {
    if (!origin || currentIndex < 0 || !detailQuery.data || checkingOrigin) return false;
    try {
      return playbackConflict(readLibrary(),sourceKey,vodId,detailQuery.data,currentIndex,resolved?.prior);
    } catch { return true; }
  }, [origin,currentIndex,detailQuery.data,checkingOrigin,sourceKey,vodId,resolved?.prior]);
  const currentUrl = localTask || !source || checkingOrigin || conflict || (origin && detailQuery.isError) ? '' : origin ? episodes[currentIndex] || '' : directUrl || episodes[currentIndex] || '';
  const unavailable = useLiveQuery(async () => {
    if (!verified || !origin || currentUrl || mode === 'trial' || mode === 'rewatch') return;
    return (await listViewings()).find(row => row.origin === origin &&
      row.sourceKey === sourceKey && row.vodId === vodId && row.main);
  }, [verified, origin, currentUrl, sourceKey, vodId, mode]);
  const saved = unavailable?.origin === origin && !currentUrl ? unavailable : undefined;
  const completed = useLiveQuery(async () => {
    if (!origin || !verified || !getDesktopDownloadBridge()?.play || currentUrl || mode==='trial') return;
    const tasks = await db.downloads.filter(task=>task.status==='completed').toArray() as SavedDownload[];
    for (const task of tasks) {
      const record = task.origin;
      if (!record || record.sourceKey!==sourceKey || record.vodId!==vodId || task.desktopRecoveryBlocked) continue;
      const episodeUrls=Object.assign([], { [record.episodeIndex]: task.url });
      if (await viewingOrigin({...record,mediaUrl:task.url,episodeUrls})===origin) return {origin,task};
    }
  },[origin,verified,currentUrl,mode,sourceKey,vodId]);
  const localMatch = completed?.origin===origin ? completed : undefined;
  const mapping = useLiveQuery(async () => {
    if (!verified || !episodes.length) return;
    const origins = await Promise.all(episodes.map((mediaUrl, episodeIndex) => viewingOrigin({
      mediaUrl, episodeIndex, sourceKey, vodId, title: videoTitle, episodeUrls: episodes, totalEpisodes: episodes.length,
    })));
    const rules = await viewingDb.rules.bulkGet(origins);
    return { identity, origins, bindings: rules.map(rule => rule?.revisions.at(-1)?.target) };
  }, [verified, identity]);
  const bindings = mapping?.identity === identity ? mapping.bindings : undefined;
  const labelAt = (i: number) => episodeLabel(i, detailQuery.data?.episodeInfo?.[i]?.label, bindings?.[i]);
  const detail = episodes[currentIndex] === currentUrl ? detailQuery.data : undefined;
  const seasonOrigin = detail && bindings && atSeasonEnd(detail,currentIndex,bindings)
    ? mapping?.origins[currentIndex] : undefined;
  const navigation = bindings && detail && episodeNavigation(detail, currentIndex, bindings);
  const next = navigation?.next;
  const previousEpisode = navigation?.previous;
  const nextIndex = next?.index;
  const prevIndex = previousEpisode?.index;
  // Save the identity of the next entry, not a promise that it is playable.
  // Home rechecks the live list, corrections and actual decoding on return.
  // The decoder can attach before IndexedDB finishes. Keep its input local to
  // this exact media, so a delayed projection cannot leak into the next video.
  const input = useMemo<Parameters<typeof startViewing>[0]>(() => ({
    sourceKey, vodId, title: videoTitle, pic: detailQuery.data?.videoInfo.cover,
    episodeLabel: detail?.episodeInfo?.[currentIndex]?.label,
    episodeIndex: currentIndex, totalEpisodes: episodes.length, mediaUrl: currentUrl, episodeUrls: episodes,
  }), [sourceKey, vodId, videoTitle, detail, detailQuery.data, episodes, currentIndex, currentUrl]);
  useEffect(() => { input.nextIndex = navigation?.nextIndex; }, [input, navigation?.nextIndex]);
  const viewing = useMemo(() => startViewing(input,
    mode === 'trial' || mode === 'rewatch' ? mode : 'resume', resumeEvent), [input, mode, resumeEvent]);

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
    setCheckingSeason(false);
    setSeasonHref('');
    setCountdown(null);
  }, []);

  const episodeLink = useCallback((index: number) => {
    const sp = new URLSearchParams(searchParams.toString());
    sp.set('index', String(index));
    sp.set('url', episodes[index]);
    sp.delete('position');
    sp.delete('mode');
    sp.delete('resumeEvent');
    sp.delete('intent');
    sp.delete('origin');
    return '/watch?' + sp;
  }, [searchParams, episodes]);

  const goEpisode = useCallback((index: number) => {
    if (conflict) {
      setFeedback('资料存在冲突，请先核对作品或换源独立播放');
      return;
    }
    if (!episodes[index]) return;
    close();
    triedRecovery.current = false;
    point.current = null;
    setReturnTo(undefined);
    setFeedback('');
    router.replace(episodeLink(index), { scroll: false });
  }, [close, router, episodes, episodeLink, conflict]);

  const prepare = useCallback(async (href: string, sameCut: boolean, auto = false, previous?: number,
    verify?: () => Promise<boolean>) => {
    const target = new URL(href, location.href).searchParams.get('url');
    if (!target) return false;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const timeout = setTimeout(() => controller.abort(), 8000);
    const original = video.current;
    try {
      // Confirm a frame can be decoded before giving up the current player.
      const resumeAt = sameCut && !original?.currentTime ? previous ?? await getRestorePosition() : undefined;
      if (controller.signal.aborted) return false;
      await decodePreview(target, sameCut ? original?.currentTime || resumeAt || 0 : 0, controller.signal, store.adFilter);
      if (controller.signal.aborted || original !== video.current) return false;
      if (verify && !await verify()) return false;
      if (controller.signal.aborted || pending.current !== controller || original !== video.current ||
          (auto && (!original?.ended || !useAppStore.getState().autoplayNext))) return false;
      if (auto) triedRecovery.current = false;
      point.current = { url: target, position: sameCut ? original?.currentTime || resumeAt : previous,
        paused: !auto && !!original?.paused && !original.ended && !original.error && original.readyState >= 2 };
      if (!auto && currentUrl && original?.currentTime) {
        const back = new URLSearchParams(searchParams.toString());
        back.set('url', currentUrl);
        back.delete('position');
        back.delete('resumeEvent');
        back.delete('mode');
        back.delete('intent');
        setReturnTo({ href: '/watch?' + back, position: original.currentTime, sameCut });
      }
      setPanel(null);
      setSeasonHref('');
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
  }, [router, searchParams, currentUrl, store.adFilter, getRestorePosition]);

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

  const handleEnded = async () => {
    if (!store.autoplayNext || panel || mode === 'trial' || pending.current) return;
    if (next) {
      setSeasonHref('');
      setCountdown(immediate && !next.cross ? 0 : 5);
      return;
    }
    if (!seasonOrigin) return;
    const request = new AbortController();
    pending.current = request;
    setCheckingSeason(true);
    try {
      const href = await nextSeasonHref(sourceKey, vodId, AbortSignal.any([request.signal,AbortSignal.timeout(8000)]),seasonOrigin);
      if (!href || request.signal.aborted || !video.current?.ended || !useAppStore.getState().autoplayNext) return;
      setSeasonHref(href);
      setCountdown(5);
    } catch { /* Keep the final frame and manual continuation available. */ }
    finally {
      if (pending.current === request) pending.current = null;
      setCheckingSeason(false);
    }
  };

  useEffect(() => {
    if (countdown === null && !checkingSeason) return;
    if (!store.autoplayNext || ((checkingSeason || seasonHref) && !seasonOrigin) ||
        (!checkingSeason && !seasonHref && nextIndex === undefined)) {
      close();
      return;
    }
    if (countdown === null) return;
    const timer = setTimeout(() => {
      if (countdown === 0 && video.current?.ended) {
        void prepare(seasonHref || episodeLink(nextIndex!), false, true, undefined, seasonHref ? async () => {
          const request = pending.current;
          return !!request && !!seasonOrigin && useAppStore.getState().autoplayNext &&
            await nextSeasonHref(sourceKey, vodId, request.signal, seasonOrigin) === seasonHref;
        } : undefined).finally(() => setCountdown(null));
      } else setCountdown(countdown > 0 && video.current?.ended ? countdown - 1 : null);
    }, countdown === 0 ? 0 : 1000);
    return () => clearTimeout(timer);
  }, [countdown, prepare, episodeLink, nextIndex, store.autoplayNext, seasonHref, sourceKey, vodId, close, checkingSeason, seasonOrigin]);

  useEffect(() => {
    if (!panel && countdown === null && !checkingSeason) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.isComposing && e.key === 'Escape') {
        e.stopImmediatePropagation();
        e.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [panel, countdown, close, checkingSeason]);

  // Alt+←/→ 集数切换快捷键
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (currentIndex < 0 || !e.altKey || e.isComposing || e.defaultPrevented || panel ||
        (e.target as HTMLElement).closest('input,textarea,select,button,[contenteditable],[role=dialog]')) return;
      if (e.key === 'ArrowLeft' && prevIndex !== undefined) {
        e.preventDefault();
        goEpisode(prevIndex);
      } else if (e.key === 'ArrowRight' && nextIndex !== undefined) {
        e.preventDefault();
        goEpisode(nextIndex);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [currentIndex, prevIndex, nextIndex, goEpisode, panel]);

  const orderedEpisodes = reversed ? [...episodes].map((_, i) => episodes.length - 1 - i) : episodes.map((_, i) => i);

  useEffect(() => {
    if (localTask || conflict || !saved || !verified || currentUrl || detailQuery.isFetching || triedRecovery.current ||
      (episodes.length > 0 && resolved?.identity !== identity)) return;
    void recover('startup');
    // Only the completed, failed lookup can trigger this attempt.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [localTask,conflict,saved?.origin, verified, currentUrl, detailQuery.isFetching, episodes.length, resolved?.identity, identity]);

  if (!verified) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-faint text-sm">等待访问验证...</p>
      </div>
    );
  }

  function download() {
    if (!currentUrl) return;
    const name = (index: number) => episodes.length > 1 ? videoTitle + ' ' + labelAt(index) : videoTitle;
    enqueueDownload({
      url: currentUrl, title: name(currentIndex), format: 'MP4', current: currentIndex,
      sourceKey, vodId, workTitle: videoTitle, pic: detailQuery.data?.videoInfo.cover,
      episodes: episodes.map((url, index) => ({ url, title: name(index), episodeLabel: detail?.episodeInfo?.[index]?.label, binding: bindings?.[index] })),
    });
  }
  const open = (next: NonNullable<typeof panel>) => {
    close();
    setFeedback('');
    setPanel(next);
  };
  async function recover(reason: string, accepted?: string) {
    if (reason === 'manual') return open('source');
    if (panel || pending.current || recovery.current) return;
    const original = video.current;
    const position = original?.currentTime ?? 0;
    // One attempt across a chain of temporary substitutions. Manual selection
    // remains available and never rewrites the user's source preference here.
    const buffering = reason === 'buffering';
    const startup = reason === 'startup';
    const failed = () => startup
      ? canRecoverStartup(original, navigator.onLine, !!saved)
      : !!original && (canRecover(original, buffering ? original.currentTime : position, navigator.onLine) ||
        (reason === 'terminal' && !!original.error && !original.seeking && !original.ended &&
          navigator.onLine && original.currentTime === position && position > 0));
    if ((!buffering && triedRecovery.current) || mode === 'trial' || !failed()) {
      if (!buffering) setFeedback('播放中断，请检查网络或手动换源');
      return;
    }
    const controller = new AbortController();
    recovery.current = controller;
    const valid = () => !controller.signal.aborted && video.current === original && failed();
    const timeout = setTimeout(() => controller.abort(), 15000);
    let changed = false;
    try {
      // A fatal HLS event can precede the end of the already buffered media.
      if (!buffering) await new Promise(resolve => setTimeout(resolve, 1200));
      if (!valid()) return;
      if (!buffering) triedRecovery.current = true;
      const from = saved?.origin ?? await viewingOrigin({ sourceKey, vodId, title: videoTitle, episodeIndex: currentIndex,
        totalEpisodes: episodes.length, mediaUrl: currentUrl, episodeUrls: episodes });
      const candidates = failoverCandidates(await listViewings(), from, store.selectedKeys);
      if (!valid()) return;
      const options = accepted ? candidates.filter(c => c.origin === accepted) : candidates;
      for (const candidate of options.slice(0, 2)) {
        const height = readQuality(candidate.sourceKey, candidate.vodId)?.height;
        if (buffering && (!height || height >= (original?.videoHeight ?? 0))) continue;
        const provider = enabledSource(candidate.sourceKey);
        if (!provider || !valid()) continue;
        try {
          const fresh = await api.detail(candidate.vodId, provider, controller.signal);
          const urls = fresh.episodes;
          for (let i = 0; i < urls.length && valid(); i++) {
            if (urls[i] === currentUrl || !/^https?:\/\//i.test(urls[i])) continue;
            const digest = await viewingOrigin({ ...candidate, episodeIndex: i, totalEpisodes: urls.length,
              episodeUrls: urls, mediaUrl: urls[i] });
            if (digest !== candidate.origin || !valid() ||
                playbackConflict(readLibrary(),provider.key,candidate.vodId,fresh,i,candidate)) continue;
            if (buffering && !accepted && height) {
              suggest({origin:digest, height, url:currentUrl});
              return;
            }
            const href = buildWatchUrl({ sourceKey: provider.key, vodId: candidate.vodId,
              title: candidate.title, index: i, episodeUrl: urls[i] });
            changed = await prepare(href, true, false, saved?.playbackPosition, async () => {
              const latest = await listViewings();
              const state = useAppStore.getState();
              if (!valid() || enabledSource(provider.key) !== provider ||
                playbackConflict(readLibrary(),provider.key,candidate.vodId,fresh,i,candidate) ||
                !failoverCandidates(latest, from, state.selectedKeys)
                  .some(row => row.origin === digest && row.timeline === candidate.timeline)) return false;
              client.setQueryData(['detail', provider.key, candidate.vodId, provider.url], fresh);
              return true;
            });
            if (changed) {
              setFeedback(buffering ? '已按选择切换至同版来源' : '原源失效，已临时切换至同版来源');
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
        if (!changed && original === video.current) {
          if (accepted) setFeedback('候选来源暂不可用，已保留原播放');
          else if (!buffering && failed()) open('source');
        }
      }
    }
  }
  if (localTask) return <main className="mx-auto max-w-5xl p-4">
    <LocalPlayer task={localTask} onBack={()=>setLocal(undefined)} />
  </main>;
  const overlays = <>
    {suggestion && suggestion.url === currentUrl && !panel && <div className="absolute z-40 top-3 right-3 bg-black/80 p-3 text-white rounded-xl text-sm">
      最近缓冲较多，可尝试同版 {suggestion.height}p
      <button className="ml-3 underline" onClick={() => { suggest(undefined); void recover('buffering', suggestion.origin); }}>尝试切换</button>
      <button className="ml-3" onClick={() => suggest(undefined)}>保持原源</button>
    </div>}
    {panel === 'source' && (
      <SwitchSourceModal currentTitle={videoTitle} currentSourceKey={sourceKey} currentVodId={vodId}
        currentLabel={saved ? episodeLabel(saved.episodeIndex, saved.episodeLabel, saved.binding) : labelAt(currentIndex)} onClose={close} onSwitch={async (href, sameCut, to) => {
          if (!sameCut) return prepare(href, false);
          if (conflict || (!detail && !saved) || mode === 'trial') throw new Error('当前无法核实记录，请先独立播放');

          let linkFailed = false;
          const changed = await prepare(href, true, false, saved?.playbackPosition, async () => {
            const request = pending.current;
            const from = saved?.origin ?? await viewingOrigin({ sourceKey, vodId, title: videoTitle, episodeIndex: currentIndex,
              totalEpisodes: episodes.length, mediaUrl: currentUrl, episodeUrls: episodes });
            if (!request || request.signal.aborted || pending.current !== request) return false;
            try { await linkEquivalent(from, to); return true; }
            catch { linkFailed = true; return false; }
          });
          if (linkFailed) throw new Error('无法关联当前记录，请检查纠错与解绑状态，或选择独立播放');
          return changed;
        }} />
    )}
    {panel === 'episodes' && (
      <div className="absolute inset-0 z-[100] flex items-end justify-end p-3 pb-16" onClick={close}>
        <section role="dialog" aria-label="选集" className="w-80 max-w-full max-h-full overflow-auto rounded-xl bg-black/85 p-4 text-white" onClick={e => e.stopPropagation()}>
          <div className="flex justify-between mb-3">选集<button onClick={close}>关闭</button></div>
          <div className="grid grid-cols-3 gap-2">
            {orderedEpisodes.map(i => <EpisodeButton key={i} label={labelAt(i)} active={i === currentIndex} onClick={() => goEpisode(i)} />)}
          </div>
        </section>
      </div>
    )}
    {(countdown !== null || checkingSeason) && <div className="absolute bottom-16 right-3 z-[90] rounded-xl bg-black/80 p-3 text-sm text-white">
      {checkingSeason ? '正在核对下一季' : seasonHref ? '即将跨季 · 下一季首集' : next && (next.cross ? '即将跨季 · ' : '') + labelAt(next.index)} · {countdown ? countdown + ' 秒后播放' : '正在准备'}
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
              {source?.name ?? '来源不可用'}
              {episodes.length > 1 && currentIndex >= 0 && ` · ${labelAt(currentIndex)}`}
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
            <div className="isolate aspect-video bg-black rounded-lg overflow-hidden">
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
                  nextUrl={next && !next.cross ? episodes[next.index] : undefined}
                  nextEpisodeKey={next && !next.cross ? `${sourceKey}:${vodId}:${next.index}` : undefined}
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
                  {detailQuery.isLoading || checkingOrigin || (origin && episodes.length > 0 && resolved?.identity !== identity) ? (
                    <Spinner size="lg" />
                  ) : (
                    <div className="text-center text-sm text-white/90">
                      <p>{conflict ? '当前资料与已确认的作品或季集冲突，原进度已保留。请核对版本或换源独立播放。' : !source ? '原点播源已移除' : detailQuery.isError ? '视频加载失败' : origin ? '无法核对原分集，位置已保留' : '无可用播放地址'}</p>
                      {saved && <p className="my-2">{saved.totalEpisodes > 1 && episodeLabel(saved.episodeIndex, saved.episodeLabel, saved.binding)} · {formatTime(saved.playbackPosition)}</p>}
                      {localMatch && <button className="btn-primary mt-3 mr-3" onClick={()=>{
                        close();
                        setLocal(localMatch);
                      }}>本地播放{saved && ' · '+formatTime(saved.playbackPosition)}</button>}
                      <button className="btn-primary mt-3" onClick={() => open('source')}>手动换源</button>
                      {overlays}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 操作栏 */}
            <div className="flex flex-wrap items-center gap-2 mt-3">
              <button
                className="btn-ghost btn-sm"
                disabled={prevIndex === undefined}
                onClick={() => prevIndex !== undefined && goEpisode(prevIndex)}
              >
                上一集
              </button>
              <button
                className="btn-ghost btn-sm"
                disabled={nextIndex === undefined}
                onClick={() => nextIndex !== undefined && goEpisode(nextIndex)}
              >
                下一集
              </button>
              {seasonOrigin && !next &&
                <SeasonLink sourceKey={sourceKey} vodId={vodId} currentOrigin={seasonOrigin}/>}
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
              <div className="grid grid-cols-4 lg:grid-cols-3 gap-1.5 max-h-[65vh] overflow-y-auto scrollbar-thin pr-1">
                {orderedEpisodes.map((realIndex) => (
                  <EpisodeButton
                    key={realIndex}
                    label={labelAt(realIndex)}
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
function EpisodeButton({ label, active, onClick }: { label: string; active: boolean; onClick: () => void }) {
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
      {label}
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
