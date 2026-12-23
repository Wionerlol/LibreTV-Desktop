import { episodeNumber } from './episode-label';
import { emptyLibrary, sourceId, type Entry, type Library } from './library';
import { releasedSeason } from './released';
import type { VideoDetail } from './types';
import { mediaMatches, mediaProof, viewingOrigin, type Viewing } from './viewing';

export function confirmedEnded(remarks:string|undefined,count:number){
  const text=remarks?.trim() ?? '';
  const total=text.match(/^全\s*(\d+)\s*集(?:已完结)?$/);
  return total ? Number(total[1])===count : /^(?:已完结|完结|已完|已完毕|已完播)$/.test(text);
}

export function followSource(data:Library,key:string) {
  return Object.values(data.seasons ?? {}).find(route=>route?.next===key)?.toSource ??
    data.seasons?.[key]?.fromSource ??
    Object.keys(data.sources ?? {}).find(id=>data.sources?.[id]?.subject===key);
}

type Series = { count:number; ended:boolean; reversed?:boolean };

function releaseContinues(previous:string[]|undefined,current:string[]) {
  if(!previous?.length || current.length<previous.length)return false;
  const prior=new Map(previous.map((origin,i)=>[origin,i]));
  return previous.some((origin,i)=>current[i]===origin) &&
    current.every((origin,i)=>!prior.has(origin) || prior.get(origin)===i);
}

// A verified release list may survive a URL change. That evidence is only
// valid for notifications, never for seeking or resuming the changed media.
export async function numberedSeries(row:Viewing, detail:VideoDetail, regularOrigins?:string[], entry?:Entry):Promise<Series|undefined> {
  const { episodes, episodeInfo, videoInfo } = detail;
  if (row.binding !== undefined && row.binding !== 'auto' ||
      videoInfo.sourceKey !== row.sourceKey || videoInfo.title?.trim() !== row.title.trim() ||
      episodeInfo?.length !== episodes.length) return;
  const saved = episodeNumber(row.episodeLabel);
  const labels = episodeInfo.map(ep=>episodeNumber(ep.label));
  const regular = labels.filter(n=>n && n.season!==0);
  const reversed = regular[0]?.episode === regular.length && regular.length>1;
  // A truncated first response cannot lower an existing playback baseline.
  if (row.regularCount ? regular.length < row.regularCount : episodes.length < row.totalEpisodes) return;
  if (!regular.length || reversed && !saved || regular.some((n,i)=>!n || n.season !== saved?.season ||
      n.episode !== (reversed ? regular.length-i : i+1))) return;
  const number = saved?.episode ?? labels[row.episodeIndex]?.episode;
  if (!number || !saved && regular.length!==episodes.length) return;
  const origins=regularOrigins ?? (await releasedSeason(emptyLibrary,sourceId(row),detail,
    async()=>[],undefined,[row]).catch(()=>undefined))?.origins;
  if(!origins || origins.length!==regular.length)return;
  if(saved){
    const index=labels.findIndex(label=>label?.episode===number && label?.season===saved.season);
    if(!mediaMatches(row,{title:row.title,proof:mediaProof(videoInfo),episodeLabel:episodeInfo[index]?.label}))return;
    if(origins[number-1]!==row.origin){
      const previous=entry?.releasedOrigins;
      const old=previous?.[number-1];
      if(!entry?.follow || !old || old!==row.origin && entry.releaseAliases?.[old]!==row.origin ||
         !releaseContinues(previous,origins))return;
    }
  }else{
    // A legacy unlabelled anchor can confirm the release count in a strict
    // forward list. It never licenses a resume or changes a media identity.
    if(row.episodeLabel || !mediaMatches(row,{title:row.title,proof:mediaProof(videoInfo)}) ||
       await viewingOrigin({...row,episodeUrls:episodes,mediaUrl:episodes[row.episodeIndex]})!==row.origin)return;
  }
  return {count:origins.length, ...(reversed ? {reversed:true} : {}),
    ended:confirmedEnded(videoInfo.remarks,origins.length)};
}

// Historical totalEpisodes counts raw slots (including SP). Once a regular
// count is known, never let the raw slot count hide the next regular release.
function previousCount(entry:Entry,row:Viewing) {
  return Math.max(entry.observed ?? entry.latest ?? row.regularCount ?? row.totalEpisodes,entry.latest ?? 0,entry.ignored ?? 0);
}

export function followChange(entry: Entry, row: Viewing, series: Series, now: number) {
  if (entry.follow === false || !entry.follow && (!row.sustained || series.ended || entry.removed || series.count<2)) return entry;
  const next = entry.follow ? entry : { ...entry, follow: true };
  const previous=previousCount(entry,row);
  if (series.count <= previous) {
    if(entry.observed===undefined && !entry.latest && !entry.ignored)
      return {...next,observed:series.count};
    return next;
  }
  return { ...next, observed: entry.observed ?? previous, latest: series.count, updated: now };
}

export function hasUpdate(entry?: Entry) {
  return !!entry?.follow && (entry.latest ?? 0) > (entry.ignored ?? 0);
}

// Persist only the identity of the newly released episodes. Starting one of
// them changes row.totalEpisodes, so it cannot serve as the batch boundary.
export async function updateOrigins(row: Viewing, entry: Entry, episodes: string[], reversed = false, regular?:string[]) {
  const start = previousCount(entry,row);
  if(regular){
    // These are verified contiguous regular episodes in episode order. Preserve
    // the batch boundary, not the previous URLs, even if no new episode arrived.
    const pending=hasUpdate(entry) ? entry.updateOrigins?.length ?? 0 : 0;
    if(regular.length<start || regular.length===start && !pending)return;
    const batch=regular.slice(Math.max(entry.ignored ?? 0,start-pending));
    if(regular.length===start && batch.every((origin,i)=>entry.updateOrigins?.[i]===origin))return;
    return batch;
  }
  if (episodes.length <= start) return;
  const origins = hasUpdate(entry) ? [...entry.updateOrigins ?? []] : [];
  for (let order = start; order < episodes.length; order++) {
    const index = reversed ? episodes.length-1-order : order;
    origins.push(await viewingOrigin({ ...row, episodeIndex: index, totalEpisodes: episodes.length,
      mediaUrl: episodes[index], episodeUrls: episodes }));
  }
  return origins;
}

// A confirmed later season may not have been played yet. Establish the
// released baseline without inventing a play or treating old episodes as new.
export function observeRelease(entry:Entry,origins:string[],now:number) {
  if(!entry.follow || !origins.length)return entry;
  const previous=Math.max(entry.observed ?? 0,entry.latest ?? 0,entry.ignored ?? 0);
  if(!previous)return {...entry,observed:origins.length};
  if(origins.length<previous)return entry;
  const pending=hasUpdate(entry) ? entry.updateOrigins?.length ?? 0 : 0;
  const updateOrigins=origins.slice(Math.max(entry.ignored ?? 0,previous-pending));
  if(origins.length===previous){
    if(!pending || updateOrigins.every((origin,i)=>entry.updateOrigins?.[i]===origin))return entry;
    return {...entry,updateOrigins};
  }
  return {...entry,latest:origins.length,updated:now,updateOrigins};
}


// Normal detail visits can supply release evidence for a pin without
// subscribing it or starting any additional network requests.
export function releaseSnapshot(entry:Entry,origins:string[],ended:boolean,aliases?:Entry['releaseAliases']) {
  if(!origins.length || origins.length<Math.max(entry.releasedOrigins?.length ?? 0,entry.latest ?? 0,entry.ignored ?? 0,entry.observed ?? 0))return entry;
  const endedOrigins=ended ? origins : undefined;
  const matched=Object.fromEntries(origins.flatMap((origin,i)=>{
    const prior=aliases ? aliases[origin] : entry.releasedOrigins?.[i]===origin ? entry.releaseAliases?.[origin] : undefined;
    return prior ? [[origin,prior]] : [];
  }));
  const releaseAliases=Object.keys(matched).length ? matched : undefined;
  if(JSON.stringify(entry.releasedOrigins)===JSON.stringify(origins) &&
     JSON.stringify(entry.endedOrigins)===JSON.stringify(endedOrigins) &&
     JSON.stringify(entry.releaseAliases)===JSON.stringify(releaseAliases))return entry;
  return {...entry,releasedOrigins:origins,endedOrigins,releaseAliases};
}

// Keep completion evidence for the release view, scoped to this season and
// known cut. Lookup still requires the actual old history row to exist.
export function releasePlaybackAliases(entry:Entry,origins:string[],detail:VideoDetail,rows:Viewing[]) {
  const previous=entry.releasedOrigins;
  if(!previous || !releaseContinues(previous,origins))return {};
  const labels=new Map(detail.episodeInfo?.flatMap(({label})=>{
    const n=episodeNumber(label);
    return n?.episode && n.season!==0 ? [[n.episode,label] as const] : [];
  }));
  const proof=mediaProof(detail.videoInfo);
  const available=new Set(origins);
  const facts=new Map(rows.filter(row=>row.main && (row.binding===undefined || row.binding==='auto'))
    .map(row=>[row.origin,row]));
  return Object.fromEntries(previous.flatMap((old,i)=>{
    const current=origins[i];
    const label=labels.get(i+1);
    if(!label)return [];
    // On A → B → A both addresses can have main facts. Use the most
    // recent compatible viewing, not the address listed by the last poll.
    let latest:Viewing|undefined;
    for(const origin of [old,entry.releaseAliases?.[old],current]){
      const fact=origin && facts.get(origin);
      if(fact && episodeNumber(fact.episodeLabel)?.episode===i+1 &&
         mediaMatches(fact,{title:fact.title,proof,episodeLabel:label}) &&
         (!latest || fact.sequence>latest.sequence))latest=fact;
    }
    return latest && !available.has(latest.origin) ? [[current,latest.origin]] : [];
  }));
}
