import { expect, it } from 'vitest';
import { homeUpdate, updateTarget, arrangeCards, libraryCards, pendingUpdates, listCards, matchCard, moveCards, type Card } from './library-wall-model';
import type { Viewing } from '@/lib/viewing';

const cards: Card[] = ['a', 'b', 'c'].map((id, i) => ({
  id, title: id, added: i, playing: false, completed: false, watchedCount: 0,
  want: true, score: [8.2, 8.9, undefined][i], platform: '豆瓣', removed: i === 1,
}));
it('updates smart rules independently from converted membership and excludes hidden and unknown ratings', () => {
  const smart = { title: '高分', id: '1', members: [], rule: JSON.stringify({ tab: '想看', score: 8 }) };
  const members = listCards(cards, smart).map(card => card.id);
  expect(members).toEqual(['a']);
  const changed = cards.map(card => ({ ...card, want: false }));
  expect(listCards(changed, smart)).toEqual([]);
  expect(listCards(changed, { ...smart, rule: undefined, members }).map(card => card.id)).toEqual(['a']);
  expect(matchCard(cards[1], { tab: '想看' })).toBe(true);
});
it('retains manual order after sorting and preserves relative order of moves', () => {
  const order = ['b', 'c', 'a'];
  expect(arrangeCards(cards, order, '评分/desc').map(card => card.id)).toEqual(['b', 'a', 'c']);
  expect(arrangeCards(cards, order, '自定义').map(card => card.id)).toEqual(order);
  expect(moveCards(order, ['a', 'c'], 'b')).toEqual(['c', 'a', 'b']);
  expect(moveCards(order, ['b'], 'a', true)).toEqual(['c', 'a', 'b']);
  expect(moveCards(order, ['a', 'b'], 'c', true)).toEqual(['c', 'b', 'a']);
  expect(moveCards(order, ['b'], 'b', true)).toBe(order);
  expect(order).toEqual(['b', 'c', 'a']);
});
it('keeps trial history off the wall and deduplicates multiple main episodes', () => {
  const row = { main: true, sourceKey: 'x', vodId: '1', title: '剧', timestamp: 10 } as Viewing;
  const data = { entries: {}, lists: [] };
  expect(libraryCards([row], data)).toEqual([]);
  expect(libraryCards([{ ...row, sustained: true }, { ...row, sustained: true, episodeIndex: 2 }], data)).toHaveLength(1);
});

it('counts one watched timeline once even with marks and multiple sources', () => {
  const a = { origin:'a', timeline:'same', watched:true, sourceKey:'x', vodId:'1', main:true,
    sustained:true, sharedWork:'show', episodeLabel:'第8集', playbackPosition:1390 } as Viewing;
  const other = { ...a, main:false, sourceKey:'y', origin:'b' };
  const [card] = libraryCards([a,other], {entries:{show:{title:'剧',added:1,episodeMarks:{a:true,b:true}}},lists:[]});
  expect(card.watchedCount).toBe(1);
});

it('preserves new episode counts on open, decreases only on completion, keeps following', () => {
  const show = {title:'剧',added:1,follow:true,latest:10,updateOrigins:['nine','ten']};
  const nine = {main:true,origin:'nine',timeline:'nine',sharedWork:'show',watched:false,totalEpisodes:10} as Viewing;
  const ten = {...nine,origin:'ten',timeline:'ten'};
  const read = (rows:Viewing[]) => libraryCards(rows,{entries:{show},lists:[]})[0];
  const done = {...nine,watched:true};
  expect(pendingUpdates(read([]))).toBe(2);
  expect(pendingUpdates(read([nine]))).toBe(2);
  expect(pendingUpdates(read([ten,done]))).toBe(1);
  const caughtUp = read([{...ten,watched:true},done]);
  expect(pendingUpdates(caughtUp)).toBe(0);
  expect(caughtUp.follow).toBe(true);
  expect(pendingUpdates({...read([nine]),ignored:10})).toBe(0);
});

it('opens the notified season without borrowing a resume, even across reload, ignore and detachment',async()=>{
  const {associate,sourceId,emptyLibrary,consolidate,editSeries,isLibrary,detachSource}=await import('@/lib/library');
  const {observeRelease,releaseSnapshot}=await import('@/lib/follow');
  const refs=[1,2,3].map(n=>({sourceKey:'sample',vodId:String(n),name:'晴空 第'+n+'季'}));
  const [A,B,C]=refs.map(sourceId),[a,b,c]=refs.map(r=>'豆瓣/'+r.vodId);
  const initial=refs.reduce((data,r)=>associate(data,{key:'豆瓣/'+r.vodId,title:r.name,isTv:true},r,true),emptyLibrary);
  initial.entries[a].follow=true;
  const route={[a]:{fromSource:A,toSource:B,next:b},[b]:{fromSource:B,toSource:C,next:c}};
  let lib=consolidate({...initial,seasons:route});
  const row=(i:number):Viewing=>({...refs[i],title:refs[i].name,main:true,sustained:true,timeline:String(i),
    id:'id'+i,sequence:i,eligible:true,round:'r'+i,intervals:[],intent:'resume',watched:false,
    episodeIndex:1,totalEpisodes:2,duration:2700,timestamp:42,
    origin:String(i).repeat(64),episodeLabel:'S0'+(i+1)+'E02',playbackPosition:1390});
  const first=row(0),third=row(2);
  const hashes=['a','b','c','d'].map(id=>id.repeat(64));
  lib.entries[c]=observeRelease(lib.entries[c],hashes.slice(0,2),2);
  for(const count of [3,4]){
    const origins=hashes.slice(0,count);
    lib.entries[c]=releaseSnapshot(observeRelease(lib.entries[c],origins,count),origins,false);
    lib=JSON.parse(JSON.stringify(lib));
    expect(isLibrary(lib)).toBe(true);
    const [card]=libraryCards([first],lib);
    expect(card.row).toBe(first);
    expect(pendingUpdates(card)).toBe(1);
    const target=updateTarget(card,lib);
    expect(target).toMatchObject({ref:C,key:c,entry:{title:refs[2].name,latest:count,updateOrigins:[hashes[count-1]]}});
    expect(target?.row).toBeUndefined();
    expect(target?.previous).toBe(first);
    const updates=new Map([[card.id,card]]);
    expect(homeUpdate([first],lib,updates,first)).toBeUndefined();
    const finished={...first,watched:true};
    const [released]=libraryCards([finished],lib);
    const home=homeUpdate([finished],lib,new Map([[released.id,released]]),finished);
    expect(home).toMatchObject({batchKey:c,pendingEpisode:count});
    expect(updateTarget(home!,lib)).toMatchObject({ref:C,previous:finished});
    const existing=updateTarget(libraryCards([first,third],lib)[0],lib);
    expect(existing?.row).toBe(third);
    expect(existing?.previous).toBe(first);
    const split=consolidate({...lib,seasons:{...route,[b]:null}});
    expect(updateTarget(card,split)).toBeUndefined();
    const separate=libraryCards([first],split).find(item=>item.id===c)!;
    expect(updateTarget(separate,split)?.previous).toBeUndefined();
    expect(updateTarget(separate,detachSource(split,C))?.ref).toBeUndefined();
    expect(updateTarget(card,editSeries(lib,b,{follow:false}))).toBeUndefined();
    lib.entries[c].ignored=count;
    expect(updateTarget(card,lib)).toBeUndefined();
    expect(homeUpdate([finished],lib,updates,finished)).toBeUndefined();
    expect(pendingUpdates(libraryCards([first],lib)[0])).toBe(0);
    expect(lib.entries[c].episodeMarks).toBeUndefined();
    expect(first.playbackPosition).toBe(1390);
  }
});

it('sorts by the chosen rating platform only, retaining a remembered custom order separately',()=>{
  const scored=[{...cards[0],platform:'IMDb',score:9.8,scores:{豆瓣:6}},cards[1],{...cards[2],platform:'IMDb',score:10}];
  expect(arrangeCards(scored,[],'豆瓣评分/desc').map(x=>x.id)).toEqual(['b','a','c']);
  expect(arrangeCards(scored,[],'豆瓣评分/asc').map(x=>x.id)).toEqual(['a','b','c']);
});

it.each([false,true])('home advances over confirmed manual marks, never ignored or missing episodes, reversed=%s',async reversed=>{
  const {homeSuccessor}=await import('./library-wall-model');
  const {sourceId,rowEntry,emptyLibrary}=await import('@/lib/library');
  const {releasedSeason,markReleased}=await import('@/lib/released');
  const episodes=Array.from({length:11},(_,i)=>'S03E'+String(i+1).padStart(2,'0'));
  episodes.push('SP1');
  if(reversed)episodes.reverse();
  const title='晴空 第3季';
  const detail={episodes,episodeInfo:episodes.map(label=>({label})),videoInfo:{sourceKey:'a',sourceName:'样例',title}};
  const ref={sourceKey:'a',vodId:'3'};
  const id=sourceId(ref);
  const batch=await releasedSeason(emptyLibrary,id,detail,async()=>[],undefined,[]);
  const {origins}=batch;
  const row={...ref,title,main:true,watched:true,episodeLabel:'S03E08',episodeIndex:episodes.indexOf('S03E08'),
    origin:origins[7],playbackPosition:2699} as Viewing;
  const data={...emptyLibrary,entries:{[id]:{title,added:1,follow:true,latest:11,releasedOrigins:origins,
    updateOrigins:origins.slice(8)}}};
  const marks=(count:number)=>rowEntry(markReleased(data,[{...batch,origins:origins.slice(0,count)}],true),row)!;
  const done=marks(10);
  expect(homeSuccessor(row,done,false)).toEqual({number:11,skip:origins.slice(8,10)});
  expect(homeSuccessor(row,done,true)).toEqual({number:9,skip:[]});
  expect(homeSuccessor(row,marks(8),false)).toEqual({number:9,skip:[]});
  expect(homeSuccessor(row,{...marks(8),ignored:10},false)).toEqual({number:9,skip:[]});
  expect(homeSuccessor(row,{...done,episodeMarks:{...done.episodeMarks,[origins[8]]:false}},false).number).toBe(9);
  expect(homeSuccessor(row,{...done,episodeMarks:{...done.episodeMarks,[origins[9]]:false}},false).number).toBe(10);
  expect(homeSuccessor({...row,origin:'different'},done,false).number).toBe(9);
  expect(row.playbackPosition).toBe(2699);
});
