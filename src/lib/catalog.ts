import { olderEdition } from './chart-period';
import type { DoubanItem } from './types';

export const platforms = ['豆瓣','IMDb','TMDB','Bangumi'] as const;
export type Platform = typeof platforms[number];
// null is a confirmed absence, undefined means we do not know.
export type Scores = Partial<Record<Platform, number | null>>;
export type Filter = { platform: Platform; min: number; rule: 'default' | 'strict' | 'any' };
export type Work = DoubanItem & { failedAt?:number; cachedRating?:boolean; extra?:Supplement; heat?:number; key: string; provider: Platform; scores: Scores; rank?: number };
export const charts = [
  { label: '近期口碑', name: '豆瓣电影周榜', type: 'weekly', tag: 'douban_movie_weekly' },
  { label: '实时热门', name: '豆瓣热门电影', type: 'movie', tag: '热门' },
  { label: '经典高分', name: '豆瓣高分电影', type: 'movie', tag: '豆瓣高分' },
  { label: '新片速递', name: '豆瓣最新电影', type: 'movie', tag: '最新' },
  { label: '分类排名', name: '豆瓣热门剧集', type: 'tv', tag: '热门' },
  { label: '专题榜单', name: 'Bangumi 新番放送合集', type: 'calendar', tag: '动画' },
  { label: '地区榜单', name: '豆瓣国产剧周榜', type: 'weekly', tag: 'douban_tv_chinese' },
] as const;
export type Feed = { type: 'weekly' | 'calendar' | 'movie' | 'tv'; tag: string };
export const channels: Record<string, Feed> = {
  电影: charts[1], 电视剧: charts[4], 动漫: charts[5],
  综艺: { type: 'tv', tag: '综艺' }, 纪录片: { type: 'tv', tag: '纪录片' },
};

export function asWork(item: DoubanItem, feed: Feed): Work {
  const provider = feed.type === 'calendar' ? 'Bangumi' : '豆瓣';
  const score = Number(item.rating);
  const row: Work = { ...item, rank:feed.type==='calendar' ? undefined : item.rank, key: provider + '/' + item.id, provider, scores: {
    [provider]: score > 0 && score <= 10 ? score : !item.ratingUnknown && item.rating === undefined ? null : undefined,
  } };
  return item.staleAt ? cachedWork(row, item.staleAt) : row;
}

type SubjectInfo = Pick<DoubanItem,'id'|'votes'|'rating'|'ratingUnknown'|'retrieved'|'directors'|'cast'|'summary'|'year'|'region'|'genre'|'isTv'>;

// The two endpoints have different cache lifetimes. Merge metadata separately
// from the score, its observation time and votes. Never copy a list position
// or an older confirmed absence from a different response into the current row.
export function mergeSubject(row:Work, info?:SubjectInfo, failed=false):Work {
  if (!info || row.provider!=='豆瓣' || info.id!==row.id) return row;
  const merged = {...row,summary:info.summary ?? row.summary,year:info.year ?? row.year,region:info.region ?? row.region,
    genre:info.genre ?? row.genre,isTv:info.isTv ?? row.isTv,
    directors:info.directors ?? row.directors,cast:info.cast ?? row.cast};
  // A failed list refresh leaves both list and subject responses in React
  // Query. Only a newer independent observation can clear that failure.
  if (row.failedAt && (info.retrieved ?? 0)<=row.failedAt) failed=true;
  if (failed && (!info.rating || !info.retrieved)) return merged;
  const latestDetail = (info.retrieved ?? 0) > (row.retrieved ?? 0) || row.retrieved===undefined;
  const newest = latestDetail ? info : row;
  const previous = latestDetail ? row : info;
  const fallback = newest.ratingUnknown && !!previous.rating;
  const source = fallback ? previous : newest;
  const value = source.rating===undefined ? (source.ratingUnknown ? undefined : null) : Number(source.rating);
  return {...merged,failedAt:source===info && !failed ? undefined : row.failedAt,rating:source.rating,ratingUnknown:source.ratingUnknown,retrieved:source.retrieved,
    cachedRating:fallback || (source===row ? row.cachedRating : failed),
    votes:source.votes ?? (source===info && value===row.scores.豆瓣 ? row.votes : undefined),scores:{...row.scores,豆瓣:value}};
}

// React Query keeps the prior result on refetch failure. A historical numeric
// score remains useful with its original date, a stale absence cannot authorize
// substituting another platform's score.
export function cachedWork(row:Work,failedAt=Date.now()):Work {
  row={...row,failedAt};
  const score=row.scores[row.provider];
  if (typeof score==='number' && row.retrieved) return {...row,cachedRating:true};
  return {...row,rating:undefined,ratingUnknown:true,votes:undefined,scores:{...row.scores,[row.provider]:undefined}};
}

// Preserve the first chart slot. Multiple recommendation feeds can have
// independent refresh times for the very same platform and subject.
export function uniqueWorks(rows:Work[]) {
  const works = new Map<string,Work>();
  for(const row of rows){
    const old=works.get(row.key);
    if(!old){ works.set(row.key,row); continue; }
    const latest=(row.retrieved ?? 0)>(old.retrieved ?? 0) ||
      row.retrieved===old.retrieved && !!old.failedAt && !row.failedAt;
    const newer=latest ? row : old, other=latest ? old : row;
    const combined={...newer,heat:newer.heat ?? other.heat,summary:newer.summary ?? other.summary,
      genre:newer.genre ?? other.genre,year:newer.year ?? other.year,region:newer.region ?? other.region};
    if(newer.ratingUnknown && other.rating && other.retrieved) {
      works.set(row.key,{...combined,rating:other.rating,ratingUnknown:false,votes:other.votes,
        retrieved:other.retrieved,scores:other.scores,cachedRating:true});
    } else works.set(row.key,combined);
  }
  return [...works.values()];
}

export function selectScore(scores: Scores, platform: Platform, order: readonly Platform[] = platforms) {
  for (const p of [platform, ...order]) {
    const value = scores[p];
    if (typeof value === 'number' && Number.isFinite(value)) return { platform: p, value };
  }
}

export function matchRating(scores: Scores, filter: Filter, order: readonly Platform[] = platforms) {
  const { platform, min, rule } = filter;
  if (!min) return { status: 'included', score: selectScore(scores, platform, order) };
  const candidates = rule === 'any' ? order :
    rule === 'default' && scores[platform] === null ? order : [platform];
  for (const p of candidates) {
    const value = scores[p];
    if (typeof value === 'number' && value >= min) return { status: 'included', score: { platform: p, value } };
    if (rule === 'default' && typeof value === 'number') return { status:'excluded' };
  }
  const unknown = candidates.some(p => scores[p] === undefined);
  return { status: unknown ? 'pending' : 'excluded' };
}

export function compareScores(a: Scores, b: Scores, platform: Platform, asc: boolean, order: readonly Platform[] = platforms) {
  const x = selectScore(a, platform, order);
  const y = selectScore(b, platform, order);
  if (!x || !y) return Number(!x) - Number(!y);
  return Number(x.platform !== platform) - Number(y.platform !== platform) ||
    (x.value - y.value) * (asc ? 1 : -1);
}

export type Bookmark = { chart:number; index:string; top?:number; offset?:number; period?:string; neighbor?:string };

// A refreshed row can leave a filtered chart even when rank and period
// stay fixed. Keep the prior list until the user accepts the refresh.
export function chartUpdatePending(visible:Work[],live:Work[]) {
  return visible.length!==live.length || visible.some((row,i)=>{
    const next=live[i];
    return row.key!==next.key || row.period!==next.period || row.rank!==next.rank ||
      row.scores[row.provider]!==next.scores[next.provider] ||
      row.year!==next.year || row.genre!==next.genre || row.region!==next.region;
  });
}

export function restoreChart(rows:Work[], bookmark:Bookmark) {
  const period = rows[0]?.period;
  if (period && bookmark.period && period !== bookmark.period && !olderEdition(period, bookmark.period)) return { change:true, key:rows[0]?.key };
  const position = rows.find(r=>r.key === bookmark.index) ??
    (bookmark.chart === 2 ? undefined : rows.find(r=>r.key===bookmark.neighbor)) ??
    rows[Math.min(rows.length-1, Math.max(0, bookmark.offset ?? 0))];
  return { change:false, key:position?.key };
}

export type Sort = Platform | 'year' | 'votes' | 'hot' | '';
export function sortDiscovery(rows:Work[], sort:Sort, asc:boolean, order:readonly Platform[], now = new Date().getFullYear()) {
  if (sort === 'hot') return [...rows].sort((a,b) => {
    if (a.heat === undefined || b.heat === undefined) return Number(a.heat===undefined)-Number(b.heat===undefined);
    return (a.heat-b.heat)*(asc ? 1 : -1);
  });
  if (sort === 'year' || sort === 'votes') return [...rows].sort((a,b) => {
    const x = a[sort], y = b[sort];
    if (x === undefined || y === undefined) return Number(x===undefined)-Number(y===undefined);
    return (x-y)*(asc ? 1 : -1);
  });
  if (sort) return [...rows].sort((a,b)=>compareScores(a.scores,b.scores,sort,asc,order));
  // Discovery only. Popularity is relative to each source list, not a new rating.
  const weight = (row:Work) => (row.heat ?? 0)*0.44 +
    (selectScore(row.scores,order[0],order)?.value ?? 0)*0.032 +
    (row.year ? 0.14 / (1+Math.abs(now-row.year)) : 0) +
    Math.min(1,Math.log10(1+(row.votes ?? 0))/6)*0.10;
  const queue = rows.map(row=>({row,weight:weight(row)})).sort((a,b)=>b.weight-a.weight);
  const result:Work[] = [];
  while(queue.length) {
    const genre = result.at(-1)?.genre;
    const pick = genre ? queue.findIndex(x=>x.weight>=queue[0].weight-0.05 && x.row.genre && x.row.genre!==genre) : 0;
    result.push(queue.splice(Math.max(0,pick),1)[0].row);
  }
  return result;
}

export function seriesTitle(title:string) {
  return title.replace(/\s*(?:第[一二三四五六七八九十百零〇两\d]+季|Season\s*\d+|S\d+)\s*$/iu,'').trim();
}

export type ExternalRating = {cached?:boolean;value:number|null;votes:number;at:number;id:string};
export type Supplement = Partial<Record<'Bangumi'|'IMDb',ExternalRating>>;
export type RatingBatch = {items:Record<string,Supplement>;partial:boolean};

export function ratingBatches(rows:Pick<Work,'provider'|'id'>[]) {
  const ids = [...new Set(rows.filter(r=>r.provider==='豆瓣' && /^[1-9]\d{0,10}$/.test(r.id)).map(r=>r.id))];
  // Preserve full batches when pages are appended, canonicalize each query key.
  return Array.from({length:Math.ceil(ids.length/50)},(_,i)=>ids.slice(i*50,i*50+50).sort().join(','));
}

export function withRatings(row:Work, batch:RatingBatch|undefined, failed=false): Work {
  const extra = row.provider==='豆瓣' && /^\d+$/.test(row.id) && batch?.items?.[row.id];
  if (!extra) return row;
  const scores = {...row.scores};
  const evidence:Supplement={};
  for (const key of ['Bangumi','IMDb'] as const) {
    const rating = extra[key];
    if (!rating) continue;
    const n=rating.value;
    if ((!failed && !rating.cached && n===null) || typeof n==='number' && n>0 && n<=10) {
      scores[key]=n;
      evidence[key]=failed ? {...rating,cached:true} : rating;
    }
  }
  return {...row,scores,extra:evidence};
}

// A user may disambiguate missing season labels, but explicit numbers
// must agree before enabling a transition between different source IDs.
export function seasonNumber(title:string) {
  const match=/(?:第([一二三四五六七八九十两\d]+)季|Season\s*(\d+)|S(\d+))\s*$/iu.exec(title);
  if(!match)return;
  const raw=match[1] ?? match[2] ?? match[3];
  if(/^\d+$/.test(raw))return Number(raw);
  const digit=(s:string)=>'零一二三四五六七八九'.indexOf(s.replace('两','二'));
  if(raw.length===1 && raw!=='十')return digit(raw);
  const tens=/^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(raw);
  if(tens)return (tens[1]?digit(tens[1]):1)*10+digit(tens[2]);
}

export function adjacentSeasons(from:string,to:string) {
  const a=seasonNumber(from),b=seasonNumber(to);
  return a!==0 && b!==0 && (a===undefined || b===undefined || b===a+1);
}
