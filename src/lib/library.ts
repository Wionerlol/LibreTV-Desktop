import { episodeNumber } from './episode-label';
import type { Scores } from './catalog';
import { sustainedAfter, type Viewing } from './viewing';

export type Entry = {
  title: string; score?: number; platform?: string; year?: number; region?: string; genre?: string; pic?: string; added: number; want?: boolean; star?: boolean;
  follow?: boolean; hidden?: boolean; watched?: boolean; removed?: boolean;
  scores?: Scores; starredAt?:number; wantedAt?:number; watchedAt?:number;
  markIdentities?: Record<string,{origin:string;value:boolean}>;
  releasedOrigins?: string[]; endedOrigins?: string[];
  releaseAliases?: Record<string,string>;
  episodeMarks?: Record<string,boolean>;
  updateOrigins?: string[]; hiddenAt?: number; ignored?: number; observed?: number; latest?: number; updated?: number;
};
export type Library = Connections & {
  entries: Record<string, Entry>;
  pin?: string;
  lists: { id: string; title: string; members: string[]; rule?: string }[];
  orders?: Record<string, string[]>;
  sorting?: Record<string,string>;
};
export const libraryKey = 'libretv-library-v1';
export const emptyLibrary: Library = { entries: {}, lists: [] };

export function isLibrary(value: unknown): value is Library {
  const data = value as Library;
  const strings = (a: unknown) => Array.isArray(a) && a.every(s => typeof s === 'string');
  return !!data && typeof data === 'object' && !!data.entries && typeof data.entries === 'object'
    && validLinks(data) && !Array.isArray(data.entries) && Object.entries(data.entries).every(([key,e]) =>
      !(key in Object.prototype) && !!e && typeof e.title === 'string' && Number.isFinite(e.added)
      && (e.pic === undefined || typeof e.pic === 'string' && /^https?:\/\//i.test(e.pic))
      && (e.scores===undefined || !!e.scores && typeof e.scores==='object' && !Array.isArray(e.scores) &&
        Object.entries(e.scores).every(([k,v])=>['豆瓣','IMDb','TMDB','Bangumi'].includes(k) && (v===null || Number.isFinite(v))))
      && (e.markIdentities===undefined || !!e.markIdentities && typeof e.markIdentities==='object' && !Array.isArray(e.markIdentities) &&
        Object.entries(e.markIdentities).every(([k,v])=>/^[a-f0-9]{64}$/.test(k) && !!v && typeof v.origin==='string' && /^[a-f0-9]{64}$/.test(v.origin) && typeof v.value==='boolean'))
      && (e.releasedOrigins===undefined || Array.isArray(e.releasedOrigins) && e.releasedOrigins.every(v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v)))
      && (e.releaseAliases===undefined || !!e.releaseAliases && typeof e.releaseAliases==='object' && !Array.isArray(e.releaseAliases) &&
        Object.entries(e.releaseAliases).every(([k,v])=>/^[a-f0-9]{64}$/.test(k) && typeof v==='string' && /^[a-f0-9]{64}$/.test(v)))
      && (e.endedOrigins===undefined || Array.isArray(e.endedOrigins) && e.endedOrigins.every(v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v)))
      && (e.updateOrigins === undefined || Array.isArray(e.updateOrigins) && e.updateOrigins.every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)))
      && (e.episodeMarks === undefined || !!e.episodeMarks && typeof e.episodeMarks==='object' &&
        Object.entries(e.episodeMarks).every(([k,v])=>/^[a-f0-9]{64}$/.test(k) && typeof v==='boolean'))
      && [e.platform,e.region,e.genre].every(x => x === undefined || typeof x === "string")
      && [e.want,e.star,e.follow,e.hidden,e.watched,e.removed].every(x => x === undefined || typeof x === 'boolean')
      && [e.score,e.year,e.starredAt,e.wantedAt,e.watchedAt,e.observed,e.latest,e.updated,e.ignored,e.hiddenAt].every(x => x === undefined || Number.isFinite(x)))
    && (data.pin === undefined || typeof data.pin === 'string')
    && Array.isArray(data.lists) && data.lists.every(list => list && typeof list.id === 'string'
      && typeof list.title === 'string' && strings(list.members) && (!list.rule || typeof list.rule === 'string'))
    && (!data.orders || Object.values(data.orders).every(strings))
    && (!data.sorting || Object.values(data.sorting).every(v => typeof v === 'string'));
}

type SourceRef = {sourceKey:string; vodId:string};
type Proof = {title:string; year?:number; directors?:string; region?:string; isTv?:boolean};
type Subject = Proof & {key:string; cover?:string};
type Association = {subject:string; title:string; manual:boolean; proof?:Proof};
type SeasonRoute = {next:string; fromSource:string; toSource:string};
type Connections = {
  sources?: Record<string,Association|null>;
  seasons?: Record<string,SeasonRoute|null>;
};

export function sourceId(source:SourceRef) {
  return JSON.stringify([source.sourceKey,source.vodId]);
}

function validLinks(data:Library) {
  const subject = (id:string) => typeof id==='string' && /^(豆瓣|Bangumi|IMDb|TMDB)\/[^/\s]{1,120}$/.test(id);
  if (data.sources!==undefined && (!data.sources || typeof data.sources!=='object' ||
    Array.isArray(data.sources) || !Object.entries(data.sources).every(([key,value])=>{
      try {
        const ref=JSON.parse(key);
        return Array.isArray(ref) && ref.length===2 && ref.every(s=>typeof s==='string' && s.length>0) &&
          JSON.stringify(ref)===key && (value===null || !!value && subject(value.subject) &&
          typeof value.manual==='boolean' && typeof value.title==='string' && (value.proof===undefined ||
            !!value.proof && typeof value.proof.title==='string' &&
            (value.proof.year===undefined || Number.isFinite(value.proof.year)) &&
            (value.proof.directors===undefined || typeof value.proof.directors==='string') &&
            (value.proof.region===undefined || typeof value.proof.region==='string') &&
            (value.proof.isTv===undefined || typeof value.proof.isTv==='boolean')));
      } catch {return false;}
    }))) return false;
  if (data.seasons===undefined) return true;
  if (!data.seasons || typeof data.seasons!=='object' || Array.isArray(data.seasons)) return false;
  const previous = new Map<string,string>();
  for (const [id,route] of Object.entries(data.seasons)) {
    if (!subject(id)) return false;
    if (route===null) continue;
    if (!route || !subject(route.next) || previous.has(route.next) ||
      data.sources?.[route.fromSource]?.subject!==id || data.sources?.[route.toSource]?.subject!==route.next) return false;
    previous.set(route.next,id);
  }
  for (const id of previous.keys()) {
    let parent=previous.get(id);
    while(parent) {
      if(parent===id)return false;
      parent=previous.get(parent);
    }
  }
  return true;
}

export function catalogSource(data:Library,ref:SourceRef) {
  const link = data.sources?.[sourceId(ref)];
  return link===null ? null : link?.subject;
}

// Source aliases identify one season. Only series-level preferences and cards
// should follow parent routes. Episode counts are never comparable across seasons.
export function seasonKey(data:Library,id:string) {
  return data.sources?.[id]?.subject ?? id;
}

export function seasonEntry(data:Library,id:string):Entry|undefined {
  return data.entries[seasonKey(data,id)];
}

export function rowKey(data:Library,row:Viewing) {
  if(row.binding===null && catalogSource(data,row))return 'detached:'+row.origin;
  return seasonKey(data,workKey(row));
}

export function rowEntry(data:Library,row:Viewing):Entry|undefined {
  const id=rowKey(data,row);
  const entry=data.entries[id];
  const root=canonicalKey(data,id);
  // Old linked seasons stored individual marks on the series root. An
  // exact source-scoped digest is evidence; a series total never is.
  const mark=root!==id ? data.entries[root]?.episodeMarks?.[row.origin] : undefined;
  if(!entry || mark===undefined || entry.episodeMarks?.[row.origin]!==undefined)return entry;
  return {...entry,episodeMarks:{...entry.episodeMarks,[row.origin]:mark}};
}

// Move only a proven per-media mark from the legacy shared bucket. This
// makes later unlinks reversible without assigning ambiguous counts.
export function recoverSeasonMarks(data:Library,rows:Viewing[]) {
  let entries=data.entries;
  for(const row of rows){
    const key=rowKey(data,row);
    const root=canonicalKey(data,key);
    if(root===key || !entries[key] || row.binding===null)continue;
    const value=entries[root]?.episodeMarks?.[row.origin];
    if(value===undefined || entries[key].episodeMarks?.[row.origin]!==undefined)continue;
    const marks={...entries[root].episodeMarks};
    delete marks[row.origin];
    entries={...entries,[root]:{...entries[root],episodeMarks:marks},
      [key]:{...entries[key],episodeMarks:{...entries[key].episodeMarks,[row.origin]:value}}};
  }
  return entries===data.entries ? data : {...data,entries};
}

export function canonicalKey(data:Library,id:string) {
  let key=seasonKey(data,id);
  const routes=Object.entries(data.seasons ?? {});
  for(let i=0;i<routes.length;i++){
    const parent=routes.find(([,r])=>r?.next===key);
    if(!parent)break;
    key=parent[0];
  }
  return key;
}

// Consolidate work-level actions, never media identities or time positions.
// An explicit opt-out must survive association and future automatic checks.
export function consolidate(data:Library):Library {
  if(!data.sources && !data.seasons)return data;
  const entries={...data.entries};
  const remap=(ids:string[])=>[...new Set(ids.map(id=>canonicalKey(data,id)))];
  for(const [key,old] of Object.entries(data.entries)){
    const id=seasonKey(data,key);
    if(id===key)continue;
    const current=entries[id];
    if(!current)entries[id]=old;
    else {
      const merged={...old,...current,added:Math.min(current.added,old.added),
        markIdentities:{...old.markIdentities,...current.markIdentities},
        episodeMarks:{...old.episodeMarks,...current.episodeMarks}};
      for(const flag of ['star','want','follow','watched','hidden','removed'] as const){
        if(old[flag]===undefined || current[flag]===undefined)continue;
        merged[flag]=flag==='follow' ? old.follow && current.follow : old[flag] || current[flag];
      }
      entries[id]=merged;
    }
    delete entries[key];
  }
  const groups=new Map<string,string[]>();
  for(const [key,route] of Object.entries(data.seasons ?? {})){
    if(!route)continue;
    const root=canonicalKey(data,key);
    const ids=groups.get(root) ?? [root];
    ids.push(route.next);
    groups.set(root,ids);
    // Earlier versions kept just the root. Never guess which season owned
    // its counters or move marks away from the stored record.
    for(const [subject,source] of [[key,route.fromSource],[route.next,route.toSource]]){
      entries[subject] ??= {title:data.sources?.[source]?.title ?? subject,added:entries[root]?.added ?? 0};
    }
  }
  for(const ids of groups.values()){
    const flags=ids.map(id=>entries[id].follow);
    const follow=flags.includes(false)?false:flags.includes(true)?true:undefined;
    for(const id of ids)if(entries[id].follow!==follow)entries[id]={...entries[id],follow};
    const root=ids[0];
    for(const flag of ['want','star'] as const){
      if(ids.some(id=>entries[id][flag]))entries[root]={...entries[root],[flag]:true};
    }
  }
  return {...data,entries,pin:data.pin && canonicalKey(data,data.pin),
    lists:data.lists.map(list=>({...list,members:remap(list.members)})),
    orders:data.orders && Object.fromEntries(Object.entries(data.orders).map(([id,order])=>[id,remap(order)]))};
}

export function editSeries(data:Library,id:string,values:Partial<Entry>):Library {
  const entries={...data.entries};
  const root=canonicalKey(data,id);
  const times={...values.want ? {wantedAt:Date.now()} : {},...values.star ? {starredAt:Date.now()} : {},
    ...values.watched ? {watchedAt:Date.now()} : {}};
  for(const key of Object.keys(entries)){
    if(canonicalKey(data,key)===root)entries[key]={...entries[key],...values,...times};
  }
  return {...data,entries};
}

export function associate(data:Library,row:Subject,source:SourceRef & {name:string},manual:boolean) {
  const id=sourceId(source);
  const old=data.sources?.[id];
  if(old!==undefined && (!old && !manual || old && (old.subject!==row.key || !manual && old.proof)))return data;
  const key=row.key;
  const {title,year,directors,region,isTv}=row;
  const entry=data.entries[key] ?? {title:row.title,added:Date.now(),year:row.year,
    pic:row.cover && /^https?:\/\//i.test(row.cover)?row.cover:undefined};
  return consolidate({...data,entries:{...data.entries,[key]:entry},
    sources:{...data.sources,[id]:{subject:row.key,title:source.name,manual:manual || !!old?.manual,proof:{title,year,directors,region,isTv}}}});
}

export function detachSource(data:Library,id:string) {
  const seasons={...data.seasons};
  for (const [key,route] of Object.entries(seasons)){
    if(route?.fromSource===id || route?.toSource===id)seasons[key]=null;
  }
  return {...data,seasons,sources:{...data.sources,[id]:null}};
}

export function rememberMatch(row:Subject,source:SourceRef & {name:string}) {
  try {
    const before=readLibrary();
    const data=associate(before,row,source,false);
    if(data===before || !isLibrary(data))return false;
    localStorage.setItem(libraryKey,JSON.stringify(data));
    window.dispatchEvent(new Event(libraryKey));
    return true;
  } catch { return false; }
}

export function workKey(row:Viewing,library?:Library) {
  const key=row.sharedWork ?? (row.binding && row.binding!=='auto' ? 'work:'+row.binding.work : sourceId(row));
  if(row.binding===null && library?.sources?.[key])return 'detached:'+row.origin;
  return library ? canonicalKey(library,key) : key;
}

// A replay can span multiple sessions and explicitly aligned sources.
// Historical watched marks survive a replay, but completion of this round wins.
export function playbackState(rows: Viewing[]) {
  const key = (row: Viewing) => JSON.stringify([row.timeline, row.round]);
  const replay = new Set(rows.filter(row => row.round && row.eligible && row.intent === 'rewatch').map(key));
  return (row: Viewing, entry?: Entry) => {
    const rewatch = !!row.rewatchRound || replay.has(key(row));
    const playing = rewatch ? !row.watched :
      !entry?.watched && !(entry?.episodeMarks?.[row.origin] ?? row.watched);
    return { rewatch, playing };
  };
}

export function isSeries(row:Viewing,library:Library){
  const link=library.sources?.[sourceId(row)];
  return row.totalEpisodes>1 || !!link?.proof?.isTv || !!library.seasons?.[workKey(row,library)] ||
    link?.proof?.isTv!==false && (rowEntry(library,row)?.follow!==undefined || !!row.regularCount);
}

// A single published episode is not proof that the work is a movie.
// Keep the pin until every season has a confirmed terminal snapshot.
export function pinComplete(rows:Viewing[],library:Library) {
  const id=library.pin;
  if(!id)return false;
  const fixed=rows.find(r=>r.main && workKey(r,library)===id);

  const state=playbackState(rows);
  if(fixed && !isSeries(fixed,library))return !state(fixed,rowEntry(library,fixed)).playing;
  return pinCaughtUp(rows,library,true);
}

export function releaseWatched(entry:Entry,origin:string,seen:(origin:string)=>boolean){
  const prior=entry.releaseAliases?.[origin];
  return entry.episodeMarks?.[origin] ?? (seen(origin) || !!prior && entry.episodeMarks?.[prior]!==false && seen(prior));
}

function ignoredRelease(entry:Entry,index:number,snapshotLength:number) {
  const baseline=entry.observed ?? Math.max(0,(entry.latest ?? snapshotLength)-(entry.updateOrigins?.length ?? 0));
  return index>=baseline && index<(entry.ignored ?? 0);
}

export function pinCaughtUp(rows:Viewing[],library:Library,terminal=false) {
  const id=library.pin;
  if(!id)return false;
  const seasons=Object.keys(library.entries).filter(k=>canonicalKey(library,k)===id);
  return seasons.length>0 && seasons.every(key=>{
    const entry=library.entries[key];
    const snapshot=terminal ? entry.endedOrigins : entry.releasedOrigins ?? entry.endedOrigins;
    const finished=new Set(rows.filter(r=>r.main && r.watched && rowKey(library,r)===key).map(r=>r.origin));
    return !!snapshot?.length && snapshot.every((origin,i)=>
      !terminal && ignoredRelease(entry,i,snapshot.length) ||
      releaseWatched(entry,origin,id=>finished.has(id)));
  });
}

export function reconcileViewingLibrary(rows:Viewing[],library:Library) {
  const data=recoverSeasonMarks(library,rows);
  const changes:Record<string,Entry>={};
  for(const row of rows){
    const id=rowKey(data,row);
    if(!row.sustained || changes[id])continue;
    const root=workKey(row,data);
    const parent=data.entries[root];
    if(parent?.hidden && sustainedAfter(rows,row,parent.hiddenAt))changes[root]={...parent,hidden:false};
    const current=data.entries[id];
    if(current && !(current.hidden && sustainedAfter(rows,row,current.hiddenAt)))continue;
    changes[id]=current ? {...current,hidden:false} :
      {title:row.title,pic:row.pic?.match(/^https?:\/\//i)?row.pic:undefined,added:row.timestamp};
  }
  const release=pinComplete(rows,data);
  return release || Object.keys(changes).length ? {...data,pin:release ? undefined : data.pin,
    entries:{...data.entries,...changes}} : data;
}

// A notification may omit ignored episodes. Only skip an unbroken run
// of explicit watched marks anchored to the same verified release list.
export function homeSuccessor(row:Viewing,entry:Entry|undefined,playing:boolean) {
  const current=episodeNumber(row.episodeLabel,row.binding)?.episode;
  const published=entry?.releasedOrigins;
  const skip:string[]=[];
  if(current && published && !playing && (row.binding===undefined || row.binding==='auto')){
    const anchor=published[current-1];
    if(anchor && (anchor===row.origin || entry.releaseAliases?.[anchor]===row.origin)){
      for(let i=current;i<published.length && entry.episodeMarks?.[published[i]];i++)skip.push(published[i]);
    }
  }
  return {number:current ? current+skip.length+1 : undefined,skip};
}

export function resumeRows(rows: Viewing[], library: Library) {
  const seen = new Set<string>();
  const state = playbackState(rows);
  const finished = new Set(rows.filter(row=>row.main && row.watched).map(row=>row.origin));
  const caughtUp=pinCaughtUp(rows,library);
  const current = rows.filter(row => {
    const key = workKey(row,library);
    if (!row.main || seen.has(key)) return false;
    seen.add(key);
    const entry = rowEntry(library,row);
    const root = library.entries[key];
    const hidden = root?.hidden && !sustainedAfter(rows,row,root.hiddenAt);
    const { playing } = state(row, entry);
    if(key===library.pin && caughtUp && !playing)return false;
    // Use the same anchored sequence as the home action. A manual mark on
    // the adjacent episode alone does not exhaust an existing season.
    const {skip,number}=homeSuccessor(row,entry,playing);
    const target=skip.length && number ? (skip[0]===row.nextOrigin ? entry?.releasedOrigins?.[number-1] : undefined) : row.nextOrigin;
    const next = target && row.binding !== null && row.totalEpisodes > 1 &&
      !(entry ? releaseWatched(entry,target,id=>finished.has(id)) : finished.has(target));
    const season=catalogSource(library,row);
    const route=season ? library.seasons?.[season] : undefined;
    const linkedSeason=route?.fromSource===sourceId(row) && (row.binding===undefined || row.binding==='auto') &&
      (!row.sharedWork || row.sharedWork===sourceId(row));
    const successor=linkedSeason ? library.entries[route.next] : undefined;
    const successorOrigins=successor?.releasedOrigins ?? successor?.endedOrigins;
    const linkedResume=linkedSeason && (!successor || !successorOrigins?.length || successorOrigins.some((origin,i)=>
      !ignoredRelease(successor,i,successorOrigins.length) && !releaseWatched(successor,origin,id=>finished.has(id))));
    const seriesRelease=linkedSeason && Object.entries(library.entries).some(([id,other])=>
      id!==season && canonicalKey(library,id)===key && other.follow && (other.latest ?? 0)>(other.ignored ?? 0) &&
      other.updateOrigins?.some(origin=>!releaseWatched(other,origin,id=>finished.has(id))));
    const release = !!entry?.follow && !!entry.latest && entry.latest > (entry.ignored ?? 0) &&
      (entry.updateOrigins?.length ? entry.updateOrigins.some(origin=>!releaseWatched(entry,origin,id=>finished.has(id))) :
        entry.latest > (row.regularCount ?? row.totalEpisodes));
    const pinnedRelease=key===library.pin && !entry?.follow && entry?.releasedOrigins?.some((origin,i)=>
      i>=Math.max(row.regularCount ?? row.totalEpisodes,entry.ignored ?? 0) &&
      !releaseWatched(entry,origin,id=>finished.has(id)));
    return (!hidden || key === library.pin) && (playing ||
      !entry?.watched && (next || release || pinnedRelease || linkedResume || seriesRelease));
  });
  // The latest unfinished title keeps the first slot. New episodes affect
  // ordering only, never the saved position or playback availability.
  const first = current.find(r => state(r, rowEntry(library,r)).playing);
  const activity = (r: Viewing) => {
    const e = rowEntry(library,r);
    return Math.max(r.timestamp, e?.follow && (e.latest ?? 0) > (e.ignored ?? 0) ? e.updated ?? 0 : 0);
  };
  current.sort((a,b) => a === b ? 0 : a === first ? -1 : b === first ? 1 : activity(b) - activity(a));
  const pinned = current.find(r => workKey(r,library) === library.pin);
  return { hero: pinned ?? current[0], current,
    ordered(except?: Viewing) {
      const rest = current.filter(r => r !== except && !library.entries[workKey(r,library)]?.hidden);
      const recent = rest.filter(r => state(r,rowEntry(library,r)).playing)
        .sort((a,b)=>b.timestamp-a.timestamp)[0];
      return rest.sort((a,b) => a === b ? 0 : a === recent ? -1 : b === recent ? 1 : activity(b)-activity(a));
    },
  };
}

export function readLibrary() {
  const raw = localStorage.getItem(libraryKey);
  if (raw === null) return emptyLibrary;
  const data: unknown = JSON.parse(raw);
  if (!isLibrary(data)) throw new Error('片库读取失败');
  return consolidate(data);
}
