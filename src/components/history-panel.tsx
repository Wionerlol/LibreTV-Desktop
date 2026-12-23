'use client';

import { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import Link from 'next/link';
import {
  listViewings, viewingSessions, viewingDb, previewCorrection, applyCorrection, undoCorrection, type Viewing,
} from '@/lib/viewing';
import { api } from '@/lib/client-api';
import { inspectEpisodes } from '@/lib/catalog-playback';
import { episodeLabel, episodeNumber } from '@/lib/episode-label';
import { workKey } from '@/lib/library';
import { LibraryActions, useLibrary } from './library-actions';
import { Drawer } from './drawer';
import { ConfirmDialog } from './confirm-dialog';
import { EmptyState, LoadingState } from './states';
import { Icon } from './icon';
import { SmartImage } from './smart-image';
import {
  db,
  clearAllHistory,
  removeHistory,
  MAX_HISTORY,
  type HistoryEntry,
} from '@/lib/db';
import { buildWatchUrl, cn, formatRelativeTime, formatTime } from '@/lib/utils';
import { useToast } from './toast';
import { resolveSource, useAppStore } from '@/lib/store';

/**
 * 观看历史面板（IndexedDB 实时查询）。
 * 与旧版的区别：播放前按需重新拉取剧集详情，不再依赖历史记录里冗余存储的全集 URL。
 * 破坏性操作分级：清空全部走确认弹窗，删除单条支持撤销。
 */

/** 未搜索时列表默认展示的条数（DB 实存 MAX_HISTORY 条，其余靠搜索查阅） */
const VISIBLE_LIMIT = 50;

export function HistoryPanel({ open, onClose }: { open: boolean; onClose: () => void }) {
  // 全量读取（上限即 DB 淘汰上限）：默认只渲染最近若干条，搜索时覆盖更早的记录
  const history = useLiveQuery(
    () => db.history.orderBy('timestamp').reverse().limit(MAX_HISTORY).toArray(),
    [open]
  );
  const [timeline, setTimeline] = useState(false);
  const [retry, setRetry] = useState(0);
  const recent = useLiveQuery(() => open ? listViewings().catch(() => null) : [], [open, retry]);
  const { toast } = useToast();
  const [confirmClear, setConfirmClear] = useState(false);
  const [query, setQuery] = useState('');

  // 关闭后重置搜索词：下次打开回到完整列表，不残留上次的过滤状态
  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  const keyword = query.trim().toLowerCase();
  const visible = useMemo(() => {
    const all = history ?? [];
    if (!keyword) return all.slice(0, VISIBLE_LIMIT);
    return all.filter((h) => h.title.toLowerCase().includes(keyword));
  }, [history, keyword]);

  const total = history?.length ?? 0;
  const {library}=useLibrary();
  const groups = useMemo(() => {
    const map = new Map<string, Viewing[]>();
    for (const row of recent ?? []) {
      const b = row.binding && row.binding !== 'auto' ? row.binding : null;
      const date = new Date(row.timestamp).toLocaleDateString();
      const text = [date, row.title, row.sourceKey, b?.work, b?.cut,
        b ? '第' + b.season + '季' : '', episodeLabel(row.episodeIndex,row.episodeLabel,row.binding)];
      if (keyword && !text.join(' ').toLowerCase().includes(keyword)) continue;
      const key = timeline ? date : workKey(row,library);
      map.set(key, [...map.get(key) ?? [], row]);
    }
    return Array.from(map.entries());
  }, [keyword, timeline, recent, library]);

  return (
    <Drawer
      open={open}
      onClose={onClose}
      title="观看历史"
      width="max-w-lg"
      // 搜索框放在固定副标题栏：历史较长时滚动列表仍可随时改关键字
      subheader={
        total || recent?.length ? (
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <Icon
                name="search"
                className="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-faint pointer-events-none"
              />
              <input
                type="text"
                className="w-full h-9 pl-8 pr-8 rounded-lg border border-line bg-chip text-sm text-content placeholder:text-faint focus:outline-none focus:border-accent focus:ring-1 focus:ring-accent/40"
                placeholder="搜索观看历史..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label="搜索观看历史"
              />
              {query && (
                <button
                  type="button"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded-full text-faint hover:text-content hover:bg-hover transition-colors"
                  onClick={() => setQuery('')}
                  aria-label="清空搜索"
                >
                  <Icon name="close" className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <button
              className="shrink-0 px-2 py-1.5 rounded-md text-xs text-faint hover:text-danger hover:bg-hover transition-colors"
              hidden={!total}
              onClick={() => setConfirmClear(true)}
            >
              清空旧版历史
            </button>
          </div>
        ) : undefined
      }
    >
      <div className="flex gap-2 mb-4">
        {['作品', '时间线'].map((label, i) => <button key={label}
          aria-pressed={timeline === !!i} onClick={() => setTimeline(!!i)}
          className="rounded-full px-4 py-1.5 text-sm bg-chip aria-pressed:bg-accent/15 aria-pressed:text-accent">
          {label}
        </button>)}
      </div>
      {recent === null && <button onClick={() => setRetry(retry + 1)}>观看记录读取失败，重试</button>}
      {groups.map(([key, rows]) => {
        if (timeline) return <section key={key} className="mb-5">
          <h3 className="text-sm font-medium">{key}</h3>
          {viewingSessions(rows).map(([row,...earlier])=><div key={row.id}>
            <Session item={row} all={recent ?? []}/>
            {earlier.length>0 && <details>
              <summary className="text-xs text-muted">本次观看的其他位置 · {earlier.length}</summary>
              {earlier.map(record=><Session key={record.id} item={record} historical all={recent ?? []}/>)}
            </details>}
          </div>)}
        </section>;
        const item = rows.find(r => r.main) ?? rows[0];
        return <article key={key} className="mb-3 rounded-xl bg-card px-4 py-2">
          <Session item={item} all={recent ?? []} />
          {rows.length > 1 && <details>
            <summary className="text-xs text-muted py-2 cursor-pointer">其他观看位置 · {rows.length - 1}</summary>
            {rows.filter(r => r.id !== item.id).map(r =>
              <Session key={r.id} item={r} all={recent ?? []} historical />)}
          </details>}
        </article>;
      })}
      {total > 0 && <h3 className="text-sm text-muted mb-2">旧版记录 · 按原片源核对季集</h3>}
      {!history || recent === undefined ? (
        <LoadingState />
      ) : !visible.length && (groups.length || recent === null) ? null : !total && !recent?.length ? (
        <EmptyState variant="plain" title="暂无观看记录" />
      ) : visible.length === 0 ? (
        <EmptyState variant="plain" title={`没有匹配「${query.trim()}」的观看记录`} />
      ) : (
        <>
          {!keyword && total > VISIBLE_LIMIT && (
            <p className="text-xs text-faint mb-2">
              共 {total} 条记录，仅显示最近 {VISIBLE_LIMIT} 条，可用上方搜索查找更早的记录
            </p>
          )}
          <ul className="space-y-2">
            {visible.map((item) => (
              <HistoryItem key={`${item.sourceKey}_${item.vodId}`} item={item} />
            ))}
          </ul>
        </>
      )}

      {/* 重操作：清空不可撤销，先确认并说明数量 */}
      <ConfirmDialog
        open={confirmClear}
        danger
        title="清空旧版观看历史及进度？"
        message={history ? `将删除 ${history.length} 条观看记录，此操作不可撤销。` : undefined}
        confirmLabel="清空"
        onCancel={() => setConfirmClear(false)}
        onConfirm={() => {
          void clearAllHistory().then(() => toast('旧版历史已清空', 'success'));
          setConfirmClear(false);
        }}
      />
    </Drawer>
  );
}

function HistoryItem({ item }: { item: HistoryEntry }) {
  // 精确订阅：整份 useAppStore() 会让每条历史在任意 store 变化（搜索健康度、测活写回等）时重渲染
  const imageProxyMode = useAppStore((s) => s.imageProxyMode);
  const customImageProxy = useAppStore((s) => s.customImageProxy);
  const customAPIs = useAppStore((s) => s.customAPIs);
  const envSources = useAppStore((s) => s.envSources);
  const { toast } = useToast();
  const [imgFailed, setImgFailed] = useState(false);
  const source = resolveSource({ customAPIs, envSources }, item.sourceKey);

  const [choices,setChoices]=useState<NonNullable<HistoryEntry['confirmedEpisode']>[]>();
  const [choice,choose]=useState('');
  const [busy,setBusy]=useState(false);
  const match=item.confirmedEpisode;
  async function review(){
    if(!source || busy)return;
    setBusy(true);
    try{
      const detail=await api.detail(item.vodId,source,AbortSignal.timeout(10000));
      if(detail.videoInfo.sourceKey!==item.sourceKey || detail.videoInfo.title?.trim()!==item.title.trim())
        throw Error('作品已变化，未修改旧记录');
      const items=await inspectEpisodes(item.sourceKey,item.vodId,detail);
      const available=items.flatMap(({origin,evidence,reused},i)=>{
        const label=detail.episodeInfo?.[i]?.label || '未标注集号';
        if(reused || /https?:/i.test(label+evidence) || label.length>256 || evidence.length>4096)return [];
        return [{origin,evidence,label:label+' · 源第 '+(i+1)+' 项'}];
      });
      if(!available.length)throw Error('无法确认原分集');
      choose('');
      setChoices(available);
    }catch{toast('暂时无法核对原片源，已保留旧位置','warning');}
    finally{setBusy(false);}
  }
  async function saveMatch(value?:HistoryEntry['confirmedEpisode']){
    try{
      await db.transaction('rw',db.history,async()=>{
        const current=await db.history.get(item.id);
        if(!current || current.timestamp!==item.timestamp || JSON.stringify(current.confirmedEpisode)!==JSON.stringify(match))
          throw Error();
        await db.history.update(item.id,{confirmedEpisode:value});
      });
      setChoices(undefined);
      toast(value?'已核对分集，原位置保持不变':'已解除旧记录关联','success');
    }catch{toast('旧记录发生变化，请重新核对','warning');}
  }

  const hasPercent =
    item.playbackPosition > 10 && item.duration > 0 && item.playbackPosition < item.duration * 0.95;
  const percent = hasPercent ? Math.round((item.playbackPosition / item.duration) * 100) : 0;

  const href = buildWatchUrl({
    sourceKey: item.sourceKey,
    vodId: item.vodId,
    index: item.episodeIndex,
    title: item.title,
    sourceUrl: source?.url,
    detail: source?.detail,
  });

  const remove = () => {
    void removeHistory(item.sourceKey, item.vodId).then(() => {
      // 轻操作：给撤销窗口，恢复时写回原记录
      toast('已删除该记录', 'info', {
        action: {
          label: '撤销',
          onClick: () => {
            void db.history.add({
              id: item.id, confirmedEpisode: item.confirmedEpisode,
              sourceKey: item.sourceKey,
              sourceUrl: item.sourceUrl,
              vodId: item.vodId,
              title: item.title,
              pic: item.pic,
              episodeIndex: item.episodeIndex,
              totalEpisodes: item.totalEpisodes,
              playbackPosition: item.playbackPosition,
              duration: item.duration,
              timestamp: item.timestamp,
            }).then(() => toast('已恢复', 'success')).catch(() => toast('已有新记录，未覆盖', 'warning'));
          },
        },
      });
    });
  };

  return (
    <li className="relative group">
      <Link
        href={href + '&position=' + item.playbackPosition + (match?'&origin='+match.origin+'&legacy=1':'')}
        onClick={e => {
          if (!match && item.playbackPosition > 0 && !window.confirm('旧记录只有源内集序，请核对集数和版本。仍从原时间继续吗？')) e.preventDefault();
        }}
        className="block bg-card hover:bg-hover rounded-lg p-3 pr-10 transition-colors"
      >
        <div className="flex items-center gap-3">
          {item.pic && !imgFailed ? (
            <SmartImage
              url={item.pic}
              mode={imageProxyMode}
              customProxy={customImageProxy}
              alt=""
              className="w-10 h-14 object-cover rounded bg-chip"
              onExhausted={() => setImgFailed(true)}
            />
          ) : (
            <div className="w-10 h-14 rounded bg-chip flex items-center justify-center shrink-0">
              <svg className="w-4 h-4 text-faint" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M7 4v16m10-16v16M7 8h10M7 12h10" />
              </svg>
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-content truncate">{item.title}</div>
            <div className="text-xs text-faint mt-0.5 flex items-center gap-1.5 flex-wrap">
              {item.totalEpisodes > 0 && <span>源第 {item.episodeIndex + 1} 项 / 共 {item.totalEpisodes} 项</span>}
              {hasPercent && <span>· {formatTime(item.playbackPosition)}</span>}
              <span>· {formatRelativeTime(item.timestamp)}</span>
            </div>
            {hasPercent && (
              <div className="mt-1.5 h-1 bg-hover rounded-full overflow-hidden">
                <div className="h-full bg-accent" style={{ width: `${percent}%` }} />
              </div>
            )}
          </div>
        </div>
      </Link>
      <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-xs">
        {match && <span>已核对 · {match.label}</span>}
        <button className="text-accent" disabled={!source || busy} onClick={review}>{busy?'正在查找原片源':'纠正旧记录'}</button>
        {match && <button onClick={()=>saveMatch()}>解除关联</button>}
        {choices && <>
          <select className="bg-chip max-w-full" aria-label="核对原分集" value={choice} onChange={e=>choose(e.target.value)}>
            <option value="">请选择原片源的分集</option>
            {choices.map(c=><option key={c.origin} value={c.origin}>{c.label}</option>)}
          </select>
          <button disabled={!choice} onClick={()=>saveMatch(choices.find(c=>c.origin===choice))}>确认同版 · {formatTime(item.playbackPosition)}</button>
          <button onClick={()=>setChoices(undefined)}>取消</button>
        </>}
      </div>
      <button
        className={cn(
          'absolute right-2 top-2 p-2 rounded-full text-faint hover:text-danger',
          'opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity'
        )}
        aria-label="删除记录"
        title="删除记录（可在提示中撤销）"
        onClick={remove}
      >
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
        </svg>
      </button>
    </li>
  );
}

function Session({ item, all, historical }: { item: Viewing; all: Viewing[]; historical?: boolean }) {
  const [edit, setEdit] = useState(false);
  const [actions, setActions] = useState(false);
  const {library}=useLibrary();
  const { toast } = useToast();
  const binding = item.binding && item.binding !== 'auto' ? item.binding : null;
  const href = buildWatchUrl({ sourceKey: item.sourceKey, vodId: item.vodId,
    index: item.episodeIndex, title: item.title }) + '&origin=' + item.origin;
  const resume = item.main && !historical;
  const local = item.sourceKey === 'local';
  return <div className="py-2 border-b last:border-0 border-line" onContextMenu={e => {
    if ((e.target as HTMLElement).closest('input')) return;
    e.preventDefault();
    setActions(true);
  }}>
    <h4 className="text-sm font-semibold break-words">{binding?.work ?? item.title}</h4>
    <p className="text-xs text-muted my-1 break-words">
      {binding ? `第 ${binding.season} 季 · 第 ${binding.episode} 集 · ${binding.cut}`
        : item.totalEpisodes > 1 ? episodeLabel(item.episodeIndex,item.episodeLabel) : '独立记录'}
      {' · '}{item.sourceKey} · {new Date(item.timestamp).toLocaleString()}
      {item.binding === null && ' · 已解绑'}
      {item.watched ? ' · 已看' : item.rewatchRound || item.intent === 'rewatch' ? ' · 重看' : !item.eligible && ' · 试看'}
    </p>
    <div className="flex gap-3 flex-wrap text-xs items-center py-1">
      {local ? <span>在下载中打开 · {formatTime(item.playbackPosition)}</span> :
        <Link className="text-accent font-medium" href={href + (resume ? '&intent=resume' :
          '&intent=trial&position=' + item.playbackPosition + '&historyEvent=' + encodeURIComponent(item.id))}>
          {resume ? '继续观看' : '回看'} · {formatTime(item.playbackPosition)}
        </Link>}
      {!local && !item.main && item.eligible && <Link href={href + '&intent=resume&resumeEvent=' + item.id}>从此轮继续</Link>}
      {!local && <Link href={href + '&intent=rewatch'}>重新观看</Link>}
      <button onClick={() => setEdit(!edit)}>{edit ? '取消纠正' : '纠正匹配'}</button>
      <button aria-expanded={actions} onClick={() => setActions(!actions)}>更多</button>
    </div>
    {actions && <div className="flex flex-wrap gap-2 items-center py-2">
      <LibraryActions item={item} resumable={all.some(row=>row.main && workKey(row,library)===workKey(item,library))} />
      <button className="text-danger text-xs" onClick={() => {
        void viewingDb.transaction('rw',viewingDb.facts,async()=>{
          const original=await viewingDb.facts.get(item.id);
          if(!original || original.sequence!==item.sequence)throw Error('记录已变化');
          await viewingDb.facts.delete(item.id);
          return original;
        }).then(original => toast('已移除本次观看及位置', 'info', {
          action: { label: '撤销', onClick: () => {
            void viewingDb.facts.add(original).catch(() => toast('记录已变化，未覆盖', 'warning'));
          } },
        })).catch(() => toast('删除失败', 'error'));
      }}>删除本次记录</button>
    </div>}
    {edit && <Correction item={item} all={all} close={() => setEdit(false)} />}
  </div>;
}

function Correction({ item, all, close }: { item: Viewing; all: Viewing[]; close: () => void }) {
  const binding = item.binding && item.binding !== 'auto' ? item.binding : null;
  const [work, setWork] = useState(binding?.work ?? item.title);
  const [season, setSeason] = useState(binding?.season ?? episodeNumber(item.episodeLabel)?.season ?? 1);
  const [episode, setEpisode] = useState(binding?.episode ?? episodeNumber(item.episodeLabel)?.episode ?? 1);
  const [cut, setCut] = useState(binding?.cut ?? '');
  const [problem, setProblem] = useState('');
  const [scope, setScope] = useState('one');
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof previewCorrection>>>();
  const { toast } = useToast();
  const undo = (id: string) => void undoCorrection(id).then(count => toast(
    count ? `已恢复 ${count} 项，后续修改保持不变` : '已有后续修改，未覆盖', 'info'
  )).catch(() => toast('撤销失败', 'error'));
  const rule = useLiveQuery(() => viewingDb.rules.get(item.origin), [item.origin]);
  const latest = rule?.revisions.at(-1);
  const preview = async (mode: 'bind' | 'detach' | 'auto') => {
    setProblem('');
    const origins = scope === 'one' ? [item.origin] : Array.from(new Set(all
      .filter(r => r.sourceKey === item.sourceKey && r.vodId === item.vodId)
      .sort((a,b) => a.episodeIndex - b.episodeIndex).map(r => r.origin)));
    try {
      setPlan(await previewCorrection(origins,
        mode === 'bind' ? { work: work.trim(), season, episode, cut: cut.trim() } :
          mode === 'detach' ? null : 'auto', scope === 'reverse' ? -1 : 1));
    } catch (error) { setProblem(error instanceof Error ? error.message : '请核对作品、季集与剪辑'); }
  };
  return <div className="bg-chip p-3 rounded-lg text-xs space-y-2">
    {problem && <p role="alert">{problem}</p>}
    {plan ? <>
      <p>只改变关联，保留各自原位置。同一作品、季集和剪辑将共用续播，请确认时间线一致。</p>
      {plan.changes.map(c => <p key={c.origin}>{episodeLabel(c.originalIndex,c.originalLabel)} · {c.records} 次观看
        （{c.positions.map(formatTime).join('、')}）→
        {c.exception ? '保留人工例外' : c.after === null ? '解绑' : c.after === 'auto' ? '恢复自动' :
          ` ${c.after.work} 第 ${c.after.season} 季第 ${c.after.episode} 集 · ${c.after.cut}`}
        {!c.exception && c.aligned.map(r=><span className="block text-amber-600" key={r.origin}>
          目标已有 {formatTime(r.position)} 进度，确认后保留双方记录，共用最近有效位置
        </span>)}</p>)}
      <div className="flex gap-3">
        <button onClick={() => setPlan(undefined)}>返回修改</button>
        <button className="text-accent" onClick={() => void applyCorrection(plan).then(() => {
          close();
          toast('已更新匹配', 'success', { action: { label: '撤销', onClick: () => undo(plan.id) } });
        }).catch(() => toast('保存失败，请重新预览', 'error'))}>确认更改</button>
      </div>
    </> : <>
      <select className="w-full bg-card p-2" aria-label="纠正范围" value={scope} onChange={e => setScope(e.target.value)}>
        <option value="one">仅当前源内分集</option>
        <option value="forward">此源该作品已有记录 · 按源内顺序逐集递增</option>
        <option value="reverse">此源该作品已有记录 · 按源内顺序逐集递减</option>
      </select>
      <div className="grid grid-cols-2 gap-2">
        <input className="bg-card p-2" aria-label="目标作品" value={work} onChange={e => setWork(e.target.value)} />
        <input className="bg-card p-2" aria-label="剪辑版本" placeholder="剪辑版本" value={cut} onChange={e => setCut(e.target.value)} />
        <label>目标季 <input className="bg-card p-2 w-16" type="number" min="0" value={season} onChange={e => setSeason(e.target.valueAsNumber)} /></label>
        <label>首项目标集 <input className="bg-card p-2 w-16" type="number" min="1" value={episode} onChange={e => setEpisode(e.target.valueAsNumber)} /></label>
      </div>
      <div className="flex gap-3 flex-wrap">
        <button className="text-accent" onClick={() => void preview('bind')}>预览关联</button>
        <button onClick={() => void preview('detach')}>预览解绑</button>
        <button onClick={() => void preview('auto')}>恢复自动匹配</button>
        {latest && <button onClick={() => undo(latest.id)}>撤销上次纠正</button>}
      </div>
    </>}
  </div>;
}
