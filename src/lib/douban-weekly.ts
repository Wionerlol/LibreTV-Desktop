import type { DoubanItem } from './types';
import { fetchUpstream } from './fetch-utils';
import { olderEdition } from './chart-period';

/**
 * 影视热榜聚合（经 60s API，免 key，https://github.com/vikiboss/60s）。
 * 豆瓣周榜走其 rexxar 移动端接口（需伪装 iPhone UA），百度热播剧榜解析 top.baidu.com，
 * 均由 60s 代为抓取；这里只做服务端转发 + 内存缓存 + 字段归一。
 * 默认走社区实例 crystelf.top，失败自动回退官方公共实例（每日额度有限，
 * 数据中心出口 IP 常被限流，Vercel 上不可依赖）；可用 60S_API_BASE 指向自部署实例。
 */

// Six fixed keys. Expiry starts a refresh without forgetting the last
// successful edition, which may be newer than a lagging mirror's response.
let nextRequest = 0;
const published = new Map<HotListId, { request: number; items: DoubanItem[]; expires: number }>();

const CACHE_TTL = 60 * 60 * 1000;
const UA = 'LibreTV (+https://github.com/LibreSpark/LibreTV)';

const FALLBACK_BASE = 'https://60s.viki.moe';

function apiBase(): string {
  return (process.env['60S_API_BASE'] || 'https://60s.crystelf.top').replace(/\/+$/, '');
}

/** 榜单标识：豆瓣五个周榜 + 百度热播剧榜 */
export const HOT_LIST_IDS = [
  'douban_movie_weekly',
  'douban_tv_chinese',
  'douban_tv_global',
  'douban_show_chinese',
  'douban_show_global',
  'baidu_teleplay',
] as const;

export type HotListId = (typeof HOT_LIST_IDS)[number];

export function isHotListId(id: string): id is HotListId {
  return (HOT_LIST_IDS as readonly string[]).includes(id);
}

const DOUBAN_WEEKLY_CATEGORY: Partial<Record<HotListId, string>> = {
  douban_movie_weekly: 'movie',
  douban_tv_chinese: 'tv_chinese',
  douban_tv_global: 'tv_global',
  douban_show_chinese: 'show_chinese',
  douban_show_global: 'show_global',
};

// —— 60s API 原始结构（只取用到的字段） ——

interface DoubanWeeklyRaw {
  id?: number | string;
  title?: string;
  rating?: number;
  year?: string | number;
  rating_count?: number;
  rank?: number;
  summary?: string;
  card_subtitle?: string;
  genres?: string[];
  regions?: string[];
  cover_proxy?: string;
  cover?: string;
}

interface BaiduTeleplayRaw {
  title?: string;
  cover?: string | null;
}

interface SixtyResponse<T> {
  code?: number;
  data?: T;
  period?: string;
}

/** 豆瓣周榜条目 → DoubanItem；缺标题或封面的脏数据丢弃 */
export function doubanWeeklyToItem(raw: DoubanWeeklyRaw, isTv: boolean): DoubanItem | undefined {
  // 原生 cover 是 img*.doubanio.com，命中图片代理的豆瓣白名单并带 Referer 伪装，
  // 可稳定加载；cover_proxy（doubanio.viki.moe 公共镜像）限流严重，仅作兜底
  const cover = raw.cover || raw.cover_proxy;
  if (!raw.id || !raw.title || !cover) return undefined;
  const fields = raw.card_subtitle?.split(' / ') ?? [];
  const knownLayout = fields.length >= 3 && /^\d{4}$/.test(fields[0]);
  // Missing fields and invalid sentinel values are not confirmed absences.
  const rating = typeof raw.rating==='number' && raw.rating>0 && raw.rating<=10 ? raw.rating : undefined;
  const year = Number(raw.year ?? (knownLayout ? fields[0] : undefined));
  const genre = Array.isArray(raw.genres) && raw.genres.filter(g => typeof g === 'string').join(' / ');
  const region = Array.isArray(raw.regions) && raw.regions.filter(g => typeof g === 'string').join(' / ');
  return {
    ...(Number.isInteger(year) && year > 1800 && year < 3000 ? { year } : {}),
    ...(typeof raw.summary==='string' && raw.summary.trim() ? {summary:raw.summary.trim().slice(0,2000)} : {}),
    ...(raw.rating_count && Number.isSafeInteger(raw.rating_count) && raw.rating_count > 0 && rating ? { votes: raw.rating_count } : {}),
    ...(raw.rank && Number.isSafeInteger(raw.rank) && raw.rank > 0 ? { rank: raw.rank } : {}),
    ...(knownLayout && fields[1] && fields[2] ? {
      region: fields[1].split(/\s+/).join(' / '), genre: fields[2].split(/\s+/).join(' / '),
    } : {}),
    ...(genre ? { genre } : {}),
    ...(region ? { region } : {}),
    id: String(raw.id),
    title: raw.title,
    cover,
    rating: rating ? String(rating) : undefined,
    ...(!rating && raw.rating!==0 ? {ratingUnknown:true} : {}),
    isTv,
  };
}

/** 百度热播剧条目 → DoubanItem；无评分，海报为空的条目丢弃 */
export function baiduTeleplayToItem(raw: BaiduTeleplayRaw, index: number): DoubanItem | undefined {
  if (!raw.title || !raw.cover) return undefined;
  return {
    // 百度榜无稳定 id，用榜单内序号保证 React key 唯一
    id: `baidu_${index}`,
    title: raw.title,
    cover: raw.cover,
    isTv: true,
  };
}

function assertArray<T>(value: unknown, what: string): T[] {
  if (!Array.isArray(value)) throw new Error(`${what}数据异常`);
  return value as T[];
}

// The transport receives the original client signal and its own deadline.
// Some transports settle late after abort. Stop waiting independently, and
// cancel any outstanding body without waiting for the upstream cleanup.
async function readChart(url: string, signal?: AbortSignal): Promise<unknown> {
  const timeoutMs = 8000;
  const deadline = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  stop.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const cancel = () => cancelled.reject(stop.reason);
  stop.addEventListener('abort', cancel, { once: true });
  try {
    const read = fetchUpstream(url, {
      timeoutMs, signal,
      headers: { 'User-Agent': UA, Accept: 'application/json' },
    }).then(res => {
      if (stop.aborted || !res.ok) {
        void res.body?.cancel(stop.reason).catch(() => {});
        stop.throwIfAborted();
        throw new Error(`60s API 响应异常 (${res.status})`);
      }
      // Response.json locks its input. Keep cancellation connected to the
      // original stream while the JSON reader owns the downstream side.
      if (!res.body) return res.json();
      return new Response(res.body.pipeThrough(new TransformStream(), { signal: stop })).json();
    });
    return await Promise.race([read, cancelled.promise]);
  } finally {
    stop.removeEventListener('abort', cancel);
  }
}

async function fetchJson(path: string, signal?: AbortSignal): Promise<unknown> {
  const primary = apiBase();
  // 主实例失败（限流/宕机/网络不通）时回退官方实例；两者相同则只试一次
  const bases = primary === FALLBACK_BASE ? [primary] : [primary, FALLBACK_BASE];

  let lastError: unknown;
  for (const base of bases) {
    try {
      return await readChart(`${base}${path}`, signal);
    } catch (err) {
      signal?.throwIfAborted();
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('60s API 请求失败');
}

export async function fetchHotList(id: HotListId, signal?: AbortSignal): Promise<DoubanItem[]> {
  signal?.throwIfAborted();
  const cached = published.get(id);
  if (cached && Date.now() <= cached.expires) return cached.items;

  const request = ++nextRequest;
  let items: DoubanItem[];

  const category = DOUBAN_WEEKLY_CATEGORY[id];
  if (category) {
    const raw = (await fetchJson(`/v2/douban/weekly/${category}`, signal)) as SixtyResponse<DoubanWeeklyRaw[]>;
    const isTv = id !== 'douban_movie_weekly';
    items = assertArray<DoubanWeeklyRaw>(raw.data, '豆瓣周榜')
      .map((entry, index) => doubanWeeklyToItem({ ...entry, rank: entry.rank ?? index + 1 }, isTv))
      .filter((item): item is DoubanItem => item !== undefined);
    // Only an explicit edition is evidence of a period change.
    const period = typeof raw.period === 'string' ? raw.period.trim().slice(0,80) : undefined;
    items = items.map(item => ({...item,period,retrieved:Date.now()}));
  } else {
    const raw = (await fetchJson('/v2/baidu/teleplay', signal)) as SixtyResponse<BaiduTeleplayRaw[]>;
    items = assertArray<BaiduTeleplayRaw>(raw.data, '百度热播剧榜')
      .map((entry, i) => baiduTeleplayToItem(entry, i))
      .filter((item): item is DoubanItem => item !== undefined);
  }

  if (items.length === 0) throw new Error('榜单数据为空');

  signal?.throwIfAborted();
  // Another request may have published while we waited. A confirmed
  // edition takes precedence over request order in either direction.
  const current = published.get(id);
  const now = Date.now();
  if (current) {
    const previous = current.items[0].period;
    const incoming = items[0].period;
    if (olderEdition(incoming, previous)) {
      if (now <= current.expires) return current.items;
      // Retain the original observation time, including for score fallback.
      // A rejected response must not outrank a pending same-edition refresh.
      const stale = current.items.map(item => ({ ...item, staleAt: now }));
      published.set(id, { ...current, items: stale, expires: now + CACHE_TTL });
      return stale;
    } else if (request < current.request && !olderEdition(previous, incoming)) {
      return current.items;
    }
  }
  published.set(id, { request, items, expires: now + CACHE_TTL });
  return items;
}
