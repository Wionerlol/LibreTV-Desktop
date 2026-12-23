'use client';

import { useState, useEffect, useRef } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { episodeLabel } from '@/lib/episode-label';
import { markIdentities, projectMarks } from '@/lib/released';
import { clearMatch, metadataConflict, episodeFits, firstPlayable, nearby, candidateId, previousCandidate, reasonToConfirm, resolveEpisodes } from '@/lib/catalog-playback';
import { readViewingState } from '@/lib/viewing';
import { useLiveQuery } from 'dexie-react-hooks';
import { ratingOrder } from '@/lib/backup';
import { api } from '@/lib/client-api';
import { searchAnimeSources } from '@/lib/anime-search';
import { readQuality, useAppStore, isSourceDisabled, isInDisabledSubscription, resolveSource } from '@/lib/store';
import { buildWatchUrl, formatTime, validateSourceUrl } from '@/lib/utils';
import {
  charts, channels, chartUpdatePending, uniqueWorks, mergeSubject, cachedWork, withRatings, ratingBatches, type RatingBatch, restoreChart, seriesTitle, sortDiscovery, type Bookmark, type Sort, matchRating, selectScore, platforms, asWork,
  type Feed, type Filter, type Platform, type Work,
} from '@/lib/catalog';
import { seasonEntry, catalogSource, rememberMatch } from '@/lib/library';
import { WorkAssociation } from './work-association';
import { useLibrary, WorkActions } from './library-actions';
import { SmartImage } from './smart-image';

type Props = { view: 'charts' | 'discover' | 'search'; query: string; onSearch: (title: string) => void };
const chip = 'rounded-lg bg-chip px-3 py-2 text-sm hover:bg-hover aria-pressed:bg-accent/20 aria-pressed:text-accent';
const grid = 'grid grid-cols-[repeat(auto-fill,minmax(min(128px,43%),1fr))] gap-x-4 gap-y-6';
const initial: Filter = { platform: '豆瓣', min: 0, rule: 'default' };

const pageSize=50;
const maxPages=10;
function pageCount(key?:Bookmark) {
  const offset = key?.offset ?? 0;
  return Number.isSafeInteger(offset) ? Math.min(maxPages,Math.max(1,Math.floor(offset/pageSize)+1)) : 1;
}

async function fetchFeed(feed: Feed, signal: AbortSignal, pages=1) {
  const rows = feed.type === 'calendar' ? (await api.bangumiCalendar(signal)).days.flatMap(d => d.items)
    : feed.type === 'weekly' ? (await api.hotList(feed.tag, signal)).items
    : (await api.douban(feed.type, feed.tag, 0, 50, signal)).items;
  if (feed.type==='movie' && pages>1) {
    const entries = [...rows];
    for(let page=1;page<pages && entries.length===page*pageSize;page++) {
      const batch = await api.douban(feed.type,feed.tag,page*pageSize,pageSize,signal);
      entries.push(...batch.items);
    }
    return entries.map(item=>asWork(item,feed));
  }
  return rows.map((row,i) => ({...asWork(row,feed),
    heat:feed.tag === '热门' ? 1-i/rows.length : undefined}));
}

// Same session tab switches retain position. A fresh app opens the overview.
let sessionChart: Bookmark | undefined;
let sessionFacets: {chart:number;year:string;region:string;genre:string;filter:Filter;limit:number;additional:boolean;pages:number} | undefined;

async function findWorks(query:string,signal:AbortSignal) {
  return (await api.searchWorks(query,signal)).items.map(item=>asWork(item,charts[1]));
}

async function enrich(row:Work,signal:AbortSignal) {
  const info = await api.subject(row.id,signal);
  if (info.id !== row.id) throw Error('资料对应失败');
  return {...info,key:row.key};
}

export function Catalog(props: Props) {
  return <Browse key={props.view + props.query} {...props}/>;
}

function Browse({ view, query, onSearch }: Props) {
  const enabled = useAppStore(s => s.doubanEnabled);
  const [channel, setChannel] = useState('推荐');
  const [chart, setChart] = useState(-1);
  const [pages,setPages] = useState(1);
  const [pins, setPins] = useState<number[]>([]);
  const [lists, setLists] = useState<number[]>([]);
  const [filter, setFilter] = useState<Filter>(initial);
  const [order, setOrder] = useState<readonly Platform[]>(platforms);
  const [year, setYear] = useState('');
  const [region, setRegion] = useState('');
  const [genre, setGenre] = useState('');
  useEffect(() => {
    function update() {
      try {
        const priority = ratingOrder(localStorage.getItem('libretv-rating-order')) as Platform[];
        setOrder([...priority, 'Bangumi']);
        setFilter(f => f.min ? f : { ...f, platform: priority[0] });
      } catch { setNotice('未能读取评分偏好'); }
    }
    update();
    window.addEventListener('libretv-preferences',update);
    return () => window.removeEventListener('libretv-preferences',update);
  }, []);
  const [sorted, setSorted] = useState<Sort>('');
  const [asc, setAsc] = useState(false);
  const [detail, setDetail] = useState<Work>();
  const [notice, setNotice] = useState('');
  const [last, setLast] = useState<Bookmark>();
  const [limit,setLimit] = useState(6);
  const [showEpisodes,setShowEpisodes] = useState(false);
  const isChart = view === 'charts';
  const overview = isChart && chart === -1;
  const feeds = view === 'search' ? [] : isChart ? chart < 0 ? [...charts] : [charts[chart]]
    : channels[channel] ? [channels[channel]] : [...Object.values(channels)];
  const results = useQueries({ queries: feeds.map(feed => ({
    queryKey: ['catalog', feed.type, feed.tag, feed.type==='movie' ? pages : 1],
    queryFn: ({ signal }: {signal: AbortSignal}) => fetchFeed(feed, signal,pages),
    enabled, staleTime: 600_000, gcTime: 3600_000,
    retry: false, refetchOnWindowFocus: false, refetchOnMount: feed.type==='weekly',
    refetchInterval:isChart && !overview ? 600_000 : false as const,
  })) });
  const works = useQuery({
    queryKey:['works',query],queryFn:({signal})=>findWorks(query,signal),
    enabled: enabled && view==='search' && !!query.trim(),retry:false, staleTime:600_000,
  });
  // Keep the visible edition stable when a shared query changes in the
  // background. Only an explicit refresh accepts a new order or period.
  const activeChart=isChart && chart>=0;
  const liveRows=activeChart ? results[0]?.data : undefined, fetchingRows=results[0]?.isFetching;
  const [snapshot,setSnapshot]=useState<{chart:number;pages:number;rows:Work[]}>();
  const visible=snapshot?.chart===chart && snapshot.pages===pages && activeChart ? snapshot.rows : undefined;
  const pendingOrder=!!visible && !!liveRows &&
    chartUpdatePending(visible,liveRows);
  const chartRows=pendingOrder ? visible : liveRows;
  useEffect(()=>{
    if(!activeChart){ setSnapshot(undefined); return; }
    if(!fetchingRows && chartRows && visible!==chartRows)setSnapshot({chart,pages,rows:chartRows});
  },[activeChart,chart,pages,chartRows,visible,fetchingRows]);
  const data = view==='search' ? (works.isError ? works.data?.map(row=>cachedWork(row,works.errorUpdatedAt)) : works.data) ?? [] : results.flatMap(r=>{
    const rows=activeChart ? chartRows : r.data;
    return r.isError ? rows?.map(row=>cachedWork(row,r.errorUpdatedAt)) ?? [] : rows ?? [];
  });
  const raw = uniqueWorks(data);
  const incomplete = overview ? [] : raw.filter(r=>r.provider==='豆瓣' && (!r.genre || !r.region || !r.year || (lists.includes(chart) && !r.summary)));
  const subjects = useQueries({queries:incomplete.slice(0,limit).map(row=>({
    queryKey:['subject',row.key,row.retrieved],queryFn:({signal}:{signal:AbortSignal})=>enrich(row,signal),
    enabled,staleTime:3600_000,retry:false,refetchOnMount:false,
  }))});
  const details = new Map(subjects.flatMap(q=>q.data ? [[q.data.key,{info:q.data,failed:q.isError}] as const] : []));
  const [additional,setAdditional] = useState(false);
  const batches = ratingBatches(raw);
  const ratings=useQueries({queries:additional && enabled && !overview ? batches.map(ids=>({
    queryKey:['work-ratings',ids],staleTime:3600_000,retry:false,refetchOnWindowFocus:false,
    queryFn:async({signal}:{signal:AbortSignal}):Promise<RatingBatch>=>{
      // Allow the server's 15.5 s upstream deadline and time to return partial results.
      const response=await fetch('/api/ratings?ids='+ids,{signal:AbortSignal.any([signal,AbortSignal.timeout(20000)])});
      if(!response.ok) throw Error('附加评分请求未完成');
      return response.json();
    },
  })):[]});
  const extra = ratings.flatMap(q=>q.data ? [{batch:q.data,failed:q.isError}] : []);
  const all = raw.map(r=>{
    const detail=details.get(r.key);
    const additional=extra.find(b=>b.batch.items?.[r.id]);
    return withRatings(mergeSubject(r,detail?.info,detail?.failed),additional?.batch,additional?.failed);
  });
  const cached = all.some(row=>row.cachedRating || row.extra?.Bangumi?.cached || row.extra?.IMDb?.cached);
  const matched = all.filter(row =>
    (!year || row.year === +year) && (!genre || row.genre?.split(' / ').includes(genre)) &&
    (!region || row.region?.split(' / ').includes(region)));
  const included = matched.filter(r => matchRating(r.scores,filter,order).status === 'included');
  const pending = matched.filter(r => matchRating(r.scores,filter,order).status === 'pending').length;
  const items = isChart || (view==='search' && !sorted) ? included : sortDiscovery(included,sorted,asc,order);
  const queries = [...results,works,...subjects,...ratings];
  const errors = [...queries.filter(r => r.isError),...ratings.filter(r=>!r.isError && r.data?.partial)];
  const loading = queries.some(r => r.isFetching);
  const pinned = [...pins, ...charts.map((_,i) => i).filter(i => !pins.includes(i))];
  const anchor = useRef<Bookmark | undefined>(undefined);
  const previous = useRef(0);

  useEffect(() => {
    try {
      if (isChart && sessionChart) {
        anchor.current=sessionChart;
        setChart(sessionChart.chart);
        setPages(pageCount(sessionChart));
        if(sessionFacets?.chart===sessionChart.chart){
          setYear(sessionFacets.year);
          setRegion(sessionFacets.region);
          setGenre(sessionFacets.genre);
          setFilter(sessionFacets.filter);
          setLimit(sessionFacets.limit);
          setAdditional(sessionFacets.additional);
          setPages(sessionFacets.pages);
        }
      }
      const prefs = JSON.parse(localStorage.getItem('catalog-prefs') ?? '{}');
      const indices = (raw: unknown) => Array.isArray(raw) ? raw.filter(i => Number.isInteger(i) && charts[i]) : [];
      setPins(indices(prefs.pins));
      setLists(indices(prefs.lists));
      const bookmark = JSON.parse(localStorage.getItem('catalog-bookmark') ?? 'null');
      if (Number.isInteger(bookmark?.chart) && charts[bookmark.chart] && typeof bookmark.index === 'string') setLast(bookmark);
    } catch { setNotice('未能读取榜单偏好'); }
  }, [isChart]);

  useEffect(()=>{
    if(isChart && chart>=0)sessionFacets={chart,year,region,genre,filter,limit,additional,pages};
  },[isChart,chart,year,region,genre,filter,limit,additional,pages]);

  function save(p: number[], l: number[]) {
    try {
      localStorage.setItem('catalog-prefs', JSON.stringify({ pins:p, lists:l }));
      setPins(p); setLists(l);
    } catch { setNotice('榜单偏好未保存'); }
  }

  function open(index: number, key?:Bookmark) {
    if (overview) previous.current = window.scrollY;
    setNotice('');
    sessionFacets=undefined;
    setAdditional(false);
    setFilter({...initial,platform:order[0]}); setRegion(''); setGenre(''); setYear('');
    anchor.current = key;
    sessionChart = index < 0 ? undefined : key ?? {chart:index,index:''};
    setChart(index);
    setPages(pageCount(key));
    window.requestAnimationFrame(()=>{if(!key) window.scrollTo(0, index < 0 ? previous.current : 0);});
  }

  // The list can arrive before its score batches. Never consume a bookmark
  // or let a temporary first visible item replace it while filters resolve.
  const refreshing = !!detail || results[0]?.isFetching || (filter.min>0 && additional && ratings.some(q=>q.isFetching))
    || (!!(genre || region || year || filter.min) && subjects.some(q=>q.isFetching));
  const paged = chart>=0 && charts[chart]?.type==='movie';
  useEffect(() => {
    if (!isChart || chart < 0 || !chartRows?.length || refreshing) return;
    if (anchor.current) {
      if (paged && !chartRows.some(row=>row.key===anchor.current?.index) &&
          (anchor.current.offset ?? 0)>=chartRows.length) {
        setNotice('来源暂未返回原位置，已保留浏览记录');
        return;
      }
      const target = restoreChart(chartRows,anchor.current);
      if (target.change) { window.scrollTo(0,0); setNotice('本榜已换期，已回到榜首'); }
      else if(anchor.current.index) {
        const card = document.getElementById('work-' + target.key);
        if (!card && (filter.min || region || year || genre)) return;
        card?.scrollIntoView({block:'center',behavior:'instant'});
        if (card && target.key===anchor.current.index && Number.isFinite(anchor.current.top)) {
          // Do not drift by one row on every mount, even with a sticky header.
          const top = Math.min(Math.max(0,anchor.current.top!),Math.max(0,innerHeight-120));
          window.scrollBy({top:card.getBoundingClientRect().top-top,behavior:'instant'});
        }
      }
      anchor.current = undefined;
    }
    const remember = () => {
      const visible = Array.from(document.querySelectorAll<HTMLElement>('[data-chart-work]'))
        .filter(n=>{const rect=n.getBoundingClientRect();return rect.bottom>100 && rect.top<innerHeight;});
      const distance = (node:HTMLElement)=>{
        const rect=node.getBoundingClientRect();
        return Math.abs(rect.top+rect.height/2-innerHeight/2);
      };
      const el = visible.sort((a,b)=>distance(a)-distance(b))[0];
      if (!el) return;
      const index = el.dataset.chartWork ?? '';
      const offset = chartRows.findIndex(r=>r.key===index);
      if (offset<0) return;
      const bookmark = {chart,index,offset,top:el.getBoundingClientRect().top,period:chartRows[0]?.period,neighbor:chartRows[offset+1]?.key};
      sessionChart=bookmark;
      setLast(bookmark);
      try { localStorage.setItem('catalog-bookmark', JSON.stringify(bookmark)); } catch { setNotice('浏览位置未保存'); }
    };
    remember();
    window.addEventListener('scrollend',remember);
    return () => window.removeEventListener('scrollend',remember);
  }, [chart, isChart, chartRows,refreshing,paged,filter,year,region,genre,lists]);

  function card(row: Work, list = false) {
    const score = filter.min ? matchRating(row.scores,filter,order).score : selectScore(row.scores,sorted && sorted!=='hot' && sorted!=='year' && sorted!=='votes' ? sorted : order[0],order);
    return <Poster key={row.key} row={row} list={list} chart={chart >= 0}
      score={score && score.platform + ' ' + score.value.toFixed(1)} show={(episodes=false) => {if(activeChart && chartRows){
        const offset=chartRows.findIndex(item=>item.key===row.key);
        anchor.current={chart,index:row.key,offset,top:document.getElementById('work-'+row.key)?.getBoundingClientRect().top,
          period:chartRows[0]?.period,neighbor:chartRows[offset+1]?.key};
        sessionChart=anchor.current;
      }
      setShowEpisodes(episodes);setDetail(row);}} />;
  }

  return <section className="space-y-5 pb-10">
    <div className="flex gap-3 flex-wrap items-center">
      {isChart && !overview && <button className={chip} onClick={() => open(-1)}>‹ 榜单总览</button>}
      <h2 className="text-2xl font-bold">{isChart ? charts[chart]?.name ?? '榜单' : view === 'search' ? '作品' : '发现'}</h2>
      {overview && last && <button className={chip} onClick={() => open(last.chart,last)}>继续浏览上次榜单</button>}
      {isChart && !overview && <button className={chip} onClick={() => {
        anchor.current=sessionChart;
        save(pins,lists.includes(chart) ? lists.filter(i=>i!==chart) : [...lists,chart]);
      }}>{lists.includes(chart) ? '海报墙' : '详细列表'}</button>}
      {isChart && !overview && <button className={chip} disabled={loading} onClick={()=>{
        anchor.current=sessionChart;
        if (pendingOrder && liveRows && !results[0].isError) setSnapshot({chart,pages,rows:liveRows});
        else void results[0].refetch().then(result=>{
          if(result.data && !result.isError) setSnapshot({chart,pages,rows:result.data});
        });
      }}>刷新榜单</button>}
      {pendingOrder && <span className="text-sm text-muted">榜单已更新，刷新后查看</span>}
      {isChart && !overview && chartRows?.[0]?.period && <span>{chartRows[0].period}</span>}
      {view === 'search' && <button className={chip} onClick={() => onSearch(query)}>搜片源 · {query}</button>}
    </div>
    {notice && <p role="status">{notice}</p>}
    {!enabled && <p>推荐资料已关闭，可在设置中恢复。</p>}
    {view === 'search' && <p className="text-xs text-muted">豆瓣作品搜索 · 未收录的版本可直接搜片源。</p>}
    {overview && <div className="flex gap-2 flex-wrap">{charts.map((c,i) =>
      <button className={chip} key={c.label} onClick={() => open(i)}>{c.label}</button>)}</div>}
    {!overview && <div className="flex gap-2 flex-wrap">
      {view === 'discover' && ['推荐',...Object.keys(channels)].map(c =>
        <button key={c} className={chip} aria-pressed={channel === c} onClick={() => {setAdditional(false);setLimit(6);setChannel(c);}}>{c}</button>)}
      {(['year','genre','region'] as const).map(key => {
        const values = [...new Set(all.flatMap(row => String(row[key] ?? '').split(' / ')).filter(Boolean))].sort().reverse();
        const [label,value,set] = key === 'year' ? ['年份',year,setYear] as const :
          key === 'genre' ? ['类型',genre,setGenre] as const : ['地区',region,setRegion] as const;
        return <select className={chip} key={key} aria-label={label} value={value}
          disabled={!values.length && !value} onChange={e => set(e.target.value)}>
          <option value="">{label}{values.length ? '不限' : '暂无资料'}</option>
          {values.map(v => <option key={v}>{v}</option>)}
        </select>;
      })}
      <select className={chip} aria-label="评分平台"  value={filter.platform} onChange={e => setFilter({...filter,platform:e.target.value as Platform})}>
        {platforms.map(p => <option key={p}>{p}</option>)}
      </select>
      <select className={chip} aria-label="最低评分" value={filter.min} onChange={e => setFilter({...filter,min:+e.target.value})}>
        {[0,5,6,7,7.5,8,8.5,9].map(n => <option key={n} value={n}>{n ? n + ' 分以上' : '评分不限'}</option>)}
      </select>
      <select className={chip} aria-label="评分规则" value={filter.rule} onChange={e => setFilter({...filter,rule:e.target.value as Filter['rule']})}>
        <option value="default">缺分时替代</option><option value="strict">严格指定</option><option value="any">任意平台</option>
      </select>
      {!isChart && <select className={chip} aria-label="排序" value={sorted} onChange={e => setSorted(e.target.value as Sort)}>
        <option value="">{view==='search'?'相关度':'综合推荐'}</option>
        <option value="year">上映年份</option><option value="votes">评价人数</option>
        {view==='discover' && <option value="hot">热门榜热度</option>}{platforms.map(p => <option value={p} key={p}>{p}评分</option>)}
      </select>}
      {enabled && !!batches.length && <details className="text-xs self-center">
        <summary className="cursor-pointer text-accent">附加评分{additional?' · 已开启':''}</summary>
        <p className="my-2">将当前列表的公开作品编号发送至 Wikidata 和 Bangumi 查询评分。IMDb 为历史快照。</p>
        <button className={chip} onClick={()=>setAdditional(!additional)}>{additional?'关闭附加评分':'开启附加评分'}</button>
      </details>}
      {sorted && <button className={chip} onClick={() => setAsc(!asc)}>{asc ? '升序 ↑' : '降序 ↓'}</button>}
      <button className={chip} onClick={() => {setFilter({...initial,platform:order[0]});setSorted('');setYear('');setRegion('');setGenre('');setChannel('推荐');}}>清空条件</button>
    </div>}
    {(errors.length > 0 || pending > 0 || cached) && <div className="text-sm text-muted" role="status">
      {errors.length > 0 && '部分资料暂时不可用。'}
      {cached && '部分评分来自过期缓存，悬停或打开详情可查看获取时间。'}
      {pending > 0 && ` ${pending} 部评分待核实，暂未计入筛选。`}
      {!!errors.length && <button className="text-accent ml-3" onClick={() => { if(isChart && !overview) anchor.current=sessionChart; errors.forEach(r => void r.refetch()); }}>重试</button>}
    </div>}
    {enabled && incomplete.length>limit && <button className={chip} disabled={loading} onClick={()=>setLimit(limit+6)}>
      继续补充作品资料 · 还有 {incomplete.length-limit} 部
    </button>}
    {loading && <p role="status">正在获取资料…</p>}
    {overview ? pinned.map(i => <section key={i} className="space-y-3">
      <div className="flex flex-wrap gap-3 items-center">
        <button className="font-semibold text-lg" onClick={() => open(i)}>{charts[i].label} · {charts[i].name}</button>
        <button className="text-sm text-accent" onClick={() => open(i)}>查看全部 ›</button>
        <button className="text-sm text-muted" onClick={() => save(pins.includes(i) ? pins.filter(x => x !== i) : [...pins,i],lists)}>
          {pins.includes(i) ? '取消置顶' : '置顶'}</button>
        {pins.indexOf(i) > 0 && <button className="text-sm" onClick={() => save([i,...pins.filter(x => x !== i)],lists)}>移到首位</button>}
      </div>
      <div className="flex overflow-x-auto gap-4 pb-2">
        {results[i].data?.slice(0,10).map(row => <div key={row.key} className="w-36 shrink-0">{card(row)}</div>)}
      </div>
      {results[i].isError && !results[i].data && <p className="text-muted text-sm">本榜暂不可用</p>}
    </section>) : <div className={lists.includes(chart) ? 'space-y-3' : grid}>
      {items.map(row => card(row,lists.includes(chart)))}
    </div>}
    {paged && pages>1 && !chartRows && !loading && <button className={chip} onClick={()=>setPages(pages-1)}>返回前一页</button>}
    {paged && chartRows && <div className="text-sm text-muted">
      {chartRows.length===pages*pageSize && raw.length===chartRows.length && pages<maxPages ?
        <button className={chip} disabled={loading} onClick={()=>{
          anchor.current=sessionChart;
          setPages(pages+1);
        }}>继续加载 · 已展示 {items.length} 部</button> :
        <span>{pages>=maxPages?'达到本次浏览上限':'来源未提供更多不重复的作品'} · 已展示 {items.length} 部</span>}
    </div>}
    {!overview && enabled && !loading && !errors.length && !items.length && <p>当前资料中没有符合条件的作品。</p>}
    {detail && <CatalogDetail row={all.find(row=>row.key===detail.key) ?? detail} focusEpisodes={showEpisodes} close={() => setDetail(undefined)} onSearch={onSearch}/>}
  </section>;
}

function Cover({ row, className }: { row: Work; className: string }) {
  const mode = useAppStore(s => s.imageProxyMode);
  const proxy = useAppStore(s => s.customImageProxy);
  return <SmartImage mode={mode} customProxy={proxy} url={row.cover} alt="" className={className}/>;
}

function RatingSource({row,platform}:{row:Work;platform:string}) {
  const info = platform==='IMDb' || platform==='Bangumi' ? row.extra?.[platform] : undefined;
  if(!info) return platform===row.provider ?
    <span className="text-xs text-muted">{row.votes ? ' · '+row.votes+' 人评价' : ''}{row.retrieved && ' · '+(row.cachedRating?'过期缓存':'获取')+' '+new Date(row.retrieved).toLocaleString()}</span> : null;
  return <span className="text-xs text-muted"> · {info.cached && '过期缓存 · '}{platform==='IMDb'?'Wikidata 快照':'Bangumi 获取'} {new Date(info.at).toLocaleString()}
    {info.votes>0 && ' · '+info.votes+' 人评价'}</span>;
}

function Actions({ row }: { row: Work }) {
  const score = selectScore(row.scores,row.provider);
  return <WorkActions id={row.key} title={row.title} pic={row.cover} series={row.isTv}
    platform={score?.platform} score={score?.value} scores={row.scores} year={row.year} region={row.region} genre={row.genre}/>;
}

function Poster({ row, show, score, list, chart }: {
  row: Work; show: (episodes?:boolean) => void; score?: string; list: boolean; chart: boolean;
}) {
  const [hover, setHover] = useState(false);
  const poster = useRef<HTMLButtonElement>(null);
  const [edge,setEdge] = useState({right:false,above:false});
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  function leave() { clearTimeout(timer.current); setHover(false); }
  useEffect(()=>{
    if (!hover) return;
    const close = (event:KeyboardEvent)=>{
      if (event.key!=='Escape' || event.isComposing || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      leave();
      poster.current?.focus({preventScroll:true});
    };
    window.addEventListener('keydown',close);
    return ()=>window.removeEventListener('keydown',close);
  },[hover]);
  return <article className="relative min-w-0" id={chart ? 'work-' + row.key : undefined}
    data-chart-work={chart ? row.key : undefined}
    onPointerEnter={e => {
      if (e.pointerType!=='mouse') return;
      const box = e.currentTarget.getBoundingClientRect();
      setEdge({right:box.left + 242 > innerWidth,above:box.top>225 && !chart});
      timer.current = setTimeout(() => setHover(true),350);
    }}
    onPointerLeave={leave}>
    <button ref={poster} className={'w-full text-left group ' + (list ? 'flex gap-4 items-center' : '')} onClick={() => {leave();show();}}>
      <div className={'relative aspect-[2/3] bg-chip rounded-lg overflow-hidden ' + (list ? 'w-20 shrink-0' : '')}>
        <span className="absolute inset-0 grid place-items-center p-3 text-center break-all text-muted">{row.title}</span>
        <Cover row={row} className="absolute inset-0 w-full h-full object-cover motion-safe:transition-transform group-hover:scale-105"/>
        {row.rank && <span className="absolute top-0 left-0 px-2 py-1 rounded-br-lg bg-black/80 text-white text-xs">#{row.rank}</span>}
        {score && <span className="absolute bottom-1 right-1 rounded px-1.5 py-0.5 text-amber-300 text-xs font-semibold bg-black/80">{score}</span>}
      </div>
      <div className="mt-2 min-w-0">
        <div className="truncate text-sm font-medium">{row.title}</div>
        <p className="truncate text-xs text-muted">{[row.year,row.region,row.genre].filter(Boolean).join(' · ')}</p>
        {list && <p className="text-xs text-muted mt-2 line-clamp-3">{row.summary || '暂无简介'}</p>}
        {list && <p className="text-xs text-muted mt-2">{row.provider} · {row.isTv===undefined ? '影视作品' : row.isTv ? '剧集 / 节目' : '电影'} · {score ?? '暂无评分'}</p>}
      </div>
    </button>
    {hover && <div className={'absolute w-[min(232px,78vw)] max-h-52 overflow-y-auto bg-card text-content p-3 rounded-xl shadow-xl z-10 '+
      (edge.right?'right-0 ':'left-0 ')+(edge.above?'bottom-[98%]':'top-0')}>
      <button className="text-xs font-semibold mb-1 text-left" onClick={() => {leave();show();}}>{row.title} ›</button>
      <p className="text-xs">{[row.year,row.region,row.genre].filter(Boolean).join(' · ')}</p>
      {Object.entries(row.scores).map(([provider,v])=>typeof v==='number' && <p className="text-xs" key={provider}>{provider} {v}<RatingSource row={row} platform={provider}/></p>)}
      <QuickPlay row={row} open={()=>{leave();show(true);}}/>
      <Actions row={row}/>
    </div>}
  </article>;
}

function useCatalogPlayback(row:Work, checking=false) {
  const store = useAppStore();
  const {library,failed}=useLibrary();
  const [choice,setChoice]=useState<string>();
  const [priority]=useState(()=>{try{return localStorage.getItem('libretv-source-priority');}catch{return null;}});
  const viewing = useLiveQuery(() => readViewingState().catch(() => null), []);
  const history = viewing?.rows;
  const sources = [...new Set(store.selectedKeys)].filter(k => !isSourceDisabled(store,k) &&
    !isInDisabledSubscription(store,k)).map(k => resolveSource(store,k))
    .filter(s => !!s && !(s.isAdult && store.yellowFilter) && validateSourceUrl(s.url)).filter((s): s is NonNullable<typeof s> => !!s);
  const search = useQuery({
    queryKey: ['catalog-match',row.key,row.title,row.originalTitle,row.aliases,sources.map(s => [s.key,s.url]),store.yellowFilter],
    queryFn: ({ signal }) => row.provider==='Bangumi'
      ? searchAnimeSources(row, title=>api.search(title,sources,store.yellowFilter,{signal}),signal)
      : api.search(row.title.slice(0,100),sources,store.yellowFilter,{signal}),
    enabled: !!sources.length, staleTime: 60000, retry: false, refetchOnWindowFocus: false,
  });
  const candidates = search.data?.list ?? [];
  type Candidate = typeof candidates[number];
  const assigned = (item:Candidate)=>catalogSource(library,item);
  const allowed = candidates.filter(item=> {
    const key=assigned(item);
    return (key===undefined || key===row.key) && !reasonToConfirm(row,item) &&
      !history?.some(record=>record.sourceKey===item.sourceKey && record.vodId===item.vodId && record.binding===null);
  });
  const previous = previousCandidate(row,allowed,history ?? []);
  function weight(item:Candidate) {
    const quality=readQuality(item.sourceKey,item.vodId);
    const health=store.sourceHealth[item.sourceKey];
    const height=Math.min(2160,quality?.height ?? 0)/2160;
    const speed=1/(1+(health?.ms ?? 3000)/1000);
    const stability=health?.ok===false || quality?.error ? -1 : quality?.from==='play' ? 1 : 0;
    return (assigned(item)===row.key ? 20 : 0) + height*(priority==='quality'?5:1) +
      speed*(priority==='speed'?5:1) + stability*(priority==='stability'?5:1.5);
  }
  const ordered=allowed.filter(item=>assigned(item)===row.key ||
    allowed.filter(other=>other.sourceKey===item.sourceKey).length===1).sort((a,b)=>weight(b)-weight(a));
  const [rejected,reject]=useState<string[]>([]);
  const auto = !history || failed ? undefined : previous ?? ordered.slice(0,3).map(candidateId).find(id=>!rejected.includes(id));
  const selectionKey = choice ?? auto;
  const chosen = candidates.find(item=>candidateId(item)===selectionKey);
  const source = sources.find(s => s.key === chosen?.sourceKey);
  const detail = useQuery({
    queryKey: ['catalog-detail', chosen?.sourceKey,chosen?.vodId,source?.url],
    queryFn: ({ signal }) => api.detail(chosen!.vodId,source!,signal),
    enabled: !!source && !!chosen, staleTime: 60000, retry:false,
  });
  const association = chosen && library.sources?.[candidateId(chosen)];
  const verified = !!chosen && !!detail.data && allowed.includes(chosen) &&
    !(association?.proof && metadataConflict(association.proof,detail.data)) &&
    clearMatch(row,chosen,detail.data,association?.manual && assigned(chosen)===row.key);
  const season=seasonEntry(library,row.key);
  const matches = useLiveQuery(async()=>{
    if (!chosen || !detail.data || !history) return null;
    const resolved = await resolveEpisodes(chosen,detail.data,history,viewing?.rules).catch(()=>null);
    if(!resolved)return null;
    const identities=season?.markIdentities
      ? await markIdentities(candidateId(chosen),detail.data,resolved.origins,resolved.bindings) : undefined;
    return {...resolved,candidate:candidateId(chosen),detail:detail.data,identities};
  },[chosen,detail.data,history,viewing?.rules,season?.markIdentities]);
  const validMatch = matches?.candidate === selectionKey && matches?.detail === detail.data ? matches : undefined;
  const first=detail.data && validMatch ? firstPlayable(row,detail.data,validMatch.bindings) : -1;
  const failedCandidate = !checking && !choice && !previous && !!chosen && !detail.isFetching &&
    (detail.isError || !!detail.data && (!verified || !!validMatch && first<0));
  useEffect(()=>{
    if(failedCandidate && selectionKey) reject(ids=>ids.includes(selectionKey)?ids:[...ids,selectionKey]);
  },[failedCandidate,selectionKey]);
  // Finding the same media URL is insufficient if its metadata conflicts.
  // Unconfirmed manual playback is a trial so the player will not restore
  // the existing source's saved position or advance its main round.
  const trusted = (index:number) => !checking && !!verified && !!validMatch && !!detail.data &&
    !detail.isFetching && !detail.isError && !validMatch.reused[index] && episodeFits(row,detail.data,index,validMatch.bindings[index]);
  const entry=season && validMatch?.identities ? projectMarks(season,validMatch.origins,validMatch.identities) : season;
  function watched(index:number) {
    const origin=trusted(index) && validMatch?.origins[index];
    return !!origin && (entry?.episodeMarks?.[origin] ?? entry?.watched ?? validMatch?.watched[index]);
  }
  const active = validMatch && trusted(validMatch.index) &&
    (!watched(validMatch.index) || validMatch.current?.rewatchRound || validMatch.current?.intent==='rewatch')
    ? validMatch.index : -1;
  const current = active>=0 ? validMatch?.current : undefined;
  const label = (index:number)=>episodeLabel(index,detail.data?.episodeInfo?.[index]?.label,validMatch?.bindings[index]);
  const episodes=detail.data?.episodes ?? [];
  const start=active>=0 ? active : previous && !choice ? -1 : first;
  function remember(index:number) {
    if (trusted(index) && chosen && verified && allowed.includes(chosen) && !association?.proof &&
      !reasonToConfirm(row,chosen) && ordered.includes(chosen)) rememberMatch(row,chosen);
  }
  function href(index:number){
    if(!chosen) return '';
    const base=buildWatchUrl({sourceKey:chosen.sourceKey,vodId:chosen.vodId,title:chosen.name,index,
      episodeUrl:active===index ? undefined : episodes[index]});
    if (!trusted(index)) return base+'&mode=trial';
    return base+'&origin='+validMatch!.origins[index];
  }
  return { candidates,chosen,detail,source,sources,search,selectionKey,choice,setChoice,current,active,
    watched,validMatch,label,episodes,remember,href,trusted,failedCandidate,rejected,retry:()=>reject([]),
    start: !trusted(start) || failedCandidate ? -1 : start };
}

function QuickPlay({row,open}:{row:Work;open:()=>void}) {
  const [expanded,expand]=useState(false);
  const {detail,start,watched,validMatch,label,href,remember,active,search,chosen,sources}=useCatalogPlayback(row);
  const busy=search.isFetching || detail.isFetching;
  return <div className="flex gap-2 flex-wrap my-2 text-xs">
    {start>=0 && <Link className="btn-primary" prefetch={false} href={href(start)} onClick={()=>remember(start)}>
      {active>=0?'继续观看':'立即播放'}{row.isTv?' · '+label(start):''}</Link>}
    {row.isTv && <button className={chip} aria-expanded={expanded} onClick={()=>expand(!expanded)}>选集</button>}
    {expanded && start>=0 && detail.data && <div className="grid gap-1 w-full">
      {nearby(detail.data,start,validMatch?.bindings).map(i=>
        <Link key={i} className={chip} aria-current={i===active?'true':undefined}
          prefetch={false} onClick={()=>remember(i)} href={href(i)}>
          {label(i)} · {active===i?'在看':watched(i)?'已看':'未看'}
        </Link>)}
    </div>}
    {busy ? <span>正在查找片源…</span> : start<0 &&
      <span>{!sources.length?'未启用片源':search.isError || detail.isError || (!search.data?.list.length && !!search.data?.failures?.length)?'片源暂不可用':!search.data?.list.length?'未找到匹配项':!chosen?'请确认片源':'请核对集数'}</span>}
    <button className="text-accent" onClick={open}>{row.isTv?'全部集数':'手选片源'}</button>
  </div>;
}

type DetailProps = { row: Work; close: () => void; onSearch: Props['onSearch']; focusEpisodes?:boolean };

export function CatalogDetail(props:DetailProps) {
  const [selected,select] = useState(props.row);
  const title = seriesTitle(props.row.title);
  const seasons = useQuery({queryKey:['works',title],queryFn:({signal})=>findWorks(title,signal),
    enabled:!!props.row.isTv && !!title && props.row.provider==='豆瓣',retry:false,staleTime:600_000});
  const related = (seasons.data ?? []).filter(r=>r.isTv && r.title!==props.row.title && seriesTitle(r.title)===title && r.key!==props.row.key);
  return <WorkSheet {...props} key={selected.key} row={selected.key===props.row.key ? props.row : selected} seasons={[props.row,...related]} select={select}/>;
}

function WorkSheet({ row:base, close, onSearch,focusEpisodes,seasons,select }: DetailProps & {seasons:Work[];select:(row:Work)=>void}) {
  const extraInfo = useQuery({queryKey:['subject',base.key,base.retrieved],queryFn:({signal})=>enrich(base,signal),
    enabled:base.provider==='豆瓣' && !base.cast,retry:false,staleTime:3600_000});
  const row = mergeSubject(base,extraInfo.data,extraInfo.isError);
  const selection = useRef<HTMLDivElement>(null);
  const modal = useRef<HTMLDialogElement>(null);
  const [selectedGroup, setGroup] = useState<number>();
  const [list, setList] = useState(false);
  const [spoilers, setSpoilers] = useState('strict');
  const [shown, reveal] = useState<number>();
  const {sources,search,candidates,chosen,selectionKey,choice,setChoice,current,active,detail,label,
    episodes,href,remember,trusted,failedCandidate,rejected,retry,start,watched}=useCatalogPlayback(row,extraInfo.isFetching);
  const store=useAppStore();
  const group = selectedGroup ?? (active>=0 ? Math.floor(active/50) : 0);
  const info = detail.data?.videoInfo;
  useEffect(() => {
    const el = modal.current!;
    el.showModal();
    if (focusEpisodes) selection.current?.focus();
    try { setList(localStorage.getItem('catalog-episodes') === 'list'); setSpoilers(localStorage.getItem('libretv-spoilers') || 'strict'); } catch {}
    return () => el.close();
  }, [focusEpisodes]);
  return <dialog ref={modal} onCancel={close} aria-label={row.title}
    onClick={e => { if (e.target === modal.current) close(); }}
    className="m-auto w-[92vw] max-w-4xl max-h-[88vh] bg-card text-content rounded-2xl backdrop:bg-black/65 backdrop:backdrop-blur-md">
    <div className="relative isolate overflow-hidden p-5 sm:p-9">
      <Cover row={row} className="absolute w-full h-full inset-0 object-cover blur-2xl opacity-20 -z-10"/>
      <button className="absolute top-3 right-4 bg-card rounded-full px-3 py-2" aria-label="关闭详情" onClick={close}>✕</button>
      <div className="flex items-start gap-5 mb-5">
        <Cover row={row} className="hidden sm:block w-40 aspect-[2/3] rounded-lg object-cover"/>
        <div className="space-y-4 flex-1 min-w-0 pr-7">
          <p className="text-xs font-medium">{row.provider} · {row.isTv===undefined ? '影视作品' : row.isTv ? '剧集 / 节目' : '电影'}</p>
          <h2 className="text-3xl font-bold break-words">{row.title}</h2>
          {row.originalTitle && <p className="text-sm break-words">原名 · {row.originalTitle}</p>}
          <p>{[row.year,row.region,row.genre].filter(Boolean).join(' · ')}</p>
          {Object.entries(row.scores).map(([p,v]) => <p key={p}>{p} {v === null ? '暂无评分' : v ?? '评分待核实'} <RatingSource row={row} platform={p}/></p>)}
          {row.summary && <p className="text-sm">{row.summary}</p>}
          {row.directors && <p className="text-sm">导演 · {row.directors}</p>}
          {row.cast && <p className="text-sm">主演 · {row.cast}</p>}
          {extraInfo.isError && <button className={chip} onClick={()=>void extraInfo.refetch()}>资料不完整，重试</button>}
          {seasons.length>1 && <div className="flex gap-2 flex-wrap">
            <span>相关季候选 · 请核对年份</span>
            {seasons.map(s=><button className={chip} key={s.key} aria-pressed={s.key===row.key}
              onClick={()=>select(s)}>{s.title} {s.year}</button>)}
          </div>}
          <Actions row={row}/>
          <button className={chip} onClick={() => { close(); onSearch(row.title); }}>搜片源 ›</button>
          {row.originalTitle && <button className={chip} onClick={() => { close(); onSearch(row.originalTitle!); }}>用原名搜片源 ›</button>}
        </div>
      </div>
      <div ref={selection} tabIndex={-1} className="rounded-xl bg-card/80 p-4 space-y-3 text-sm">
        <WorkAssociation row={row} seasons={seasons} chosen={chosen}/>
        {!sources.length ? <p>未启用点播源，可在设置中添加。</p> :
          search.isFetching ? <p>正在查找片源…</p> :
          search.isError || (!candidates.length && !!search.data?.failures?.length) ?
            <button onClick={() => void search.refetch()}>片源查询未完成，重试</button> :
          !candidates.length ? <p>未找到匹配项，可手动搜片源。</p> : <>
            {(!!search.data?.failures?.length || !!(search.data && 'incomplete' in search.data && search.data.incomplete)) && <button onClick={()=>void search.refetch()}>部分片源查询失败，重试</button>}
            {start>=0 && <Link prefetch={false} className="btn-primary inline-block" onClick={()=>remember(start)} href={href(start)}>
              {current && active>=0 ? '继续观看 · '+formatTime(current.playbackPosition) : '立即播放'}
              {row.isTv && ' · '+label(start)}
            </Link>}
            {!!rejected.length && <p>{rejected.length} 个候选未能核实或暂不可用。
              <button className="text-accent" onClick={retry}>重试候选</button></p>}
            <label className="block">{candidates.length} 个候选 · {chosen ? (choice?'已选':start>=0?'推荐':'待核对')+' '+chosen.sourceName : '请核对季集和版本'} · 手选片源
              <select className={chip + ' block w-full mt-2'} value={chosen ? selectionKey : ''}
                onChange={e => {setChoice(e.target.value);setGroup(undefined);reveal(undefined);}}>
                <option value="">请手动选择片源</option>
                {candidates.map((r,i) => <option key={i} value={candidateId(r)}>
                  {[reasonToConfirm(row,r),r.name,r.year,r.area,r.typeName,r.sourceName].filter(Boolean).join(' · ')}
                </option>)}
              </select>
            </label>
            {chosen && !failedCandidate && <>
            {detail.isFetching && <p>正在获取剧集…</p>}
            {detail.isError && <button onClick={() => void detail.refetch()}>详情读取失败，重试</button>}
            {info && !detail.isFetching && start<0 && <p role="status">作品、季集或进度尚未核实。独立试播从头开始，保留旧位置。</p>}
            {info && <details>
              <summary className="cursor-pointer">{[info.title,info.year,info.area,info.typeName,'查看片源资料'].filter(Boolean).join(' · ')}</summary>
              <p className="my-2">{[info.director,info.actor].filter(Boolean).join(' · ')}</p>
              <p>{info.desc?.replace(/<[^>]*>/g,'')}</p>
            </details>}
            {episodes.length > 1 && <div className="flex gap-2 flex-wrap">
              <button className={chip} onClick={() => {
                setList(!list);reveal(undefined);
                try { localStorage.setItem('catalog-episodes',list ? 'grid' : 'list'); } catch {}
              }}>{list ? '数字网格' : '分集列表'}</button>
              {episodes.length > 50 && Array.from({length:Math.ceil(episodes.length/50)},(_,i) =>
                <button key={i} className={chip} aria-pressed={group === i} onClick={() => {setGroup(i);reveal(undefined);}}>
                  {label(i*50)}–{label(Math.min((i+1)*50,episodes.length)-1)}
                </button>)}
            </div>}
            <div className={list ? 'grid gap-2' : 'flex gap-2 flex-wrap'}>
              {episodes.slice(group*50,group*50+50).map((_,i) => {
                const index = group*50+i;
                const extra = detail.data?.episodeInfo?.[index];
                const expanded = shown === index;
                const seen=watched(index);
                const show=seen || expanded || spoilers==='off';
                return <div key={index} className="flex items-center gap-2 flex-wrap">
                  <Link prefetch={false} className={chip} aria-current={active===index?'true':undefined}
                  onClick={()=>remember(index)} href={href(index)}>
                  {episodes.length === 1 && !row.isTv ?
                    trusted(index) ? '播放' : '独立试播' :
                    (trusted(index) ? '' : '独立试播 · ')+label(index)}
                  {list && ' · '+chosen.sourceName}{active===index && ' · 在看'}
                </Link>
                {list && extra && <>
                  {extra.image && <SmartImage url={extra.image} mode={store.imageProxyMode} customProxy={store.customImageProxy}
                    alt="" className={'w-20 aspect-video object-cover '+(!show && spoilers==='strict'?'blur-md':'')}/>}
                  {(show || spoilers === 'light') && <span>{extra.label}</span>}
                  {show && <p>{extra.description || '暂无单集简介'}</p>}
                  {!seen && spoilers !== 'off' && <button className="text-accent" onClick={() => reveal(expanded ? undefined : index)}>
                    {expanded ? '收起' : '查看本集资料'}
                  </button>}
                </>}
                </div>;
              })}
            </div>
            {detail.data && !episodes.length && <p>该来源未返回可播放的分集。</p>}
            </>}
          </>}
      </div>
    </div>
  </dialog>;
}
