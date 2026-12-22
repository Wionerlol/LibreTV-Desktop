import { beforeEach, it, expect, vi } from 'vitest';
import {
  applyCorrection, exportViewing, listViewings, previewCorrection, restoreViewing,
  startViewing, undoCorrection, viewingDb, viewingOrigin, viewingStatus,
} from './viewing';

vi.mock('dexie', () => {
  class Table {
    rows = new Map();
    get(key: string) { return structuredClone(this.rows.get(key)); }
    bulkGet(keys: string[]) { return keys.map(k => this.get(k)); }
    put(row: { id?: string; origin: string }) { this.rows.set(row.id ?? row.origin, structuredClone(row)); }
    add(row: { id?: string; origin: string }) { this.put(row); }
    toArray() { return structuredClone([...this.rows.values()]); }
    where() { return { equals: (origin: string) => ({ count: () => this.toArray().filter(r => r.origin === origin).length }) }; }
    clear() { this.rows.clear(); }
  }
  return { default: class {
    facts = new Table();
    rules = new Table();
    version() { return { stores() {} }; }
    async transaction(...args: (() => unknown)[]) { return args.at(-1)!(); }
  } };
});

const input = { sourceKey: 'src', vodId: 'id', title: '电影', episodeIndex: 0, totalEpisodes: 2,
  mediaUrl: 'episode-b?private=token', episodeUrls: ['episode-b?private=token', 'episode-a'] };

beforeEach(async () => {
  await viewingDb.facts.clear();
  await viewingDb.rules.clear();
});

it('recognizes a moved episode but isolates reused indices, different providers and ambiguous duplicates', async () => {
  const origin = await viewingOrigin(input);
  const next = { ...input, episodeUrls: ['episode-c', ...input.episodeUrls], totalEpisodes: 3 };
  expect(await viewingOrigin({ ...next, episodeIndex: 1 })).toBe(origin);
  expect(await viewingOrigin({ ...next, mediaUrl: 'episode-c' })).not.toBe(origin);
  expect(await viewingOrigin({ ...input, sourceKey: 'other' })).not.toBe(origin);
  expect(await viewingOrigin({ ...input, episodeUrls: [input.mediaUrl, input.mediaUrl] })).not.toBe(origin);
});

it('counts unique played ranges, never the skipped gap or duplicate interval', () => {
  expect(viewingStatus([[0,120]],7200,120).sustained).toBe(false);
  expect(viewingStatus([[0,180]],300,180)).toEqual({ sustained: true, watched: false });
  expect(viewingStatus([[0,120],[0,120],[2640,2700]],2700,2700).watched).toBe(false);
  expect(viewingStatus([[0,2520]],2700,2520).watched).toBe(true);
});

function play(position: number, intent: 'resume' | 'trial' | 'rewatch', media = input) {
  const video = Object.assign(new EventTarget(), {
    currentTime: position - 0.2, paused: false, duration: 2700, playbackRate: 1, seeking: false,
  });
  const detach = startViewing(media, intent).attach(video as unknown as HTMLVideoElement, e => { throw e; });
  video.currentTime = position;
  video.dispatchEvent(new Event('timeupdate'));
  return { detach, video };
}

it('retains both rounds and trial, discards late callbacks and failed restarts', async () => {
  const first = play(2300, 'rewatch');
  const second = play(120, 'rewatch');
  first.video.currentTime += 0.1;
  first.video.dispatchEvent(new Event('timeupdate'));
  await first.detach();
  await second.detach();
  await play(900, 'trial').detach();
  startViewing(input, 'rewatch');
  expect(await startViewing(input).restore()).toBe(120);
  expect((await listViewings()).map(r => r.playbackPosition).sort()).toEqual([120,2300,900]);
});

it('preserves single exceptions during bulk offset and undo, imports once without overwriting newer progress', async () => {
  const other = { ...input, episodeIndex: 1, mediaUrl: 'episode-a' };
  await play(1390, 'rewatch').detach();
  await play(100, 'rewatch', other).detach();
  const a = await viewingOrigin(input);
  const b = await viewingOrigin(other);
  const target = { work: 'series', season: 2, episode: 3, cut: 'original' };
  await applyCorrection(await previewCorrection([a], null));
  const bulk = await previewCorrection([a,b], target,-1);
  expect(bulk.changes[0].exception).toBe(true);
  await applyCorrection(bulk);
  expect((await listViewings()).find(r => r.origin === b)?.binding).toEqual({ ...target, episode: 2 });
  const backup = await exportViewing();
  expect(JSON.stringify(backup)).not.toContain('private');
  await applyCorrection(await previewCorrection([b], null));
  expect(await undoCorrection(bulk.id)).toBe(0);
  await play(1860, 'rewatch').detach();
  expect((await restoreViewing(backup,true)).conflicts).toBe(1);
  await restoreViewing(backup,false);
  expect((await restoreViewing(backup,false)).added).toBe(0);
  expect(await startViewing(input).restore()).toBe(1860);
  expect((await listViewings()).every(r => r.binding === null)).toBe(true);
});

it('preserves origin, playback, correction and backup on HTTP without secure-context APIs', async () => {
  const expected = await viewingOrigin(input);
  const getRandomValues = crypto.getRandomValues.bind(crypto);
  vi.stubGlobal('crypto', { getRandomValues });
  try {
    expect(await viewingOrigin(input)).toBe(expected);
    await play(1234, 'rewatch').detach();
    await play(99, 'trial').detach();
    await applyCorrection(await previewCorrection([expected], null));
    const backup = await exportViewing();
    expect(backup.omitted).toBe(0);
    expect(backup.facts).toHaveLength(2);
    expect(backup.rules).toHaveLength(1);
    expect(await startViewing(input).restore()).toBe(1234);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(await startViewing(input).restore()).toBe(1234);
});
