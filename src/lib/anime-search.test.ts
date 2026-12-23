import { describe, expect, it, vi } from 'vitest';
import { subjectToItem } from './bangumi';
import { asWork, charts } from './catalog';
import { reasonToConfirm } from './catalog-playback';
import { searchAnimeSources } from './anime-search';

const cn='世界最强的魔女，就此开始';
const jp='世界最強の魔女、始めました';
const subject={id:112,name:jp,name_cn:cn,air_date:'2026-04-01',images:{large:'cover'}};
const work=asWork(subjectToItem(subject)!,charts[5]);
const hit={sourceKey:'one',sourceName:'一',vodId:'7',year:'2026',name:jp};
const empty={list:[],failures:[]};
const signal=new AbortController().signal;

describe('番剧片源补搜',()=>{
  it('保留原名，去重同源同条目，排除续季及解说，不凭异名直接关联进度',async()=>{
    expect(work.originalTitle).toBe(jp);
    const search=vi.fn(async (name:string)=> name===cn?empty:{
      list:[hit,{...hit,sourceKey:'two'},{...hit,vodId:'8',name:jp+' 第二季'},{...hit,vodId:'9',name:cn+'解说'}],failures:[],
    });
    const result=await searchAnimeSources(work,search,signal);
    expect(search).toHaveBeenCalledWith(jp);
    expect(search.mock.calls.length).toBeLessThanOrEqual(4);
    expect(result.list.map(r=>r.sourceKey)).toEqual(['one','two']);
    expect(reasonToConfirm(work,hit)).toBeTruthy();
  });

  it('支持标点变体和同条目别名，拒绝无关字段',async()=>{
    const row=subjectToItem({...subject,infobox:[{key:'作者',value:'某作者'},{key:'别名',value:[{v:'魔女別名'},{v:'魔女別名'}]}]})!;
    expect(row.aliases).toEqual(['魔女別名']);
    const result=await searchAnimeSources(row,async name=>name==='世界最强的魔女就此开始'
      ? {list:[{...hit,name:cn.replace('，',', ')}],failures:[]}:empty,signal);
    expect(result.list).toHaveLength(1);
    const alias=await searchAnimeSources(row,async name=>name==='魔女別名'?{list:[{...hit,name}],failures:[]}:empty,signal);
    expect(alias.list[0].name).toBe('魔女別名');
  });

  it('区分空结果、失败、部分失败和取消',async()=>{
    expect(await searchAnimeSources(work,async()=>empty,signal)).toEqual(empty);
    const error=async()=>{throw new Error('timeout');};
    await expect(searchAnimeSources(work,error,signal)).rejects.toThrow('未完成');
    const partial=await searchAnimeSources(work,async name=>name===jp?{list:[hit],failures:[]}:error(),signal);
    expect(partial).toMatchObject({incomplete:true,list:[hit]});
    const aborted=AbortSignal.abort();
    const search=vi.fn(error);
    await expect(searchAnimeSources(work,search,aborted)).rejects.toThrow();
    expect(search).not.toHaveBeenCalled();
  });
});
