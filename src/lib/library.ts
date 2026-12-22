import type { Viewing } from './viewing';

export type Entry = {
  title: string; score?: number; platform?: string; year?: number; region?: string; genre?: string; pic?: string; added: number; want?: boolean; star?: boolean;
  follow?: boolean; hidden?: boolean; watched?: boolean; removed?: boolean;
  episodeMarks?: Record<string,boolean>;
  updateOrigins?: string[]; hiddenAt?: number; ignored?: number; latest?: number; updated?: number;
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
      && (e.updateOrigins === undefined || Array.isArray(e.updateOrigins) && e.updateOrigins.every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)))
      && (e.episodeMarks === undefined || !!e.episodeMarks && typeof e.episodeMarks==='object' &&
        Object.entries(e.episodeMarks).every(([k,v])=>/^[a-f0-9]{64}$/.test(k) && typeof v==='boolean'))
      && [e.platform,e.region,e.genre].every(x => x === undefined || typeof x === "string")
      && [e.want,e.star,e.follow,e.hidden,e.watched,e.removed].every(x => x === undefined || typeof x === 'boolean')
      && [e.score,e.year,e.latest,e.updated,e.ignored,e.hiddenAt].every(x => x === undefined || Number.isFinite(x)))
    && (data.pin === undefined || typeof data.pin === 'string')
    && Array.isArray(data.lists) && data.lists.every(list => list && typeof list.id === 'string'
      && typeof list.title === 'string' && strings(list.members) && (!list.rule || typeof list.rule === 'string'))
    && (!data.orders || Object.values(data.orders).every(strings))
    && (!data.sorting || Object.values(data.sorting).every(v => typeof v === 'string'));
}

type SourceRef = {sourceKey:string; vodId:string};
type Subject = {key:string; title:string; year?:number; cover?:string};
type Association = {subject:string; title:string; manual:boolean};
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
          typeof value.manual==='boolean' && typeof value.title==='string');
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

export function canonicalKey(data:Library,id:string) {
  let key=data.sources?.[id]?.subject ?? id;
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
    const id=canonicalKey(data,key);
    if(id===key)continue;
    const current=entries[id];
    if(!current)entries[id]=old;
    else {
      const merged={...old,...current,added:Math.min(current.added,old.added),
        episodeMarks:{...old.episodeMarks,...current.episodeMarks}};
      for(const flag of ['star','want','follow','watched','hidden','removed'] as const){
        if(old[flag]===undefined || current[flag]===undefined)continue;
        merged[flag]=flag==='follow' ? old.follow && current.follow : old[flag] || current[flag];
      }
      entries[id]=merged;
    }
    delete entries[key];
  }
  return {...data,entries,pin:data.pin && canonicalKey(data,data.pin),
    lists:data.lists.map(list=>({...list,members:remap(list.members)})),
    orders:data.orders && Object.fromEntries(Object.entries(data.orders).map(([id,order])=>[id,remap(order)]))};
}

export function associate(data:Library,row:Subject,source:SourceRef & {name:string},manual:boolean) {
  const id=sourceId(source);
  const old=data.sources?.[id];
  if(old!==undefined && (!manual || old && old.subject!==row.key))return data;
  const key=canonicalKey(data,row.key);
  const entry=data.entries[key] ?? {title:row.title,added:Date.now(),year:row.year,
    pic:row.cover && /^https?:\/\//i.test(row.cover)?row.cover:undefined};
  return consolidate({...data,entries:{...data.entries,[key]:entry},
    sources:{...data.sources,[id]:{subject:row.key,title:source.name,manual}}});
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

export function resumeRows(rows: Viewing[], library: Library) {
  const seen = new Set<string>();
  const state = playbackState(rows);
  const finished = new Set(rows.filter(row=>row.main && row.watched).map(row=>row.origin));
  const current = rows.filter(row => {
    const key = workKey(row,library);
    if (!row.main || seen.has(key)) return false;
    seen.add(key);
    const entry = library.entries[key];
    const hidden = entry?.hidden && !(row.sustained && row.timestamp > (entry.hiddenAt ?? Infinity));
    const { playing } = state(row, entry);
    const next = row.nextOrigin && row.binding !== null && row.totalEpisodes > 1 &&
      !(entry?.episodeMarks?.[row.nextOrigin] ?? finished.has(row.nextOrigin));
    const season=catalogSource(library,row);
    const linkedSeason=season && row.binding!==null && library.seasons?.[season]?.fromSource===sourceId(row);
    const release = !!entry?.follow && !!entry.latest && entry.latest > Math.max(entry.ignored ?? 0, row.totalEpisodes);
    return (!hidden || key === library.pin) && (playing || !entry?.watched && (next || release || linkedSeason));
  });
  // The latest unfinished title keeps the first slot. New episodes affect
  // ordering only, never the saved position or playback availability.
  const first = current.find(r => state(r, library.entries[workKey(r,library)]).playing);
  const activity = (r: Viewing) => {
    const e = library.entries[workKey(r,library)];
    return Math.max(r.timestamp, e?.follow && (e.latest ?? 0) > (e.ignored ?? 0) ? e.updated ?? 0 : 0);
  };
  current.sort((a,b) => a === b ? 0 : a === first ? -1 : b === first ? 1 : activity(b) - activity(a));
  const pinned = current.find(r => workKey(r,library) === library.pin);
  return { hero: pinned ?? current[0], current,
    ordered(except?: Viewing) {
      const rest = current.filter(r => r !== except && !library.entries[workKey(r,library)]?.hidden);
      const recent = rest.filter(r => state(r,library.entries[workKey(r,library)]).playing)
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
