'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { db } from '@/lib/db';
import { listViewings } from '@/lib/viewing';
import { resumeChoices } from '@/lib/resume-choice';
import { buildWatchUrl, formatTime } from '@/lib/utils';
import { getDesktopDownloadBridge } from '@/lib/desktop-download-target';
import { useAuth } from '@/components/auth';
import { enabledSource } from '@/lib/store';
import { LocalPlayer, type SavedDownload } from './download-local';

export function ResumeChoice({children}:{children:ReactNode}) {
  const params=useSearchParams();
  const {verified}=useAuth();
  const origin=params.get('generic')==='1' ? params.get('origin') : null;
  if(!verified || !origin || !getDesktopDownloadBridge()?.play)return children;
  return <CheckPositions key={origin} origin={origin}>{children}</CheckPositions>;
}

function CheckPositions({origin,children}:{origin:string;children:ReactNode}) {
  const router=useRouter();
  const [choices,setChoices]=useState<ReturnType<typeof resumeChoices>|null>(null);
  const [task,select]=useState<SavedDownload>();
  const [failed,fail]=useState(false);
  useEffect(()=>{
    let live=true;
    Promise.all([listViewings(),db.downloads.toArray()]).then(([rows,tasks])=>{
      if(live)setChoices(resumeChoices(origin,rows,tasks));
    }).catch(()=>{if(live)fail(true);});
    return ()=>{live=false;};
  },[origin]);
  if(task)return <LocalPlayer task={task} onBack={()=>select(undefined)} />;
  if(choices===undefined)return children;
  if(!failed && !choices)return <p role="status">正在核对观看位置…</p>;
  const online=choices?.online;
  const available=online && !!enabledSource(online.sourceKey) && navigator.onLine;
  return <main className="max-w-lg mx-auto p-6 space-y-4">
    <h1 className="text-xl font-semibold">{online?.title} · 观看位置待核对</h1>
    {failed && <p role="alert">读取失败，请返回重试。原位置已保留。</p>}
    {choices && online && <>
      <p>无法确认剪辑和时间线是否一致。仅选择本次播放位置，不合并记录。</p>
      {choices.files.map(({row,task})=><button key={task.id} className="btn-ghost block" onClick={()=>select(task)}>
        本地 · {formatTime(row.playbackPosition)} · {task.status==='completed'?'打开并核验文件':'尝试重新定位'}
        <span className="block text-xs">{task.title} · {new Date(row.timestamp).toLocaleString()}</span>
      </button>)}
      <button className="btn-ghost block" disabled={!available} onClick={()=>router.replace(buildWatchUrl({
        sourceKey:online.sourceKey,vodId:online.vodId,title:online.title,index:online.episodeIndex,
      })+'&origin='+online.origin+'&intent=resume')}>
        在线 · {formatTime(online.playbackPosition)} · {available?'核对片源后播放':'暂不可用'}
        <span className="block text-xs">{online.sourceKey} · {new Date(online.timestamp).toLocaleString()}</span>
      </button>
    </>}
    <button className="btn-primary" onClick={()=>window.history.length>1?router.back():router.replace('/')}>取消</button>
  </main>;
}
