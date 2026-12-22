import { expect, it } from 'vitest';
import { libraryCards } from '@/components/library-wall-model';
import { associate, catalogSource, consolidate, detachSource, emptyLibrary, isLibrary, resumeRows, sourceId, workKey } from './library';
import { followChange } from './follow';
import type { Viewing } from './viewing';

const first={key:'豆瓣/100',title:'剧集 第一季'};
const other={key:'豆瓣/200',title:'剧集 第二季'};
const a={sourceKey:'source',vodId:'a',name:first.title};
const b={sourceKey:'source',vodId:'b',name:other.title};
const row={...a,origin:'one',main:true,sustained:true,timestamp:10,totalEpisodes:8,
  title:first.title,playbackPosition:1390,timeline:'t1'} as unknown as Viewing;
const data={entries:{[sourceId(a)]:{title:'来源',follow:true,added:1},
  [first.key]:{title:first.title,star:true,added:2}},pin:sourceId(a),
  lists:[{id:'1',title:'追剧',members:[sourceId(a),first.key]}]};

it('combines an associated catalog card and source without reviving cancelled follows',()=>{
  expect(libraryCards([row],data)).toHaveLength(2);
  const linked=associate(data,first,a,false);
  expect(isLibrary(linked)).toBe(true);
  expect(linked.pin).toBe(first.key);
  expect(linked.lists[0].members).toEqual([first.key]);
  const cards=libraryCards([row],linked);
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({star:true,follow:true,row});
  const entry=linked.entries[first.key];
  entry.follow=false;
  expect(followChange(entry,row,{count:9,ended:false},42).follow).toBe(false);
  expect(resumeRows([row],linked).hero?.playbackPosition).toBe(1390);
  expect(associate(linked,other,a,false)).toBe(linked);
  expect(workKey({...row,vodId:'remake'},linked)).not.toBe(first.key);
  expect(workKey({...row,binding:null},linked)).not.toBe(first.key);
});

it('groups different season IDs only after confirmation and preserves both media timelines',()=>{
  const separate=associate(associate(emptyLibrary,first,a,true),other,b,true);
  const later={...row,...b,origin:'two',timeline:'t2',playbackPosition:17};
  expect(libraryCards([later,row],separate)).toHaveLength(2);
  const combined=consolidate({...separate,seasons:{[first.key]:{
    fromSource:sourceId(a),toSource:sourceId(b),next:other.key}}});
  expect(isLibrary(combined)).toBe(true);
  expect(catalogSource(combined,b)).toBe(other.key);
  expect(libraryCards([later,row],combined)).toHaveLength(1);
  expect(resumeRows([later,row],combined).current).toEqual([later]);
  expect(resumeRows([{...row,watched:true}],combined).hero?.origin).toBe('one');
  expect(isLibrary({...combined,seasons:{...combined.seasons,[other.key]:{
    fromSource:sourceId(b),toSource:sourceId(a),next:first.key}}})).toBe(false);
  const detached=detachSource(combined,sourceId(b));
  expect(isLibrary(detached)).toBe(true);
  expect(catalogSource(associate(detached,other,b,false),b)).toBeNull();
  expect(libraryCards([later,row],detached)).toHaveLength(2);
  expect(row.playbackPosition).toBe(1390);
});

it('keeps opt-out and marks with the second season across link, reload and unlink',()=>{
  const separate=associate(associate(emptyLibrary,first,a,true),other,b,true);
  const origin='e'.repeat(64);
  const later={...row,...b,origin,timeline:'second'};
  Object.assign(separate.entries[other.key],{follow:false,episodeMarks:{[origin]:true}});
  const linked=consolidate({...separate,seasons:{[first.key]:{
    fromSource:sourceId(a),toSource:sourceId(b),next:other.key}}});
  expect(linked.entries[first.key].episodeMarks).toBeUndefined();
  expect(linked.entries[first.key].follow).toBe(false);
  const reopened=consolidate(JSON.parse(JSON.stringify(linked)));
  const split={...reopened,seasons:{[first.key]:null}};
  expect(isLibrary(split)).toBe(true);
  expect(split.entries[other.key]).toMatchObject({follow:false,episodeMarks:{[origin]:true}});
  expect(resumeRows([later],split).current).toHaveLength(0);
  expect(libraryCards([later],split).find(x=>x.id===other.key)).toMatchObject({playing:false,completed:true});
});

it('tracks later seasons independently of an ignored season and shows one card',()=>{
  const separate=associate(associate(emptyLibrary,first,a,true),other,b,true);
  Object.assign(separate.entries[first.key],{follow:true,ignored:12,latest:12});
  const linked=consolidate({...separate,seasons:{[first.key]:{
    fromSource:sourceId(a),toSource:sourceId(b),next:other.key}}});
  const later={...row,...b,origin:'two',timeline:'second',totalEpisodes:2};
  expect(linked.entries[other.key]?.follow).toBe(true);
  linked.entries[other.key]={...followChange(linked.entries[other.key],later,{count:3,ended:false},42),updateOrigins:['e'.repeat(64)]};
  const cards=libraryCards([later,row],linked);
  expect(cards).toHaveLength(1);
  expect(cards[0]).toMatchObject({latest:3,remaining:1});
  expect(linked.entries[first.key].ignored).toBe(12);
});
