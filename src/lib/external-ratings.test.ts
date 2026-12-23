import { beforeEach, describe, expect, it, vi } from 'vitest';
import { externalRatings, parseRatingIds, readBangumi, readMappings } from './external-ratings';
import { fetchUpstreamJson, getCache, setCache } from './fetch-utils';

vi.mock('./fetch-utils', () => ({fetchUpstreamJson:vi.fn(),getCache:vi.fn(),setCache:vi.fn()}));

const row = {
  id: {value:'1291561'}, entity:{value:'http://www.wikidata.org/entity/Q42'}, imdb:{value:'tt0245429'},
  bgm:{value:'311'}, votes:{value:'120'}, score:{value:'8.4/10'}, date:{value:'2025-02-11T00:00:00Z'},
};
const ids = ['1291561'];
beforeEach(()=>vi.resetAllMocks());

describe('cross-platform public rating snapshots',()=>{
  it('accepts bounded decimal IDs only, never a URL or SPARQL fragment',async()=>{
    expect(parseRatingIds('12,12,34')).toEqual(['12','34']);
    for(const value of ['','00','0','1,','https://example.org','1" }','1\n2',Array(51).fill('1').join(',')]){
      expect(parseRatingIds(value)).toBeUndefined();
      await expect(externalRatings([value],new AbortController().signal)).rejects.toThrow();
    }
    expect(fetchUpstreamJson).not.toHaveBeenCalled();
  });
  it('selects latest dated IMDb rating, never a percent or malformed rating',()=>{
    const valid = {...row,date:{value:'2025-04-22T00:00:00Z'},score:{value:'7.9/10'}};
    expect(readMappings(ids,[valid,row])[ids[0]].IMDb).toEqual({id:'tt0245429',value:7.9,votes:120,at:Date.parse(valid.date.value)});
    for (const change of [{date:undefined},{score:{value:'94%'}},{score:{value:'11/10'}},{votes:{value:'0'}},{imdb:{value:'nm0245429'}}])
      expect(readMappings(ids,[{...row,...change}])[ids[0]].IMDb).toBeUndefined();
    expect(readMappings(ids,[row,{...row,score:{value:'7.1/10'}}])[ids[0]].IMDb).toBeUndefined();
  });
  it('does not merge ambiguous subjects or truncated results',()=>{
    expect(readMappings(ids,[row,{...row,entity:{value:'http://www.wikidata.org/entity/Q7'}}])).toEqual({});
    expect(readMappings(ids,[row,{...row,bgm:{value:'123'}}])[ids[0]].bgm).toBeUndefined();
    expect(()=>readMappings(ids,Array(501).fill(row))).toThrow();
  });
  it('requires matching verified Bangumi subject, type and rating totals',()=>{
    const subject={id:311,type:2,rating:{score:8.3,total:1234}};
    expect(readBangumi('311',subject)).toMatchObject({value:8.3,votes:1234});
    expect(readBangumi('311',{...subject,rating:{score:0,total:0}}).value).toBeNull();
    for(const change of [{id:3},{type:1},{rating:undefined},{rating:{score:0,total:120}}])
      expect(()=>readBangumi('311',{...subject,...change})).toThrow();
  });
  it('retains independently verified ratings on failure, with no fallback invented',async()=>{
    vi.mocked(fetchUpstreamJson).mockResolvedValueOnce({results:{bindings:[row]}}).mockRejectedValueOnce(new Error('timeout'));
    const result=await externalRatings(ids,new AbortController().signal);
    expect(result.partial).toBe(true);
    expect(result.items[ids[0]].IMDb?.value).toBe(8.4);
    expect(result.items[ids[0]].Bangumi).toBeUndefined();
    expect(vi.mocked(fetchUpstreamJson).mock.calls.map(([url])=>new URL(url).hostname)).toEqual(['query.wikidata.org','api.bgm.tv']);
  });

  it('retains dated snapshots on outage but refuses stale scores after an ID change',async()=>{
    const prior={value:8.2,id:'311',at:123,votes:444};
    vi.mocked(getCache).mockImplementation(key=>key==='last-external-rating:Bangumi:'+ids[0] ? prior : undefined);
    vi.mocked(fetchUpstreamJson).mockRejectedValueOnce(new Error('timeout'));
    expect(await externalRatings(ids,new AbortController().signal)).toEqual({partial:true,items:{1291561:{Bangumi:{...prior,cached:true}}}});
    vi.mocked(fetchUpstreamJson).mockResolvedValueOnce({results:{bindings:[{...row,bgm:{value:'987'}}]}})
      .mockRejectedValueOnce(new Error('timeout'));
    expect((await externalRatings(ids,new AbortController().signal)).items[ids[0]].Bangumi).toBeUndefined();
  });
});

it.each(['mapping','bangumi'])('discards expired zero-vote evidence on %s timeout without mutating the cache',async service=>{
  const prior={value:null,id:'311',at:123,votes:0};
  vi.mocked(getCache).mockImplementation(key=>key==='last-external-rating:Bangumi:'+ids[0] ? prior : undefined);
  if(service==='bangumi') vi.mocked(fetchUpstreamJson).mockResolvedValueOnce({results:{bindings:[row]}});
  vi.mocked(fetchUpstreamJson).mockRejectedValueOnce(new Error('timeout'));
  const result=await externalRatings(ids,new AbortController().signal);
  expect(result.partial).toBe(true);
  expect(result.items[ids[0]]?.Bangumi).toBeUndefined();
  if(service==='bangumi')expect(result.items[ids[0]].IMDb?.value).toBe(8.4);
  expect(prior).toEqual({value:null,id:'311',at:123,votes:0});
});

it.each(['311','312'])('honors the latest mapping across consecutive provider and mapping outages (%s)',async bgm=>{
  const prior={value:8.8,id:'311',at:123,votes:500};
  const cache=new Map<string,unknown>([['last-external-rating:Bangumi:'+ids[0],prior]]);
  vi.mocked(getCache).mockImplementation(key=>cache.get(key));
  vi.mocked(setCache).mockImplementation((key,value)=>{ cache.set(key,value); });
  const signal=new AbortController().signal;
  vi.mocked(fetchUpstreamJson).mockResolvedValueOnce({results:{bindings:[{...row,bgm:{value:bgm}}]}})
    .mockRejectedValueOnce(Error('provider timeout')).mockRejectedValueOnce(Error('mapping timeout'));
  for(let i=0;i<2;i++){
    const result=await externalRatings(ids,signal);
    expect(result.partial).toBe(true);
    expect(result.items[ids[0]]?.Bangumi).toEqual(bgm==='311'?{...prior,cached:true}:undefined);
  }
  vi.mocked(fetchUpstreamJson).mockResolvedValueOnce({results:{bindings:[{...row,bgm:{value:bgm}}]}})
    .mockResolvedValueOnce({id:Number(bgm),type:2,rating:{score:7.5,total:100}});
  expect((await externalRatings(ids,signal)).items[ids[0]].Bangumi).toMatchObject({id:bgm,value:7.5});
});

it.each(['changed ID', 'updated snapshot', 'removed mapping', 'unchanged'] as const)(
  'keeps the verified IMDb result across consecutive Bangumi and mapping failures (%s)',
  async change => {
    const cache = new Map<string, unknown>();
    const cacheWrites = vi.mocked(setCache).mockImplementation((key, value) => { cache.set(key, value); });
    vi.mocked(getCache).mockImplementation(key => cache.get(key));
    const request = vi.mocked(fetchUpstreamJson);
    const signal = new AbortController().signal;
    const oldMapping = { ...row, score: { value: '8.8/10' } };
    request.mockResolvedValueOnce({ results: { bindings: [oldMapping] } })
      .mockResolvedValueOnce({ id: 311, type: 2, rating: { score: 8.1, total: 12 } });
    const original = (await externalRatings(ids, signal)).items[ids[0]];
    expect(original.IMDb).toMatchObject({ value: 8.8 });
    cache.delete('external-rating:' + ids[0]);
    cacheWrites.mockClear();

    const updated = change === 'unchanged' ? oldMapping : {
      ...oldMapping,
      imdb: change === 'removed mapping' ? undefined : {
        value: change === 'changed ID' ? 'tt7654321' : row.imdb.value,
      },
      score: { value: '7.5/10' },
      date: { value: '2025-05-01T00:00:00Z' },
    };
    request.mockResolvedValueOnce({ results: { bindings: [updated] } })
      .mockRejectedValueOnce(Error('Bangumi timeout')).mockRejectedValueOnce(Error('mapping timeout'));

    const current = await externalRatings(ids, signal);
    const retry = await externalRatings(ids, signal);
    const expected = change === 'unchanged' ? original.IMDb : change === 'removed mapping' ? undefined : {
      id: updated.imdb?.value,
      value: 7.5,
      votes: 120,
      at: Date.parse(updated.date.value),
    };
    expect(current).toMatchObject({ partial: true });
    expect(retry).toMatchObject({ partial: true });
    expect(current.items[ids[0]].IMDb).toEqual(expected);
    expect(retry.items[ids[0]].IMDb).toEqual(expected && { ...expected, cached: true });
    expect(retry.items[ids[0]].Bangumi).toEqual({ ...original.Bangumi, cached: true });
    expect(cacheWrites.mock.calls.map(([key]) => key)).not.toContain('last-external-rating:Bangumi:' + ids[0]);
  }
);

it.each([
  ['mapping', 'tt7654321', '312', false],
  ['subject', 'tt7654321', '312', false],
  ['subject', row.imdb.value, '311', false],
  ['mapping', 'tt7654321', '312', true],
] as const)('keeps the later verified batch when %s is delayed (%s, %s, old first=%s)', async (delay, imdb, bgm, oldFirst) => {
  const cache = new Map<string, unknown>();
  vi.mocked(getCache).mockImplementation(key => cache.get(key));
  vi.mocked(setCache).mockImplementation((key, value) => { cache.set(key, value); });

  const pause = Promise.withResolvers<void>();
  const paused = Promise.withResolvers<void>();
  const newerMapping = Promise.withResolvers<void>();
  let mappings = 0;
  let firstSubject = true;
  const newerRow = {
    ...row, bgm: { value: bgm }, imdb: { value: imdb },
    score: { value: '7.5/10' }, date: { value: '2025-05-01T00:00:00Z' },
  };
  vi.mocked(fetchUpstreamJson).mockImplementation(async url => {
    if (new URL(url).hostname === 'query.wikidata.org') {
      const generation = ++mappings;
      if (generation > 2) throw Error('mapping timeout');
      if (generation === 1 && delay === 'mapping') {
        paused.resolve();
        await pause.promise;
      }
      if (generation === 2 && oldFirst) await newerMapping.promise;
      return { results: { bindings: [generation === 1 ? row : newerRow] } };
    }
    const isOld = firstSubject && (delay === 'subject' || oldFirst);
    firstSubject = false;
    if (delay === 'subject' && isOld) {
      paused.resolve();
      await pause.promise;
    }
    return { id: Number(url.split('/').at(-1)), type: 2, rating: { total: 120, score: isOld ? 8.4 : 7.5 } };
  });
  const signal = new AbortController().signal;
  const older = externalRatings(ids, signal);
  await paused.promise;
  const newer = externalRatings([...ids, '2345678'], signal);
  if (oldFirst) {
    pause.resolve();
    expect((await older).items[ids[0]].IMDb?.value).toBe(8.4);
    newerMapping.resolve();
  }
  const result = await newer;
  pause.resolve();
  const olderResult = await older;

  const current = result.items[ids[0]];
  expect(current).toMatchObject({ IMDb: { id: imdb, value: 7.5 }, Bangumi: { id: bgm, value: 7.5 } });
  if (!oldFirst) expect(olderResult.items[ids[0]]).toEqual(current);
  const cached = await externalRatings(ids, signal);
  expect(cached.items[ids[0]]).toEqual(current);
  cache.delete('external-rating:' + ids[0]);
  const fallback = await externalRatings(ids, signal);
  expect(fallback).toEqual({ partial: true, items: {
    [ids[0]]: {
      IMDb: { ...current.IMDb, cached: true },
      Bangumi: { ...current.Bangumi, cached: true },
    },
  } });
});

it('protects the new mapping while its provider job waits behind other works', async () => {
  const cache = new Map<string, unknown>();
  vi.mocked(getCache).mockImplementation(key => cache.get(key));
  vi.mocked(setCache).mockImplementation((key, value) => { cache.set(key, value); });
  const oldSubject = Promise.withResolvers<void>();
  const oldPending = Promise.withResolvers<void>();
  const queuedSubjects = Promise.withResolvers<void>();
  const queueOccupied = Promise.withResolvers<void>();
  let mappingCount = 0;
  const newer = {
    ...row, bgm: { value: '312' }, score: { value: '7.5/10' }, date: { value: '2025-05-01T00:00:00Z' },
  };
  const extra = ['111', '222'];
  vi.mocked(fetchUpstreamJson).mockImplementation(async url => {
    if (new URL(url).hostname === 'query.wikidata.org') {
      const bindings = ++mappingCount === 1 ? [row] : [...extra.map(id => ({
        id: { value: id }, entity: { value: 'https://www.wikidata.org/entity/Q' + id }, bgm: { value: id },
      })), newer];
      return { results: { bindings } };
    }
    const id = Number(url.split('/').at(-1));
    if (id === 311) { oldPending.resolve(); await oldSubject.promise; }
    if (id === 222) queueOccupied.resolve();
    if (id === 111 || id === 222) await queuedSubjects.promise;
    return { id, type: 2, rating: { total: 100, score: id === 311 ? 8.8 : 7.5 } };
  });
  const signal = new AbortController().signal;
  const first = externalRatings(ids, signal);
  await oldPending.promise;
  const second = externalRatings([...extra, ...ids], signal);
  await queueOccupied.promise;
  oldSubject.resolve();
  const stillPending = await first;
  queuedSubjects.resolve();
  const resolved = await second;
  expect(stillPending).toMatchObject({ partial: true, items: { [ids[0]]: { IMDb: { value: 7.5, cached: true } } } });
  expect(stillPending.items[ids[0]].Bangumi).toBeUndefined();
  expect(resolved.items[ids[0]].Bangumi).toMatchObject({ id: '312', value: 7.5 });
});

it('rechecks early results before sending a batch delayed by another work', async () => {
  const cache = new Map<string, unknown>();
  vi.mocked(getCache).mockImplementation(key => cache.get(key));
  vi.mocked(setCache).mockImplementation((key, value) => { cache.set(key, value); });
  const secondWork = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<void>();
  const other = '2345678';
  let mappings = 0;
  vi.mocked(fetchUpstreamJson).mockImplementation(async url => {
    if (new URL(url).hostname === 'query.wikidata.org') {
      if (++mappings === 1) return { results: { bindings: [row, {
        id: { value: other }, entity: { value: 'https://www.wikidata.org/entity/Q45' }, bgm: { value: '222' },
      }] } };
      return { results: { bindings: [{
        ...row, bgm: { value: '312' }, score: { value: '7.5/10' }, date: { value: '2025-05-01T00:00:00Z' },
      }] } };
    }
    const id = Number(url.split('/').at(-1));
    if (id === 311) throw Error('old Bangumi timeout');
    if (id === 222) { blocked.resolve(); await secondWork.promise; }
    return { id, type: 2, rating: { score: 7.5, total: 100 } };
  });
  const signal = new AbortController().signal;
  const older = externalRatings([...ids, other], signal);
  await blocked.promise;
  const newer = await externalRatings(ids, signal);
  secondWork.resolve();
  const late = await older;
  expect(late.partial).toBe(false);
  expect(late.items[ids[0]]).toEqual(newer.items[ids[0]]);
  expect(late.items[other].Bangumi).toMatchObject({ id: '222', value: 7.5 });
});
