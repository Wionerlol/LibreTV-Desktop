'use client';

import { useCallback, useEffect, useState, useRef } from 'react';
import type { Viewing } from '@/lib/viewing';
import { isSeries, editSeries, canonicalKey, libraryKey, emptyLibrary, readLibrary, workKey, isLibrary, type Library, type Entry } from '@/lib/library';
import { useToast } from './toast';

export function useLibrary() {
  const { toast } = useToast();
  const [library,set] = useState(emptyLibrary);
  const [failed,setFailed] = useState(false);
  useEffect(() => {
    function sync() {
      try { set(readLibrary()); setFailed(false); } catch { setFailed(true); }
    }
    sync();
    window.addEventListener(libraryKey,sync);
    window.addEventListener('storage',sync);
    return () => {
      window.removeEventListener(libraryKey,sync);
      window.removeEventListener('storage',sync);
    };
  },[]);
  const save = useCallback(function save(change:(data:Library)=>Library, undo = false) {
    try {
      const before = readLibrary();
      const updated = change(before);
      if (!isLibrary(updated)) throw Error();
      const raw = JSON.stringify(updated);
      localStorage.setItem(libraryKey,raw);
      window.dispatchEvent(new Event(libraryKey));
      if (undo) toast('已更新片库','success',{action:{label:'撤销',onClick:()=>{
        if (localStorage.getItem(libraryKey) !== raw) return toast('此后有新操作，请先核对','warning');
        save(()=>before);
      }}});
      return true;
    } catch { toast('片库未能保存，请检查可用空间或备份','error'); return false; }
  },[toast]);
  return {library,save,failed};
}

export function LibraryActions({item,resumable=item.main}:{item:Viewing;resumable?:boolean}) {
  const {library}=useLibrary();
  return <WorkActions id={workKey(item,library)} title={item.title} pic={item.pic} resume={resumable} series={isSeries(item,library)}/>;
}

export function WorkActions({id:rawId,title,pic,resume,series,...metadata}:{id:string;title:string;pic?:string;resume?:boolean;series?:boolean} & Pick<Entry,"scores"|"score"|"platform"|"year"|"region"|"genre">) {
  const {library,save,failed} = useLibrary();
  const dialog = useRef<HTMLDialogElement>(null);
  const id=canonicalKey(library,rawId);
  const entry = library.entries[id];
  const pinned = library.pin === id;
  function edit(values: Partial<Entry>,pin?:boolean) {
    save(data=>editSeries({...data,pin:pin===undefined?data.pin:pin?id:undefined,entries:{...data.entries,
      [id]:{...data.entries[id]??{title,pic:pic?.match(/^https?:\/\//i)?pic:undefined,added:Date.now()},...metadata}
    }},id,values),true);
    dialog.current?.close();
  }
  if(failed) return <p role="alert">无法读取片库，请检查备份</p>;
  return <div className="work-actions">
    <button onClick={()=>edit({want:!entry?.want})}>{entry?.want?'取消想看':'想看'}</button>
    <button onClick={()=>edit({star:!entry?.star})}>{entry?.star?'取消收藏':'收藏'}</button>
    {series && <button onClick={()=>edit({follow:!entry?.follow})}>{entry?.follow?'取消追更':'追更'}</button>}
    {!series && <button onClick={()=>edit({watched:!entry?.watched})}>{entry?.watched?'取消已看':'标记已看'}</button>}
    <button onClick={()=>edit({},!pinned)}>{pinned?'取消固定':'固定到首页'}</button>
    {entry?.removed && <button onClick={()=>edit({removed:false})}>恢复到片库</button>}
    {resume && <button onClick={()=>entry?.hidden?edit({hidden:false}):pinned?dialog.current?.showModal():edit({hidden:true,hiddenAt:Date.now()})}>
      {entry?.hidden?'恢复到继续观看':'从继续观看移除'}</button>}
    <dialog ref={dialog} className="rounded-xl p-6 bg-surface text-content backdrop:bg-black/60">
      <h3 className="mb-4">这部作品已固定到首页</h3>
      <button autoFocus onClick={()=>dialog.current?.close()}>取消</button>
      <button onClick={()=>edit({hidden:true,hiddenAt:Date.now()},true)}>仅移出续播行，保留首页固定</button>
      <button onClick={()=>edit({hidden:true,hiddenAt:Date.now()},false)}>移出续播行并取消固定</button>
    </dialog>
  </div>;
}
