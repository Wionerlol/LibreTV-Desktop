'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { db } from '@/lib/db';
import { readViewingState, type Viewing } from '@/lib/viewing';
import { preferredResumeFile, resumeChoices } from '@/lib/resume-choice';
import { verifiedDownloadInput } from '@/lib/download-selection';
import { buildWatchUrl, formatTime } from '@/lib/utils';
import { getDesktopDownloadBridge } from '@/lib/desktop-download-target';
import { useAuth } from '@/components/auth';
import { enabledSource } from '@/lib/store';
import { LocalPlayer } from './download-local';

export function ResumeChoice({children}:{children:ReactNode}) {
  const params=useSearchParams();
  const {verified}=useAuth();
  const intent = params.get('mode') || params.get('intent');
  const generic = params.get('generic')==='1' && (!intent || intent==='resume') &&
    !params.has('resumeEvent') && !params.has('historyEvent') && !params.has('legacy');
  const origin=generic ? params.get('origin') : null;
  if(!verified || !origin || !getDesktopDownloadBridge()?.play)return children;
  return <CheckPositions key={origin} origin={origin}>{children}</CheckPositions>;
}

type Choices = NonNullable<ReturnType<typeof resumeChoices>>;
type FileChoice = NonNullable<ReturnType<typeof preferredResumeFile>>;
type ResumePlan = { choices?: Choices; preferred?: FileChoice };

function onlineHref(row: Viewing, exact: boolean) {
  return buildWatchUrl({sourceKey:row.sourceKey,vodId:row.vodId,title:row.title,index:row.episodeIndex}) +
    '&origin='+row.origin+'&intent=resume'+(exact ? '&resumeEvent='+encodeURIComponent(row.id) : '');
}

function CheckPositions({origin,children}:{origin:string;children:ReactNode}) {
  const router=useRouter();
  const [plan,setPlan]=useState<ResumePlan|null>();
  const [selection,select]=useState<FileChoice>();
  useEffect(()=>{
    if(selection)return;
    let live=true;
    Promise.all([readViewingState(), db.downloads.toArray()]).then(async ([{rows,rules},tasks])=>{
      const choices = resumeChoices(origin,rows,tasks,
        new Map([...rules].map(([key,rule]) => [key, rule.revisions.at(-1)?.target])));
      // Keep the last playback method when it identifies this timeline.
      // An unresolved conflict still needs a one-time choice.
      const file = !choices ? preferredResumeFile(origin,rows,tasks) : undefined;
      const preferred = file && (file.row.sourceKey === 'local' || await verifiedDownloadInput(file.task,file.row))
        ? file : undefined;
      if(live)setPlan({ choices, preferred });
    }).catch(()=>{if(live)setPlan(null);});
    return ()=>{live=false;};
  },[origin,selection]);
  const goBack = () => window.history.length>1 ? router.back() : router.replace('/');
  const file = selection ?? plan?.preferred;
  if(file)return <LocalPlayer task={file.task} selected={file.row}
    onBack={selection ? ()=>{setPlan(undefined);select(undefined);} : goBack}
    backLabel={selection ? '返回位置选择' : '返回'}
    onOnline={!selection && file.row.sourceKey!=='local' && enabledSource(file.row.sourceKey)
      ? ()=>router.replace(onlineHref(file.row,false)) : undefined} />;
  if(plan===undefined)return <p role="status">正在核对观看位置…</p>;
  if(plan && !plan.choices)return children;
  const choices=plan?.choices;
  const online=choices?.online;
  const available=online && !!enabledSource(online.sourceKey) && navigator.onLine;
  return <main className="max-w-lg mx-auto p-6 space-y-4">
    <h1 className="text-xl font-semibold">{online?.title} · 观看位置待核对</h1>
    {plan===null && <p role="alert">读取失败，请返回重试。原位置已保留。</p>}
    {choices && online && <>
      <p>无法确认剪辑和时间线是否一致。仅选择本次播放位置，不合并记录。</p>
      {choices.files.map(file=>{
        const {row,task}=file;
        return <button key={row.id} className="btn-ghost block" onClick={()=>select(file)}>
        本地 · {formatTime(row.playbackPosition)} · {task.status==='completed'?'打开并核验文件':'尝试重新定位'}
        <span className="block text-xs">{task.title} · {row.sourceKey==='local'?'独立记录':'文件记录'} · {new Date(row.timestamp).toLocaleString()}</span>
        </button>;
      })}
      <button className="btn-ghost block" disabled={!available} onClick={()=>router.replace(onlineHref(online,true))}>
        在线 · {formatTime(online.playbackPosition)} · {available?'核对片源后播放':'暂不可用'}
        <span className="block text-xs">{online.sourceKey} · {new Date(online.timestamp).toLocaleString()}</span>
      </button>
    </>}
    <button className="btn-primary" onClick={goBack}>取消</button>
  </main>;
}
