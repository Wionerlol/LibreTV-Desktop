import {expect,it} from 'vitest';
import {linkedSources,markReleased,releasedSeason,projectMarks,watchedThrough} from './released';
import {associate,consolidate,emptyLibrary,sourceId} from './library';

const refs=[1,2].map(n=>({sourceKey:'a',vodId:String(n),name:'星球 第'+n+'季'}));
const [a,b]=refs.map(sourceId);
const linked=consolidate({...refs.reduce((data,ref)=>associate(data,
  {key:'豆瓣/'+ref.vodId,title:ref.name,isTv:true},ref,true),emptyLibrary),
  seasons:{'豆瓣/1':{fromSource:a,toSource:b,next:'豆瓣/2'}}});
const detail=(n:number,count:number)=>{
  const labels=['SP1',...Array.from({length:count},(_,i)=>'S0'+n+'E'+(count-i))];
  return {videoInfo:{sourceKey:'a',sourceName:'站',title:refs[n-1].name},
    episodes:labels.map(label=>'https://example.invalid/'+label),episodeInfo:labels.map(label=>({label}))};
};
const auto=async()=>[];

it('snapshots released numbered episodes, including previous seasons and excluding future releases',async()=>{
  expect([...linkedSources(linked,a,true).values()]).toEqual([a]);
  expect([...linkedSources(linked,b,true).values()]).toEqual([a,b]);
  const one=await releasedSeason(linked,a,detail(1,2),auto,undefined,[]);
  const two=await releasedSeason(linked,b,detail(2,10),auto,undefined,[]);
  const next=await releasedSeason(linked,b,detail(2,11),auto,undefined,[]);
  const data=markReleased(linked,[one,two],true);
  expect(Object.keys(data.entries['豆瓣/1'].episodeMarks!)).toHaveLength(2);
  expect(Object.keys(data.entries['豆瓣/2'].episodeMarks!)).toEqual(next.origins.slice(0,10));
  expect(data.entries['豆瓣/2'].episodeMarks![next.origins[10]]).toBeUndefined();
  expect(data.entries['豆瓣/2'].watched).toBeUndefined();
  const partial=await releasedSeason(linked,b,detail(2,11),auto,two.origins[3],[]);
  expect(partial.origins).toEqual(two.origins.slice(0,4));
  const undo=markReleased(data,[partial],false);
  expect(undo.entries['豆瓣/2'].episodeMarks![two.origins[3]]).toBe(false);
  expect(undo.entries['豆瓣/2'].episodeMarks![two.origins[4]]).toBe(true);
});

it('rejects changed identity, ambiguous order and detached media without changing the library',async()=>{
  const wrong=detail(1,2);
  wrong.videoInfo.title=refs[1].name;
  const gap=detail(2,3);
  gap.episodeInfo[2].label='SP2';
  for(const input of [wrong,gap])await expect(releasedSeason(linked,b,input,auto,undefined,[])).rejects.toThrow();
  await expect(releasedSeason(linked,b,detail(2,2),async()=>[undefined,null],undefined,[])).rejects.toThrow();
  expect(linked.entries['豆瓣/2'].episodeMarks).toBeUndefined();
});

it('does not include an unconfirmed reused slot in series-wide marks or reminders',async()=>{
  const input=detail(2,3);
  const season=await releasedSeason(linked,b,input,auto,undefined,[]);
  const prior={origin:season.origins[2],eligible:true,title:refs[1].name,episodeLabel:'S02E07'} as import('./viewing').Viewing;
  await expect(releasedSeason(linked,b,input,auto,undefined,[prior])).rejects.toThrow('季集或剪辑待核对');
});

it('keeps manual marks with unplayed numbers on address reuse, including a provider rollback',async()=>{
  const markedSeason=await releasedSeason(linked,b,detail(2,2),auto,undefined,[]);
  const saved=JSON.parse(JSON.stringify(markReleased(linked,[markedSeason],true)));
  const changed=detail(2,3);
  changed.episodes[1]=changed.episodes[3];
  changed.episodes[3]='https://example.invalid/new';
  const release=await releasedSeason(linked,b,changed,auto,undefined,[]);
  const entry=projectMarks(saved.entries[release.key],release.origins,release.identities);
  expect(release.origins.map(o=>entry.episodeMarks?.[o])).toEqual([true,true,undefined]);
  const restored=projectMarks(entry,markedSeason.origins,markedSeason.identities);
  expect(markedSeason.origins.map(o=>restored.episodeMarks?.[o])).toEqual([true,true]);
  expect(entry.episodeMarks?.[release.origins[2]]).toBeUndefined();
});

it('limits watch-page marks to verified earlier episodes in this season and cut',()=>{
  const show=detail(2,4);
  show.episodeInfo.push({label:'S01E01'});
  show.episodes.push('https://example.invalid/S01E01');
  expect(watchedThrough(show,2,[])).toEqual([4,3,2]);
  expect(watchedThrough(show,0,[])).toEqual([]);
  expect(watchedThrough(show,2,[undefined,undefined,undefined,null])).toEqual([]);
  show.episodeInfo[3].label='S02E01';
  expect(watchedThrough(show,2,[])).toEqual([]);
  show.episodeInfo[3].label='S01E02';
  expect(watchedThrough(show,2,[])).toEqual([]);
});
