'use client';

import { useRouter } from 'next/navigation';
import { useState, useEffect, useRef } from 'react';
import { adjacentSeasons, seasonNumber } from '@/lib/catalog';
import { api } from '@/lib/client-api';
import { episodeNumber } from '@/lib/episode-label';
import { readLibrary, sourceId, type Library } from '@/lib/library';
import { enabledSource } from '@/lib/store';
import { buildWatchUrl } from '@/lib/utils';
import { viewingDb, viewingOrigin } from '@/lib/viewing';
import { useLibrary } from './library-actions';

export function seasonRoute(data:Library,sourceKey:string,vodId:string) {
  const id=sourceId({sourceKey,vodId});
  const from=data.sources?.[id];
  const subject=from?.subject;
  const route=subject ? data.seasons?.[subject] : undefined;
  if(!route || route.fromSource!==id)return;
  const next=data.sources?.[route.toSource];
  if(!next || !from || next.subject!==route.next || !adjacentSeasons(from.title,next.title))return;
  const [source,key]=JSON.parse(route.toSource) as [string,string];
  return {sourceKey:source,vodId:key,title:next.title};
}

export async function nextSeasonHref(sourceKey:string,vodId:string,signal:AbortSignal) {
  const dest=seasonRoute(readLibrary(),sourceKey,vodId);
  if(!dest)return;
  const source=enabledSource(dest.sourceKey);
  if(!source)return;
  const detail=await api.detail(dest.vodId,source,signal);
  if(detail.videoInfo.sourceKey!==dest.sourceKey || detail.videoInfo.title?.trim()!==dest.title.trim())return;
  const urls=detail.episodes;
  const origins=await Promise.all(urls.map((mediaUrl,episodeIndex)=>viewingOrigin({
    ...dest,episodeIndex,mediaUrl,episodeUrls:urls,totalEpisodes:urls.length,
  })));
  const rules=await viewingDb.rules.bulkGet(origins);
  const season=seasonNumber(dest.title);
  if (rules.some(rule=>rule?.revisions.at(-1)?.target!==undefined && rule.revisions.at(-1)?.target!=='auto'))return;
  const starts=urls.flatMap((url,i)=>{
    const n=episodeNumber(detail.episodeInfo?.[i]?.label);
    return url && n?.episode===1 && n.season!==0 && (n.season===undefined || season===n.season) ? [i] : [];
  });
  if(starts.length!==1 || signal.aborted || enabledSource(dest.sourceKey)!==source ||
    JSON.stringify(seasonRoute(readLibrary(),sourceKey,vodId))!==JSON.stringify(dest))return;
  const index=starts[0];
  if(urls.lastIndexOf(urls[index])!==urls.indexOf(urls[index]))return;
  return buildWatchUrl({...dest,index,episodeUrl:urls[index]})+'&origin='+origins[index];
}

export function SeasonLink({sourceKey,vodId}:{sourceKey:string;vodId:string}) {
  const {library}=useLibrary();
  const [notice,setNotice]=useState('');
  const request=useRef<AbortController | null>(null);
  useEffect(()=>()=>request.current?.abort(),[sourceKey,vodId]);
  const router=useRouter();
  const next=seasonRoute(library,sourceKey,vodId);
  if(!next)return null;
  return <button className="btn-ghost" onClick={async()=>{
    setNotice('正在核对下一季');
    request.current?.abort();
    const controller=request.current=new AbortController();
    const href=await nextSeasonHref(sourceKey,vodId,AbortSignal.any([controller.signal,AbortSignal.timeout(8000)])).catch(()=>undefined);
    if(controller.signal.aborted)return;
    if(href)router.push(href);
    else setNotice('下一季首集待核实，重试');
  }}>{notice || '下一季 · '+next.title}</button>;
}
