import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { MediaHub } from './media-hub';
import { emptyLibrary, resumeRows, sourceId, type Library } from '@/lib/library';
import { inspectEpisodes } from '@/lib/catalog-playback';
import type { Viewing } from '@/lib/viewing';
import type { VideoDetail } from '@/lib/types';

const fixture=vi.hoisted(()=>({
  rows:[] as Viewing[],library:undefined as Library|undefined,detail:vi.fn(),decode:vi.fn(),
  provider:{key:'a',url:'https://example.invalid'},
  lookup:undefined as undefined|((q:{signal:AbortSignal})=>Promise<{label:string;href:string}|null>),
}));
vi.mock('next/navigation',()=>({useRouter:()=>({})}));
vi.mock('dexie-react-hooks',()=>({useLiveQuery:()=>fixture.rows}));
vi.mock('@tanstack/react-query',()=>({useQuery:({queryKey,queryFn}:{
  queryKey:string[];queryFn:typeof fixture.lookup;
})=>{
  if(queryKey[0]==='home-next')fixture.lookup=queryFn;
  return {};
}}));
vi.mock('@/lib/store',()=>({enabledSource:()=>fixture.provider,resolveSource:()=>fixture.provider,
  useAppStore:(select:(state:object)=>unknown)=>select({})}));
vi.mock('@/lib/client-api',()=>({api:{detail:fixture.detail}}));
vi.mock('@/lib/viewing',async load=>({...await load<typeof import('@/lib/viewing')>(),
  readViewingState:async()=>({rows:fixture.rows,rules:new Map()}),
  viewingDb:{rules:{bulkGet:async (keys:string[])=>keys.map(()=>undefined)}}}));
vi.mock('./library-actions',()=>({useLibrary:()=>({library:fixture.library}),LibraryActions:()=>null}));
vi.mock('./library-wall',()=>({FollowReminder:()=>null}));
vi.mock('./catalog',()=>({}));
vi.mock('./smart-image',()=>({SmartImage:()=>null}));
vi.mock('./detail-modal',()=>({DetailModal:()=>null}));
vi.mock('./player-preview',()=>({decodePreview:fixture.decode}));

afterEach(()=>{
  vi.unstubAllGlobals();
  fixture.lookup=undefined;
  vi.clearAllMocks();
});

it.each([false,true])('resumes at the first unmarked published episode, reversed=%s',async reversed=>{
  vi.stubGlobal('React',React);
  const ref={sourceKey:'a',vodId:'3'};
  const title='晴空 第3季';
  const id=sourceId(ref);
  const make=(count:number,rotated=false):VideoDetail=>{
    const labels=Array.from({length:count},(_,i)=>'S03E'+String(i+1).padStart(2,'0'));
    if(reversed)labels.reverse();
    return {videoInfo:{sourceKey:'a',sourceName:'样例',title},
      episodes:labels.map(label=>'https://example.invalid/'+(rotated?'new-':'')+label+'.mp4'),
      episodeInfo:labels.map(label=>({label}))};
  };
  const ordered=async (detail:VideoDetail)=>{
    const ids=(await inspectEpisodes('a','3',detail,[])).map(x=>x.origin);
    return reversed?ids.reverse():ids;
  };
  const original=make(10);
  const origins=await ordered(original);
  const row={...ref,id:"history",title,main:true,watched:true,episodeLabel:'S03E08',totalEpisodes:10,
    episodeIndex:reversed?2:7,duration:2700,playbackPosition:2699,origin:origins[7],nextOrigin:origins[8]} as Viewing;
  fixture.rows=[row];
  const entry={title,added:1,follow:true,observed:10,releasedOrigins:origins,
    episodeMarks:Object.fromEntries(origins.map((o,i)=>[o,i<9]))};
  fixture.library={...emptyLibrary,pin:id,entries:{[id]:entry}};
  const render=()=>renderToStaticMarkup(React.createElement(MediaHub,{libraryPage:false}));
  const lookup=()=>fixture.lookup!({signal:new AbortController().signal});
  fixture.detail.mockResolvedValue(original);
  expect(render()).toContain('查找第10集片源');
  expect((await lookup())?.label).toContain('10');
  expect(fixture.decode.mock.calls[0][0]).toContain('S03E10');
  entry.episodeMarks[origins[9]]=true;
  expect(resumeRows([row],fixture.library).current).toHaveLength(0);
  entry.episodeMarks[origins[9]]=false;
  expect(resumeRows([row],fixture.library).ordered()).toEqual([row]);

  for (const slot of [7,8]) {
    const rotated=make(10);
    const index=reversed?9-slot:slot;
    rotated.episodes[index]='https://example.invalid/replacement.mp4';
    const ids=await ordered(rotated);
    fixture.library.entries[id]={...entry,releasedOrigins:ids,releaseAliases:{[ids[7]]:row.origin},
      episodeMarks:{[ids[8]]:slot===8}};
    fixture.detail.mockResolvedValue(rotated);
    expect(resumeRows([row],fixture.library).ordered()).toEqual([row]);
    render();
    expect((await lookup())?.label).toContain(slot===8?'10':'9');
  }
  expect(fixture.decode).toHaveBeenCalledTimes(3);
  fixture.library.entries[id]=entry;
  // Previously only eight episodes existed. Ignoring 9–10 suppresses reminders,
  // but cannot make 11 the next episode after 8 when both addresses rotate.
  fixture.rows=[{...row,totalEpisodes:8,nextOrigin:undefined}];
  const fresh=make(11,true);
  const published=await ordered(fresh);
  fixture.library.entries[id]={...entry,observed:8,ignored:10,latest:11,updateOrigins:published.slice(10),
    episodeMarks:Object.fromEntries(published.slice(0,8).map(o=>[o,true])),
    releasedOrigins:published,releaseAliases:{[published[7]]:row.origin}};
  fixture.detail.mockResolvedValue(fresh);
  expect(render()).toContain('查找第9集片源');
  expect((await lookup())?.label).toContain('9');
  expect(fixture.decode.mock.calls[3][0]).toContain('new-S03E09');
  const changed=make(11,true);
  changed.episodes[reversed?2:8]='https://example.invalid/other.mp4';
  fixture.detail.mockResolvedValue(changed);
  expect(await lookup()).toBeNull();
  fixture.detail.mockResolvedValue({...fresh,videoInfo:{...fresh.videoInfo,title:title+' 导演剪辑版'}});
  expect(await lookup()).toBeNull();
  expect(fixture.decode).toHaveBeenCalledTimes(4);
  expect(fixture.rows[0].playbackPosition).toBe(2699);
});
