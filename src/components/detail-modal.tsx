'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useRouter } from 'next/navigation';
import { api } from '@/lib/client-api';
import type { SearchResultItem, VideoDetail } from '@/lib/types';
import { buildWatchUrl, cn, formatTime } from '@/lib/utils';
import { formatRemarks } from '@/lib/remarks';
import { SmartImage } from './smart-image';
import { episodeLabel, episodeNumber, stepEpisode } from '@/lib/episode-label';
import { useAppStore, resolveSource } from '@/lib/store';
import { useToast } from './toast';
import { addSearchHistory } from '@/lib/db';
import { copyToClipboard } from '@/lib/clipboard';
import { EmptyState, ErrorState, LoadingState } from './states';
import { useFocusTrap } from './use-focus-trap';
import { enqueueDownload } from './download-manager';
import { inspectEpisodes, playbackConflict } from './season-link';
import { listViewings, viewingDb, mediaProof, type Viewing } from '@/lib/viewing';
import { followStatus, retryFollow } from '@/lib/follow-status';
import { confirmedEnded, releaseSnapshot } from '@/lib/follow';
import { markIdentities, markReleased, projectMarks, releasedSeason, type Released } from '@/lib/released';
import { releasedSeries } from './released-series';
import { canonicalKey, seasonKey, rowKey, rowEntry, sourceId } from '@/lib/library';
import { WorkActions, useLibrary } from './library-actions';
import { Icon } from './icon';

/**
 * 详情弹窗：剧集列表 + 排序 + 复制链接。
 * 剧集点击 → /watch 路由（URL 携带定位参数，可分享、可后退）。
 */

export function DetailModal({ item, onClose }: { item: SearchResultItem | null; onClose: () => void }) {
  const store = useAppStore();
  const { toast } = useToast();
  const [detail, setDetail] = useState<VideoDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reversed, setReversed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [posterFailed, setPosterFailed] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // 打开时把焦点移入弹窗、Tab 圈闭在弹窗内、关闭后归还焦点
  useFocusTrap(Boolean(item), panelRef);

  useEffect(() => setPosterFailed(false), [item?.pic, store.imageProxyMode, store.customImageProxy]);

  // 弹窗打开期间锁定背景滚动
  useEffect(() => {
    if (!item) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [item]);

  useEffect(() => {
    if (!item) {
      setDetail(null);
      setError('');
      return;
    }
    setDetail(null);
    const source = resolveSource(store, item.sourceKey, {
      url: item.sourceUrl,
      name: item.sourceName,
    });
    if (!source) {
      setLoading(false);
      setError('点播源配置不存在（可能已被删除），请在设置中重新添加');
      return;
    }
    setReversed(false);
    setLoading(true);
    setError('');
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    api
      .detail(item.vodId, source, controller.signal)
      .then((d) => { if (!controller.signal.aborted) setDetail(d); })
      .catch((err) => {
        if (controller.signal.aborted || err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : '获取详情失败');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item, retry]);

  useEffect(() => {
    if (!item) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !e.defaultPrevented && !document.querySelector('dialog[open]')) onClose();
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [item, onClose]);

  if (!item) return null;

  const info = detail?.videoInfo;

  const copyLinks = async () => {
    if (!detail) return;
    const ok = await copyToClipboard(detail.episodes.join('\n'));
    if (ok) toast('播放链接已复制', 'success');
    else toast('复制失败，请检查浏览器权限', 'error');
  };

  // 备注与卡片同源，同样归一化，避免同一部剧在两处显示不同文案
  const remarks = formatRemarks(info?.remarks);
  const metaRows = [
    info?.typeName && ['类型', info.typeName],
    info?.year && ['年份', info.year],
    info?.area && ['地区', info.area],
    info?.director && ['导演', info.director],
    info?.actor && ['主演', info.actor],
    remarks && ['备注', remarks],
  ].filter(Boolean) as [string, string][];

  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto bg-black/80 py-10 px-4 animate-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="bg-surface-raised rounded-xl w-full max-w-3xl shadow-2xl animate-slide-up outline-none"
        role="dialog"
        aria-modal="true"
        aria-label={`${item.name} 详情`}
      >
        <div className="flex items-start justify-between gap-4 p-5 pb-3 border-b border-line">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-content break-words">{item.name}</h2>
            <span className="text-sm text-faint">{item.sourceName}</span>
          </div>
          <button
            className="p-1.5 rounded-md text-muted hover:text-content hover:bg-hover shrink-0"
            onClick={onClose}
            aria-label="关闭"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="p-5 pt-4">
          {loading && <LoadingState label="正在获取剧集信息..." />}

          {!loading && error && <>
            <ErrorState message={error} />
            <button className="btn-ghost btn-sm" onClick={() => setRetry(n => n + 1)}>重试</button>
            <WorkActions id={JSON.stringify([item.sourceKey,item.vodId])} title={item.name} pic={item.pic} />
          </>}

          {!loading && !error && detail && (
            <>
              <div className="flex flex-col sm:flex-row gap-4 mb-4">
                {item?.pic && !posterFailed && (
                  <SmartImage
                    url={item.pic}
                    mode={store.imageProxyMode}
                    customProxy={store.customImageProxy}
                    alt={item.name}
                    className="w-24 sm:w-32 aspect-[2/3] object-cover rounded-lg bg-chip shrink-0 self-center sm:self-start"
                    loading="eager"
                    onExhausted={() => setPosterFailed(true)}
                  />
                )}
                <div className="min-w-0 space-y-3">
                  {metaRows.length > 0 && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 text-sm">
                      {metaRows.map(([k, v]) => (
                        <div key={k} className="truncate" title={`${k}: ${v}`}>
                          <span className="text-faint">{k}:</span>{' '}
                          <span className="text-content">{v}</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {info?.desc && (
                    <p className="text-sm text-muted leading-relaxed line-clamp-3">{info.desc.replace(/<[^>]*>/g,' ')}</p>
                  )}
                </div>
              </div>

              {detail.episodes.length > 0 ? (
                <EpisodeList key={JSON.stringify([item.sourceKey,item.vodId])}
                  detail={detail} item={item} reversed={reversed} reverse={() => setReversed(v => !v)}
                  copyLinks={copyLinks} close={onClose} />
              ) : (
                <EmptyState
                  icon="alert"
                  title="未找到播放资源"
                  description="该视频可能暂时无法播放，请尝试其他视频"
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function EpisodeList({ item, detail, reversed, reverse, copyLinks, close }: {
  item: SearchResultItem;
  detail: VideoDetail;
  reversed: boolean;
  reverse: () => void;
  copyLinks: () => void;
  close: () => void;
}) {
  const router = useRouter();
  const store = useAppStore();
  const { toast } = useToast();
  const { library, save } = useLibrary();
  const [data, setData] = useState<{ origins: string[]; identities:string[]; trial: boolean[]; rows: Viewing[]; bindings: Viewing['binding'][] }>();
  const [failed, setFailed] = useState(false);
  const [list, setList] = useState(false);
  const [spoilers, setSpoilers] = useState('strict');
  const [expanded, setExpanded] = useState<number>();
  const [target, setTarget] = useState(0);
  const [scope, setScope] = useState('one');
  const [page, setPage] = useState<number>();
  const dialog = useRef<HTMLDialogElement>(null);
  const { episodes, episodeInfo } = detail;
  const { sourceKey, vodId, name: title, pic } = item;
  const series = episodes.length > 1 || !!library.sources?.[sourceId(item)]?.proof?.isTv || /电视剧|连续剧|剧集|动漫/.test(detail.videoInfo.typeName ?? '');
  const report=useSyncExternalStore(followStatus.subscribe, followStatus.get, followStatus.initial);

  useEffect(() => {
    let active = true;
    try {
      setList(localStorage.getItem('libretv-episode-view') === 'list');
      setSpoilers(localStorage.getItem('libretv-spoilers') || 'strict');
    } catch { /* Default to strict on unavailable storage. */ }
    async function read() {
      const rows = await listViewings();
      const items=await inspectEpisodes(sourceKey,vodId,detail,rows,title);
      const origins=items.map(item=>item.origin);
      const trial=items.map((item,i)=>item.reused || playbackConflict(library,sourceKey,vodId,detail,i,item.prior));
      if (!active) return;
      const bindings = (await viewingDb.rules.bulkGet(origins)).map(rule => rule?.revisions.at(-1)?.target);
      const identities=await markIdentities(sourceId({sourceKey,vodId}),detail,origins,bindings);
      if (active) {
        const local = new Set(origins.filter((_,i)=>!trial[i]));
        const counterparts = new Map<string, string>();
        for (const row of rows) if (local.has(row.origin)) counterparts.set(row.timeline, row.origin);
        // Only explicitly aligned timelines share positions. Keep the selected
        // provider's own origin when opening that position on another source.
        const relevant = rows.flatMap(row => {
          if (local.has(row.origin)) return [row];
          const origin = counterparts.get(row.timeline);
          return origin && row.main ? [{...row, origin}] : [];
        });
        setData({ origins, identities, trial, rows: relevant, bindings:bindings.map((value,i)=>trial[i]?undefined:value) });
        // A pinned but unfollowed series only learns about releases from
        // details the user already opened. Never initiate a background poll.
        const ref=sourceId({sourceKey,vodId});
        const key=seasonKey(library,ref);
        const entry=library.entries[key];
        if(!entry || entry.follow || !series || canonicalKey(library,key)!==library.pin || trial.some(Boolean))return;
        const released=await releasedSeason(library,ref,detail,async()=>bindings,undefined,rows).catch(()=>undefined);
        if(!released || !active)return;
        const end=confirmedEnded(detail.videoInfo.remarks,released.origins.length);
        const updated=releaseSnapshot(projectMarks(entry,released.origins,released.identities),released.origins,end);
        if(updated!==entry)save(data=>data.pin===library.pin && JSON.stringify(data.entries[key])===JSON.stringify(entry) &&
          JSON.stringify(data.sources)===JSON.stringify(library.sources) ? {...data,entries:{...data.entries,[key]:updated}} : data);
      }
    }
    void read().catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [sourceKey, title, vodId, detail, library, series, save]);

  const last = data?.rows.find(row => row.main);
  const bindingAt = (i: number) => data?.bindings[i];
  const labelAt = (i: number) => episodeLabel(i, episodeInfo?.[i]?.label, bindingAt(i));
  const numbers = episodes.map((_, i) => bindingAt(i) === null ? undefined : episodeNumber(episodeInfo?.[i]?.label, bindingAt(i)));
  const firstSeason = Math.min(...numbers.flatMap(n => n?.season ? [n.season] : []));
  const first = numbers.findIndex(n => n?.episode === 1 && (n.season === firstSeason || n.season === undefined));
  let current = last && data ? data.origins.indexOf(last.origin) : Math.max(0, first);
  const id = last ? rowKey(library,last) : seasonKey(library, JSON.stringify([sourceKey, vodId]));
  const linked=!!library.seasons?.[canonicalKey(library,id)];
  const [checking,setChecking]=useState(false);
  const keyAt=(i:number)=>{
    const binding=bindingAt(i);
    if(binding && binding!=='auto')return 'work:'+binding.work;
    const row=data?.rows.find(row=>row.origin===data.origins[i]);
    return row ? rowKey(library,row) : seasonKey(library,sourceId(item));
  };
  const projected=new Map<string,Record<string,boolean>|undefined>();
  function watched(index: number) {
    if (!data || data.trial[index]) return false;
    const origin = data.origins[index];
    const key=keyAt(index);
    const entry=library.entries[key];
    if(!projected.has(key))projected.set(key,entry && projectMarks(entry,data.origins,data.identities).episodeMarks);
    const row=data.rows.find(row=>row.origin===origin);
    const legacy=row && entry?.episodeMarks?.[origin]===undefined ? rowEntry(library,row)?.episodeMarks?.[origin] : undefined;
    return projected.get(key)?.[origin] ?? legacy ?? data.rows.some(row => row.origin === origin && row.watched);
  }

  // Manual watched marks select the next contiguous confirmed episode.
  // They never create a synthetic playback position.
  if(!last && data && first>=0 && watched(first)){
    let index=first;
    while(watched(index)){
      const next=stepEpisode({episodes,episodeInfo,videoInfo:{sourceKey,sourceName:item.sourceName}},index,1,data.bindings);
      if(!next || next.cross)break;
      index=next.index;
    }
    if(!watched(index))current=index;
  }

  function play(index: number, rewatch = false) {
    void addSearchHistory(title).catch(() => {});
    const href = buildWatchUrl({ sourceKey, vodId, index, title, sourceUrl: item.sourceUrl });
    router.push(href + (data ? '&origin=' + data.origins[index] : '') + (!data || data.trial[index] ? '&mode=trial' : rewatch ? '&mode=rewatch' : ''));
  }

  function download() {
    close();
    enqueueDownload({
      sourceKey, vodId, title, proof:mediaProof(detail.videoInfo), workTitle: title, pic, current, url: episodes[current],
      episodes: episodes.map((url, i) => ({ url, binding: bindingAt(i), episodeLabel: episodeInfo?.[i]?.label, title: series ? title + ' ' + labelAt(i) : title })),
    });
  }

  const size = 50;
  const block = page ?? Math.floor(current / size);
  const indices = episodes.map((_, i) => i);
  const visible = indices.slice(block * size, block * size + size);
  const selected = numbers[target];
  const numbered = selected?.episode && selected.season !== 0;
  const range = scope === 'one' || !numbered ? [target] : indices.filter(i => {
    const from=bindingAt(target),to=bindingAt(i);
    if(keyAt(i)!==keyAt(target) || from && from!=='auto' && (!to || to==='auto' || from.cut!==to.cut))return false;
    const n = numbers[i];
    if (!n?.episode || n.season === 0 || (n.season === undefined) !== (selected.season === undefined)) return false;
    if (scope === 'all') return true;
    if (scope === 'cross' && n.season && selected.season && n.season < selected.season) return true;
    return n.season === selected.season && (scope === 'season' || n.episode <= selected.episode);
  });
  function manage(i: number) {
    setTarget(i);
    setScope('one');
    dialog.current?.showModal();
  }
  async function mark(value: boolean) {
    if (!data || checking) return;
    if (range.some(i=>data.trial[i])) { toast('选中范围含待确认的集数，请先核对来源', 'error'); return; }
    let batches:Released[]=[{key:keyAt(target),title,identities:range.map(i=>data.identities[i]),origins:range.map(index=>data.origins[index])}];
    if(scope==='linked' || scope==='previous'){
      const control=dialog.current;
      setChecking(true);
      try {
        batches=await releasedSeries(library,sourceId(item),scope==='previous'?data.origins[target]:undefined);
        if(!control?.open || !control.isConnected)return;
        const summary=batches.map(b=>b.title+' · '+b.origins.length+' 集').join('\n');
        if(!window.confirm((value?'标记已看':'取消已看')+' · 仅以下已发布正片，保留真实进度\n'+summary))return;
      } catch {
        toast('无法完整核对关联季集，未修改标记。请检查片源和纠错记录。','warning');
        return;
      } finally {setChecking(false);}
    }
    if(save(prev=>markReleased(prev,batches,value),true))dialog.current?.close();
  }
  const regular=indices.filter(i=>numbers[i]?.episode && numbers[i]?.season!==0);
  const caughtUp=regular.length>0 && regular.every(watched) && /更新至|连载/.test(detail.videoInfo.remarks ?? '');

  return <>
    <details><summary className="cursor-pointer text-sm">更多</summary>
      <WorkActions id={id} title={title} pic={pic} series={series} resume={!!last} />
    </details>
    {failed && <p role="alert" className="text-warning">读取观看记录失败，仍可单独播放</p>}
    {report.failed.includes(id) ? <p role="status" className="text-warning">更新检查失败，保留已知集数
      <button className="ml-2 underline" onClick={()=>window.dispatchEvent(new Event(retryFollow))}>重试</button></p> :
      caughtUp && <p role="status">已追平，等待更新</p>}
    {last && <p className="my-3 text-sm text-muted">
      {series && labelAt(current) + ' · '}{formatTime(last.playbackPosition)} · 剩余 {formatTime(Math.max(0, last.duration - last.playbackPosition))}
    </p>}
    <div className="flex flex-wrap items-center gap-2 my-3">
      <button className="btn-primary" disabled={!data && !failed} onClick={() => play(current)}>{data?.trial[current] || failed ? '独立试播' : last ? '继续播放' : current!==first && first>=0 ? '播放'+labelAt(current) : '立即播放'}</button>
      {last && <button className="btn-ghost btn-sm" onClick={() => play(current, true)}>重新观看</button>}
      <button className="btn-ghost btn-sm" disabled={!data && !failed} onClick={download}>下载</button>
      <button className="btn-ghost btn-sm" onClick={copyLinks}>复制链接</button>
    </div>
    {series && <>
      <div className="flex items-center flex-wrap gap-2 mb-3">
        <span className="text-sm text-muted">共 {episodes.length} 集</span>
        {episodes.length > size && <select value={block} className="bg-chip text-sm rounded p-1" aria-label="集数范围"
          onChange={e => setPage(Number(e.target.value))}>
          {indices.filter(i => i % size === 0).map(i =>
            <option key={i} value={i / size}>{labelAt(i)} – {labelAt(Math.min(i + size, episodes.length) - 1)}</option>)}
        </select>}
        <button className="btn-ghost btn-sm" onClick={reverse}>
          <Icon name="arrowDown" className={cn('w-3.5 h-3.5', reversed && 'rotate-180')} />
          {reversed ? '正序排列' : '倒序排列'}
        </button>
        <button className="btn-ghost btn-sm" onClick={() => {
          try {
            localStorage.setItem('libretv-episode-view', list ? 'grid' : 'list');
            setList(!list);
          } catch { toast('选集偏好保存失败', 'error'); }
        }}>{list ? '数字网格' : '图文列表'}</button>
        <button className="btn-ghost btn-sm" disabled={!data || data.trial[current]} onClick={() => manage(current)}>管理已看</button>
      </div>
      <div className={cn('grid gap-2 max-h-[40vh] overflow-y-auto scrollbar-thin pr-1',
        !list && 'grid-cols-3 sm:grid-cols-5 md:grid-cols-7')}>
        {(reversed ? visible.reverse() : visible).map(i => {
          const info = episodeInfo?.[i];
          const row = data?.rows.find(r => r.origin === data.origins[i] && r.main);
          const seen = watched(i);
          const reveal = expanded === i || seen || spoilers === 'off';
          const label = info?.label || '';
          const number = labelAt(i);
          return <div key={i} className={cn(list && 'flex items-center gap-3 p-2 rounded-lg bg-chip')}
            onContextMenu={e => { if (data && !data.trial[i]) { e.preventDefault(); manage(i); } }}>
            {list && info?.image && <SmartImage url={info.image} mode={store.imageProxyMode}
              customProxy={store.customImageProxy} alt="" className={cn('w-20 aspect-video object-cover', !reveal && spoilers === 'strict' && 'blur-md')} />}
            <button className={cn('btn btn-sm !px-1', !list && 'w-full', i === current && last ? 'episode-active' : 'btn-ghost')}
              onClick={() => play(i)}>
              {number} {data?.trial[i] ? '独立试播' : seen ? '✓' : row ? '在看' : ''}
            </button>
            {list && <div className="text-xs text-muted flex-1 min-w-0">
              <p>{episodes[i]?'已发布':'发布状态待核实'} · {info?.duration ? formatTime(info.duration) : row?.duration ? formatTime(row.duration) : '时长未知'} · {episodes[i]?'片源待验证':'暂无片源'}</p>
              <p className="break-words">{reveal || spoilers === 'light' ? label || '暂无分集标题' : '已隐藏剧情'}</p>
              {reveal && <p>{info?.description || '暂无单集简介'}</p>}
              {row && <p>{formatTime(row.playbackPosition)} / {formatTime(row.duration)}</p>}
              {!seen && spoilers !== 'off' && <button className="underline" onClick={() => setExpanded(expanded === i ? undefined : i)}>
                {expanded === i ? '收起' : '查看本集资料'}
              </button>}
              <button className="ml-2 underline" disabled={!data || data.trial[i]} onClick={() => manage(i)}>管理</button>
            </div>}
          </div>;
        })}
      </div>
      <dialog ref={dialog} className="rounded-xl bg-surface text-content p-5 backdrop:bg-black/60">
        <h3 className="font-semibold mb-3">管理已看 · {title}</h3>
        <label>分集 <select className="bg-chip" disabled={checking} value={target} onChange={e => { setTarget(Number(e.target.value)); setScope('one'); }}>
          {indices.map(i => <option key={i} value={i}>{labelAt(i)}</option>)}
        </select></label>
        <select disabled={checking} aria-label="标记范围" className="ml-2 bg-chip" value={scope} onChange={e => setScope(e.target.value)}>
          <option value="one">仅本集</option>
          {!!numbered && <>
            <option value="through">本季截至本集</option><option value="season">本季正片</option>
            {selected?.season && <option value="cross">跨季截至本集</option>}
            {linked && <><option value="previous">从首季到本集</option>
              <option value="linked">整部作品已发布正片（含关联季）</option></>}
            <option value="all">当前来源全部已发布正片</option>
          </>}
        </select>
        {scope==='linked' || scope==='previous' ? <p role="status" className="my-3 text-sm">
          {checking?'正在核对关联季集…':'确认前将逐季列出范围，保留真实进度。'}</p> :
        <p className="my-3 text-sm">当前来源共 {range.length} 项，保留真实进度。<span className="block max-h-36 overflow-auto">{range.map(labelAt).join("、")}</span></p>}
        <div className="flex gap-2 flex-wrap">
          <button className="btn-ghost btn-sm" onClick={() => dialog.current?.close()}>取消</button>
          <button className="btn-ghost btn-sm" disabled={checking} onClick={() => mark(false)}>取消已看</button>
          <button className="btn-primary btn-sm" disabled={checking} onClick={() => mark(true)}>标记已看</button>
        </div>
      </dialog>
    </>}
  </>;
}
