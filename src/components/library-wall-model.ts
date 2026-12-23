import { selectScore, compareScores, platforms, type Platform, type Scores } from '@/lib/catalog';
import { episodeNumber } from '@/lib/episode-label';
import { followSource } from '@/lib/follow';
import { canonicalKey, sourceId, rowEntry, rowKey, playbackState, releaseWatched, workKey, type Entry, type Library } from '@/lib/library';
import type { Viewing } from '@/lib/viewing';

export type Card = Entry & {
  id: string;
  row?: Viewing;
  playing: boolean;
  completed: boolean;
  watchedCount: number;
  remaining?: number;
  batchKey?: string;
  batchTitle?: string;
  batchRow?: Viewing;
  pendingEpisode?: number;
};
export const tabs = ['全部', '想看', '在看', '追更', '收藏', '已看'] as const;
export type Filter = {
  tab: string;
  text?: string;
  score?: number;
  region?: string;
  genre?: string;
  year?: number;
};

export function libraryCards(rows: Viewing[], data: Library): Card[] {
  const entries = new Map<string,Entry>();
  const seasons = new Map<string,string[]>();
  const bySeason = new Map<string,Viewing>();
  for(const [key,entry] of Object.entries(data.entries)){
    const root=canonicalKey(data,key);
    const group=seasons.get(root) ?? [];
    group.push(key);
    seasons.set(root,group);
    entries.set(root,data.entries[root] ?? entry);
  }
  const state = playbackState(rows);
  const active = new Map<string, Viewing>();
  const timelines = new Map<string, string>();
  const watchedAt=new Map<string,number>();
  const watched = new Map<string, Set<string>>();
  const members = new Set(data.lists.filter(list => !list.rule).flatMap(list => list.members));
  for (const row of rows) {
    const id = workKey(row,data);
    const key=rowKey(data,row);
    if(row.main && !bySeason.has(key))bySeason.set(key,row);
    timelines.set(row.origin, row.timeline);
    if (row.main && !active.has(id)) active.set(id, row);
    if (rowEntry(data,row)?.episodeMarks?.[row.origin] ?? row.watched) {
      const seen = watched.get(id) ?? new Set<string>();
      seen.add(row.timeline);
      if(row.watched)watchedAt.set(id,Math.max(watchedAt.get(id) ?? 0,row.timestamp));
      watched.set(id, seen);
    }
    if (!row.sustained && !row.watched && !(row.main && state(row).rewatch)) continue;
    const prior = entries.get(id);
    if (!prior || !data.entries[id] && prior.added > row.timestamp) {
      const title = row.binding && row.binding !== 'auto' ? row.binding.work : row.title;
      entries.set(id, { title, added: row.timestamp, pic: /^https?:\/\//i.test(row.pic ?? '') ? row.pic : undefined });
    }
  }
  return Array.from(entries).flatMap(([id, entry]) => {
    const row = active.get(id);
    const seen = new Set(watched.get(id));
    const group=seasons.get(id) ?? [];
    for (const key of group) {
      for(const [origin,value] of Object.entries(data.entries[key].episodeMarks ?? {})){
        if(value)seen.add(timelines.get(origin) ?? origin);
      }
    }
    const completed = group.some(key=>data.entries[key].watched) ||
      ((row && rowEntry(data,row)?.watched) ?? entry.watched ?? !!seen.size);
    if (!entry.want && !entry.star && !entry.follow && !completed && !members.has(id) &&
        !row?.sustained && !(row && state(row).rewatch) && !watched.has(id) && data.pin !== id) return [];
    const playing = !!row && state(row, rowEntry(data,row)).playing;
    // A series has one reminder. Dismissing it advances only the displayed
    // season, so another outstanding batch can then surface independently.
    const batches=group.flatMap(key=>{
      const season=data.entries[key];
      if(!season.follow || !season.latest || season.latest <= (season.ignored ?? 0))return [];
      const pending=season.updateOrigins?.filter(origin=>
        !releaseWatched(season,origin,id=>seen.has(timelines.get(id) ?? id)));
      const remaining=season.updateOrigins?.length ? new Set(pending?.map(origin=>timelines.get(origin) ?? origin)).size : undefined;
      if(remaining===0)return [];
      return [{batchKey:key,batchTitle:season.title,batchRow:bySeason.get(key),remaining,
        pendingEpisode:pending?.length && season.releasedOrigins?.includes(pending[0]) ?
          season.releasedOrigins.indexOf(pending[0])+1 : undefined,
        latest:season.latest,updated:season.updated,ignored:season.ignored}];
    }).sort((a,b)=>(b.updated ?? 0)-(a.updated ?? 0));
    const title = row && data.seasons?.[id] ? row.title : entry.title;
    const current=row && rowEntry(data,row) || entry;
    const finished=Math.max(watchedAt.get(id) ?? 0,...group.map(k=>data.entries[k].watchedAt ?? 0));
    return [{ ...entry, title, id, row, playing, completed, watchedCount: seen.size,watchedAt:finished || undefined,
      ...(batches[0] ?? {latest:current.latest,ignored:current.ignored,updated:current.updated,
      remaining:current.updateOrigins?.length ? 0 : undefined}) }];
  });
}

// A reminder names one season even if only another season has playback.
// Keep the series resume separate and never synthesize a viewing for a link.
export function updateTarget(card:Card,data:Library) {
  const key=card.batchKey;
  if(!key || canonicalKey(data,key)!==card.id || !pendingUpdates(card))return;
  const entry=data.entries[key];
  if(!entry?.follow || entry.latest!==card.latest || !entry.latest || entry.latest <= (entry.ignored ?? 0))return;
  const row=card.batchRow;
  if(row && rowKey(data,row)!==key)return;
  const previous=card.row;
  return {key,entry,row,ref:row ? sourceId(row) : followSource(data,key),
    previous:previous && workKey(previous,data)===card.id && rowKey(data,previous)!==key ? previous : undefined};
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

export function homeUpdate(rows:Viewing[],data:Library,updates:Map<string,Card>,row?:Viewing,pinned=false) {
  if(row && playbackState(rows)(row,rowEntry(data,row)).playing)return;
  const id=row ? workKey(row,data) : pinned ? data.pin : undefined;
  const cards=id ? [updates.get(id)] :
    [...updates.values()].filter(card=>!data.entries[card.id]?.hidden)
      .sort((a,b)=>(b.updated ?? 0)-(a.updated ?? 0));
  return cards.find(card=>{
    if(!card)return false;
    const target=updateTarget(card,data);
    // The normal resume action already handles a successor in the same
    // season. For any other season, use its reminder and source reference.
    return !!target?.ref && (!row || rowKey(data,row)!==target.key);
  });
}

export function pendingUpdates(card: Card) {
  if (!card.follow || !card.latest || card.latest <= (card.ignored ?? 0)) return 0;
  // Legacy updates lack hashes. Preserve their existing count until a new batch.
  return card.remaining ?? Math.max(0, card.latest - card.watchedCount);
}

export function matchCard(card: Card, filter: Filter, smart = false) {
  if ((smart || filter.tab === '全部') && card.removed) return false;
  const flags: Record<string, boolean> = { 全部: true, 想看: !!card.want, 追更: !!card.follow,
    在看: card.playing, 收藏: !!card.star, 已看: card.completed };
  return flags[filter.tab] === true &&
    (!filter.text || card.title.toLowerCase().includes(filter.text.trim().toLowerCase())) &&
    (!filter.year || card.year === filter.year) &&
    (!filter.genre || card.genre === filter.genre) &&
    (!filter.region || card.region === filter.region) &&
    (!filter.score || typeof card.score === 'number' && !!card.platform && card.score >= filter.score);
}

export function listCards(cards: Card[], list: Library['lists'][number]) {
  if (!list.rule) {
    const byId = new Map(cards.map(card => [card.id, card]));
    return list.members.flatMap(id => byId.get(id) ?? []);
  }
  try {
    const rule: Filter = JSON.parse(list.rule);
    return cards.filter(card => matchCard(card, rule, true));
  } catch {
    return cards.filter(card => !card.removed && list.members.includes(card.id));
  }
}

function ratings(card:Card):Scores{
  return {...card.platform && card.score!==undefined ? {[card.platform]:card.score}:{},...card.scores};
}

export function arrangeCards(cards: Card[], order: string[], sort: string, priority:readonly Platform[]=platforms) {
  const rank = new Map(order.map((id, i) => [id, i]));
  const [mode, direction] = sort.split('/');
  const sign = direction === 'asc' ? 1 : -1;
  const value = (card: Card) => {
    if (mode === '观看') return card.row?.timestamp;
    if (mode === '更新') return card.updated;
    if (mode === '上映') return card.year;
    if(mode==='收藏')return card.starredAt ?? card.added;
    if(mode==='想看')return card.wantedAt ?? card.added;
    if(mode==='看完')return card.watchedAt;
    return card.added;
  };
  if(mode.endsWith('评分')){
    const platform=platforms.find(p=>p===mode.slice(0,-2)) ?? priority[0];
    return [...cards].sort((a,b)=>compareScores(ratings(a),ratings(b),platform,sign===1,priority))
      .map(card=>{
        const selected=selectScore(ratings(card),platform,priority);
        return {...card,score:selected?.value,platform:selected?.platform};
      });
  }
  return [...cards].sort((a, b) => {
    if (mode === '自定义') return (rank.get(a.id) ?? order.length) - (rank.get(b.id) ?? order.length);
    if (mode === '名称') return sign * a.title.localeCompare(b.title, 'zh-CN', { numeric: true });
    const x = value(a);
    const y = value(b);
    if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined);
    return sign * (x - y);
  });
}

export function moveCards(order: string[], ids: string[], target: string, after = false) {
  if (ids.includes(target) || !order.includes(target)) return order;
  const moving = order.filter(id => ids.includes(id));
  const rest = order.filter(id => !ids.includes(id));
  rest.splice(rest.indexOf(target) + Number(after), 0, ...moving);
  return rest;
}
