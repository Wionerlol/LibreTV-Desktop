'use client';

import { useEffect, useState, useRef, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import { CatalogDetail } from './catalog';
import { asWork, charts, type Work } from '@/lib/catalog';
import Link from 'next/link';
import { useLiveQuery } from 'dexie-react-hooks';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/client-api';
import { viewingDb, listViewings, mediaMatches, mediaProof, type Viewing } from '@/lib/viewing';
import { homeSuccessor, homeUpdate, libraryCards, pendingUpdates } from './library-wall-model';
import { atSeasonEnd, episodeLabel, stepEpisode } from '@/lib/episode-label';
import { pinCaughtUp, reconcileViewingLibrary, rowEntry, playbackState, resumeRows, workKey } from '@/lib/library';
import { buildWatchUrl, formatTime } from '@/lib/utils';
import { enabledSource, useAppStore, resolveSource } from '@/lib/store';
import { FollowReminder, LibraryWall } from './library-wall';
import { LibraryActions, useLibrary, WorkActions } from './library-actions';
import { SmartImage } from './smart-image';
import { nextSeasonHref, playbackConflict, inspectEpisodes } from './season-link';
import { DetailModal } from './detail-modal';

export function resumeLink(row: Viewing) {
  return buildWatchUrl({sourceKey:row.sourceKey,vodId:row.vodId,index:row.episodeIndex,title:row.title})
    + '&generic=1&origin='+encodeURIComponent(row.origin);
}

function progress(row:Viewing) {
  return (row.totalEpisodes>1?episodeLabel(row.episodeIndex,row.episodeLabel,row.binding)+' · ':'') + formatTime(row.playbackPosition);
}

function ResumeAction({ row, playing, select }: { row: Viewing; playing: boolean; select: () => void }) {
  const {library}=useLibrary();
  const router=useRouter();
  const opening=useRef<AbortController|null>(null);
  const [notice,setNotice]=useState('');
  useEffect(()=>{
    setNotice('');
    return ()=>opening.current?.abort();
  },[row.id,row.sequence]);
  const provider = useAppStore(s => resolveSource(s,row.sourceKey));
  const filter = useAppStore(s => s.adFilter);
  const entry=rowEntry(library,row);
  const {number,skip}=homeSuccessor(row,entry,playing);
  const release=!playing && (!row.nextOrigin || skip.length>0) && Math.max(entry?.latest ?? 0,entry?.releasedOrigins?.length ?? 0)>
    Math.max(number ? number-1 : row.regularCount ?? row.totalEpisodes,entry?.ignored ?? 0);
  const [requested,setRequested]=useState('');
  const batch=JSON.stringify([row.id,row.sequence,entry?.latest,entry?.updated,entry?.releasedOrigins,entry?.releaseAliases,number]);
  const nearEnd = (row.totalEpisodes > 1 || release) && row.duration > 0 &&
    (!playing || row.duration - row.playbackPosition <= Math.min(240, row.duration * 0.08));
  // Rule edits do not change a fact's sequence. Retire prepared links on
  // correction, detachment or undo, even for a different episode in the list.
  const revisions=useLiveQuery(async()=>nearEnd ? (await viewingDb.rules.toArray())
    .map(rule=>[rule.origin,rule.revisions.at(-1)?.id]) : [],[nearEnd]);
  const next = useQuery({
    queryKey: ['home-next',batch,row.id,row.sequence,provider?.url,filter,library.sources,library.seasons,revisions],
    enabled: nearEnd && (!release || requested===batch) && !!provider && !!revisions && row.binding !== null,
    retry: false, gcTime: 0, staleTime: 0,
    queryFn: async ({signal}) => {
      if (!provider || enabledSource(row.sourceKey) !== provider) return null;
      const stop = AbortSignal.any([signal,AbortSignal.timeout(8000)]);
      const detail = await api.detail(row.vodId, provider, stop);
      const urls = detail.episodes;
      const items=await inspectEpisodes(row.sourceKey,row.vodId,detail,undefined,row.title);
      const origins=items.map(item=>item.origin);
      const index = origins.indexOf(row.origin);
      if (stop.aborted || index>=0 && playbackConflict(library,row.sourceKey,row.vodId,detail,index,row)) return null;
      const bindings = (await viewingDb.rules.bulkGet(origins)).map(rule=>rule?.revisions.at(-1)?.target);
      const target = index>=0 ? stepEpisode(detail,index,1,bindings) : undefined;
      if(stop.aborted)return null;
      if(index>=0 && !target && atSeasonEnd(detail,index,bindings)){
        const href=await nextSeasonHref(row.sourceKey,row.vodId,stop,row.origin);
        if(!href)return null;
        const url=new URL(href,location.href).searchParams.get('url');
        if(!url)return null;
        const { decodePreview } = await import('./player-preview');
        await decodePreview(url,0,stop,filter);
        if(stop.aborted)return null;
        return {href,label:'下一季首集',cross:true};
      }
      // A followed release can still be opened after the previous episode's
      // URL rotated. Validate the new successor without reviving the old URL.
      let i=target?.index ?? -1;
      if(i<0 && index<0 && (release || row.nextOrigin) && entry && (row.binding===undefined || row.binding==='auto')){
        const published=entry.releasedOrigins ?? [];
        const position=published.findIndex(origin=>entry.releaseAliases?.[origin]===row.origin);
        const anchor=position>=0 ? origins.indexOf(published[position]) : -1;
        const successor=anchor>=0 ? stepEpisode(detail,anchor,1,bindings) : undefined;
        const label=detail.episodeInfo?.[anchor]?.label;
        if(successor && !successor.cross && !items[anchor].reused && !playbackConflict(library,row.sourceKey,row.vodId,detail,anchor,row) &&
           mediaMatches(row,{title:detail.videoInfo.title ?? row.title,proof:mediaProof(detail.videoInfo),episodeLabel:label})){
          const origin=origins[successor.index];
          // Ignoring a reminder changes the notification batch, not the
          // order of the verified releases after the saved episode.
          if(origin===published[position+1] && number===position+2+skip.length)i=successor.index;
        }
      }
      // A verified release snapshot can project a watched mark onto a
      // replacement URL. Never follow an old address now in another slot.
      if (row.nextOrigin && origins[i] !== row.nextOrigin &&
          (!skip.length || origins.includes(row.nextOrigin) || bindings[i] !== undefined && bindings[i] !== 'auto')) return null;
      // Recheck each marked release against the fresh detail. A changed
      // address, correction or gap must never permit an unchecked jump.
      for(const marked of skip){
        if(i<0 || origins[i]!==marked || items[i].reused ||
           playbackConflict(library,row.sourceKey,row.vodId,detail,i,items[i].prior))return null;
        const successor=stepEpisode(detail,i,1,bindings);
        if(!successor || successor.cross)return null;
        i=successor.index;
      }
      if(skip.length && number && origins[i]!==entry?.releasedOrigins?.[number-1])return null;
      if(i<0 || items[i].reused || playbackConflict(library,row.sourceKey,row.vodId,detail,i,items[i].prior))return null;
      const { decodePreview } = await import('./player-preview');
      await decodePreview(urls[i],0,stop,filter);
      if (stop.aborted || enabledSource(row.sourceKey) !== provider) return null;
      return { href: buildWatchUrl({sourceKey:row.sourceKey,vodId:row.vodId,index:i,title:row.title})
          + '&origin=' + origins[i],
        label:episodeLabel(i,detail.episodeInfo?.[i]?.label,bindings[i]),cross:false };
    },
  });
  const primary = 'rounded-full bg-white text-black font-semibold px-6 py-3';
  if(release && requested!==batch){
    return <><button className={primary} onClick={()=>provider ? setRequested(batch) : select()}>
      查找{number?'第'+number+'集':'下一集'}片源
    </button><Link href={resumeLink(row)}>继续上集 · {formatTime(row.playbackPosition)}</Link></>;
  }
  if (next.data) return <>
    {next.data.cross ? <button className={primary} onClick={async()=>{
      const expected=next.data?.href;
      opening.current?.abort();
      const controller=opening.current=new AbortController();
      setNotice('正在核对下一季');
      const href=await nextSeasonHref(row.sourceKey,row.vodId,
        AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]),row.origin).catch(()=>undefined);
      if(controller.signal.aborted)return;
      if(href && href===expected)router.push(href);
      else { setNotice('下一季资料有变化，请重试'); void next.refetch(); }
    }}>{notice || '播放下一季首集'}</button> :
      <Link className={primary} href={next.data.href}>播放{next.data.label}</Link>}
    <Link href={resumeLink(row)}>继续上集 · {formatTime(row.playbackPosition)}</Link>
  </>;
  if (!playing) return <><button className={primary} disabled={next.isFetching}
    onClick={()=>next.isError ? void next.refetch() : select()}>
    {next.isFetching ? '正在核对片源' : next.isError ? '重试查找片源' : '查找下一集片源'}
  </button><Link href={resumeLink(row)}>继续上集 · {formatTime(row.playbackPosition)}</Link></>;
  return <Link className={primary} href={resumeLink(row)}>▶　{row.totalEpisodes>1 ?
    '继续'+episodeLabel(row.episodeIndex,row.episodeLabel,row.binding) : '继续观看'}</Link>;
}

function Art({pic}:{pic?:string}) {
  const mode = useAppStore(s=>s.imageProxyMode);
  const proxy = useAppStore(s=>s.customImageProxy);
  return <SmartImage mode={mode} customProxy={proxy} alt="" url={pic} className="absolute inset-0 w-full h-full object-cover"/>;
}

export function MediaHub({libraryPage}:{libraryPage:boolean}) {
  const router = useRouter();
  const [work,setWork] = useState<Work>();
  const {library,save,failed} = useLibrary();
  const [reload,retry] = useState(0);
  const rows = useLiveQuery(()=>listViewings().catch(()=>null),[reload]);
  const [chosen,choose] = useState('');
  const [selected,select] = useState<Viewing>();
  const [filter,setFilter] = useState('全部');
  const all = useRef<HTMLDialogElement>(null);
  const enabled = useAppStore(s=>s.doubanEnabled);
  const source = useAppStore(s=>s.recommendSource);
  const query = useQuery({
    queryKey:['feature',source],
    enabled:enabled && !libraryPage,
    queryFn: async ({signal}) => source==='bangumi' ? (await api.bangumiCalendar(signal)).days.flatMap(d=>d.items) :
      source==='douban' ? (await api.douban('movie','热门',0,20,signal)).items :
        (await api.hotList('douban_movie_weekly',signal)).items,
    staleTime: 3600000,
  });

  useEffect(()=>{
    if(!rows || failed) return;
    const reconcile=(data:typeof library)=>reconcileViewingLibrary(rows,data);
    // IndexedDB can finish while the library hook still has its initial
    // empty state. The save callback reads the current stored preferences.
    if(reconcile(library)!==library)save(reconcile);
  },[rows,failed,library,save]);

  const detailItem = useMemo(()=>selected ? {sourceKey:selected.sourceKey,vodId:selected.vodId,name:selected.title,pic:selected.pic,
    sourceName:resolveSource(useAppStore.getState(),selected.sourceKey)?.name ?? selected.sourceKey}:null,[selected]);
  if(rows===null || failed) return <div role="alert">读取观看记录失败，请检查本地存储。
    <button className="btn-ghost" onClick={()=>retry(n=>n+1)}>重试</button></div>;
  if(!rows) return <div aria-busy="true" className="h-80 rounded-2xl animate-pulse bg-chip"/>;
  if(libraryPage) return <LibraryWall rows={rows}/>;
  const {hero,current,ordered} = resumeRows(rows,library);
  const state = playbackState(rows);
  const updates = new Map(libraryCards(rows,library).filter(card=>pendingUpdates(card)>0).map(card=>[card.id,card]));
  const playing = (r:Viewing)=>state(r, rowEntry(library,r)).playing;
  const pinRecord = rows.find(r=>r.main && workKey(r,library)===library.pin);
  const active = current.find(r=>workKey(r,library)===chosen);
  const pinned = !active && library.pin && (!pinRecord ? !pinCaughtUp(rows,library) : hero===pinRecord) && library.entries[library.pin];
  const row = active ?? (!pinned || hero && workKey(hero,library)===library.pin ? hero : undefined);
  const release = homeUpdate(rows,library,updates,row,!!pinned);
  const feature = query.data?.[0];
  const title = release?.batchTitle || row?.title || (pinned && pinned.title) || feature?.title;
  const cover = release ? library.entries[release.batchKey!]?.pic : row?.pic || (pinned && pinned.pic) || feature?.cover;
  const others = ordered(row);
  const cards = (items:Viewing[],mode="全部") => items.filter(r=>mode==='全部' || (mode==='在看' ? playing(r) :
    !!updates.get(workKey(r,library)))).map(r=>{
    const update=updates.get(workKey(r,library));
    return <article key={r.id} className="group min-w-0 relative" onContextMenu={e=>{
      e.preventDefault();
      const actions=e.currentTarget.querySelector('details');
      if(actions) actions.open=true;
    }}>
      <Link href={resumeLink(r)} className="relative block aspect-video overflow-hidden rounded-xl bg-chip" aria-label={'继续观看 '+r.title}>
        <Art pic={r.pic}/>
        <span className="absolute bottom-2 left-2 rounded bg-black/75 px-2 text-sm text-white">{progress(r)}</span>
        <progress className="absolute inset-x-0 bottom-0 w-full h-1 accent-sky-400" value={r.playbackPosition} max={r.duration}/>
      </Link>
      {update && <FollowReminder key={update.batchKey} card={update} library={library} badge/>}
      <button className="block truncate max-w-full text-left font-semibold mt-2" onClick={()=>{all.current?.close();select(r);}}>{r.title}</button>
      <div className="text-xs text-muted">剩余 {formatTime(Math.max(0,r.duration-r.playbackPosition))}</div>
      {r.totalEpisodes>1 && <button className="text-sm text-accent group-hover:underline"
        onClick={()=>{all.current?.close();select(r);}}>选集</button>}
      <details><summary className="cursor-pointer text-sm">更多</summary><LibraryActions item={r}/></details>
    </article>;
  });
  return <>
    <section aria-label="今日焦点" className="home-hero">
      {cover && <Art pic={cover}/>}
      <div className="relative z-10 max-w-2xl">
        <p className="text-sm font-semibold text-sky-200 tracking-widest">{release?'追更动态':row?'继续观看':pinned?'首页固定':'今日精选'}</p>
        <h1 className="my-4 font-bold break-words text-3xl md:text-5xl">{title || 'LibreTV'}</h1>
        {row && !release && <p className="mb-5">{progress(row)}　剩余 {formatTime(Math.max(0,row.duration-row.playbackPosition))}</p>}
        <div className="flex gap-3 flex-wrap items-center">
          {release ? <FollowReminder key={release.batchKey} card={release} library={library} primary/> :
            row ? <ResumeAction row={row} playing={playing(row)} select={()=>select(row)}/> : feature && !pinned ? <button className="rounded-full bg-white text-black font-semibold px-6 py-3"
            onClick={()=>setWork(asWork(feature,source==='bangumi'?charts[5]:charts[1]))}>查看作品</button> :
          <Link className="rounded-full bg-white text-black font-semibold px-6 py-3" href={title?'/?s='+encodeURIComponent(title):'/?view=discover'}>
            {title?'查看作品':'浏览发现'}</Link>}
          {row && (release ? <Link href={resumeLink(row)}>继续观看 · {row.title} · {progress(row)}</Link> :
            <button className="px-4 py-3 bg-white/15 rounded-full" onClick={()=>select(row)}>详情{row.totalEpisodes>1?'与选集':''}</button>)}
          {current.length>1 && <button onClick={()=>choose(workKey(current[(current.indexOf(row!)+1)%current.length],library))}>换一部</button>}
        </div>
        {row ? <LibraryActions item={row}/> : pinned && library.pin ? <WorkActions id={library.pin} title={pinned.title} pic={pinned.pic}/> : null}
      </div>
    </section>
    {Array.from(updates.values()).map(card=>card.batchKey &&
      <div key={card.batchKey} className="flex gap-4 items-center flex-wrap mb-4">
        <FollowReminder card={card} library={library}/>
        <button onClick={()=>save(data=>({...data,entries:{...data.entries,[card.batchKey!]:{...data.entries[card.batchKey!],ignored:card.latest}}}),true)}>忽略本次更新</button>
      </div>)}
    {rows[0] && !rows[0].main && !rows[0].sustained && <p className="mb-4 text-sm text-muted">
      短暂试看不改变首页续播，可在<button aria-label="打开观看历史" className="text-accent underline mx-1" onClick={()=>window.dispatchEvent(new Event('libretv:open-history'))}>观看历史</button>中回看。
    </p>}
    {current.length>0 && <section className="mb-8">
      <div className="flex items-center gap-4 mb-4">
        <h2 className="text-xl font-semibold">{others.length ? '继续观看' : '续播管理'}</h2>
        <button className="text-accent" onClick={()=>{setFilter('全部');all.current?.showModal();}}>查看全部续播</button>
        <span className="text-xs text-muted">点开「更多」管理续播</span>
      </div>
      {others.length>0 && <div className="resume-grid one-row">{cards(others)}</div>}
      <dialog ref={all} className="w-11/12 max-w-6xl bg-surface rounded-xl p-5 text-content backdrop:bg-black/60 backdrop:backdrop-blur-md" onClick={e=>{if(e.target===all.current)all.current.close();}}>
        <div className="flex gap-2 mb-5">{['全部','在看','有更新'].map(f=><button key={f} className={filter===f?'btn-primary':'btn-ghost'} onClick={()=>setFilter(f)}>{f}</button>)}
          <button className="ml-auto" onClick={()=>all.current?.close()}>关闭</button></div>
        <div className="resume-grid">{cards(ordered(),filter)}</div>
      </dialog>
    </section>}
    {work && <CatalogDetail row={work} close={()=>setWork(undefined)} onSearch={t=>router.push('/?view=sources&s='+encodeURIComponent(t))}/>}
    <DetailModal item={detailItem} onClose={()=>select(undefined)}/>
  </>;
}
