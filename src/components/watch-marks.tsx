'use client';

import { useEffect, useRef, useState } from 'react';
import { episodeLabel } from '@/lib/episode-label';
import { rowKey, seasonKey, sourceId } from '@/lib/library';
import { markIdentities, markReleased, projectMarks, watchedThrough } from '@/lib/released';
import type { VideoDetail } from '@/lib/types';
import type { Viewing } from '@/lib/viewing';
import { useLibrary, WorkActions } from './library-actions';
import { playbackConflict, type inspectEpisodes } from './season-link';

type Props = {
  sourceKey: string; vodId: string; title: string; detail: VideoDetail;
  items: Awaited<ReturnType<typeof inspectEpisodes>>;
  bindings: Viewing['binding'][]; index: number;
};

export function WatchMarks(props: Props) {
  const panel = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (panel.current && event.target instanceof Node && !panel.current.contains(event.target)) panel.current.open = false;
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || !panel.current) return;
      panel.current.open = false;
      panel.current.querySelector('summary')?.focus();
    }
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  return <details ref={panel} onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="btn-ghost btn-sm cursor-pointer list-none">标记</summary>
    {open && <div className="absolute right-4 top-full mt-1 w-80 max-w-[92vw] max-h-[75vh] overflow-auto rounded-xl border border-line bg-surface p-4 shadow-xl">
      <MarkActions {...props}/>
    </div>}
  </details>;
}

function MarkActions({sourceKey,vodId,title,detail,items,bindings,index}:Props) {
  const {library,save,failed}=useLibrary();
  const [snapshot,setSnapshot]=useState<{items:Props['items'];bindings:Props['bindings'];identities:string[] | null}>();
  const id=sourceId({sourceKey,vodId});
  const series=items.length>1 || !!library.sources?.[id]?.proof?.isTv || /电视剧|连续剧|剧集|动漫/.test(detail.videoInfo.typeName ?? '');
  useEffect(()=>{
    if(!series)return;
    let active=true;
    void markIdentities(id,detail,items.map(x=>x.origin),bindings).then(
      identities=>{if(active)setSnapshot({items,bindings,identities});},
      ()=>{if(active)setSnapshot({items,bindings,identities:null});},
    );
    return ()=>{active=false;};
  },[series,id,detail,items,bindings]);
  const keyAt=(i:number)=>{
    const binding=bindings[i], row=items[i].prior;
    if(binding && binding!=='auto')return 'work:'+binding.work;
    return row ? rowKey(library,row) : seasonKey(library,id);
  };
  const key=keyAt(index);
  const usable=(i:number)=>bindings[i]!==null && !items[i].reused && keyAt(i)===key &&
    !playbackConflict(library,sourceKey,vodId,detail,i,items[i].prior);
  if(failed || !usable(index))return <p role="alert">当前片源或记录待核对，暂不能标记。</p>;
  const origins=items.map(x=>x.origin);
  const identities=snapshot?.items===items && snapshot.bindings===bindings ? snapshot.identities : undefined;
  const entry=library.entries[key];
  const watched=(identities && entry ? projectMarks(entry,origins,identities).episodeMarks?.[origins[index]] : undefined)
    ?? items[index].prior?.watched;
  const label=(i:number)=>episodeLabel(i,detail.episodeInfo?.[i]?.label,bindings[i]);
  const range=series ? watchedThrough(detail,index,bindings) : [];
  function mark(indices:number[],value:boolean){
    if(!identities)return;
    const batch={key,title,origins:indices.map(i=>origins[i]),identities:indices.map(i=>identities[i])};
    save(data=>markReleased(data,[batch],value),true);
  }
  return <>
    <div className="text-sm font-medium break-words">{title}{series && ' · '+label(index)}</div>
    <WorkActions id={key} title={title} pic={detail.videoInfo.cover} series={series}/>
    {series && (identities ? <div className="border-t border-line pt-2 grid gap-2 text-sm">
      <button className="btn-ghost btn-sm" onClick={()=>mark([index],!watched)}>{watched?'取消本集已看':'标记本集已看'}</button>
      {range.length>1 && range.every(usable) && <button className="btn-ghost btn-sm flex-col !h-auto" onClick={()=>mark(range,true)}>
        看到这集<span className="text-xs text-muted">{label(range[0])} 至 {label(index)} 共 {range.length} 集标为已看</span>
      </button>}
    </div> : <p role="status" className="text-sm text-muted">{identities===null?'无法核实分集，请重新打开':'正在核实分集…'}</p>)}
  </>;
}
