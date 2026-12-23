import type { DoubanItem } from './types';
import { fetchUpstream, getCache, setCache } from './fetch-utils';

/**
 * 豆瓣推荐数据获取（服务端直连，带内存缓存与降级链）。
 * 旧版在浏览器里经公共 CORS 代理请求豆瓣（隐私差且不稳定），
 * 重构后由服务端直连，仅在直连被拒时降级到公共代理。
 */

const DOUBAN_API = 'https://movie.douban.com/j/search_subjects';
const CACHE_TTL = 10 * 60 * 1000;
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

interface DoubanRawSubject {
  id: string;
  title: string;
  cover: string;
  rate?: unknown;
  rank?: unknown;
  rating_count?: unknown;
  summary?: string;
  url?: string;
}

function fallbackProxies(): string[] {
  const proxies: string[] = [];
  if (process.env.FALLBACK_CORS_PROXY) proxies.push(process.env.FALLBACK_CORS_PROXY);
  return proxies;
}

export async function fetchDoubanRecommend(
  type: 'movie' | 'tv',
  tag: string,
  pageStart: number,
  pageSize: number,
  signal?: AbortSignal
): Promise<DoubanItem[]> {
  const cacheKey = `douban:${type}:${tag}:${pageStart}:${pageSize}`;
  const cached = getCache<DoubanItem[]>(cacheKey);
  if (cached) return cached;

  const target = `${DOUBAN_API}?type=${type}&tag=${encodeURIComponent(tag)}&sort=recommend&page_limit=${pageSize}&page_start=${pageStart}`;

  let raw: DoubanRawSubject[] | undefined;

  // 1) 服务端直连
  try {
    const res = await fetchUpstream(target, {
      timeoutMs: 8000, signal,
      headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', Accept: 'application/json' },
    });
    if (res.ok) {
      const data = (await res.json()) as { subjects?: DoubanRawSubject[] };
      raw = data.subjects;
    }
  } catch {
    signal?.throwIfAborted();
  }

  // 2) 降级：经 FALLBACK_CORS_PROXY
  if (!raw) {
    for (const proxy of fallbackProxies()) {
      try {
        const res = await fetchUpstream(proxy + encodeURIComponent(target), {
          timeoutMs: 8000, signal,
          headers: { Accept: 'application/json' },
        });
        if (res.ok) {
          const data = (await res.json()) as { subjects?: DoubanRawSubject[] };
          raw = data.subjects;
          if (raw) break;
        }
      } catch {
        signal?.throwIfAborted();
      }
    }
  }

  if (!raw) throw new Error('豆瓣推荐获取失败');

  const items: DoubanItem[] = raw.map((s) => ({
    id: s.id,
    title: s.title,
    cover: s.cover,
    ...(typeof s.summary==='string' && s.summary.trim() ? {summary:s.summary.trim().slice(0,2000)} : {}),
    ...(typeof s.rank==='number' && Number.isSafeInteger(s.rank) && s.rank>0 ? {rank:s.rank} : {}),
    ...readDoubanRating(s.rate,s.rating_count),
    retrieved: Date.now(),
    isTv: type === 'tv',
  }));

  setCache(cacheKey, items, CACHE_TTL);
  return items;
}

type Subject = Pick<DoubanItem, 'id'|'votes'|'year'|'region'|'genre'|'rating'|'isTv'|'directors'|'cast'|'summary'|'retrieved'|'ratingUnknown'>;

function yearOf(value: unknown) {
  const n = Number(value);
  return Number.isInteger(n) && n > 1800 && n < 3000 ? n : undefined;
}

function names(value: unknown) {
  if (Array.isArray(value)) return value.filter(v => typeof v === 'string' && v.trim()).slice(0,12).join(' / ') || undefined;
}

// List and subject responses share a scale and explicit missing-score markers.
// Missing fields, invalid sentinels and malformed payloads are not proof of absence.
export function readDoubanRating(value: unknown, votes?:unknown) {
  const raw = typeof value==='string' ? value.trim() : value;
  const score = typeof raw==='number' ? raw :
    typeof raw==='string' && /^\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : undefined;
  const rating = score!==undefined && score>0 && score<=10 ? String(score) : undefined;
  const missing = score===0 || raw==='暂无评分' || raw==='' || raw===null;
  return { rating, ratingUnknown: !rating && !missing,
    ...(rating && typeof votes==='number' && Number.isSafeInteger(votes) && votes>0 ? {votes} : {}) };
}

export function readSubject(id: string, data: Record<string,unknown>): Subject {
  if (String(data?.id) !== id) throw new Error('资料编号不匹配');
  return {
    id, year:yearOf(data.release_year), genre:names(data.types),
    region:typeof data.region === 'string' ? data.region.split(/\s*\/\s*/).join(' / ') || undefined : undefined,
    directors:names(data.directors), cast:names(data.actors),
    isTv:data.subtype === 'TV' ? true : data.subtype === 'Movie' ? false : undefined,
    ...(typeof data.summary==='string' && data.summary.trim() ? {summary:data.summary.trim().slice(0,2000)} : {}),
    ...readDoubanRating(data.rate,data.rating_count),
    retrieved: Date.now(),
  };
}

async function doubanJson(path: string, signal?:AbortSignal) {
  const res = await fetchUpstream('https://movie.douban.com/j/' + path, {
    timeoutMs: 5000, signal,
    headers: { 'User-Agent': UA, Referer: 'https://movie.douban.com/', Accept: 'application/json' },
  });
  if (!res.ok) throw new Error('豆瓣资料暂不可用');
  return res.json();
}

export async function fetchSubject(id:string, signal?:AbortSignal) {
  if (!/^\d{1,12}$/.test(id)) throw new Error('资料编号无效');
  const key = 'subject:' + id;
  const cached = getCache<Subject>(key);
  if (cached) return cached;
  const data = await doubanJson('subject_abstract?subject_id=' + id,signal);
  const subject = readSubject(id,data?.subject);
  setCache(key,subject,3600_000);
  return subject;
}

export async function searchWorks(query: string, signal?:AbortSignal): Promise<DoubanItem[]> {
  const raw = await doubanJson('subject_suggest?q=' + encodeURIComponent(query),signal);
  if (!Array.isArray(raw)) throw new Error('作品查询未完成');
  return raw.slice(0,20).flatMap(item => {
    if (item?.type !== 'movie' || !/^\d{1,12}$/.test(String(item.id)) ||
      typeof item.title !== 'string' || !item.title.trim()) return [];
    return [{id:String(item.id),title:item.title,cover:typeof item.img === 'string' ? item.img : '',
      year:yearOf(item.year),isTv:Number(item.episode)>0 ? true : undefined,ratingUnknown:true}];
  });
}
