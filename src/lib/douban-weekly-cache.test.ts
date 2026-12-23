import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { asWork, charts, restoreChart } from './catalog';
import { fetchHotList } from './douban-weekly';

vi.mock('./ssrf', () => ({ checkUpstreamAllowed: async () => ({ ok: true }) }));

const id = 'douban_tv_chinese';
const older = '2026-12-07';
const newer = '2026-12-14';
function chart(period: string, rating: number) {
  return Response.json({ period, data: [1, 2, 3].map(id => ({ id, title: '作品' + id, cover: 'pic', rating })) });
}

const upstream = vi.fn<typeof fetch>();
let now = Date.now();
beforeEach(() => {
  // Expire the previous scenario's cache, but keep concurrent requests in the same millisecond.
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
