import { episodeLabel, episodeNavigation } from './episode-label';
import { expect, it, vi } from 'vitest';
import type { Viewing } from './viewing';
import * as ledger from './viewing';
import { verifiedDownloadInput, sameDownload, downloadProgress, nextSelection, planDownloads, seasonSelection } from './download-selection';

it('uses a fixed range even if a member is already saved or missing', () => {
  const episodes = Array.from({ length: 12 }, (_, i) => ({ title: String(i + 1), url: 'media-' + i }));
  const selected = nextSelection(episodes, 7, 3);
  const plan = planDownloads(episodes, selected, new Set(['media-8']));
  expect(plan.map(row => row.episode.title)).toEqual(['8', '9', '10']);
  expect(plan.filter(row => !row.reason).map(row => row.index)).toEqual([7, 9]);
  expect(planDownloads(episodes, [], new Set())).toEqual([]);
  expect(nextSelection([{ ...episodes[0], watched: true }, episodes[1]], 0, 3)).toEqual([1]);
});

it('selects the next real episode numbers in playback order after a reverse insertion',()=>{
  const episodes=['第10集','预告','第9集','第8集'].map((episodeLabel,i)=>({url:String(i),title:episodeLabel,episodeLabel}));
  const selection=nextSelection(episodes,3,3);
  expect(selection).toEqual([3,2,0]);
  expect(planDownloads(episodes,selection,new Set(['2'])).filter(x=>!x.reason).map(x=>x.index)).toEqual([3,0]);
  expect(nextSelection([...episodes,episodes[2]],3,3)).toEqual([3]);
  expect(nextSelection(episodes,1,3)).toEqual([]);
});

it('uses the same corrected next episode as playback, preserving the original source snapshot', () => {
  const episodes = Array.from({length:10}, (_,i) => ({
    url: 'https://sample.invalid/'+i, title: 'show', episodeLabel: 'S01E'+String(i+1).padStart(2,'0'),
    binding: {work:'show', season:1, episode:10-i, cut:'main'},
  }));
  const info = {videoInfo:{sourceKey:'s',sourceName:'S'}, episodes:episodes.map(e=>e.url),
    episodeInfo:episodes.map(ep=>({label:ep.episodeLabel}))};
  const bindings = episodes.map(ep=>ep.binding);
  for(let i=0;i<10;i++) {
    const navigation=episodeNavigation(info,i,bindings);
    expect(navigation.nextIndex).toBe(i>0 ? i-1 : undefined);
    expect(navigation.previous?.index).toBe(i<9 ? i+1 : undefined);
    expect(episodeLabel(i, episodes[i].episodeLabel,bindings[i])).toBe('S01E'+String(10-i).padStart(2,'0'));
  }
  const {next,nextIndex} = episodeNavigation(info,2,bindings);
  expect(nextIndex).toBe(1);
  expect(info.episodes[nextIndex!]).toBe(episodes[1].url);
  expect(next).toEqual({index:1,cross:false});
  const selected = nextSelection(episodes,2,3);
  expect(selected).toEqual([2,1,0]);
  expect(selected.map(i=>episodeLabel(i, episodes[i].episodeLabel,bindings[i]))).toEqual(['S01E08','S01E09','S01E10']);
  expect(planDownloads(episodes,selected,new Set([episodes[1].url])).filter(r=>!r.reason).map(r=>r.index)).toEqual([2,0]);
  expect(nextSelection(episodes.map((e,i)=>i===1?{...e,binding:null}:e),2,3)).toEqual([2]);
  expect(episodes[2].episodeLabel).toBe('S01E03');
});

it('limits all and unwatched to released current-season episodes, in episode order', () => {
  const episodes = ['S02E01','SP1','S01E09','S01E08','S01E07','S01E10','S01E11','S00E01']
    .map((episodeLabel,i)=>({episodeLabel,title:episodeLabel,url:i===6?'':String(i),watched:i===4,released:i!==5}));
  expect(seasonSelection(episodes,3)).toEqual([4,3,2]);
  expect(seasonSelection(episodes,3,true)).toEqual([3,2]);
  expect(seasonSelection(episodes,1)).toEqual([]);
  expect(seasonSelection(episodes,7)).toEqual([]);
  const next=nextSelection(episodes,3,4);
  expect(next).toEqual([3,2,5,6]);
  expect(planDownloads(episodes,next,new Set(['2'])).map(r=>r.reason)).toEqual(['','已有文件或任务','未发布','缺少片源']);
});

it('never widens a shortcut across cuts, ambiguous duplicates, unresolved or detached rows', () => {
  const episodes = [8,9,9,10,11].map((episode,i) => ({title:String(episode),url:String(i),
    binding:{work:'show',season:1,cut:i===2?'director':'original',episode}}));
  expect(seasonSelection(episodes,0)).toEqual([0,1,3,4]);
  expect(nextSelection(episodes,0,3)).toEqual([0,1,3]);
  expect(nextSelection(episodes,2,3)).toEqual([2]);
  const duplicate=[...episodes,{...episodes[1],url:'5'}];
  expect(seasonSelection(duplicate,0)).toEqual([0,3,4]);
  expect(nextSelection(duplicate,0,3)).toEqual([0]);
  expect(nextSelection(duplicate,1,3)).toEqual([]);
  const sameUrl=episodes.map((ep,i)=>i===3?{...ep,url:'1'}:ep);
  expect(nextSelection(sameUrl,0,3)).toEqual([0]);
  expect(seasonSelection(episodes.map((ep,i)=>i===0?{...ep,binding:null}:ep),0)).toEqual([]);
  expect(seasonSelection(episodes.map((ep,i)=>i===1?{...ep,binding:undefined}:ep),0)).toEqual([0,3,4]);
});

it('keeps the active replay in a fixed range after resume, despite an earlier completion or later trial', () => {
  const base = {sourceKey:'a',vodId:'s',timeline:'cut',origin:'eight',eligible:true,main:false};
  const rows = [
    {...base,round:'new',intent:'trial',watched:true,eligible:false,playbackPosition:1500},
    {...base,round:'new',intent:'resume',watched:false,main:true,playbackPosition:1390},
    {...base,round:'new',intent:'rewatch',watched:false,playbackPosition:120},
    {...base,round:'old',intent:'resume',watched:true,playbackPosition:2700},
  ] as Viewing[];
  const source = {title:'Series',added:1,episodeMarks:{eight:true}};
  const progress = downloadProgress(rows,{entries:{},lists:[]});
  const episodes = Array.from({length:11},(_,i)=>({title:String(11-i),episodeLabel:'S01E'+(11-i),url:String(11-i),
    ...(i===3?progress('cut','eight',source):{})}));
  expect(episodes[3]).toMatchObject({watched:false,inProgress:true});
  const plan=planDownloads(episodes,nextSelection(episodes,3,3),new Set(['9']));
  expect(plan.map(r=>r.episode.title)).toEqual(['8','9','10']);
  expect(plan.filter(r=>!r.reason).map(r=>r.episode.title)).toEqual(['8','10']);
  expect(progress('cut','aligned')).toEqual({watched:false,inProgress:true});
  expect(progress('other','aligned')).toEqual({watched:false,inProgress:false});
  expect(progress('other','eight',source)).toEqual({watched:true,inProgress:false});
});

it('deduplicates by verified edition and timeline, never by a recycled address', () => {
  const origin = {sourceKey:'site',vodId:'title',title:'Series',episodeLabel:'S01E09',episodeIndex:1,totalEpisodes:3,
    proof:{title:'Series',year:'2020',director:'甲'},expectedOrigin:'nine',expectedTimeline:'nine'};
  const candidate = {url:'same',origin};
  expect(sameDownload(candidate,candidate)).toBe(true);
  expect(sameDownload({url:'same'},candidate)).toBe(false);
  for(const change of [{episodeLabel:'S01E07'},{episodeLabel:'S02E09'},{episodeLabel:'SP9'},
    {expectedTimeline:'cut-two'},{expectedOrigin:'seven'},{sourceKey:'another'},{vodId:'different'},
    {proof:{director:'乙'}},{proof:{title:'Other'}},{proof:{year:'2021'}},{proof:{cut:'导演剪辑版'}},
    {binding:null},{independent:true}]) {
    const old = {...candidate,origin:{...origin,...change}};
    expect(sameDownload(old,candidate)).toBe(false);
  }
  const legacy = {...origin,expectedOrigin:undefined,expectedTimeline:undefined};
  expect(sameDownload({...candidate,origin:legacy},candidate)).toBe(true);
  expect(sameDownload({...candidate,origin:{...legacy,episodeLabel:'S01E07'}},candidate)).toBe(false);
  expect(sameDownload({...candidate,origin:{...origin,episodeIndex:2}},candidate)).toBe(true);
  expect(planDownloads([{...candidate,title:'9'}],[0],new Set(['same','seven']))[0].reason).toBe('');
  expect(planDownloads([{...candidate,title:'9'}],[0],new Set(['nine']))[0].reason).toBe('已有文件或任务');
});

it('respects a confirmed repair within its original cut and no other season', () => {
  const origin = {sourceKey:'site',vodId:'title',title:'Series',episodeLabel:'S01E07',episodeIndex:1,totalEpisodes:3,
    binding:{work:'show',season:1,episode:9,cut:'A'},expectedOrigin:'seven',expectedTimeline:'cut-A'};
  const previous = {url:'same',origin};
  const fixed = {...previous,origin:{...origin,episodeLabel:'S01E09'}};
  expect(sameDownload(previous,fixed)).toBe(true);
  expect(sameDownload(previous,{...fixed,origin:{...fixed.origin,episodeLabel:'S02E09'}})).toBe(false);
  expect(sameDownload(previous,{...fixed,origin:{...fixed.origin,expectedTimeline:'cut-B'}})).toBe(false);
});

it('only accepts the selected file event on its current, non-detached timeline',async()=>{
  const binding={work:'剧集',season:1,episode:8,cut:'导演版'};
  const origin={sourceKey:'s',vodId:'v',title:'剧集',episodeIndex:7,totalEpisodes:8,episodeLabel:'S01E08',
    expectedOrigin:'file-B',expectedTimeline:'file-B'};
  const task={id:'download',url:'https://example.invalid/b.mp4',origin};
  const key=ledger.timeline('file-B',binding);
  const selected={...origin,origin:'file-B',timeline:key,localTaskId:'download',binding} as unknown as Viewing;
  vi.spyOn(ledger,'resolveMediaOrigin').mockResolvedValue('file-B');
  const lookup=vi.spyOn(ledger.viewingDb.rules,'get').mockResolvedValue({
    origin:'file-B',revisions:[{id:'correction',target:binding,single:true}],
  });
  try{
    expect(await verifiedDownloadInput(task)).toBeUndefined();
    expect(await verifiedDownloadInput(task,selected)).toMatchObject({expectedOrigin:'file-B',expectedTimeline:key});
    expect(await verifiedDownloadInput(task,{...selected,localTaskId:'other'})).toBeUndefined();
    expect(await verifiedDownloadInput(task,{...selected,timeline:'file-B'})).toBeUndefined();
    lookup.mockResolvedValue({origin:'file-B',revisions:[{id:'detach',target:null,single:true}]});
    expect(await verifiedDownloadInput(task,selected)).toBeUndefined();
  }finally{vi.restoreAllMocks();}
});
