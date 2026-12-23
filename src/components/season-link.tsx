'use client';

import { useRouter } from 'next/navigation';
import { useState, useEffect, useRef } from 'react';
import { adjacentSeasons, seasonNumber } from '@/lib/catalog';
import { metadataConflict, episodeFits, inspectEpisodes } from '@/lib/catalog-playback';
import { api } from '@/lib/client-api';
import { atSeasonEnd, episodeNumber } from '@/lib/episode-label';
import { readLibrary, sourceId, type Library } from '@/lib/library';
import { enabledSource } from '@/lib/store';
import { buildWatchUrl } from '@/lib/utils';
import { readViewingState, mediaMatches, viewingDb, type Viewing } from '@/lib/viewing';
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
    const variant=/预告|解说|花絮|剪辑版|未删减|无删减|删减版?|加长版?|uncut|extended cut|theatrical cut|特别版|导演剪辑|抢先|枪版|片段|精编|特辑|番外|trailer|teaser/i;
    if(variant.test([detail.videoInfo.typeName,detail.videoInfo.remarks].join(' ')))return true;
    const sourceLabel=detail.episodeInfo?.[index]?.label;
    return sourceLabel!==prior.episodeLabel &&
      (variant.test(sourceLabel ?? '') || variant.test(prior.episodeLabel ?? ''));
  }
  const proof=link.proof ?? {title:link.title};
  return metadataConflict(proof,detail) || !episodeFits(proof,detail,index);
}

export { inspectEpisodes } from '@/lib/catalog-playback';

type SwitchEvidence=Pick<Viewing,'title'|'episodeLabel'|'proof'|'binding'>;

// A confirmed same-cut switch may reconcile different numbering formats,
// never conflicting episode numbers, detached media, or different editions.
export function compatibleSwitch(from:SwitchEvidence,to:SwitchEvidence) {
  if(from.binding===null || to.binding===null)return false;
  const a=episodeNumber(from.episodeLabel,from.binding);
  const b=episodeNumber(to.episodeLabel,to.binding);
  if(!a || !b)return !a && !b && mediaMatches(from,to);
  if(a.episode!==b.episode || a.season!==undefined && b.season!==undefined && a.season!==b.season)return false;
  // Only normalize numbered labels. Special-edition text remains evidence.
  const normalize=(item:SwitchEvidence)=>episodeNumber(item.episodeLabel)
    ? {...item,episodeLabel:String(a.episode)} : item;
  return mediaMatches(normalize(from),normalize(to));
}

export function episodeHref(params:URLSearchParams,index:number,url:string,origin:string) {
  const sp=new URLSearchParams(params);
  const trial=(sp.get('mode') || sp.get('intent'))==='trial';
  for (const key of ['position','mode','resumeEvent','intent','legacy','generic','historyEvent'])sp.delete(key);
  if(trial)sp.set('mode','trial');
  sp.set('index',String(index));
  sp.set('url',url);
  sp.set('origin',origin);
  return '/watch?'+sp;
}

// Called on both sides of preview decoding. Never let a stale provider
// snapshot, correction, or origin-less transition supply a resume position.
export async function verifyTransition(href:string,signal:AbortSignal,snapshot?:VideoDetail) {
  const sp=new URLSearchParams(href.slice(href.indexOf('?')+1));
  const sourceKey=sp.get('source'),vodId=sp.get('id'),origin=sp.get('origin');
  if(!sourceKey || !vodId || !origin || signal.aborted)return;
  const source=enabledSource(sourceKey);
  if(!source)return;
  const detail=snapshot ?? await api.detail(vodId,source,signal);
  if(signal.aborted || detail.videoInfo.sourceKey!==sourceKey)return;
  const items=await inspectEpisodes(sourceKey,vodId,detail);
  const index=items.findIndex(item=>item.origin===origin);
  if(index<0 || !detail.episodes[index] || detail.episodes[index]!==sp.get('url'))return;
  const item=items[index];
  const rule=await viewingDb.rules.get(origin);
  if(signal.aborted || enabledSource(sourceKey)!==source)return;
  if(sp.get('mode')!=='trial' && (item.reused ||
    playbackConflict(readLibrary(),sourceKey,vodId,detail,index,item.prior)))return;
  return {detail,index,origin,evidence:item.evidence,revision:rule?.revisions.at(-1)?.id,binding:rule?.revisions.at(-1)?.target};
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
  const { rows, rules: snapshot } = await readViewingState();
  const [beforeItems,afterItems]=await Promise.all([
    inspectEpisodes(sourceKey,vodId,original,rows,'',snapshot),
    inspectEpisodes(dest.sourceKey,dest.vodId,detail,rows,'',snapshot),
  ]);
  if([...beforeItems,...afterItems].some(item=>item.reused))return;
  const before=beforeItems.map(item=>item.origin),after=afterItems.map(item=>item.origin);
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
  if(end<0 || !atSeasonEnd(original,end,sourceBindings) || playbackConflict(fresh,sourceKey,vodId,original,end,beforeItems[end].prior))return;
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
  if(detail.episodes.lastIndexOf(url)!==detail.episodes.indexOf(url) || playbackConflict(fresh,dest.sourceKey,dest.vodId,detail,index,afterItems[index].prior))return;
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
