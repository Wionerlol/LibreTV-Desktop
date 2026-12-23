import { expect, it } from 'vitest';
import { libraryCards } from '@/components/library-wall-model';
import { emptyLibrary, pinCaughtUp, pinComplete, reconcileViewingLibrary, recoverSeasonMarks, resumeRows, workKey, type Entry } from './library';
import type { Viewing } from './viewing';

const first = { sourceKey:'a',vodId:'1',title:'电影',timeline:'t',origin:'o',
  round:'new',intent:'rewatch',main:true,eligible:true,watched:false,
  playbackPosition:120,duration:4800,totalEpisodes:1,episodeIndex:0 } as Viewing;
const resumed = { ...first, intent:'resume' as const, playbackPosition:180 };
const prior = { ...first, main:false, round:'old', playbackPosition:2300 };
const start = { ...first, main:false };
function check(rows:Viewing[], extra:Partial<Entry>={}) {
  const entry = {title:'电影',added:1,watched:true,follow:false,...extra};
  const data = { entries:{[workKey(first)]:entry}, lists:[] };
  const result = resumeRows(rows,data);
  const card = libraryCards(rows,data)[0];
  return { result,card,entry };
}

it('keeps the new round on home and in progress after resuming an already watched movie',()=>{
  for(const rows of [[first,prior],[resumed,start,prior]]) {
    const { result,card,entry } = check(rows);
    expect(result.current).toEqual([rows[0]]);
    expect(result.hero).toBe(rows[0]);
    expect(card).toMatchObject({playing:true,completed:true,row:rows[0]});
    expect(entry).toMatchObject({watched:true,follow:false});
    expect(check(rows,{watched:false}).result.current).toHaveLength(1);
  }
});

it('does not revive a different round, a different cut, an explicitly hidden row or a finished replay',()=>{
  for(const rows of [[resumed,prior],[resumed,{...start,timeline:'other'}],
    [{...resumed,watched:true},start],[resumed,{...start,eligible:false}]]){
    expect(check(rows).result.hero).toBeUndefined();
    expect(check(rows).card.playing).toBe(false);
  }
  expect(check([resumed,start],{hidden:true}).result.current).toHaveLength(0);
});

it('reselects the latest unfinished title after changing the hero and orders the rest by release activity',()=>{
  const rows=['A','B','C','D'].map((vodId,i)=>({...first,vodId,title:vodId,timestamp:[4,2,1,3][i],
    intent:'resume' as const,watched:i===1||i===2,totalEpisodes:8,round:vodId}));
  const entries=Object.fromEntries(rows.map((row,i)=>[workKey(row),{title:row.title,added:1,
    follow:row.watched,latest:row.watched?10:undefined,updated:[0,6,5,0][i]}]));
  const result=resumeRows(rows,{entries,lists:[]});
  expect(result.ordered().map(x=>x.title)).toEqual(['A','B','C','D']);
  expect(result.ordered(rows[0]).map(x=>x.title)).toEqual(['D','B','C']);
  expect(result.ordered(rows[1]).map(x=>x.title)).toEqual(['A','C','D']);
});

it('retains the end-of-episode handoff until the real next episode is finished or marked',()=>{
  const episode={...first,watched:true,totalEpisodes:4,nextOrigin:'next',episodeLabel:'第8集'};
  const data={entries:{},lists:[]};
  expect(resumeRows([episode],data).hero).toBe(episode);
  expect(resumeRows([{...episode,binding:null}],data).hero).toBeUndefined();
  expect(resumeRows([{...episode,nextOrigin:undefined}],data).hero).toBeUndefined();
  expect(check([episode],{watched:false,episodeMarks:{next:true}}).result.hero).toBeUndefined();
});

it('keeps the pinned ongoing first episode, promotes a confirmed regular release despite SP, and requires all episodes to unpin',()=>{
  const row={...resumed,watched:true,regularCount:1};
  const key=workKey(row), pin='豆瓣/1';
  const entry={title:'剧',added:1,follow:true};
  const data={pin,sources:{[key]:{subject:pin,title:'剧',manual:true,proof:{title:'剧',isTv:true}}},lists:[],entries:{[pin]:entry}};
  expect(pinComplete([row],data)).toBe(false);
  expect(resumeRows([row],data).hero).toBeUndefined();
  const newer={...row,totalEpisodes:2};
  const update={...entry,latest:2,updateOrigins:['two'],endedOrigins:[row.origin,'two']};
  const after={...data,entries:{[pin]:update}};
  expect(resumeRows([newer],after).hero).toBe(newer);
  expect(pinComplete([newer],after)).toBe(false);
  expect(pinComplete([newer],{...after,entries:{[pin]:{...update,episodeMarks:{two:true}}}})).toBe(true);
  expect(pinComplete([{...row,regularCount:undefined}],{pin:key,entries:{[key]:{title:'电影',added:1}},lists:[]})).toBe(true);
});

it('recovers legacy per-origin marks without copying ambiguous totals across seasons',()=>{
  const row={...resumed,origin:'a'.repeat(64)};
  const ref=workKey(row), a='豆瓣/1',b='豆瓣/2';
  const data={sources:{[ref]:{subject:b,title:'剧',manual:true}},seasons:{[a]:{fromSource:'other',toSource:ref,next:b}},
    lists:[],entries:{[a]:{title:'剧',added:1,observed:8,episodeMarks:{[row.origin]:true}},[b]:{title:'剧2',added:2}}};
  expect(resumeRows([row],data).current).toEqual([]);
  const upgraded=recoverSeasonMarks(data,[row]);
  expect(upgraded.entries[b].episodeMarks?.[row.origin]).toBe(true);
  expect(upgraded.entries[b].observed).toBeUndefined();
  expect(upgraded.entries[a].observed).toBe(8);
  expect(data.entries[a].episodeMarks[row.origin]).toBe(true);
  expect(resumeRows([row],{...upgraded,seasons:{}}).current).toEqual([]);
});

it('releases a manually completed pinned series only after terminal evidence, even without history',()=>{
  const entry={title:'剧',added:1,follow:true,episodeMarks:{one:true,two:true},releasedOrigins:['one','two']};
  const data={entries:{series:entry},pin:'series',lists:[]};
  expect(pinComplete([],data)).toBe(false);
  expect(pinCaughtUp([],data)).toBe(true);
  expect(pinCaughtUp([],{...data,entries:{series:{...entry,releasedOrigins:['one','two','three']}}})).toBe(false);
  expect(pinComplete([],{...data,entries:{series:{...entry,endedOrigins:['one','two']}}})).toBe(true);
});

it('lets a fully watched linked series yield the hero even when the last play was in an earlier season',()=>{
  const a='豆瓣/1',b='豆瓣/2',c='豆瓣/3';
  const rows=[{...resumed,title:'剧 第1季',watched:true,totalEpisodes:2,episodeLabel:'S01E02'}];
  const [first,next,last]=[workKey(rows[0]),JSON.stringify(['a','2']),JSON.stringify(['a','3'])];
  const entry=(season:number,origins:string[])=>({
    title:'剧 第'+season+'季',added:1,follow:true,observed:2,releasedOrigins:origins,
    episodeMarks:Object.fromEntries(origins.map(origin=>[origin,true])),
  });
  const data={pin:a,lists:[],entries:{[a]:entry(1,['one',rows[0].origin]),[b]:entry(2,['s2e1','s2e2']),
    [c]:entry(3,['s3e1','s3e2'])},
  sources:{[first]:{subject:a,title:'剧 第1季',manual:true},[next]:{subject:b,title:'剧 第2季',manual:true},
    [last]:{subject:c,title:'剧 第3季',manual:true}},
  seasons:{[a]:{fromSource:first,toSource:next,next:b},[b]:{fromSource:next,toSource:last,next:c}}};
  expect(pinCaughtUp(rows,data)).toBe(true);
  expect(resumeRows(rows,data).hero).toBeUndefined();
  expect(resumeRows(rows,{...data,pin:undefined}).hero).toBeUndefined();
  const terminal={...data,entries:Object.fromEntries(Object.entries(data.entries).map(([key,entry])=>
    [key,{...entry,endedOrigins:entry.releasedOrigins}]))};
  const completed=reconcileViewingLibrary(rows,terminal);
  expect(completed.pin).toBeUndefined();
  expect(resumeRows(rows,completed).hero).toBeUndefined();
  const third={...data.entries[c],releasedOrigins:['s3e1','s3e2','new'],updateOrigins:['new'],latest:3};
  const fresh={...data,entries:{...data.entries,[c]:third}};
  expect(pinCaughtUp(rows,fresh)).toBe(false);
  expect(libraryCards(rows,fresh)[0]).toMatchObject({batchKey:c,remaining:1});
  const ignored={...fresh,entries:{...fresh.entries,[c]:{...third,ignored:3,endedOrigins:third.releasedOrigins}}};
  expect(pinCaughtUp(rows,ignored)).toBe(true);
  expect(resumeRows(rows,ignored).hero).toBeUndefined();
  expect(pinComplete(rows,ignored)).toBe(false);
  expect(ignored.entries[c].episodeMarks.new).toBeUndefined();
});

it('ignores only the released batch when a manually watched series has no playback yet',()=>{
  const season={title:'剧',added:1,follow:true,observed:2,ignored:4,latest:4,
    releasedOrigins:['one','two','three','four'],episodeMarks:{one:true,two:true}};
  const data={entries:{series:season},pin:'series',lists:[]};
  expect(pinCaughtUp([],data)).toBe(true);
  expect(pinComplete([],data)).toBe(false);
  expect(pinCaughtUp([],{...data,entries:{series:{...season,episodeMarks:{one:true,two:false}}}})).toBe(false);
  expect(pinCaughtUp([],{...data,entries:{series:{...season,releasedOrigins:[...season.releasedOrigins,'five']}}})).toBe(false);
});

it('counts a verified previous address only in release status, while its watched fact still exists',()=>{
  const row={...resumed,origin:'old',timeline:'old',watched:true,totalEpisodes:3,regularCount:3};
  const key=workKey(row);
  const entry={title:row.title,added:1,follow:true,observed:2,latest:4,episodeMarks:{one:true,two:true},
    releasedOrigins:['one','two','rotated','four'],updateOrigins:['rotated','four'],releaseAliases:{rotated:row.origin}};
  const data={entries:{[key]:entry},pin:key,lists:[]};
  expect(libraryCards([row],data)[0]).toMatchObject({remaining:1,watchedCount:3});
  expect(libraryCards([],data)[0]).toMatchObject({remaining:2,watchedCount:2});
  const caught={...data,entries:{[key]:{...entry,episodeMarks:{...entry.episodeMarks,four:true}}}};
  expect(pinCaughtUp([row],caught)).toBe(true);
  expect(pinCaughtUp([],caught)).toBe(false);
  const reset={...data,entries:{[key]:{...entry,episodeMarks:{...entry.episodeMarks,rotated:false,four:true}}}};
  expect(pinCaughtUp([row],reset)).toBe(false);
  expect(libraryCards([row],reset)[0]).toMatchObject({remaining:1});
});

it('preserves stored follow activity when playback loads before the library on a cold start',()=>{
  const row={...resumed,watched:true,sustained:true,timestamp:100,totalEpisodes:8,
    duration:2700,playbackPosition:2700,intervals:[[0,2700]] as Viewing['intervals']};
  const key=workKey(row);
  const entry={title:row.title,added:1,follow:true,star:true,latest:10,updateOrigins:['nine','ten']};
  const persisted={entries:{[key]:entry},lists:[]};
  const reconcile=(data:typeof emptyLibrary)=>reconcileViewingLibrary([row],data);
  expect(reconcile(emptyLibrary).entries[key]).toMatchObject({added:100});
  expect(reconcile(persisted)).toBe(persisted);
  expect(resumeRows([row],reconcile(persisted)).current).toEqual([row]);
  const hidden={...persisted,entries:{[key]:{...entry,hidden:true,hiddenAt:80}}};
  expect(reconcile(hidden).entries[key]).toEqual({...hidden.entries[key],hidden:false});
});
