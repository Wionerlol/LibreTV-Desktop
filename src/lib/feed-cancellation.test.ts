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
