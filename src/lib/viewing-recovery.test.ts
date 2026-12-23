import { beforeEach, expect, it, vi } from 'vitest';
import { inspectEpisodes } from './catalog-playback';
import {
  applyCorrection, exportViewing, linkEquivalent, listViewings, mediaDigest, previewCorrection, removeViewing, resolveMediaOrigin,
  restoreViewing, startViewing, undoCorrection, viewingDb, viewingOrigin,
  type Input,
} from './viewing';

vi.mock('dexie', () => {
  class Table {
    rows = new Map<string, unknown>();
    get(key: string) { return structuredClone(this.rows.get(key)); }
    delete(key: string) { this.rows.delete(key); }
    bulkGet(keys: string[]) { return keys.map(key => this.get(key)); }
    put(row: { id?: string; origin: string }) { this.rows.set(row.id ?? row.origin, structuredClone(row)); }
    add(row: { id?: string; origin: string }) { this.put(row); }
    toArray() { return structuredClone([...this.rows.values()]); }
    clear() { this.rows.clear(); }
  }
  return { default: class {
    facts = new Table();
    rules = new Table();
    version() { return { stores() {} }; }
    async transaction(...args: (() => unknown)[]) { return args.at(-1)!(); }
  } };
});

it.each([false,true])('guards a confirmed paused switch when the address is reused (backup restore %s)', async reimport => {
  const original = media(8);
  const target = { ...original, sourceKey:'alt', vodId:'2' };
  const from = await viewingOrigin(original);
  const to = await viewingOrigin(target);
  await play(original, 1390);
  await linkEquivalent(from, to, target);
  const paused = Object.assign(new EventTarget(), {
    currentTime:1390, paused:true, duration:2700, playbackRate:1, seeking:false,
  });
  const detach = startViewing(target).attach(paused as unknown as HTMLVideoElement, error => { throw error; });
  await detach();
  const backup = await exportViewing();
  expect(backup.facts).toHaveLength(1);
  expect(backup.omitted).toBe(0);
  if (reimport) {
    await reset();
    expect(await importBackup(backup)).toEqual({ added:3, existing:0, invalid:0, conflicts:0 });
  }
  expect(await resolveMediaOrigin(target)).toBe(to);
  expect(await startViewing(target).restore()).toBe(1390);
  const changed = [
    { ...target, episodeLabel:'S01E09' },
    { ...target, episodeLabel:'S02E08' },
    { ...target, proof:{ ...target.proof, director:'乙' } },
    { ...target, proof:{ ...target.proof, cut:'加长版' } },
  ];
  for (const replacement of changed) {
    expect(await resolveMediaOrigin(replacement)).not.toBe(to);
    expect(await startViewing(replacement).restore()).toBe(0);
    await play(replacement, 240);
    expect(await startViewing(original).restore()).toBe(1390);
    expect(await startViewing(target).restore()).toBe(1390);
  }
});

it('preserves old confirmations without using an unplayed address as evidence', async () => {
  const original = media(8);
  const target = { ...original, sourceKey:'alt', vodId:'2' };
  const from = await viewingOrigin(original);
  const to = await viewingOrigin(target);
  await play(original, 1390);
  await linkEquivalent(from,to,target);
  const backup = await exportViewing();
  for (const rule of backup.rules)
    for (const revision of rule.revisions) delete revision.confirmedMedia;
  await reset();
  expect((await importBackup(backup)).added).toBe(3);
  expect(await startViewing(target).restore()).toBe(0);
  expect(await startViewing(original).restore()).toBe(1390);
});

it('requires media evidence before confirming an unplayed source', async () => {
  const original = media(8);
  const target = { ...original, sourceKey:'alt', vodId:'2', proof:{title}, episodeLabel:undefined };
  await play(original,1390);
  expect(await linkEquivalent(await viewingOrigin(original),await viewingOrigin(target),target)).toBe(false);
  expect(await viewingDb.rules.toArray()).toHaveLength(0);
  expect(await startViewing(target).restore()).toBe(0);
  expect(await startViewing(original).restore()).toBe(1390);
});

const sourceKey = 'src';
const vodId = '1';
const title = '晴空 第一季';
const cut = '原版';
const urls = Array.from({ length: 8 }, (_, i) => 'clip-' + (i + 1));
const label = (n: number) => 'S01E' + String(n).padStart(2, '0');
function media(episode: number, addresses = urls, director = '甲'): Input {
  const episodeIndex = episode - 1;
  return {
    sourceKey, vodId, title, pic: '', episodeIndex, totalEpisodes: addresses.length,
    episodeLabel: label(episode), proof: { title, year: '2020', director },
    mediaUrl: addresses[episodeIndex], episodeUrls: addresses,
  };
}

async function play(input: Input, position: number, mode: 'rewatch' | 'trial' = 'rewatch') {
  const video = Object.assign(new EventTarget(), {
    currentTime: position - 0.2, paused: false, duration: 2700, playbackRate: 1, seeking: false,
  });
  const detach = startViewing(input, mode).attach(video as unknown as HTMLVideoElement, error => { throw error; });
  video.currentTime = position;
  video.dispatchEvent(new Event('timeupdate'));
  await detach();
}

async function reset() {
  await viewingDb.facts.clear();
  await viewingDb.rules.clear();
}

async function importBackup(backup: Awaited<ReturnType<typeof exportViewing>>) {
  const copy = JSON.parse(JSON.stringify(backup));
  const preview = await restoreViewing(copy, true);
  expect(await restoreViewing(copy, false)).toEqual(preview);
  return preview;
}

beforeEach(reset);

it.each(['kept', 'delete', 'undo', 'reimport', 'new address', 'change director'] as const)(
  'keeps the eighth episode at 35:00 after address reuse with %s', async variant => {
    const third = media(3);
    const eighth = media(8);
    const a = await viewingOrigin(third);
    const b = await viewingOrigin(eighth);
    for (const [input, origin, position] of [[third, a, 1390], [eighth, b, 2100]] as const) {
      await play(input, position);
      await applyCorrection(await previewCorrection([origin], { work: title, season: 1, episode: 8, cut }));
    }
    const old = (await listViewings()).find(row => row.origin === a)!;
    const before = await exportViewing();
    if (variant !== 'kept') {
      const removed = await removeViewing(old.id, old.sequence);
      const deleted = await exportViewing();
      expect(deleted.facts.some(row => row.id === old.id)).toBe(false);
      expect(deleted.rules.find(rule => rule.origin === a)).toEqual({
        ...before.rules.find(rule => rule.origin === a), sourceState: 'removed',
      });
      if (variant === 'undo') await viewingDb.facts.add(removed);
      if (variant === 'reimport') {
        await reset();
        expect((await importBackup(deleted)).invalid).toBe(0);
      }
    }
    const episodes = [...urls, variant === 'new address' ? 'clip-9' : third.mediaUrl];
    episodes[2] = 'third-new';
    const director = variant === 'change director' ? '乙' : '甲';
    const [ninth] = (await inspectEpisodes(sourceKey, vodId, {
      episodes, videoInfo: { sourceKey, sourceName: '样本', title, year: '2020', director },
      episodeInfo: episodes.map((_, i) => ({ label: label(i + 1) })),
    })).slice(8);
    const input = media(9, episodes, director);
    expect(ninth.reused).toBe(variant !== 'new address');
    expect(ninth.origin).not.toBe(a);
    expect(ninth.origin).not.toBe(b);
    expect(await startViewing(input).restore()).toBe(0);
    await play(input, 240, 'trial');
    expect(await resolveMediaOrigin(input)).toBe(ninth.origin);
    expect(await startViewing(eighth).restore()).toBe(2100);
  },
);

it('sets aside old address-only rules whose viewing was deleted before upgrade', async () => {
  const third = media(3);
  await play(third, 1390);
  const [row] = await listViewings();
  await applyCorrection(await previewCorrection([row.origin], { work: title, season: 1, episode: 8, cut }));
  await viewingDb.facts.delete(row.id);
  const released = [...urls, third.mediaUrl];
  released[2] = 'third-new';
  const ninth = media(9, released);
  expect(await resolveMediaOrigin(ninth)).not.toBe(row.origin);
  expect(await startViewing(ninth).restore()).toBe(0);
});

it('does not inherit a removed rule when a replacement address identity is reused again', async () => {
  const original = media(3);
  const moved = [...urls];
  [moved[2], moved[7]] = [moved[7], moved[2]];
  const replacement = media(8, moved);
  await play(original, 1390);
  await play(replacement, 2100);
  const [row] = await listViewings();
  expect(row.origin).not.toBe(await viewingOrigin(original));
  await applyCorrection(await previewCorrection([row.origin], { work: title, season: 1, episode: 8, cut }));
  await removeViewing(row.id, row.sequence);
  const backup = await exportViewing();
  await reset();
  expect((await importBackup(backup)).invalid).toBe(0);
  expect(await resolveMediaOrigin(replacement)).not.toBe(row.origin);
  expect(await startViewing(replacement).restore()).toBe(0);
  expect(await startViewing(original).restore()).toBe(1390);
});

it('imports an independently corrected position after a smaller backup from the same address', async () => {
  const old = media(3);
  const moved = [...urls];
  [moved[2], moved[7]] = [moved[7], moved[2]];
  const repaired = media(8, moved);
  await play(old, 1390);
  const [three] = await listViewings();
  const target = { work: title, season: 1, episode: 4, cut };
  const edit = await previewCorrection([three.origin], target);
  await applyCorrection(edit);
  await undoCorrection(edit.id);
  const first = await exportViewing();

  const align = await previewCorrection([three.origin], { ...target, episode: 8 });
  await applyCorrection(align);
  await play(repaired, 2100);
  await undoCorrection(align.id);
  const [eight] = await listViewings();
  expect(eight.origin).not.toBe(three.origin);
  await applyCorrection(await previewCorrection([eight.origin], null));
  const full = await exportViewing();
  for (const batched of [false, true]) {
    await reset();
    if (batched) expect((await importBackup(first)).added).toBe(2);
    expect(await importBackup(full)).toEqual({
      added: batched ? 2 : 4, existing: batched ? 2 : 0, invalid: 0, conflicts: 0,
    });
    expect(await importBackup(full)).toEqual({ added: 0, existing: 4, invalid: 0, conflicts: 0 });
    expect((await listViewings()).find(row => row.origin === eight.origin)).toMatchObject({
      binding: null, eligible: true, playbackPosition: 2100,
    });
    expect(await startViewing(old).restore()).toBe(1390);
    expect(await startViewing(repaired).restore()).toBe(2100);
  }
});

async function replayLegacy(input: Input, seconds: number) {
  const clock = vi.spyOn(performance,'now').mockReturnValue(1000);
  try {
    const video = Object.assign(new EventTarget(), {
      currentTime:1390, paused:false, duration:2700, playbackRate:1, seeking:false,
    });
    const detach = startViewing({...input,legacyPosition:true}).attach(video as unknown as HTMLVideoElement,error=>{throw error;});
    for (const delta of [seconds/2,seconds]) {
      clock.mockReturnValue(1000+delta*1000);
      video.currentTime = 1390+delta;
      video.dispatchEvent(new Event('timeupdate'));
    }
    await detach();
  } finally { clock.mockRestore(); }
}

it('keeps sustained playback from a legacy position when no modern round exists', async () => {
  const input = media(8);
  await replayLegacy(input,480);
  expect(await startViewing(input).restore()).toBe(1870);
  expect((await listViewings())[0]).toMatchObject({ intent:'resume', main:true, rewatchRound:false });
});

it.each([1,359,360,480])('keeps a legacy replay of %i seconds out of the current rewatch round', async seconds => {
  const input = media(8);
  await play(input,1390);
  const [old] = await listViewings();
  await play(input,120);
  const [active] = await listViewings();
  await replayLegacy(input,seconds);
  const backup = await exportViewing();
  await reset();
  await importBackup(backup);
  const [replay,main,prior] = await listViewings();
  expect(replay).toMatchObject({ playbackPosition:1390+seconds, intent:'trial', eligible:false, rewatchRound:false });
  expect(replay.round).not.toBe(active.round);
  expect(main).toMatchObject({id:active.id,main:true,playbackPosition:120});
  expect(prior).toMatchObject({id:old.id,main:false,playbackPosition:1390});
  expect(await startViewing(input).restore()).toBe(120);
  expect(await startViewing(input,'resume',old.id).restore()).toBe(1390);
});

it.each(['S01E08','S01E8','第1季第8集'])('preserves a paused switch across equivalent labels starting with %s', async episodeLabel => {
  const original = media(8);
  const target = { ...original, sourceKey:'alt', vodId:'2', episodeLabel };
  await play(original,1390);
  const to = await viewingOrigin(target);
  await linkEquivalent(await viewingOrigin(original),to,target);
  const saved = await exportViewing();
  await reset();
  await importBackup(saved);
  for (const label of ['S01E08','S01E8','第1季第8集','S1 E008']) {
    const equivalent = {...target,episodeLabel:label};
    expect(await resolveMediaOrigin(equivalent)).toBe(to);
    expect(await startViewing(equivalent).restore()).toBe(1390);
  }
  for (const label of ['S02E08','S01E09','第8集','S01E08 导演剪辑版','S01E08-09',undefined]) {
    const other = {...target,episodeLabel:label};
    expect(await resolveMediaOrigin(other)).not.toBe(to);
    expect(await startViewing(other).restore()).toBe(0);
  }
  expect(await startViewing(original).restore()).toBe(1390);
});

it('still recognizes a pre-upgrade confirmation with the exact unpadded source label', async () => {
  const original = media(8);
  const target = { ...original, sourceKey:'alt', vodId:'2', episodeLabel:'S01E8' };
  await play(original,1390);
  const to = await viewingOrigin(target);
  await linkEquivalent(await viewingOrigin(original),to,target);
  const saved = await exportViewing();
  const confirmation = saved.rules.find(rule=>rule.origin===to)!.revisions.at(-1)!;
  confirmation.confirmedMedia = await mediaDigest(JSON.stringify([target.proof,target.episodeLabel]));
  await reset();
  await importBackup(saved);
  expect(await startViewing(target).restore()).toBe(1390);
  expect(await startViewing({...target,proof:{...target.proof,director:'乙'}}).restore()).toBe(0);
});

it('chains paused same-cut switches only through a verified intermediate address', async () => {
  const a = media(8);
  const b = {...a,sourceKey:'b'};
  const c = {...a,sourceKey:'c'};
  const [from,via,to] = await Promise.all([a,b,c].map(x=>viewingOrigin(x)));
  await play(a,1390);
  await linkEquivalent(from,via,b);
  await expect(linkEquivalent(via,to,c,{...b,episodeLabel:'S02E08'})).rejects.toThrow();
  await expect(linkEquivalent(via,to,c,b)).resolves.toBe(true);
  await expect(linkEquivalent(via,from,a,b)).resolves.toBe(true);
  expect(await startViewing(c).restore()).toBe(1390);
  expect(await listViewings()).toHaveLength(1);
});
