import { afterEach, describe, expect, it, vi } from 'vitest';
import { consecutiveEpisodes, isDirectMedia, previewQueue } from './preview';

describe('preview queue', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('cancels stale frames on pointer movement, leave and playback pressure', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const frames: ((value: string) => void)[] = [];
    const render = vi.fn();
    const queue = previewQueue((_time, signal) => {
      signals.push(signal);
      return new Promise<string>(resolve => frames.push(resolve));
    }, render);
    queue.request(30);
    queue.request(300);
    await vi.advanceTimersByTimeAsync(200);
    expect(signals).toHaveLength(1);
    queue.request(1860);
    expect(signals[0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    frames[1]('new');
    frames[0]('old');
    await Promise.resolve();
    expect(render).toHaveBeenLastCalledWith(1860, 'ready', 'new');
    expect(render).not.toHaveBeenCalledWith(300, 'ready', 'old');
    queue.request(120);
    await vi.advanceTimersByTimeAsync(200);
    queue.request(120, true);
    expect(signals[2].aborted).toBe(true);
    expect(render).toHaveBeenLastCalledWith(120, 'unavailable');
    queue.request(150);
    queue.cancel();
    await vi.runAllTimersAsync();
    expect(signals).toHaveLength(3);
  });

  it('bounds retries to the current load and resets on success or reload', async () => {
    vi.useFakeTimers();
    const render = vi.fn();
    const decode = vi.fn((time: number) => time === 2 ? Promise.resolve('frame') : new Promise<string>(() => {}));
    const queue = previewQueue(decode, render, 100);
    for (const time of [1, 2, 3, 4, 5]) {
      queue.request(time);
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(decode).toHaveBeenCalledTimes(4);
    expect(render).toHaveBeenLastCalledWith(5, 'unavailable');
    previewQueue(decode, render).request(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(render).toHaveBeenLastCalledWith(2, 'ready', 'frame');
  });
});

it('selects native MP4 without treating HLS query parameters as extensions', () => {
  expect(isDirectMedia('https://example.test/clip.MP4?token=x')).toBe(true);
  expect(isDirectMedia('https://example.test/index.m3u8?clip=.mp4')).toBe(false);
});

it('requires an unbroken episode sequence in the same season and source', () => {
  const a = 'https://example.test/S01E08.m3u8';
  expect(consecutiveEpisodes(a, 'https://example.test/S01E09.m3u8')).toBe(true);
  for (const next of ['S01E07', 'S01E10', 'S02E09', 'special', '009']) {
    expect(consecutiveEpisodes(a, 'https://example.test/' + next + '.m3u8')).toBe(false);
  }
});

it('uses source labels when available and refuses gaps, specials, reverse order and season changes', () => {
  const pair = (labels: [string, string]) => consecutiveEpisodes('S01E01.mp4', 'S01E02.mp4', labels);
  expect(pair(['第8集', '第9集'])).toBe(true);
  expect(pair(['S1E08', 'S1E09'])).toBe(true);
  expect(pair(['第8集', '第10集'])).toBe(false);
  expect(pair(['第8集', '特别篇'])).toBe(false);
  expect(pair(['第8集', '第7集'])).toBe(false);
  expect(pair(['S1E08', 'S2E09'])).toBe(false);
});
