import { playbackState, workKey, type Entry, type Library } from '@/lib/library';
import type { Viewing } from '@/lib/viewing';

export type Card = Entry & {
  id: string;
  row?: Viewing;
  playing: boolean;
  completed: boolean;
  watchedCount: number;
  remaining?: number;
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
  const entries = new Map(Object.entries(data.entries));
  const state = playbackState(rows);
  const active = new Map<string, Viewing>();
  const timelines = new Map<string, string>();
  const watched = new Map<string, Set<string>>();
  const members = new Set(data.lists.filter(list => !list.rule).flatMap(list => list.members));
  for (const row of rows) {
    const id = workKey(row,data);
    timelines.set(row.origin, row.timeline);
    if (row.main && !active.has(id)) active.set(id, row);
    if (data.entries[id]?.episodeMarks?.[row.origin] ?? row.watched) {
      const seen = watched.get(id) ?? new Set<string>();
      seen.add(row.timeline);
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
    for (const [key, value] of Object.entries(entry.episodeMarks ?? {})) {
      if (value) seen.add(timelines.get(key) ?? key);
    }
    const completed = entry.watched ?? !!seen.size;
    if (!entry.want && !entry.star && !entry.follow && !completed && !members.has(id) &&
        !row?.sustained && !(row && state(row).rewatch) && !watched.has(id) && data.pin !== id) return [];
    const playing = !!row && state(row, entry).playing;
    const batch = entry.updateOrigins?.map(origin => timelines.get(origin) ?? origin);
    const remaining = batch?.length ? [...new Set(batch)].filter(key => !seen.has(key)).length : undefined;
    const title = row && data.seasons?.[id] ? row.title : entry.title;
    return [{ ...entry, title, id, row, playing, completed, watchedCount: seen.size, remaining }];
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

export function arrangeCards(cards: Card[], order: string[], sort: string) {
  const rank = new Map(order.map((id, i) => [id, i]));
  const [mode, direction] = sort.split('/');
  const sign = direction === 'asc' ? 1 : -1;
  const value = (card: Card) => {
    if (mode === '观看') return card.row?.timestamp;
    if (mode === '更新') return card.updated;
    if (mode === '上映') return card.year;
    if (mode === '评分') return card.platform ? card.score : undefined;
    return card.added;
  };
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
