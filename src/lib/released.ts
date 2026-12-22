import { adjacentSeasons } from './catalog';
import { metadataConflict, episodeFits } from './catalog-playback';
import { atSeasonEnd, episodeNumber } from './episode-label';
import { canonicalKey, seasonKey, type Library } from './library';
import type { VideoDetail } from './types';
import { viewingOrigin, type Viewing } from './viewing';

export type Released = { key:string; title:string; origins:string[] };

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
    bindings:(origins:string[])=>Promise<Viewing['binding'][]>,through?:string):Promise<Released>{
  const [sourceKey,vodId]=JSON.parse(id);
  const link=data.sources?.[id];
  const title=detail.videoInfo.title?.trim();
  if(!title || sourceKey!==detail.videoInfo.sourceKey || link && metadataConflict(link.proof ?? link,detail))
    throw Error('片源资料已变化');
  const origins=await Promise.all(detail.episodes.map((mediaUrl,episodeIndex)=>viewingOrigin({
    sourceKey,vodId,title,episodeIndex,totalEpisodes:detail.episodes.length,mediaUrl,episodeUrls:detail.episodes,
  })));
  const rules=await bindings(origins);
  const order=origins.map((origin,i)=>({origin,i,n:episodeNumber(detail.episodeInfo?.[i]?.label)}))
    .filter(item=>item.n?.episode && item.n.season!==0).sort((a,b)=>a.n!.episode-b.n!.episode);
  const end=order.at(-1);
  if(!end || !atSeasonEnd(detail,end.i,rules) || order.some(({i})=>
      !detail.episodes[i] || link && !episodeFits(link.proof ?? link,detail,i)))throw Error('季集或剪辑待核对');
  const count=through ? order.findIndex(item=>item.origin===through)+1 : order.length;
  if(!count)throw Error('所选集已变化');
  return {key:seasonKey(data,id),title,origins:order.slice(0,count).map(item=>item.origin)};
}

export function markReleased(data:Library,batches:Released[],value:boolean):Library {
  const entries={...data.entries};
  for(const {key,title,origins} of batches){
    const entry=entries[key] ?? {title,added:Date.now()};
    const episodeMarks={...entry.episodeMarks};
    for(const origin of origins)episodeMarks[origin]=value;
    entries[key]={...entry,watched:undefined,episodeMarks};
  }
  return {...data,entries};
}
