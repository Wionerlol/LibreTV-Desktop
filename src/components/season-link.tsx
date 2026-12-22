'use client';

import { useRouter } from 'next/navigation';
import { useState, useEffect, useRef } from 'react';
import { adjacentSeasons, seasonNumber } from '@/lib/catalog';
import { metadataConflict, episodeFits } from '@/lib/catalog-playback';
import { api } from '@/lib/client-api';
import { atSeasonEnd, episodeNumber } from '@/lib/episode-label';
import { readLibrary, sourceId, type Library } from '@/lib/library';
import { enabledSource } from '@/lib/store';
import { buildWatchUrl } from '@/lib/utils';
import { viewingDb, viewingOrigin, type Viewing } from '@/lib/viewing';
import type { VideoDetail } from '@/lib/types';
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

// A provider can reuse its vodId and even its media URL. A saved digest
// alone must never override new evidence of a different movie or edition.
export function playbackConflict(data:Library,sourceKey:string,vodId:string,detail:VideoDetail,index:number,
  prior?:Pick<Viewing,'title'|'episodeLabel'|'binding'>) {
  const link=data.sources?.[sourceId({sourceKey,vodId})];
  if(detail.videoInfo.sourceKey!==sourceKey)return true;
  if(prior) {
    const before=episodeNumber(prior.episodeLabel);
    const current=episodeNumber(detail.episodeInfo?.[index]?.label);
    // Providers sometimes repair an old mislabeled slot. A changed label
    // must identify exactly the episode the user confirmed for this media.
    const corrected=prior.binding && prior.binding!=='auto' && current &&
      current.season===prior.binding.season && current.episode===prior.binding.episode;
    if (before && current && !corrected && (before.episode!==current.episode ||
      before.season!==undefined && current.season!==undefined && before.season!==current.season)) return true;
  }
  if(!link) {
    if(!prior)return false;
    // Raw history is not a catalogue match. Compare only explicit conflicts,
    // including a repurposed link that previously pointed at the local file.
    const actual=detail.videoInfo.title?.trim();
    if(actual && actual!==prior.title.trim())return true;
    // The saved title itself can name a specific cut. Detect newly supplied
    // edition evidence separately, without rejecting an unchanged title.
    const variant=/预告|解说|花絮|剪辑版|删减版|加长版|特别版|导演剪辑|抢先|枪版|片段|精编|特辑|番外|trailer|teaser/i;
    if(variant.test([detail.videoInfo.typeName,detail.videoInfo.remarks].join(' ')))return true;
    const sourceLabel=detail.episodeInfo?.[index]?.label;
    return sourceLabel!==prior.episodeLabel &&
      (variant.test(sourceLabel ?? '') || variant.test(prior.episodeLabel ?? ''));
  }
  const proof=link.proof ?? {title:link.title};
  return metadataConflict(proof,detail) || !episodeFits(proof,detail,index);
}

function episodeOrigins(sourceKey:string, vodId:string, detail:VideoDetail) {
  return Promise.all(detail.episodes.map((mediaUrl,episodeIndex) => viewingOrigin({
    sourceKey,vodId,title:detail.videoInfo.title ?? '',episodeIndex,mediaUrl,
    episodeUrls:detail.episodes,totalEpisodes:detail.episodes.length,
  })));
}

export async function nextSeasonHref(sourceKey:string,vodId:string,signal:AbortSignal,currentOrigin?:string) {
  const data=readLibrary();
  const dest=seasonRoute(data,sourceKey,vodId);
  const from=data.sources?.[sourceId({sourceKey,vodId})];
  if(!dest || !from || signal.aborted)return;
  const source=enabledSource(sourceKey);
  const target=enabledSource(dest.sourceKey);
  if(!source || !target)return;

  // The route identifies a pair of provider records, not immutable media.
  // Refresh both, then check all current rules in one read after network I/O.
  const [original,detail]=await Promise.all([
    api.detail(vodId,source,signal),
    api.detail(dest.vodId,target,signal),
  ]);
  if(signal.aborted || original.videoInfo.sourceKey!==sourceKey || original.videoInfo.title?.trim()!==from.title.trim() ||
     detail.videoInfo.sourceKey!==dest.sourceKey || detail.videoInfo.title?.trim()!==dest.title.trim())return;
  const [before,after]=await Promise.all([
    episodeOrigins(sourceKey,vodId,original),episodeOrigins(dest.sourceKey,dest.vodId,detail),
  ]);
  const rules=await viewingDb.rules.bulkGet([...before,...after]);
  if(signal.aborted || enabledSource(sourceKey)!==source || enabledSource(dest.sourceKey)!==target)return;
  const fresh=readLibrary();
  if (fresh.sources?.[sourceId({sourceKey,vodId})]?.subject!==from.subject ||
      JSON.stringify(seasonRoute(fresh,sourceKey,vodId))!==JSON.stringify(dest))return;

  const bindings=rules.map(rule=>rule?.revisions.at(-1)?.target);
  const sourceBindings=bindings.slice(0,before.length);
  const fromSeason=seasonNumber(from.title);
  const numbers=original.episodeInfo?.map(info=>episodeNumber(info.label));
  const last=numbers?.reduce((max,n)=>Math.max(max,n?.season===0 ? 0 : n?.episode ?? 0),0);
  const end=currentOrigin!==undefined ? before.indexOf(currentOrigin) :
    numbers?.findIndex(n=>n && n.season!==0 && n.episode===last) ?? -1;
  if(end<0 || !atSeasonEnd(original,end,sourceBindings) || playbackConflict(fresh,sourceKey,vodId,original,end))return;
  const originalSeason=numbers?.[end]?.season;
  if(originalSeason!==undefined && fromSeason!==undefined && originalSeason!==fromSeason)return;
  const season=seasonNumber(dest.title);
  if(bindings.slice(before.length).some(binding=>binding!==undefined && binding!=='auto'))return;
  const starts=detail.episodes.flatMap((url,i)=>{
    const n=episodeNumber(detail.episodeInfo?.[i]?.label);
    return url && n?.episode===1 && n.season!==0 && (n.season===undefined || season===n.season) &&
      (n.season===undefined || originalSeason===undefined || n.season===originalSeason+1) ? [i] : [];
  });
  if(starts.length!==1)return;
  const index=starts[0];
  const url=detail.episodes[index];
  if(detail.episodes.lastIndexOf(url)!==detail.episodes.indexOf(url) || playbackConflict(fresh,dest.sourceKey,dest.vodId,detail,index))return;
  return buildWatchUrl({...dest,index,episodeUrl:url})+'&origin='+after[index];
}

export function SeasonLink({sourceKey,vodId,currentOrigin}:{sourceKey:string;vodId:string;currentOrigin:string}) {
  const {library}=useLibrary();
  const [notice,setNotice]=useState('');
  const request=useRef<AbortController | null>(null);
  useEffect(()=>()=>request.current?.abort(),[sourceKey,vodId,currentOrigin]);
  const router=useRouter();
  const next=seasonRoute(library,sourceKey,vodId);
  if(!next)return null;
  return <button className="btn-ghost" onClick={async()=>{
    setNotice('正在核对下一季');
    request.current?.abort();
    const controller=request.current=new AbortController();
    const href=await nextSeasonHref(sourceKey,vodId,AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]),currentOrigin).catch(()=>undefined);
    if(controller.signal.aborted)return;
    if(href)router.push(href);
    else setNotice('下一季首集待核实，重试');
  }}>{notice || '下一季 · '+next.title}</button>;
}
