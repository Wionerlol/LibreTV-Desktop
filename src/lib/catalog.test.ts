import { expect, it } from 'vitest';
import { asWork, charts, compareScores, ratingBatches, matchRating, type Scores } from './catalog';

it('keeps equally numbered works and their ratings separate across providers', () => {
  const item = { id: '1', title: 'A', cover: '', rating: '8.2' };
  const film = asWork(item, charts[1]);
  const anime = asWork(item, charts[5]);
  expect(film.key).not.toBe(anime.key);
  expect(anime.scores).toEqual({ Bangumi: 8.2 });
});

it('only substitutes on confirmed absence, never a timeout or a low score', () => {
  const filter = { platform: '豆瓣', min: 8, rule: 'default' } as const;
  const missing = { 豆瓣: null, IMDb: 8.6 };
  expect(matchRating({ 豆瓣: 7.8, IMDb: 8.6 }, filter).status).toBe('excluded');
  expect(matchRating({ IMDb: 8.6 }, filter).status).toBe('pending');
  expect(matchRating(missing, filter).score?.platform).toBe('IMDb');
  expect(matchRating(missing, { ...filter, rule: 'strict' }).status).toBe('excluded');
  expect(matchRating({ IMDb: 8.6 }, { ...filter, rule: 'any' }).status).toBe('included');
});

it('retains primary, replacement and missing groups in both directions', () => {
  const rows: Scores[] = [{},{豆瓣: 9.7},{ IMDb: 8.6 },{ IMDb: 8.1 }];
  for (const asc of [true,false]) {
    const sorted = [...rows].sort((a,b) => compareScores(a,b,'IMDb',asc));
    expect(sorted.slice(2)).toEqual([rows[1], rows[0]]);
    expect(sorted[0].IMDb).toBe(asc ? 8.1 : 8.6);
  }
});

import { restoreChart, sortDiscovery, seriesTitle } from './catalog';
import { readSubject } from './douban';
import { doubanWeeklyToItem } from './douban-weekly';

it('matches subject metadata by provider ID and preserves unknown ratings', () => {
  expect(()=>readSubject('12',{id:'33'})).toThrow();
  const fields=readSubject('12',{id:'12',release_year:'2023',region:'中国大陆/美国',types:['剧情','科幻'],subtype:'TV'});
  expect(fields).toMatchObject({ratingUnknown:true,year:2023,region:'中国大陆 / 美国',genre:'剧情 / 科幻',isTv:true});
  expect(asWork({...fields,title:'样本',cover:''},charts[1]).scores.豆瓣).toBeUndefined();
  expect(readSubject('12',{id:'12',rate:'8.8'}).rating).toBe('8.8');
  expect(doubanWeeklyToItem({id:123,title:'样本',cover:'poster',card_subtitle:'2026 / 西班牙 / 剧情 悬疑 / 某导演'},false))
    .toMatchObject({year:2026,region:'西班牙',genre:'剧情 / 悬疑'});
});

it('locates a moved work, its old rank after removal, and only resets on a confirmed new period',()=>{
  const rows=Array.from({length:150},(_,i)=>asWork({id:String(i),title:'样本',cover:'',period:'周一'},charts[0]));
  const book={chart:2,index:rows[124].key,offset:136,period:'周一'};
  expect(restoreChart(rows,book)).toEqual({change:false,key:rows[124].key});
  expect(restoreChart(rows,{...book,index:'removed'}).key).toBe(rows[136].key);
  expect(restoreChart(rows,{...book,period:'上期'})).toEqual({change:true,key:rows[0].key});
  expect(restoreChart(rows,{...book,period:undefined}).change).toBe(false);
});

it('manual year, votes and heat sorts leave unknowns last without mutating source ranks',()=>{
  const base=asWork({id:'1',title:'A',cover:''},charts[1]);
  const items=[base,{...base,heat:0.8,year:2023,votes:200},{...base,heat:0.2,year:2024,votes:100}];
  expect(sortDiscovery(items,'year',true,[])).toEqual([items[1],items[2],base]);
  expect(sortDiscovery(items,'votes',true,[])).toEqual([items[2],items[1],base]);
  expect(sortDiscovery(items,'hot',false,[])).toEqual([items[1],items[2],base]);
  expect(items[0]).toBe(base);
  expect(seriesTitle('样本 第二季')).toBe('样本');
  expect(seriesTitle('样本 剧场版')).toBe('样本 剧场版');
});

import { withRatings } from './catalog';

it('only merges verified additional ratings into the corresponding provider id',()=>{
  const film=asWork({id:'1',title:'样本',cover:'',rating:'7.8'},charts[1]);
  const batch={items:{'1':{IMDb:{value:8.6,votes:123,at:1,id:'tt1'}}},partial:true};
  expect(withRatings(film,batch).scores).toEqual({豆瓣:7.8,IMDb:8.6});
  expect(withRatings({...film,provider:'Bangumi'},batch).scores.IMDb).toBeUndefined();
  expect(withRatings({...film,id:'2'},batch).scores.IMDb).toBeUndefined();
  expect(film.scores.IMDb).toBeUndefined();
});

import { adjacentSeasons, seasonNumber } from './catalog';

it('guards explicit season order when linking different source IDs',()=>{
  expect(seasonNumber('样本 第十季')).toBe(10);
  expect(adjacentSeasons('样本 第一季','样本 S02')).toBe(true);
  expect(adjacentSeasons('样本 第十二季','样本 Season 13')).toBe(true);
  expect(adjacentSeasons('样本 第三季','样本 第二季')).toBe(false);
  expect(adjacentSeasons('样本 S1','样本 S3')).toBe(false);
  expect(adjacentSeasons('样本 S0','样本 S1')).toBe(false);
});

it.each([
  [undefined,'pending','pending'],[-1,'pending','pending'],[7.8,'excluded','excluded'],[8.4,'included','included'],
  [0,'included','excluded'],
] as const)('distinguishes missing, invalid and confirmed empty weekly ratings (%s)',(rating,def,strict)=>{
  const item=doubanWeeklyToItem({id:'1',title:'样本',cover:'poster',year:2024,genres:['动作'],regions:['中国大陆'],rating},false)!;
  const scores={...asWork(item,charts[0]).scores,IMDb:8.6};
  expect(matchRating(scores,{platform:'豆瓣',min:8,rule:'default'}).status).toBe(def);
  expect(matchRating(scores,{platform:'豆瓣',min:8,rule:'strict'}).status).toBe(strict);
});

it('uses unique valid Douban IDs for stable additional rating requests',()=>{
  const rows=Array.from({length:51},(_,i)=>({provider:'豆瓣' as const,id:String(i+1)}));
  const batches=ratingBatches([...rows,rows[2],{provider:'Bangumi',id:'188'},{provider:'豆瓣',id:'0'},{provider:'豆瓣',id:'999999999999'}]);
  expect(batches).toHaveLength(2);
  expect(batches[0].split(',')).toHaveLength(50);
  expect(batches[0]).toEqual(ratingBatches(rows.slice(0,50).reverse())[0]);
  expect(batches[1]).toBe('51');
});
