import { expect, it } from 'vitest';
import { observeRelease, followChange, hasUpdate, numberedSeries, updateOrigins } from './follow';
import { viewingOrigin, type Viewing } from './viewing';

const row = { title:'剧集', sourceKey:'a', vodId:'123', episodeIndex:1,
  totalEpisodes:2, sustained:true } as Viewing;
const entry = { title:row.title, added:1 };
const series = { count:3, ended:false };

it('keeps cancellation, trial viewing and finished seasons out of automatic following', () => {
  expect(followChange({...entry,follow:false},row,series,2).follow).toBe(false);
  expect(followChange(entry,{...row,sustained:false},series,2)).toBe(entry);
  expect(followChange(entry,row,{...series,ended:true},2)).toBe(entry);
});

it('only reports a later batch after dismissal and keeps the last confirmed count', () => {
  const updated = followChange(entry,row,series,2);
  expect(updated).toEqual({...entry,follow:true,updated:2,latest:3});
  const ignored = {...updated,ignored:3};
  expect(hasUpdate(ignored)).toBe(false);
  expect(followChange(ignored,row,series,4)).toBe(ignored);
  expect(hasUpdate(followChange(ignored,row,{...series,count:4},5))).toBe(true);
  expect(hasUpdate({...updated,follow:false})).toBe(false);
});

it('requires a continuous same-source sequence anchored by original media',async()=>{
  const episodes=['a','b','c'];
  const detail = { episodes, videoInfo:{sourceName:'A',sourceKey:'a',title:row.title},
    episodeInfo:[1,2,3].map(n=>({label:'第'+n+'集'})) };
  const original = {...row,origin:await viewingOrigin({...row,episodeUrls:episodes.slice(0,2),mediaUrl:'b'})};
  expect(await numberedSeries(original,detail)).toEqual(series);
  for(const invalid of [{episodes:['a','d','c']},{episodes:['a','b','b']},
    {episodeInfo:detail.episodeInfo.slice().reverse()},{episodeInfo:[{label:'预告'},...detail.episodeInfo.slice(1)]},
    {videoInfo:{...detail.videoInfo,sourceKey:'b'}}]){
    expect(await numberedSeries(original,{...detail,...invalid})).toBeUndefined();
  }
});

it('records only new media hashes and drops ignored batches from later notifications', async () => {
  const episodes = ['a','b','c','d'];
  const next = await updateOrigins(row, entry, episodes);
  expect(next).toHaveLength(2);
  expect(next?.every(id => /^[a-f0-9]{64}$/.test(id))).toBe(true);
  const current = {...entry,follow:true,latest:4,updateOrigins:next};
  const later = [...episodes,'e'];
  expect(await updateOrigins(row,current,later)).toHaveLength(3);
  expect(await updateOrigins(row,{...current,ignored:4},later)).toHaveLength(1);
});

it('relocates the original numbered media after a reverse insertion without counting the tail as new',async()=>{
  const episodes=['c','b','a'];
  const saved={...row,episodeLabel:'第2集',episodeIndex:0,origin:await viewingOrigin({...row,
    episodeIndex:0,episodeUrls:['b','a'],mediaUrl:'b'})};
  const result=await numberedSeries(saved,{episodes,episodeInfo:[3,2,1].map(n=>({label:'第'+n+'集'})),
    videoInfo:{sourceName:'A',sourceKey:'a',title:row.title}});
  expect(result?.reversed).toBe(true);
  expect(await updateOrigins(saved,entry,episodes,result?.reversed)).toEqual([
    await viewingOrigin({...saved,episodeUrls:episodes,mediaUrl:'c',totalEpisodes:3})]);
});

it('checks an unplayed confirmed season without fake history or repeating a dismissed release',()=>{
  const first=observeRelease({...entry,follow:true},['one','two'],10);
  expect(hasUpdate(first)).toBe(false);
  const next=observeRelease(first,['one','two','three'],20);
  expect(next).toMatchObject({latest:3,updateOrigins:['three'],updated:20});
  const ignored={...next,ignored:3};
  expect(observeRelease(ignored,['one','two','three'],30)).toBe(ignored);
  expect(observeRelease(ignored,['one','two','three','four'],40).updateOrigins).toEqual(['four']);
  expect(observeRelease({...ignored,follow:false},['one','two','three','four'],50).latest).toBe(3);
});
