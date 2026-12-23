import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asWork, charts, restoreChart } from './catalog';
let fetchHotList: typeof import('./douban-weekly').fetchHotList;

vi.mock('./ssrf', () => ({ checkUpstreamAllowed: async () => ({ ok: true }) }));

const id = 'douban_tv_chinese';
const older = '2026-12-07';
const newer = '2026-12-14';
function chart(period: string, rating: number) {
  return Response.json({ period, data: [1, 2, 3].map(id => ({ id, title: '作品' + id, cover: 'pic', rating })) });
}

const upstream = vi.fn<typeof fetch>();
let now = Date.now();
beforeEach(async () => {
  // Each scenario has its own latest edition, even after the cache TTL expires.
  vi.resetModules();
  ({ fetchHotList } = await import('./douban-weekly'));
  now += 7_200_002;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.stubEnv('60S_API_BASE', 'https://60s.viki.moe');
  vi.stubGlobal('fetch', upstream.mockReset());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('hot list cache publication', () => {
  it.each(['normal', 'reverse', 'same period'])('keeps the newer successful request (%s)', async order => {
    const a = Promise.withResolvers<Response>();
    const b = Promise.withResolvers<Response>();
    upstream.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const first = fetchHotList(id);
    const second = fetchHotList(id);
    const release = () => a.resolve(chart(order === 'same period' ? newer : older, 6));
    if (order === 'normal') {
      release();
      await first;
    }
    b.resolve(chart(newer, 8));
    expect((await second)[0]).toMatchObject({ period: newer, rating: '8' });
    release();
    await first;
    const rows = (await fetchHotList(id)).map(item => asWork(item, charts[6]));
    expect(rows[0]).toMatchObject({ period: newer, rating: '8' });
    const bookmark = { chart: 6, index: rows[1].key, offset: 1, period: newer };
    expect(restoreChart(rows, bookmark)).toEqual({ change: false, key: rows[1].key });
    expect(restoreChart(rows, { ...bookmark, period: older })).toEqual({ change: true, key: rows[0].key });
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('retains a valid result after a newer failure and isolates independent charts', async () => {
    const a = Promise.withResolvers<Response>();
    upstream.mockReturnValueOnce(a.promise).mockResolvedValueOnce(Response.json({ data: [] }))
      .mockResolvedValueOnce(chart(newer, 9));
    const first = fetchHotList(id);
    await expect(fetchHotList(id)).rejects.toThrow('榜单数据为空');
    await fetchHotList('douban_movie_weekly');
    a.resolve(chart(older, 6));
    await first;
    expect((await fetchHotList(id))[0].rating).toBe('6');
    expect((await fetchHotList('douban_movie_weekly'))[0].rating).toBe('9');
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it('refreshes an expired period and never turns a failed refresh into a cached period', async () => {
    upstream.mockResolvedValueOnce(chart(older, 6)).mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(chart(newer, 8));
    await fetchHotList(id);
    vi.mocked(Date.now).mockReturnValue(now + 3_600_001);
    await expect(fetchHotList(id)).rejects.toThrow('offline');
    expect((await fetchHotList(id))[0].period).toBe(newer);
    expect(upstream).toHaveBeenCalledTimes(3);
  });
});

describe('weekly edition protection', () => {
  const future = '2026-12-21';
  for (const overlap of [false, true]) {
    it.each([older, newer, future])(`handles fallback %s (${overlap ? 'overlap' : 'expired'})`, async period => {
      vi.stubEnv('60S_API_BASE', 'https://primary.invalid');
      const held = Promise.withResolvers<Response>();
      upstream.mockReturnValueOnce(held.promise)
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
        .mockResolvedValueOnce(chart(period, 6));
      const first = fetchHotList(id);
      if (!overlap) {
        held.resolve(chart(newer, 8));
        await first;
        vi.mocked(Date.now).mockReturnValue(now + 3_600_001);
      }
      const second = await fetchHotList(id);
      held.resolve(chart(newer, 8));
      const initial = await first;
      const result = await fetchHotList(id);
      const expected = period === older ? newer : period;
      expect(initial[0].period).toBe(overlap && period === future ? future : newer);
      expect(second[0].period).toBe(overlap ? period : expected);
      expect(result[0]).toMatchObject({ period: expected, rating: period === older ? '8' : '6' });
      if (period === older) expect(result[0].retrieved).toBe(now);
      const rows = result.map(item => asWork(item, charts[6]));
      expect(!!rows[0].cachedRating).toBe(!overlap && period === older);
      expect(restoreChart(rows, { chart: 6, index: rows[1].key, offset: 1, period: newer }))
        .toEqual({ change: period === future, key: rows[period === future ? 0 : 1].key });
      expect(upstream.mock.calls.map(([url]) => new URL(String(url)).hostname))
        .toEqual(['primary.invalid', 'primary.invalid', '60s.viki.moe']);
    });
  }

  it('lets an in-flight same-edition refresh supersede a rejected stale fallback', async () => {
    const held = Promise.withResolvers<Response>();
    upstream.mockResolvedValueOnce(chart(newer, 6)).mockReturnValueOnce(held.promise)
      .mockResolvedValueOnce(chart(older, 5));
    await fetchHotList(id);
    vi.mocked(Date.now).mockReturnValue(now + 3_600_001);
    const refresh = fetchHotList(id);
    expect((await fetchHotList(id))[0]).toMatchObject({ period: newer, rating: '6', retrieved: now });
    held.resolve(chart(newer, 8));
    await refresh;
    const result = (await fetchHotList(id))[0];
    expect(result).toMatchObject({ period: newer, rating: '8', retrieved: now + 3_600_001 });
    expect(result.staleAt).toBeUndefined();
  });

  it.each(['edition-2', '2026-02-30', ''])('does not infer date order for %s', async period => {
    upstream.mockResolvedValueOnce(chart(newer, 8)).mockResolvedValueOnce(chart(period, 7));
    await fetchHotList(id);
    vi.mocked(Date.now).mockReturnValue(now + 3_600_001);
    expect((await fetchHotList(id))[0]).toMatchObject({ period, rating: '7' });
  });

  it('does not reset the saved position when only an older edition is available after restart', async () => {
    upstream.mockResolvedValueOnce(chart(older, 8));
    const rows = (await fetchHotList(id)).map(item => asWork(item, charts[6]));
    expect(restoreChart(rows, { chart: 6, index: rows[1].key, offset: 1, period: newer }))
      .toEqual({ change: false, key: rows[1].key });
  });
});

describe('hot list cancellation', () => {
  it.each(['headers', 'body'])('stops waiting for late %s, aborts transport and discards the body', async phase => {
    const pending = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    const cancel = vi.fn(() => cleanup.promise);
    const response = new Response(new ReadableStream({ cancel }));
    upstream.mockImplementationOnce(async () => {
      started.resolve();
      return phase === 'headers' ? pending.promise : response;
    }).mockResolvedValueOnce(chart(newer, 8));
    const client = new AbortController();
    const first = fetchHotList(id, client.signal).catch(error => error);
    await started.promise;
    await new Promise(resolve => setImmediate(resolve));
    expect(response.bodyUsed).toBe(phase === 'body');
    await fetchHotList(id);
    client.abort();
    try {
      expect(upstream.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(await Promise.race([first, new Promise(resolve => setImmediate(resolve))]))
        .toMatchObject({ name: 'AbortError' });
      pending.resolve(response);
      await new Promise(resolve => setImmediate(resolve));
      expect(cancel).toHaveBeenCalledOnce();
      expect((await fetchHotList(id))[0]).toMatchObject({ period: newer, rating: '8' });
      expect(upstream).toHaveBeenCalledTimes(2);
    } finally {
      pending.resolve(response);
      cleanup.resolve();
    }
  });

  it('ignores a late success after the upstream timeout and allows a new attempt', async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const late = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<void>();
    upstream.mockImplementationOnce(() => {
      started.resolve();
      return late.promise;
    }).mockResolvedValueOnce(chart(newer, 8));
    const first = fetchHotList(id).catch(error => error);
    await started.promise;
    deadline.abort(new DOMException('timeout', 'TimeoutError'));
    late.resolve(chart(older, 6));
    expect(await first).toMatchObject({ name: 'TimeoutError' });
    vi.mocked(AbortSignal.timeout).mockRestore();
    expect((await fetchHotList(id))[0].period).toBe(newer);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it('releases failed response bodies and does not retry after disconnect', async () => {
    const cancel = vi.fn();
    upstream.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status: 503 }));
    await expect(fetchHotList(id)).rejects.toThrow('503');
    expect(cancel).toHaveBeenCalledOnce();
    vi.stubEnv('60S_API_BASE', 'https://other.invalid');
    await expect(fetchHotList(id, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
