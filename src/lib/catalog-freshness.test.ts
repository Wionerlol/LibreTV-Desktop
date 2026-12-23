import { expect, it } from 'vitest';
import { asWork, cachedWork, charts, chartUpdatePending, matchRating, mergeSubject, uniqueWorks, withRatings } from './catalog';
import { readDoubanRating, readSubject } from './douban';
import { subjectToItem } from './bangumi';

const filter={platform:'豆瓣',min:8,rule:'default'} as const;
const imdb={items:{'123':{IMDb:{value:8.6,votes:1000,at:1,id:'tt1234567'}}},partial:false};
const source={id:'123',title:'样本',cover:'图'};
const row=(rate:unknown,retrieved:number)=>asWork({...source,...readDoubanRating(rate),retrieved},charts[1]);
const detail=(rate:unknown,retrieved:number)=>({...readSubject(source.id,{id:source.id,rate,types:['剧情']}),retrieved});

it.each([['0','default'],['8.5','strict']] as const)('merges by observation time across list and subject caches (%s, %s)',(initial,rule)=>{
  const old=detail(initial,1);
  for (const minute of [0,20,61]) {
    const list=row(minute===0?initial:'7.8',minute+1);
    const info=minute===61?detail('7.8',62):old;
    const work=withRatings(mergeSubject(list,info),imdb);
    expect(work.genre).toBe('剧情');
    expect(work.retrieved).toBe(minute+1);
    expect(matchRating(work.scores,{...filter,rule}).status).toBe(minute===0?'included':'excluded');
    if (minute) expect(work.scores).toEqual({豆瓣:7.8,IMDb:8.6});
  }
});

it('does not let an earlier positive or stale absence supersede newer evidence',()=>{
  const list={...row('8.5',1),votes:100,rank:137};
  const work=mergeSubject(list,detail('7.8',2));
  expect(work).toMatchObject({rank:137,retrieved:2,scores:{豆瓣:7.8}});
  expect(work.votes).toBeUndefined();
  expect(mergeSubject(list,detail('0',2)).scores.豆瓣).toBeNull();
  expect(mergeSubject(list,detail(undefined,2))).toMatchObject({cachedRating:true,retrieved:1,votes:100,scores:{豆瓣:8.5}});
  expect(mergeSubject(row(undefined,2),detail('8.5',1))).toMatchObject({cachedRating:true,retrieved:1,scores:{豆瓣:8.5}});
  expect(mergeSubject(row(undefined,2),detail('0',1)).scores.豆瓣).toBeUndefined();
  expect(mergeSubject(list,{...detail('7.8',2),id:'124'})).toBe(list);
});

it('never substitutes on a timeout using only an old absence; labels dated numeric cache',()=>{
  const cached=cachedWork(row('8.5',5));
  expect(cached).toMatchObject({cachedRating:true,retrieved:5,scores:{豆瓣:8.5}});
  for(const work of [cachedWork(row('0',1)),mergeSubject(row(undefined,1),detail('0',2),true)]){
    const combined=withRatings(work,imdb);
    expect(matchRating(combined.scores,filter).status).toBe('pending');
    expect(matchRating(combined.scores,{...filter,rule:'strict'}).status).toBe('pending');
    expect(matchRating(combined.scores,{...filter,rule:'any'}).status).toBe('included');
  }
  const absence={items:{'123':{Bangumi:{value:null,votes:0,at:1,id:'311'}}},partial:false};
  expect(withRatings(row('8.5',5),absence,true).scores.Bangumi).toBeUndefined();
  expect(withRatings(row('8.5',5),absence).scores.Bangumi).toBeNull();
});

it('keeps malformed rating fields unknown and normalizes explicit missing values',()=>{
  for(const raw of [undefined,-1,11,'-1','error',true,[],[8.5]]) {
    expect(row(raw,1).scores.豆瓣).toBeUndefined();
    expect(detail(raw,1).ratingUnknown).toBe(true);
  }
  for(const raw of [0,'0','0.0','暂无评分']) expect(row(raw,1).scores.豆瓣).toBeNull();
});

it('leaves the calendar unranked and distinguishes unknown ratings from zero',()=>{
  for(const score of [undefined,-1,12,0,8.5]){
    const item=subjectToItem({id:3,name:'样本',images:{large:'图'},rating:{score}})!;
    const work=asWork(item,charts[5]);
    expect(work.rank).toBeUndefined();
    expect(work.scores.Bangumi).toBe(score===8.5 ? 8.5 : score===0 ? null : undefined);
  }
  expect(asWork({...source,rank:137},charts[0]).rank).toBe(137);
  expect(asWork(source,charts[1]).rank).toBeUndefined();
});

it('does not let a stale subject clear a failed refresh even when newer than the old list',()=>{
  const list=cachedWork(row('0',1),10);
  expect(mergeSubject(list,detail('0',2)).scores.豆瓣).toBeUndefined();
  expect(mergeSubject(list,detail('8.5',2))).toMatchObject({cachedRating:true,retrieved:2,scores:{豆瓣:8.5}});
  expect(mergeSubject(list,detail('0',11)).scores.豆瓣).toBeNull();
  expect(mergeSubject(list,detail('7.8',11))).toMatchObject({cachedRating:false,retrieved:11,scores:{豆瓣:7.8}});
});

it('deduplicates recommendation feeds by observed time in either order',()=>{
  const old={...row('8.5',1),votes:500};
  const fresh={...row('7.8',2),votes:900};
  for(const pair of [[old,fresh],[fresh,old]]){
    const [work]=uniqueWorks(pair);
    expect(work).toMatchObject({retrieved:2,votes:900,scores:{豆瓣:7.8}});
    expect(matchRating(work.scores,filter).status).toBe('excluded');
  }
});

it('uses per-platform evidence when another subject failed in a batch',()=>{
  const score={value:null,votes:0,id:'311',at:1};
  const list=row('8.5',5);
  const batch={items:{'123':{Bangumi:score}},partial:true};
  expect(withRatings(list,batch).scores.Bangumi).toBeNull();
  expect(withRatings(list,{items:{'123':{Bangumi:{...score,cached:true}}},partial:true}).scores.Bangumi).toBeUndefined();
  expect(withRatings(list,imdb,true).extra?.IMDb).toMatchObject({at:1,cached:true});
});

it('keeps the original chart rank and summary during metadata enrichment',()=>{
  const item={...row('8.5',1),rank:37,summary:'列表简介'};
  expect(mergeSubject(item,detail('7.8',2))).toMatchObject({rank:37,summary:'列表简介'});
  const subject=readSubject(item.id,{id:item.id,summary:'  详情简介  ',rate:'7.8'});
  expect(mergeSubject(item,subject)).toMatchObject({rank:37,summary:'详情简介'});
});

it('keeps counts when the same subject confirms the same score, and prefers newer counts',()=>{
  const list={...row('8.2',1),votes:256};
  expect(mergeSubject(list,detail('8.2',2)).votes).toBe(256);
  expect(mergeSubject(list,{...readSubject('123',{id:'123',rate:'8.2',rating_count:270}),retrieved:2}).votes).toBe(270);
  expect(mergeSubject(list,detail('7.8',2)).votes).toBeUndefined();
});

it('holds same-order background updates that affect chart membership until confirmed',()=>{
  const rows=Array.from({length:50},(_,i)=>({...row('8.2',1),key:'豆瓣/'+(i+1),rank:i+1,period:'第13周'}));
  const fresh=rows.map(r=>({...r,retrieved:2}));
  expect(chartUpdatePending(rows,fresh)).toBe(false);
  fresh[36]={...fresh[36],rating:'7.8',scores:{豆瓣:7.8}};
  const held=chartUpdatePending(rows,fresh)?rows:fresh;
  const included=(r:typeof rows[number])=>matchRating(r.scores,filter).status==='included';
  expect(held.filter(included)).toHaveLength(50);
  expect(fresh.filter(included)).toHaveLength(49);
  expect(chartUpdatePending(fresh,fresh)).toBe(false);
});
