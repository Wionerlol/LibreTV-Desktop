import type { Viewing } from './viewing';

export type Entry = {
  title: string; score?: number; platform?: string; year?: number; region?: string; genre?: string; pic?: string; added: number; want?: boolean; star?: boolean;
  follow?: boolean; hidden?: boolean; watched?: boolean; removed?: boolean;
  episodeMarks?: Record<string,boolean>;
  hiddenAt?: number; ignored?: number; latest?: number; updated?: number;
};
export type Library = {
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
    && !Array.isArray(data.entries) && Object.entries(data.entries).every(([key,e]) =>
      !(key in Object.prototype) && !!e && typeof e.title === 'string' && Number.isFinite(e.added)
      && (e.pic === undefined || typeof e.pic === 'string' && /^https?:\/\//i.test(e.pic))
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

export function workKey(row: Viewing) {
  return row.binding && row.binding !== 'auto' ? 'work:' + row.binding.work :
    JSON.stringify([row.sourceKey,row.vodId]);
}

export function resumeRows(rows: Viewing[], library: Library) {
  const seen = new Set<string>();
  const current = rows.filter(row => {
    const key = workKey(row);
    if (!row.main || seen.has(key)) return false;
    seen.add(key);
    const entry = library.entries[key];
    const hidden = entry?.hidden && !(row.sustained && row.timestamp > (entry.hiddenAt ?? Infinity));
    return (!hidden || key === library.pin) && !(entry?.watched && row.intent !== 'rewatch')
      && (!(entry?.episodeMarks?.[row.origin] ?? row.watched) || !!entry?.follow && !!entry.latest && entry.latest > Math.max(entry.ignored ?? 0, row.episodeIndex + 1));
  });
  const pinned = current.find(r => workKey(r) === library.pin);
  return { hero: pinned ?? current[0], current };
}

export function readLibrary() {
  const raw = localStorage.getItem(libraryKey);
  if (raw === null) return emptyLibrary;
  const data: unknown = JSON.parse(raw);
  if (!isLibrary(data)) throw new Error('片库读取失败');
  return data;
}
