'use client';

import { useState } from 'react';
import { adjacentSeasons, type Work } from '@/lib/catalog';
import { associate, canonicalKey, catalogSource, consolidate, detachSource, sourceId } from '@/lib/library';
import { useLibrary } from './library-actions';

type Candidate={sourceKey:string;vodId:string;name:string};

export function WorkAssociation({row,seasons,chosen}:{row:Work;seasons:Work[];chosen?:Candidate}) {
  const {library,save,failed}=useLibrary();
  const [target,setTarget]=useState('');
  if(failed)return <p>片库读取失败，暂不能关联。</p>;
  const id=chosen && sourceId(chosen);
  const current=chosen && catalogSource(library,chosen);
  const matched=current===row.key;
  const links=Object.entries(library.sources ?? {});
  const following=library.seasons?.[row.key];
  const previous=Object.entries(library.seasons ?? {}).find(([,r])=>r?.next===row.key);
  const candidates=links.flatMap(([key,link])=>{
    if(!link || canonicalKey(library,link.subject)===canonicalKey(library,row.key))return [];
    const subject=seasons.find(s=>s.key===link.subject);
    if(!subject || !subject.isTv || !adjacentSeasons(row.title,subject.title) || Object.values(library.seasons ?? {}).some(r=>r?.next===link.subject))return [];
    return [{key,subject,title:link.title}];
  });
  const next=candidates.find(c=>c.key===target);
  function remove(key:string) {
    save(data=>({...data,seasons:{...data.seasons,[key]:null}}),true);
  }
  return <details className="text-sm space-y-2">
    <summary className="cursor-pointer text-muted">{matched?'已关联片库':current===null?'已解除关联':'作品关联'}{row.isTv?'与跨季设置':''}</summary>
    <p>关联后共享收藏、追更和片单。不同集、不同剪辑各自保留进度。解绑后片库标记留在作品上。</p>
    {chosen && id && (matched ?
      <button onClick={()=>save(data=>detachSource(data,id),true)}>解除当前片源关联</button> :
      current ? <p>该片源已有其他归属，请先从原作品解绑。</p> :
      <button className="btn-ghost" onClick={()=>save(data=>associate(data,row,chosen,true),true)}>
        确认「{chosen.name}」属于「{row.title}」</button>)}
    {links.filter(([key,link])=>key!==id && link?.subject===row.key).map(([key,link])=>
      <button key={key} className="btn-ghost" onClick={()=>save(data=>detachSource(data,key),true)}>
        解除关联 · {link?.title}（{JSON.parse(key)[0]}）</button>)}
    {previous && <button className="btn-ghost" onClick={()=>remove(previous[0])}>解除上一季关联</button>}
    {following && <button className="btn-ghost" onClick={()=>remove(row.key)}>
      解除下一季关联 · {library.sources?.[following.toSource]?.title}</button>}
    {row.isTv && matched && !following && <div className="space-y-2">
      <p>先分别核对两季的片源，再确认相邻正季和版本。连播前会再次核对首集。</p>
      <select aria-label="下一季片源" className="bg-chip max-w-full" value={next?.key ?? ''} onChange={e=>setTarget(e.target.value)}>
        <option value="">选择已关联的下一季</option>
        {candidates.map(c=><option key={c.key} value={c.key}>{c.subject.title} {c.subject.year} · {JSON.parse(c.key)[0]} · {c.title}</option>)}
      </select>
      {id && next && <button className="btn-ghost" onClick={()=>save(data=>consolidate({...data,
        seasons:{...data.seasons,[row.key]:{next:next.subject.key,fromSource:id,toSource:next.key}}}),true)}>
        确认正片版本一致，关联为下一季</button>}
    </div>}
  </details>;
}
