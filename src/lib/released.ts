import { adjacentSeasons } from './catalog';
import { metadataConflict, episodeFits, inspectEpisodes } from './catalog-playback';
import { atSeasonEnd, episodeNumber } from './episode-label';
import { canonicalKey, seasonKey, type Entry, type Library } from './library';
import type { VideoDetail } from './types';
import { mediaDigest, mediaProof, type MediaProof, type Viewing } from './viewing';

export type Released = { key:string; title:string; origins:string[]; identities?:string[] };

// A manually watched episode may have no playback fact. Bind its mark to
// a unique source/edition/number, never to the mutable media address alone.
export async function markIdentities(id:string,detail:VideoDetail,origins:string[],rules:Viewing['binding'][]) {
  return markIdentitiesFor(id,mediaProof(detail.videoInfo),origins.map((_,i)=>detail.episodeInfo?.[i]?.label),origins,rules);
}

export async function markIdentitiesFor(id:string,proof:MediaProof|undefined,raw:(string|undefined)[],origins:string[],rules:Viewing['binding'][]) {
  const numbers=origins.map((_,i)=>episodeNumber(raw[i],rules[i]));
  const labels=numbers.map(n=>n && JSON.stringify([n.season,n.episode]));
  const counts=new Map<string,number>();
  for(const label of labels)if(label)counts.set(label,(counts.get(label) ?? 0)+1);
  const edition=[proof?.title,proof?.year,proof?.director,proof?.cut];
  return Promise.all(origins.map(async (origin,i)=>{
    const label=labels[i];
    const slot=label && counts.get(label)===1 ? label : [origin,raw[i]];
    const rule=rules[i];
    const binding=rule===null?'detached':rule && rule!=='auto' ? [rule.work,rule.season,rule.episode,rule.cut] : 'auto';
    return mediaDigest([id,edition,binding,slot]);
  }));
}

// Only the address projection changes. Unmatched editions stay available
// in the identity ledger if the provider changes back later.
export function projectMarks(entry:Entry,origins:string[],identities:string[]) {
  if(!entry.markIdentities || !Object.keys(entry.markIdentities).length)return entry;
  const episodeMarks={...entry.episodeMarks};
  const records={...entry.markIdentities};
  const addresses=new Set(origins), slots=new Set(identities);
  for(const [id,mark] of Object.entries(records)){
    if(addresses.has(mark.origin) || slots.has(id))delete episodeMarks[mark.origin];
  }
  for(const [index,id] of identities.entries()){
    const mark=records[id];
    if(!mark)continue;
    const origin=origins[index];
    episodeMarks[origin]=mark.value;
    records[id]={...mark,origin};
  }
  if(JSON.stringify(records)===JSON.stringify(entry.markIdentities) &&
     JSON.stringify(episodeMarks)===JSON.stringify(entry.episodeMarks))return entry;
  return {...entry,episodeMarks,markIdentities:records};
}

export function linkedSources(data:Library,id:string,through=false) {
  const subject=seasonKey(data,id);
  let key=canonicalKey(data,id);
  const refs=new Map<string,string>();
  while(data.seasons?.[key]){
    const route=data.seasons[key]!;
    const from=data.sources?.[route.fromSource],to=data.sources?.[route.toSource];
    if(!from || !to || from.subject!==key || to.subject!==route.next ||
        !adjacentSeasons(from.title,to.title) || refs.has(key) && refs.get(key)!==route.fromSource)
      throw Error('请先核对相邻两季的版本');
    refs.set(key,route.fromSource);
    if(through && key===subject)break;
    refs.set(route.next,route.toSource);
    key=route.next;
    if(through && key===subject)break;
  }
  if(refs.size && refs.get(subject)!==id)throw Error('请选择确认关联时的片源');
  return refs;
}

// Only unique, contiguous numbered episodes from this edition count.
// Exclude known specials. Gaps, unknown labels and corrections require review.
export async function releasedSeason(data:Library,id:string,detail:VideoDetail,
    bindings:(origins:string[])=>Promise<Viewing['binding'][]>,through?:string, rows?:Viewing[]):Promise<Released & {identities:string[]}>{
  const [sourceKey,vodId]=JSON.parse(id);
  const link=data.sources?.[id];
  const title=detail.videoInfo.title?.trim();
  if(!title || sourceKey!==detail.videoInfo.sourceKey || link && metadataConflict(link.proof ?? link,detail))
    throw Error('片源资料已变化');
  const items=await inspectEpisodes(sourceKey,vodId,detail,rows);
  const origins=items.map(item=>item.origin);
  const rules=await bindings(origins);
  const order=origins.map((origin,i)=>({origin,i,n:episodeNumber(detail.episodeInfo?.[i]?.label)}))
    .filter(item=>item.n?.episode && item.n.season!==0).sort((a,b)=>a.n!.episode-b.n!.episode);
  const end=order.at(-1);
  if(!end || !atSeasonEnd(detail,end.i,rules) || order.some(({i})=>
      items[i].reused || !detail.episodes[i] || link && !episodeFits(link.proof ?? link,detail,i)))throw Error('季集或剪辑待核对');
  const count=through ? order.findIndex(item=>item.origin===through)+1 : order.length;
  if(!count)throw Error('所选集已变化');
  const identities=await markIdentities(id,detail,origins,rules);
  return {key:seasonKey(data,id),title,identities:order.slice(0,count).map(item=>identities[item.i]),origins:order.slice(0,count).map(item=>item.origin)};
}

export function markReleased(data:Library,batches:Released[],value:boolean):Library {
  const entries={...data.entries};
  for(const {key,title,origins,identities} of batches){
    const entry=entries[key] ?? {title,added:Date.now()};
    const projected=identities ? projectMarks(entry,origins,identities) : entry;
    const episodeMarks={...projected.episodeMarks};
    const records={...projected.markIdentities};
    for(const [i,origin] of origins.entries()){
      episodeMarks[origin]=value;
      if(identities?.[i])records[identities[i]]={origin,value};
    }
    entries[key]={...projected,...value ? {watchedAt:Date.now()} : {},watched:undefined,episodeMarks,markIdentities:records};
  }
  return {...data,entries};
}

// "Through this episode" is confined to a single, unambiguous run.
// Never infer an order from the provider's array or cross a correction.
export function watchedThrough(detail: VideoDetail, index: number, rules: Viewing['binding'][]) {
  const from = rules[index];
  const selected = episodeNumber(detail.episodeInfo?.[index]?.label, from);
  if (from === null || !selected?.episode || selected.season === 0 || selected.episode > detail.episodes.length) return [];
  const indices = new Map<number,number>();
  const urls = new Set<string>();
  for (const [i, url] of detail.episodes.entries()) {
    const rule = rules[i];
    const n = episodeNumber(detail.episodeInfo?.[i]?.label, rule);
    if (!n?.episode || n.season !== selected.season || n.episode > selected.episode) continue;
    if (!url || urls.has(url) || indices.has(n.episode) || rule === null) return [];
    if (from && from !== 'auto' || rule && rule !== 'auto') {
      if (!from || from === 'auto' || !rule || rule === 'auto' || from.work !== rule.work || from.cut !== rule.cut) return [];
    }
    indices.set(n.episode,i);
    urls.add(url);
  }
  return indices.size === selected.episode ? Array.from({length:selected.episode}, (_, i)=>indices.get(i+1)!) : [];
}
