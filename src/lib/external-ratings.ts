import { fetchUpstreamJson, getCache, setCache } from './fetch-utils';

type Rating = { cached?:boolean; value: number | null; votes: number; at: number; id: string };
type Ratings = { Bangumi?: Rating; IMDb?: Rating };
type Row = Partial<Record<'id'|'entity'|'bgm'|'imdb'|'score'|'votes'|'date', { value: string }>>;
type Mapping = { bgm?: string; IMDb?: Rating };
const headers = { 'User-Agent': 'LibreTV (+https://github.com/LibreSpark/LibreTV)', Accept: 'application/json' };
const numericId = /^[1-9]\d{0,10}$/;
const ttl = 6 * 60 * 60_000;
const activeMappings = new Map<string, { latest: number; requests: number }>();
let mappingRequest = 0;

export function parseRatingIds(raw: string | null) {
  if (!raw || raw.length > 600) return;
  const ids = raw.split(',');
  if (ids.length > 50 || !ids.every(id => numericId.test(id))) return;
  return [...new Set(ids)];
}

// Wikidata snapshots only. Ignore other aggregators, deprecated statements,
// undated scores, series-level scores and ambiguous identifiers.
function query(ids: string[]) {
  return `SELECT ?id ?entity ?bgm ?imdb ?score ?date ?votes WHERE {
    VALUES ?id { ${ids.map(id => '"' + id + '"').join(' ')} }
    ?entity wdt:P4529 ?id .
    FILTER NOT EXISTS { ?entity wdt:P4529 ?other . FILTER (?other != ?id) }
    FILTER EXISTS { VALUES ?class { wd:Q11424 wd:Q20650540 wd:Q3464665 } ?entity wdt:P31 ?class }
    FILTER NOT EXISTS { ?different wdt:P4529 ?id . FILTER (?different != ?entity) }
    OPTIONAL { ?entity wdt:P5732 ?bgm . FILTER NOT EXISTS { ?b wdt:P5732 ?bgm . FILTER (?b != ?entity) } }
    OPTIONAL { ?entity wdt:P345 ?imdb . FILTER NOT EXISTS { ?i wdt:P345 ?imdb . FILTER (?i != ?entity) } }
    OPTIONAL {
      ?entity p:P444 ?statement .
      ?statement a wikibase:BestRank ; ps:P444 ?score ; pq:P447 wd:Q37312 ; pq:P585 ?date ; pq:P7887 ?votes .
    }
  } LIMIT 501`;
}

export function readMappings(ids: string[], rows: Row[]) {
  const result: Record<string, Mapping> = {};
  if (!Array.isArray(rows) || rows.length > 500) throw new Error('Incomplete mapping response');
  for (const id of ids) {
    const group = rows.filter(row => row.id?.value === id);
    const { entity, bgm, imdb } = group[0] ?? {};
    if (!entity || !/^https?:\/\/www\.wikidata\.org\/entity\/Q\d+$/.test(entity.value) ||
        group.some(row => row.entity?.value !== entity.value)) continue;
    const entry: Mapping = {};
    if (bgm && numericId.test(bgm.value) && group.every(row => row.bgm?.value === bgm.value)) entry.bgm = bgm.value;
    if (imdb && /^tt\d{7,12}$/.test(imdb.value) && group.every(row => row.imdb?.value === imdb.value)) {
      const snapshots: Rating[] = [];
      for (const row of group) {
        const at = Date.parse(row.date?.value ?? '');
        const votes = Number(row.votes?.value);
        const value = Number(/^(\d{1,2}(?:\.\d+)?)\/10$/.exec(row.score?.value ?? '')?.[1]);
        if (value > 0 && value <= 10 && Number.isSafeInteger(votes) && votes > 0 && at > 0 && at <= Date.now())
          snapshots.push({ value, votes, at, id: imdb.value });
      }
      const newest = snapshots.sort((a,b) => b.at - a.at)[0];
      if (newest && snapshots.every(s => s.at !== newest.at || s.value === newest.value && s.votes === newest.votes))
        entry.IMDb = newest;
    }
    if (entry.bgm || entry.IMDb) result[id] = entry;
  }
  return result;
}

export function readBangumi(id: string, subject: {id?: number; type?: number; rating?: {score?: number; total?: number}}): Rating {
  const {score, total} = subject.rating ?? {};
  if (subject.id !== Number(id) || ![2, 6].includes(subject.type ?? 0) || typeof total !== 'number' ||
      !Number.isSafeInteger(total) || total < 0 || typeof score !== 'number' || !Number.isFinite(score) ||
      !(total === 0 ? score === 0 : score > 0 && score <= 10)) throw new Error('Unverified Bangumi score');
  return { value: total ? score : null, votes: total, at: Date.now(), id };
}

export async function externalRatings(ids: string[], signal: AbortSignal) {
  if (!ids.length || ids.length > 50 || !ids.every(id => numericId.test(id))) throw new Error('Invalid IDs');
  const items: Record<string,Ratings> = {};
  const missing: string[] = [];
  const key = (id: string) => 'external-rating:' + id;
  const lastKey = (id: string, platform: keyof Ratings) => 'last-external-rating:' + platform + ':' + id;
  for (const id of new Set(ids)) {
    const cached = getCache<Ratings>(key(id));
    if (cached) items[id] = cached;
    else missing.push(id);
  }
  if (!missing.length) return { items, partial: false };
  const incomplete = new Set<string>();
  const request = ++mappingRequest;
  const pending = new Map(missing.map(id => {
    const active = activeMappings.get(id) ?? { latest: 0, requests: 0 };
    active.requests++;
    activeMappings.set(id, active);
    return [id, active] as const;
  }));
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(15500)]);
  const reuseVerified = (id: string) => {
    const cached = getCache<Ratings>(key(id));
    if (cached) {
      items[id] = cached;
      incomplete.delete(id);
      return;
    }
    incomplete.add(id);
    const saved: Ratings = {};
    for (const platform of ['Bangumi', 'IMDb'] as const) {
      const previous = getCache<Rating>(lastKey(id, platform));
      if (previous && previous.value !== null) saved[platform] = { ...previous, cached: true };
    }
    if (saved.IMDb || saved.Bangumi) items[id] = saved;
    else delete items[id];
  };
  try {
    const params = new URLSearchParams({query:query(missing), format:'json'});
    const data = await fetchUpstreamJson<{results:{bindings:Row[]}}>('https://query.wikidata.org/sparql?' + params,
      {headers,signal:deadline,timeoutMs:7500,cache:'no-store'});
    const links = readMappings(missing,data.results.bindings);
    // Publish the whole verified batch before the rate-limited provider
    // queue runs. Other requests may finish while an item is still queued.
    const queue = missing.flatMap(id => {
      const active = pending.get(id)!;
      if (active.latest > request) {
        reuseVerified(id);
        return [];
      }
      active.latest = request;
      if (getCache<Ratings>(key(id))) setCache(key(id), undefined, 0);
      const link = links[id];
      const ratings: Ratings = {};
      const imdbKey = lastKey(id, 'IMDb');
      const previousIMDb = getCache<Rating>(imdbKey);
      if (link?.IMDb) {
        ratings.IMDb = previousIMDb?.id === link.IMDb.id && previousIMDb.at > link.IMDb.at
          ? previousIMDb : link.IMDb;
      }
      // Record IMDb independently of any subsequent Bangumi failure.
      if (ratings.IMDb || previousIMDb) setCache(imdbKey, ratings.IMDb, ttl * 4);
      const bangumiKey = lastKey(id, 'Bangumi');
      const prior = getCache<Rating>(bangumiKey);
      if (prior && prior.id !== link?.bgm) setCache(bangumiKey, undefined, ttl * 4);
      return [{ id, active, ratings, bangumiKey, prior, bgm: link?.bgm }];
    });
    async function resolve() {
      while (queue.length) {
        const { id, active, ratings, bangumiKey, prior, bgm } = queue.shift()!;
        if (active.latest > request) {
          reuseVerified(id);
          continue;
        }
        if (bgm) {
          try {
            const subject = await fetchUpstreamJson<Parameters<typeof readBangumi>[1]>(
              'https://api.bgm.tv/v0/subjects/' + bgm,{headers,signal:deadline,timeoutMs:8000,cache:'no-store'});
            if (active.latest > request) {
              reuseVerified(id);
              continue;
            }
            ratings.Bangumi = readBangumi(bgm,subject);
            setCache(bangumiKey, ratings.Bangumi, ttl * 4);
          } catch {
            if (active.latest > request) {
              reuseVerified(id);
              continue;
            }
            incomplete.add(id);
            // Never keep a cached rating after a changed identifier.
            if (prior?.id === bgm && prior.value!==null) ratings.Bangumi = {...prior,cached:true};
            if (ratings.IMDb || ratings.Bangumi) items[id] = ratings;
            continue;
          }
        }
        items[id] = ratings;
        setCache(key(id),ratings,ttl);
      }
    }
    await Promise.all([resolve(),resolve()]);
  } catch {
    // A failed mapping leaves previously verified evidence intact.
    for (const id of missing) reuseVerified(id);
  } finally {
    for (const [id, active] of pending) {
      // Another work may have delayed this response after id was resolved.
      if (active.latest > request) reuseVerified(id);
      if (--active.requests === 0) activeMappings.delete(id);
    }
  }
  return { items, partial: incomplete.size > 0 };
}
