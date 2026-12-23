import { expect, it, vi } from 'vitest';
import { fetchHotList } from './douban-weekly';
import { fetchDoubanRecommend } from './douban';
import { fetchBangumiCalendar } from './bangumi';
import { fetchUpstream } from './fetch-utils';

vi.mock('./fetch-utils',()=>({getCache:vi.fn(),setCache:vi.fn(),fetchUpstream:vi.fn()}));

it('propagates client cancellation without starting a fallback feed',async()=>{
  for(const load of [
    (signal:AbortSignal)=>fetchHotList('douban_movie_weekly',signal),
    (signal:AbortSignal)=>fetchHotList('baidu_teleplay',signal),
    (signal:AbortSignal)=>fetchDoubanRecommend('tv','热门',0,20,signal),
    fetchBangumiCalendar,
  ]){
    const client=new AbortController();
    const upstream=vi.mocked(fetchUpstream).mockClear().mockImplementation(async(_,opts)=>{
      client.abort();
      opts?.signal?.throwIfAborted();
      throw Error('missing signal');
    });
    await expect(load(client.signal)).rejects.toMatchObject({name:'AbortError'});
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstream.mock.calls[0][1]?.signal).toBe(client.signal);
  }
});

it('preserves explicit hot-list ranks and vote counts without inferring missing or invalid values',async()=>{
  const raw={id:'37',title:'作品',cover:'pic',rate:'8.2',rank:37,rating_count:256};
  vi.mocked(fetchUpstream).mockResolvedValueOnce(Response.json({subjects:[
    raw,{...raw,rank:-1,rating_count:1.5},{...raw,rank:undefined,rate:'0'},
  ]}));
  const items=await fetchDoubanRecommend('movie','热门',0,50);
  expect(items[0]).toMatchObject({rank:37,votes:256,rating:'8.2'});
  for(const item of items.slice(1)){
    expect(item.rank).toBeUndefined();
    expect(item.votes).toBeUndefined();
  }
});
