import { expect, it } from 'vitest';
import { resumeRows, workKey, emptyLibrary, sourceId, type Entry } from './library';
import { releasedSeason } from './released';
import { releaseSnapshot, releasePlaybackAliases, observeRelease, followChange, hasUpdate, numberedSeries, updateOrigins } from './follow';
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
  expect(updated).toEqual({...entry,follow:true,observed:2,updated:2,latest:3});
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

it('uses only verified regular episode identities after reloading or dismissing a batch with SPs',async()=>{
  const title='晴空 第3季';
  const detail=(labels:string[])=>({
    episodes:labels.map(label=>'https://example.invalid/'+label+'.mp4'),
    episodeInfo:labels.map(label=>({label})),videoInfo:{sourceKey:'a',sourceName:'A',title},
  });
  const one='S03E01',two='S03E02',three='S03E03',four='S03E04';
  const initial=detail([one,two,'SP1']);
  const saved={...row,title,totalEpisodes:3,episodeLabel:two,
    origin:await viewingOrigin({...row,title,totalEpisodes:3,episodeUrls:initial.episodes,mediaUrl:initial.episodes[1]})};
  const hash=(label:string)=>viewingOrigin({...saved,episodeIndex:0,episodeUrls:detail([label]).episodes,
    mediaUrl:detail([label]).episodes[0],totalEpisodes:1});
  const check=async(current:Entry,labels:string[])=>{
    const latest=detail(labels);
    const {origins}=await releasedSeason(emptyLibrary,sourceId(saved),latest,async()=>[],undefined,[saved]);
    const result=await numberedSeries(saved,latest,origins);
    expect(result?.count).toBe(labels.filter(label=>/^S03E/.test(label)).length);
    const next=followChange(current,saved,result!,42);
    const ids=await updateOrigins(saved,current,latest.episodes,result?.reversed,origins);
    return JSON.parse(JSON.stringify(ids ? {...next,updateOrigins:ids} : next));
  };
  expect(await numberedSeries({...saved,totalEpisodes:8},initial)).toBeUndefined();
  expect(await numberedSeries({...saved,regularCount:3},initial)).toBeUndefined();
  expect((await numberedSeries({...saved,regularCount:2},detail([one,two])))?.count).toBe(2);
  const firstPoll={...entry,title,follow:true};
  const known={...saved,regularCount:2};
  const newDetail=detail([one,two,'SP1',three]);
  const newSeries=await numberedSeries(known,newDetail);
  const newRelease=await releasedSeason(emptyLibrary,sourceId(known),newDetail,async()=>[],undefined,[known]);
  expect(followChange(firstPoll,known,newSeries!,10).latest).toBe(3);
  expect(await updateOrigins(known,firstPoll,newDetail.episodes,false,newRelease.origins)).toEqual([await hash(three)]);
  const baseline=await check({...entry,title,follow:true},[one,two,'SP1']);
  expect(baseline.observed).toBe(2);
  expect(hasUpdate(baseline)).toBe(false);
  const next=await check(baseline,['SP1',one,two,three]);
  expect(next).toMatchObject({latest:3,updateOrigins:[await hash(three)]});
  const ignored={...next,ignored:3};
  expect(await check(ignored,[one,two,'SP1',three,'S00E01'])).toEqual(ignored);
  const fourth=await check(ignored,[four,three,'SP1',two,one]);
  expect(fourth).toMatchObject({latest:4,ignored:3,updateOrigins:[await hash(four)]});
  expect(fourth.episodeMarks).toBeUndefined();
  expect(saved.origin).toBe(await hash(two));
  expect(await check(next,[one,two,three,four])).toMatchObject({updateOrigins:[await hash(three),await hash(four)]});
  for(const labels of [[one,two,four,'SP1'],[one,two,three,'预告'],[one,two,two],[one,two,'S02E03']]){
    expect(await numberedSeries(saved,detail(labels))).toBeUndefined();
  }
  await expect(releasedSeason(emptyLibrary,sourceId(saved),detail([one,two,three]),
    async()=>[undefined,undefined,null],undefined,[saved])).rejects.toThrow();
  expect(await numberedSeries({...saved,proof:{director:'王甲'}},{
    ...initial,videoInfo:{...initial.videoInfo,director:'王乙'}})).toBeUndefined();
});

it('reprojects a pending batch after a URL rotation, without reissuing the notification',async()=>{
  const notified={...entry,follow:true,observed:2,latest:3,updated:15,updateOrigins:['old']};
  const regular=['one','two','replacement'];
  const rotated=observeRelease(notified,regular,20);
  expect(rotated).toMatchObject({updated:15,updateOrigins:['replacement']});
  expect(await updateOrigins(row,notified,regular,false,regular)).toEqual(['replacement']);
  expect(observeRelease(rotated,[...regular,'four'],30).updateOrigins).toEqual(['replacement','four']);
  expect(await updateOrigins(row,notified,[],false,[...regular,'four'])).toEqual(['replacement','four']);
});

it('updates an unfollowed pin only from confirmed normal detail evidence',()=>{
  const watched={...row,origin:'two',main:true,regularCount:2,watched:true};
  const key=workKey(watched);
  const data=(entry:Entry)=>({pin:key,entries:{[key]:entry},lists:[]});
  const seen=releaseSnapshot({...entry,follow:false},['one','two'],false);
  expect(resumeRows([watched],data(seen)).hero).toBeUndefined();
  const fresh=releaseSnapshot(seen,['one','two','three'],false);
  expect(fresh.follow).toBe(false);
  expect(resumeRows([watched],data(fresh)).hero).toBe(watched);
  expect(releaseSnapshot(fresh,['one','two'],true)).toBe(fresh);
  expect(resumeRows([watched],data({...fresh,ignored:3})).hero).toBeUndefined();
});

it('accepts a release URL rotation after a watched episode without transferring its viewing identity',async()=>{
  const detail=(episodes:string[],director='王甲')=>({episodes,episodeInfo:episodes.map((_,i)=>({label:'第'+(i+1)+'集'})),
    videoInfo:{sourceKey:'a',sourceName:'A',title:row.title,director,year:'2021'}});
  const make=(episodes:string[])=>releasedSeason(emptyLibrary,sourceId(row),detail(episodes),async()=>[],undefined,[]);
  const baseline=await make(['a','b','c']);
  const watched={...row,main:true,watched:true,episodeLabel:'第3集',episodeIndex:2,totalEpisodes:3,regularCount:3,
    proof:{director:'王甲',year:'2021'},origin:baseline.origins[2]};
  const current=releaseSnapshot({...entry,follow:true,observed:2,latest:3,updateOrigins:[watched.origin]},baseline.origins,false);
  const offered=detail(['a','b','new-c','d']);
  const {origins}=await make(offered.episodes);
  expect(await numberedSeries(watched,offered,origins)).toBeUndefined();
  expect(await numberedSeries(watched,offered,origins,current)).toMatchObject({count:4});
  const aliases=releasePlaybackAliases(current,origins,offered,[watched]);
  expect(aliases).toEqual({[origins[2]]:watched.origin});
  const snapshot=releaseSnapshot(current,origins,false,aliases);
  expect(await numberedSeries(watched,offered,origins,snapshot)).toMatchObject({count:4});
  expect(await numberedSeries(watched,detail(offered.episodes,'王乙'),origins,current)).toBeUndefined();
  expect(await numberedSeries({...watched,binding:null},offered,origins,current)).toBeUndefined();
  expect(await numberedSeries(watched,offered,[origins[1],origins[0],...origins.slice(2)],current)).toBeUndefined();
  expect(await numberedSeries(watched,offered,['x','y','z','d'],current)).toBeUndefined();
  expect(await numberedSeries(watched,offered,origins,{...current,follow:false})).toBeUndefined();
  expect(releasePlaybackAliases(current,origins,offered,[{...watched,binding:null}])).toEqual({});
  expect(snapshot.episodeMarks).toBeUndefined();
  expect(watched.origin).not.toBe(origins[2]);
});

it.each([false,true])('tracks releases after two changes of the last played address, reversed=%s', async reversed=>{
  const detail=(count:number,address:string)=>{
    const episodeInfo=Array.from({length:count},(_,i)=>({label:'S03E0'+(i+1)}));
    episodeInfo.push({label:'SP1'});
    const episodes=episodeInfo.map(({label})=>label==='S03E03' ? address : label);
    if(reversed){episodes.reverse();episodeInfo.reverse();}
    return {episodes,episodeInfo,videoInfo:{sourceKey:'a',sourceName:'A',title:row.title}};
  };
  const make=(d:ReturnType<typeof detail>)=>releasedSeason(emptyLibrary,sourceId(row),d,async()=>[],undefined,[]);
  const first=await make(detail(3,'first-address'));
  const second=await make(detail(3,'second-address'));
  const watched={...row,main:true,watched:true,episodeLabel:'S03E03',regularCount:3,origin:second.origins[2]};
  const older={...watched,origin:first.origins[2],watched:false};
  let saved={...entry,follow:true,observed:2,latest:3,updateOrigins:[second.origins[2]],
    releasedOrigins:second.origins,releaseAliases:{[second.origins[2]]:older.origin}};
  for(const count of [4,4,5]){
    const offered=detail(count,'third-address');
    const {origins}=await make(offered);
    const series=await numberedSeries(watched,offered,origins,saved);
    expect(series?.count).toBe(count);
    const aliases=releasePlaybackAliases(saved,origins,offered,[watched,older]);
    expect(aliases).toEqual({[origins[2]]:watched.origin});
    const updates=await updateOrigins(watched,saved,offered.episodes,reversed,origins);
    saved=JSON.parse(JSON.stringify(releaseSnapshot({...followChange(saved,watched,series!,count),
      updateOrigins:updates ?? saved.updateOrigins},origins,false,aliases)));
    expect(saved.updateOrigins.filter(id=>!saved.releaseAliases[id])).toEqual(origins.slice(3));
  }
  expect(watched).toMatchObject({origin:second.origins[2],watched:true});
  expect(older).toMatchObject({origin:first.origins[2],watched:false});
});

it.each([false,true])('keeps the latest played release across A → B → A, reversed=%s', async reversed=>{
  const detail=(count:number,address:string)=>{
    const episodeInfo=Array.from({length:count},(_,i)=>({label:'S03E0'+(i+1)}));
    episodeInfo.push({label:'SP1'});
    const episodes=episodeInfo.map(({label})=>label==='S03E03' ? address : label);
    if(reversed){episodes.reverse();episodeInfo.reverse();}
    return {episodes,episodeInfo,videoInfo:{sourceKey:'a',sourceName:'A',title:row.title}};
  };
  const make=(d:ReturnType<typeof detail>)=>releasedSeason(emptyLibrary,sourceId(row),d,async()=>[],undefined,[]);
  const a=(await make(detail(3,'a'))).origins;
  const b=(await make(detail(3,'b'))).origins;
  const latest={...row,main:true,sequence:2,watched:true,episodeLabel:'S03E03',regularCount:3,
    origin:b[2],playbackPosition:2699};
  for(const watched of [false,true]){
    const older={...latest,sequence:1,origin:a[2],watched,playbackPosition:watched?2699:1390};
    let saved:Entry={...entry,follow:true,observed:2,latest:3,updateOrigins:[b[2]],releasedOrigins:b};
    for(const count of [3,3,4,4]){
      const offered=detail(count,'a');
      const {origins}=await make(offered);
      const series=await numberedSeries(latest,offered,origins,saved);
      expect(series?.count).toBe(count);
      const aliases=releasePlaybackAliases(saved,origins,offered,[latest,older]);
      expect(aliases).toEqual({[a[2]]:b[2]});
      const updates=await updateOrigins(latest,saved,offered.episodes,reversed,origins);
      saved=JSON.parse(JSON.stringify(releaseSnapshot({...followChange(saved,latest,series!,count),
        updateOrigins:updates ?? saved.updateOrigins},origins,false,aliases)));
      expect(saved.updateOrigins?.filter(id=>!saved.releaseAliases?.[id])).toEqual(origins.slice(3));
    }
    const current=detail(4,'a');
    const origins=saved.releasedOrigins!;
    expect(releasePlaybackAliases(saved,origins,current,[older])).toEqual({});
    expect(releasePlaybackAliases(saved,origins,current,[{...older,sequence:3},latest])).toEqual({});
    expect(releasePlaybackAliases(saved,origins,current,[{...latest,binding:null},older])).toEqual({});
    expect(older.playbackPosition).toBe(watched?2699:1390);
    expect(latest.playbackPosition).toBe(2699);
  }
});
