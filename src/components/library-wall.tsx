'use client';

import Link from 'next/link';
import { ratingOrder } from '@/lib/backup';
import { platforms, type Platform } from '@/lib/catalog';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { episodeLabel, episodeLabelAt } from '@/lib/episode-label';
import { resolveMediaOrigin, mediaProof, viewingDb, type Viewing } from '@/lib/viewing';
import { buildWatchUrl, formatTime } from '@/lib/utils';
import { api } from '@/lib/client-api';
import { enabledSource, resolveSource, useAppStore } from '@/lib/store';
import { LibraryActions, WorkActions, useLibrary } from './library-actions';
import { updateTarget, arrangeCards, libraryCards, pendingUpdates, listCards, matchCard, moveCards, tabs, type Filter, type Card } from './library-wall-model';
import { releasedSeason, markReleased, type Released } from '@/lib/released';
import { releasedSeries } from './released-series';
import { canonicalKey, editSeries, sourceId, type Library } from '@/lib/library';
import { followStatus, retryFollow } from '@/lib/follow-status';
import { SmartImage } from './smart-image';
import { enqueueDownload, requestShowDownloadManager } from './download-manager';

const control = 'text-sm rounded-lg bg-chip text-content px-3 py-2 hover:bg-hover focus-visible:ring-2 focus-visible:ring-accent';
const baseFilter = { tab: '全部' };
const pinnedKey = 'libretv-library-sidebar';

function position(card: Card) {
  const row = card.row;
  if (!row) return '';
  const episode = row.totalEpisodes > 1 ? episodeLabel(row.episodeIndex, row.episodeLabel, row.binding) + ' · ' : '';
  return episode + formatTime(row.playbackPosition);
}

function subtitle(card: Card, tab: string) {
  if (tab === '追更') return '已看 ' + card.watchedCount + ' 集' + (card.latest ? ' · 更新至第 ' + card.latest + ' 集' : '');
  if (tab === '收藏') return [card.score !== undefined && card.platform && card.platform + ' ' + card.score,
    card.year, card.playing ? '在看' : card.completed ? '已看' : '未看'].filter(Boolean).join(' · ');
  if (card.playing) return position(card);
  return [card.year, card.completed && '已看', card.want && '想看', card.star && '收藏'].filter(Boolean).join(' · ');
}

export function LibraryWall({ rows }: {rows: Viewing[]}) {
  const { library, save, failed } = useLibrary();
  const [priority,setPriority]=useState<readonly Platform[]>(platforms);
  useEffect(()=>{
    function sync(){
      try { setPriority([...ratingOrder(localStorage.getItem('libretv-rating-order')) as Platform[], 'Bangumi']); }
      catch { setPriority(platforms); }
    }
    sync();
    window.addEventListener('libretv-preferences',sync);
    return ()=>window.removeEventListener('libretv-preferences',sync);
  },[]);
  const [filter, setFilter] = useState<Filter>(baseFilter);
  const [listId, setListId] = useState('');
  const [overview, setOverview] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [batch, setBatch] = useState(false);
  const [busy, setBusy] = useState('');
  const [issue, setIssue] = useState('');
  const job = useRef<AbortController | undefined>(undefined);
  const [manage, setManage] = useState(false);
  const [drag, setDrag] = useState<string[]>([]);
  const [over, setOver] = useState('');
  const [after, setAfter] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [detail, setDetail] = useState('');
  const [name, setName] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const anchor = useRef('');
  const imageMode = useAppStore(s => s.imageProxyMode);
  const customProxy = useAppStore(s => s.customImageProxy);
  const cards = libraryCards(rows, library);
  const list = library.lists.find(item => item.id === listId);
  const scope = list ? 'list:' + list.id : filter.tab;
  const matching = list ? listCards(cards, list) : cards.filter(card => matchCard(card, filter));
  const sort = library.sorting?.[scope] ?? (list ? '自定义' :
    filter.tab === '在看' ? '观看/desc' : filter.tab === '追更' ? '更新/desc' :
    filter.tab === '收藏' ? '收藏/desc' : filter.tab === '想看' ? '想看/desc' : filter.tab==='已看'?'看完/desc':'加入/desc');
  const sorted = arrangeCards(matching, library.orders?.[scope] ?? [], sort, priority);
  const ids = sorted.map(card => card.id);
  const chosen = sorted.filter(card => selected.includes(card.id));
  const current = cards.find(card => card.id === detail);
  const updates = cards.filter(card => pendingUpdates(card) > 0);
  const report = useSyncExternalStore(followStatus.subscribe, followStatus.get, followStatus.initial);
  const unavailable = [...new Set(report.failed.filter(key => library.entries[key]?.follow).map(key=>canonicalKey(library,key)))];
  const sidebar = pinned || manage || !!drag.length;

  function clear() {
    job.current?.abort();
    setBatch(false);
    setBusy('');
    setIssue('');
    anchor.current = '';
    setSelected([]);
    setManage(false);
    setOver('');
    setDrag([]);
  }

  useEffect(() => {
    try { setPinned(localStorage.getItem(pinnedKey) === '1'); } catch { /* Optional display preference. */ }
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented || document.querySelector('[role="dialog"],dialog[open]')) return;
      clear();
    }
    window.addEventListener('keydown', escape);
    return () => {
      job.current?.abort();
      window.removeEventListener('keydown', escape);
    };
  }, []);

  function change(next: Filter, target = '') {
    clear();
    setFilter(next);
    setListId(target);
    setOverview(false);
  }

  function toggle(id: string, shift: boolean) {
    setManage(true);
    const a = ids.indexOf(anchor.current);
    const b = ids.indexOf(id);
    if (shift && a >= 0) {
      setSelected(Array.from(new Set([...selected, ...ids.slice(Math.min(a, b), Math.max(a, b) + 1)])));
    } else {
      anchor.current = id;
      setSelected(selected.includes(id) ? selected.filter(key => key !== id) : [...selected, id]);
    }
  }

  function create(smart: boolean) {
    if (!name.trim()) return;
    const id = crypto.randomUUID();
    const record = {
      id, title: name.trim(),
      members: smart ? sorted.filter(card => !card.removed).map(card => card.id) : chosen.map(card => card.id),
      rule: smart ? JSON.stringify(filter) : undefined,
    };
    if (save(data => ({ ...data, lists: [...data.lists, record] }), true)) {
      setName('');
      change(baseFilter, id);
    }
  }

  function editList(target: string, changes: string[], remove = false) {
    const item = library.lists.find(candidate => candidate.id === target && !candidate.rule);
    const valid = changes.filter(id => ids.includes(id));
    if (!item || !valid.length) return;
    const affected = valid.filter(id => item.members.includes(id) === remove);
    if (!affected.length || !window.confirm(`${remove ? '移出' : '加入'}「${item.title}」\n将改变 ${affected.length} 部，已符合 ${valid.length - affected.length} 部。\n${chosenTitles(affected)}`)) return;
    save(data => ({ ...data, lists: data.lists.map(row => row.id !== target || row.rule ? row :
      { ...row, members: remove ? row.members.filter(id => !affected.includes(id)) : Array.from(new Set([...row.members, ...affected])) }) }), true);
  }

  function chosenTitles(affected: string[]) {
    return sorted.filter(item => affected.includes(item.id)).map(item => item.title).join('、');
  }

  async function mark(key: 'star' | 'watched' | 'removed', value: boolean, label: string) {
    const affected:Card[]=[];
    const batches:Released[]=[];
    try {
      for(const item of chosen){
        const ref=item.row ? sourceId(item.row) : library.seasons?.[item.id]?.fromSource ??
          Object.keys(library.sources ?? {}).find(id=>library.sources?.[id]?.subject===item.id);
        if(key==='watched' && (item.row && item.row.totalEpisodes>1 || library.seasons?.[item.id] ||
          item.follow!==undefined || ref && library.sources?.[ref]?.proof?.isTv)){
          if(!ref)throw Error();
          const snapshot=await releasedSeries(library,ref);
          if(snapshot.some(batch=>batch.origins.some(origin=>library.entries[batch.key]?.episodeMarks?.[origin]!==value))){
            batches.push(...snapshot);
            affected.push(item);
          }
        }else if((key==='watched'?item.completed:!!item[key])!==value)affected.push(item);
      }
    } catch {
      window.alert('无法完整核对已发布季集，本次未修改。请检查片源或从详情逐集管理。');
      return;
    }
    const scope=batches.map(batch=>batch.title+' · '+batch.origins.length+' 集已发布正片').join('\n');
    const note = key === 'removed' ? '只从默认影视墙隐藏，保留片单、标记、历史和下载。' : '保留真实观看位置。';
    if (!affected.length || !window.confirm(`${label} · 将改变 ${affected.length} 部，已符合 ${chosen.length - affected.length} 部。\n${chosenTitles(affected.map(item => item.id))}\n${scope}\n${note}`)) return;
    if (save(data => {
      const entries = { ...data.entries };
      for (const item of affected) entries[item.id] = {
        ...entries[item.id] ?? { title: item.title, pic: item.pic, added: item.added }, [key]: value,
      };
      const updated=affected.reduce((next,item)=>editSeries(next,item.id,{[key]:value}),{ ...data, entries });
      return markReleased(updated,batches,value);
    }, true)) clear();
  }

  async function download(card: Card) {
    const row = card.row;
    if (!row) return;
    const source = resolveSource(useAppStore.getState(), row.sourceKey);
    if (!source) return setIssue('当前片源不可用，请重新选择来源');
    job.current?.abort();
    const controller = job.current = new AbortController();
    setBusy(card.id);
    setIssue('');
    try {
      const info = await api.detail(row.vodId, source, controller.signal);
      const { episodes } = info;
      const origins = await Promise.all(episodes.map((mediaUrl, episodeIndex) =>
        resolveMediaOrigin({ ...row, mediaUrl, episodeIndex, totalEpisodes: episodes.length, episodeUrls: episodes,
          episodeLabel:info.episodeInfo?.[episodeIndex]?.label, proof:mediaProof(info.videoInfo) },rows)));
      if (controller.signal.aborted) return;
      const current = origins.indexOf(row.origin);
      if (current < 0) return setIssue('分集或版本已变化，请在详情中核对');
      enqueueDownload({
        sourceKey: row.sourceKey, vodId: row.vodId, title: row.title, proof:mediaProof(info.videoInfo), workTitle: row.title, current,
        url: episodes[current], episodes: episodes.map((url, index) => ({
          url,
          episodeLabel: info.episodeInfo?.[index]?.label,
          title: episodes.length > 1 ? card.title + ' ' + episodeLabelAt(info,index) : card.title,
        })),
      });
    } catch {
      if (!controller.signal.aborted) setIssue('无法读取剧集，请重试或更换片源');
    } finally {
      if (!controller.signal.aborted) setBusy('');
    }
  }

  function sortBy(value: string) {
    save(data => ({ ...data, sorting: { ...data.sorting, [scope]: value } }));
  }

  function dropAfter(e: React.DragEvent<HTMLElement>) {
    const bounds = e.currentTarget.getBoundingClientRect();
    return e.clientX > bounds.left + bounds.width / 2;
  }

  function reorder(target: string, insertAfter: boolean) {
    if (sort !== '自定义' || !drag.length || list?.rule) return;
    const moved = moveCards(ids, drag, target, insertAfter);
    if (moved.every((id, i) => id === ids[i])) return;
    save(data => {
      const previous = data.orders?.[scope] ?? [];
      const all = Array.from(new Set([...previous, ...ids]));
      let index = 0;
      return { ...data, orders: { ...data.orders, [scope]: all.map(id => ids.includes(id) ? moved[index++] : id) } };
    });
  }
  function inspect(card: Card) {
    setDetail(card.id);
    dialog.current?.showModal();
  }
  function poster(card: Card) {
    return <span className="block relative aspect-[2/3] rounded-lg overflow-hidden bg-chip">
      <span className="absolute inset-0 grid place-items-center text-muted text-xs px-3">{card.title}</span>
      <SmartImage alt="" url={card.pic} mode={imageMode} customProxy={customProxy} className="absolute inset-0 size-full object-cover pointer-events-none" />
      {card.platform && card.score !== undefined && <span className="absolute top-2 right-2 bg-black/75 text-amber-300 rounded px-1.5 py-1 text-xs">{card.platform} {card.score}</span>}
      {card.playing && card.row && <progress className="absolute bottom-0 left-0 w-full h-1.5 accent-sky-400" value={card.row.playbackPosition} max={card.row.duration} />}
    </span>;
  }

  if (failed) return <p role="alert">片库读取失败，请在数据与备份中核对原记录。</p>;
  return <section className="space-y-5 pb-32 text-content" aria-label="我的片库">
    <header className="flex items-center gap-3 flex-wrap">
      <h2 className="font-bold text-2xl mr-auto">{overview ? '我的片单' : list?.title ?? '我的片库'}
        <span className="ml-2 text-base font-normal text-muted">{overview ? library.lists.length : sorted.length}</span>
      </h2>
      <button className={control} onClick={() => { clear(); setOverview(!overview); }}>{overview ? '返回影视墙' : '我的片单'}</button>
      {!overview && <>
        <button className={control} aria-pressed={pinned} onClick={() => {
          try { localStorage.setItem(pinnedKey, pinned ? '0' : '1'); } catch { return; }
          setPinned(!pinned);
        }}>{pinned ? '收起片单栏' : '固定片单栏'}</button>
        <button className={control} onClick={() => manage ? clear() : setManage(true)}>{manage ? '退出管理' : '管理'}</button>
      </>}
    </header>
    {overview ? <>
      <div className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(160px,1fr))]">
        {library.lists.map(item => {
          const members = listCards(cards, item);
          return <button className="text-left" key={item.id} onClick={() => change(baseFilter, item.id)}>
            <div className="flex overflow-hidden bg-chip aspect-video rounded-xl mb-2">
              {members.filter(card => card.pic).slice(0, 3).map(card =>
                <SmartImage key={card.id} alt="" url={card.pic} mode={imageMode} customProxy={customProxy} className="object-cover min-w-0 flex-1"/>)}
            </div>
            {item.rule && '✦ '}{item.title} · {members.length}
          </button>;
        })}
      </div>
      <p className="text-sm text-muted">智能片单预设 · 调整条件后可保存为片单</p>
      <button className={control} onClick={() => change({ tab: '想看', score: 8 })}>高分待看</button>{' '}
      <button className={control} onClick={() => change({ tab: '追更' })}>正在追更</button>
    </> : <>
      {!list && unavailable.length > 0 && <p role="status" className="text-sm text-muted">
        {unavailable.length} 部追更作品暂时无法确认更新，已保留上次结果。
        <button className="text-accent ml-2" disabled={report.checking}
          onClick={() => window.dispatchEvent(new Event(retryFollow))}>{report.checking ? '检查中…' : '重试'}</button>
      </p>}
      {!!updates.length && !list && <section className="space-y-2">
        <h3 className="font-semibold">追更动态</h3>
        <div className="flex gap-3 overflow-x-auto">{updates.map(card =>
          <div key={card.id} className="shrink-0 bg-chip p-3 rounded-xl text-sm">
            <FollowReminder key={card.batchKey} card={card} library={library}/>
            <p className="mt-1 text-accent">还有 {pendingUpdates(card)} 集新内容未看</p>
            {card.row && <p className="text-xs mt-1">上次观看 · {card.row.title} · {position(card)}</p>}
            {card.updated && <p className="text-xs mt-1 text-muted">发现更新 · {new Date(card.updated).toLocaleString()}</p>}
            <button className="block text-muted text-xs mt-2" onClick={() => save(data => ({ ...data,
              entries: { ...data.entries, [card.batchKey ?? card.id]: { ...data.entries[card.batchKey ?? card.id], ignored: card.latest } } }), true)}>忽略本次更新</button>
          </div>)}</div>
      </section>}
      <div className="flex items-center flex-wrap gap-2">
        {tabs.map(tab => <button key={tab} className={control + ' aria-pressed:ring-1 aria-pressed:ring-accent'}
          aria-pressed={!list && filter.tab === tab} onClick={() => change({ ...filter, tab })}>{tab}</button>)}
        <select aria-label="片库排序" className={control} value={sort} onChange={e => sortBy(e.target.value)}>
          <option value="自定义">自定义</option>
          {['加入', '观看', '更新', '上映', '评分', ...platforms.map(p=>p+'评分'), '名称',...(!list && ['收藏','想看','已看'].includes(filter.tab)?[filter.tab==='已看'?'看完':filter.tab]:[])].map(field => ['desc', 'asc'].map(direction =>
            <option key={field + direction} value={field + '/' + direction}>{field} {direction === 'asc' ? '↑' : '↓'}</option>))}
        </select>
      </div>
      {list ? <div className="flex flex-wrap gap-2">
        {list.rule && <button className={control} onClick={() => {
          if (confirm('转换后停止自动更新，保留当前 ' + ids.length + ' 部作品。')) save(data => ({
            ...data, lists: data.lists.map(row => row.id === list.id ? { ...row, rule: undefined, members: ids } : row),
          }), true);
        }}>转为普通片单</button>}
        <button className={control} onClick={() => {
          if (confirm('删除「' + list.title + '」？仅删除片单，保留观看记录、作品标记和视频。') &&
            save(data => ({ ...data, lists: data.lists.filter(item => item.id !== list.id) }), true)) change(baseFilter);
        }}>删除片单</button>
      </div> : <div className="flex flex-wrap gap-2">
        <input className={control} aria-label="片库搜索" placeholder="按片名查找" value={filter.text ?? ''}
          onChange={e => change({ ...filter, text: e.target.value })} />
        {(['genre', 'region', 'year'] as const).map((key, index) => {
          const label = ['类型', '地区', '年份'][index];
          return <select className={control} key={key} aria-label={label} value={filter[key] ?? ''}
            onChange={e => change({ ...filter, [key]: e.target.value ? key === 'year' ? +e.target.value : e.target.value : undefined })}>
            <option value="">{label}</option>
            {Array.from(new Set(cards.map(card => card[key]).filter(Boolean))).map(value => <option key={value}>{value}</option>)}
          </select>;
        })}
        <input className={control + ' w-28'} aria-label="最低评分" type="number" min="0" max="10" step="0.1" placeholder="最低评分"
          value={filter.score ?? ''} onChange={e => change({ ...filter, score: e.target.value ? +e.target.value : undefined })} />
        <button className={control} onClick={() => change(baseFilter)}>清空条件</button>
      </div>}
    </>}
    {!list && <form className="flex gap-2 flex-wrap" onSubmit={e => { e.preventDefault(); create(false); }}>
      <input className={control} value={name} maxLength={60} placeholder="片单名称" aria-label="片单名称" onChange={e => setName(e.target.value)} />
      <button className={control} disabled={!name.trim()}>新建普通片单</button>
      {!overview && <button type="button" className={control} disabled={!name.trim()} onClick={() => create(true)}>将当前筛选保存为智能片单</button>}
    </form>}
    {!overview && <div className="flex gap-4 relative">
      {sidebar && <aside className={'z-20 rounded-xl bg-surface-raised shadow-xl p-3 space-y-1 max-h-[65vh] overflow-auto w-44 shrink-0 ' +
        (pinned || manage ? 'fixed right-2 top-24 lg:sticky lg:top-20' : 'fixed top-24 right-2')}>
        <h3 className="font-medium">我的片单</h3>
        {!library.lists.length && <p className="text-xs text-muted">先为片单命名并创建，再拖入作品。</p>}
        {library.lists.map(item => <button key={item.id} className={'w-full text-left text-sm rounded-lg p-2 ' + (over === item.id ? 'bg-accent text-black' : 'hover:bg-hover')}
          onClick={() => change(baseFilter, item.id)}
          onDragOver={e => { if (!item.rule && drag.length) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setOver(item.id); } }}
          onDrop={e => { e.preventDefault(); editList(item.id, drag); setDrag([]); setOver(''); }}>
          {item.rule && '✦ '}{item.title}
        </button>)}
      </aside>}
      <div className="grid gap-x-4 gap-y-6 flex-1 min-w-0 grid-cols-[repeat(auto-fill,minmax(min(128px,42%),1fr))]">
        {!sorted.length && <p className="col-span-full py-10 text-muted">当前没有符合条件的作品。可在详情中标记想看、收藏或追更。</p>}
        {sorted.map(card => <article key={card.id} draggable
          className="relative min-w-0 rounded-lg select-none group/wall"
          onDragStart={e => {
            const moving = selected.includes(card.id) ? chosen.map(item => item.id) : [card.id];
            // Only the in-memory selection identifies the dragged works. Never
            // let native image dragging export a signed URL or viewing title.
            e.dataTransfer.clearData();
            e.dataTransfer.setData('application/x-libretv-card', '1');
            e.dataTransfer.effectAllowed = 'copyMove';
            setDrag(moving);
          }}
          onDragEnd={() => { setDrag([]); setOver(''); }}
          onDragOver={e => {
            if (sort !== '自定义' || !drag.length || list?.rule || drag.includes(card.id)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            setOver(card.id);
            setAfter(dropAfter(e));
          }}
          onDrop={e => { e.preventDefault(); reorder(card.id, dropAfter(e)); setDrag([]); setOver(''); }}
          onContextMenu={e => { e.preventDefault(); inspect(card); }}>
          {over === card.id && <span aria-hidden className={'absolute inset-y-0 w-1 rounded-full bg-accent pointer-events-none ' +
            (after ? '-right-2' : '-left-2')} />}
          <button className="text-left w-full relative group"  aria-pressed={manage ? selected.includes(card.id) : undefined}
            onClick={e => manage || e.ctrlKey || e.shiftKey ? toggle(card.id, e.shiftKey) : inspect(card)}>
            {poster(card)}
            {manage && <span className="absolute top-2 left-2 bg-black/80 text-white rounded-full w-6 h-6 text-center">{selected.includes(card.id) ? '✓' : '○'}</span>}
            <span className="block truncate font-medium mt-2 group-hover:text-accent">{card.title}</span>
            <span className="block text-xs text-muted truncate mt-1">{subtitle(card, filter.tab)}</span>
          </button>
          {!manage && !drag.length && <div className="absolute bottom-0 inset-x-0 pointer-events-none hidden group-hover/wall:block group-focus-within/wall:block bg-black/90 text-white p-2 text-xs rounded-lg space-y-1">
            {card.row && <p>{position(card)}</p>}
            {card.follow && <p>{subtitle(card, '追更')}</p>}
            <p>{subtitle(card, '收藏')}</p>
            <div className="flex flex-wrap gap-2">
              <button className="pointer-events-auto underline p-1" onClick={() => inspect(card)}>详情</button>
              <button className="pointer-events-auto underline p-1" onClick={() => save(data => {
                const entry = data.entries[card.id] ?? { title: card.title, pic: card.pic, added: card.added };
                return editSeries({ ...data, entries: { ...data.entries, [card.id]:entry } },card.id,{star:!entry.star});
              }, true)}>{card.star ? '取消收藏' : '收藏'}</button>
            </div>
          </div>}
        </article>)}
      </div>
    </div>}
    {manage && batch && <section className="fixed z-30 left-4 right-4 bottom-36 max-h-[40vh] overflow-auto rounded-xl shadow-xl bg-surface-raised border border-line p-4">
      <h3>批量下载 · 已选 {chosen.length} 部，请逐部核对集数与保存位置</h3>
      {issue && <p role="alert" className="text-danger">{issue}</p>}
      {chosen.map(card => <div className="flex items-center justify-between gap-2 text-sm py-2" key={card.id}>
        <span>{card.title}</span>
        {card.row && card.row.sourceKey !== 'local'
          ? <button className={control} disabled={!!busy} onClick={() => void download(card)}>{busy === card.id ? '正在核对' : '选择下载范围'}</button>
          : <span className="text-muted">未确认在线版本，请先查找片源</span>}
      </div>)}
    </section>}
    {manage && <div className="fixed bottom-4 inset-x-4 z-30 flex flex-wrap gap-2 items-center p-3 rounded-xl bg-surface-raised shadow-xl border border-line">
      <span className="text-sm">已选 {chosen.length}/{sorted.length}</span>
      <button className={control} onClick={() => setSelected(ids)}>全选当前结果</button>
      <button className={control} onClick={() => setSelected([])}>取消选择</button>
      <select className={control} value="" aria-label="加入片单" disabled={!chosen.length} onChange={e => editList(e.target.value, chosen.map(card => card.id))}>
        <option value="">加入片单</option>
        {library.lists.filter(item => !item.rule).map(item => <option value={item.id} key={item.id}>{item.title}</option>)}
      </select>
      {list && !list.rule && <button className={control} onClick={() => editList(list.id, chosen.map(item => item.id), true)}>移出片单</button>}
      <button className={control} onClick={() => mark('star', true, '收藏')}>收藏</button>
      <button className={control} onClick={() => mark('watched', true, '标记已看')}>标记已看</button>
      <button className={control} onClick={() => mark('watched', false, '标为未看')}>标为未看</button>
      <button className={control} disabled={!chosen.length} onClick={() => { job.current?.abort(); setBusy(''); setBatch(!batch); }}>{batch ? '收起下载' : '批量下载'}</button>
      <button className={control} onClick={() => mark('removed', true, '从片库移除')}>从片库移除</button>
      <button className={control} onClick={clear}>退出</button>
    </div>}
    <dialog ref={dialog} className="w-full max-w-md p-6 bg-surface-raised rounded-2xl text-content backdrop:bg-black/60">
      {current && <div className="space-y-4">
        <button className="float-right" onClick={() => dialog.current?.close()}>关闭</button>
        <h3 className="text-xl font-semibold">{current.title}</h3>
        <p className="text-sm text-muted">{[current.year, current.genre, current.region, current.completed && '已看', current.follow && '追更中'].filter(Boolean).join(' · ')}</p>
        {current.row ? <>
          {current.row.sourceKey === 'local' ? <button className="btn-primary" onClick={() => {
            dialog.current?.close(); requestShowDownloadManager();
          }}>打开下载</button> : <Link className="btn-primary" href={buildWatchUrl({
            sourceKey: current.row.sourceKey, vodId: current.row.vodId,
            index: current.row.episodeIndex, title: current.row.title,
          }) + '&origin=' + current.row.origin + '&intent=resume&generic=1'}>继续观看 · {formatTime(current.row.playbackPosition)}</Link>}
          <LibraryActions item={current.row} />
        </> : <>
          <Link href={'/?view=sources&s=' + encodeURIComponent(current.title)} className="btn-primary">搜片源</Link>
          <WorkActions id={current.id} title={current.title} pic={current.pic} series={current.follow !== undefined} />
        </>}
        <button className={control} onClick={() => {
          dialog.current?.close();
          setSelected([current.id]);
          setManage(true);
        }}>加入片单或管理</button>
      </div>}
    </dialog>
  </section>;
}

export function FollowReminder({card,library,badge=false,primary=false}:{
  card:Card;library:Library;badge?:boolean;primary?:boolean;
}) {
  const [open,setOpen]=useState(false);
  const target=updateTarget(card,library);
  if(!target)return null;
  return <>
    <button className={primary ? 'rounded-full bg-white text-black font-semibold px-6 py-3' :
      badge ? 'absolute inset-x-2 top-2 truncate rounded bg-sky-700 px-2 text-sm text-white' : 'text-accent'}
      onClick={()=>setOpen(true)}>{primary ?
        card.pendingEpisode ? '查找第'+card.pendingEpisode+'集片源' : '查看本季更新' :
        target.entry.title+' · 更新至第 '+target.entry.latest+' 集'}</button>
    {open && <UpdateDetail key={target.ref} target={target} library={library} close={()=>setOpen(false)}/>}
  </>;
}

function UpdateDetail({target,library,close}:{
  target:NonNullable<ReturnType<typeof updateTarget>>; library:Library; close:()=>void;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const {entry,key,ref,row,previous}=target;
  const [episodes,setEpisodes]=useState<{label:string;href:string;origin:string}[]>();
  const [retry,setRetry]=useState(0);
  useEffect(()=>{dialog.current?.showModal();},[]);
  useEffect(()=>{
    const controller=new AbortController();
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]);
    setEpisodes(undefined);
    async function load() {
      if(!ref)return [];
      const [sourceKey,vodId]=JSON.parse(ref);
      const source=enabledSource(sourceKey);
      if(!source)return [];
      const detail=await api.detail(vodId,source,signal);
      let ids:string[]=[];
      const release=await releasedSeason(library,ref,detail,async origins=>{
        ids=origins;
        return (await viewingDb.rules.bulkGet(origins)).map(rule=>rule?.revisions.at(-1)?.target);
      });
      if(signal.aborted || enabledSource(sourceKey)!==source || release.key!==key ||
         release.title.trim()!==entry.title.trim() || entry.updateOrigins?.some(id=>!release.origins.includes(id)))return [];
      return release.origins.map(origin=>{
        const index=ids.indexOf(origin);
        const href=buildWatchUrl({sourceKey,vodId,title:release.title,index})+'&origin='+origin;
        return {label:episodeLabelAt(detail,index),origin,href};
      });
    }
    void load().catch(()=>[]).then(items=>{if(!controller.signal.aborted)setEpisodes(items);});
    return ()=>controller.abort();
  },[ref,library,entry,key,retry]);

  function resume(item:Viewing) {
    if(item.sourceKey==='local')return <button className={control} onClick={()=>{
      dialog.current?.close();requestShowDownloadManager();
    }}>打开下载 · {item.title}</button>;
    const href=buildWatchUrl({sourceKey:item.sourceKey,vodId:item.vodId,title:item.title,index:item.episodeIndex})+'&origin='+item.origin+'&intent=resume&generic=1';
    return <Link className="block text-accent" href={href}>继续观看 · {item.title} · {episodeLabel(item.episodeIndex,item.episodeLabel,item.binding)} · {formatTime(item.playbackPosition)}</Link>;
  }
  return <dialog ref={dialog} onClose={close} className="w-full max-w-lg p-6 bg-surface-raised rounded-2xl text-content backdrop:bg-black/60">
    <div className="space-y-4">
      <button className="float-right" onClick={()=>dialog.current?.close()}>关闭</button>
      <h3 className="text-xl font-semibold">{entry.title}</h3>
      <p>更新至第 {entry.latest} 集</p>
      {row && resume(row)}
      {!episodes ? <p role="status">正在核对本季选集…</p> : episodes.length ?
        <div className="flex flex-wrap gap-2">{episodes.map(ep=>
          <Link prefetch={false} className={control} key={ep.origin} href={ep.href}>{ep.label}</Link>)}</div> :
        <div>暂时无法核对本季选集。<button className={control} onClick={()=>setRetry(n=>n+1)}>重试</button>
          <Link className="text-accent" href={'/?view=sources&s='+encodeURIComponent(entry.title)}>搜片源</Link></div>}
      <WorkActions id={key} title={entry.title} pic={entry.pic} series/>
      {previous && <section className="border-t border-line pt-3"><p>其他季的原进度</p>{resume(previous)}</section>}
    </div>
  </dialog>;
}
