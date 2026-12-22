import { beforeEach, it, expect, vi } from 'vitest';
import {
  applyCorrection, exportViewing, linkEquivalent, listViewings, previewCorrection, restoreViewing,
  startViewing, undoCorrection, viewingDb, viewingSessions, viewingOrigin, viewingStatus,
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

function play(position: number, intent: 'resume' | 'trial' | 'rewatch', media: Parameters<typeof startViewing>[0] = input) {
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

it('links only the confirmed pair, restores the round offline, and preserves unlinks after backup',async()=>{
  const other = {...input,sourceKey:'other'};
  const a = await viewingOrigin(input), b = await viewingOrigin(other);
  await play(1390,'rewatch').detach();
  await linkEquivalent(a,b);
  expect(await startViewing(other).restore()).toBe(1390);
  const offline = {...other,episodeUrls:[other.mediaUrl]};
  const watch = play(1390.2,'resume',offline);
  for(let i=0;i<3550;i++){
    watch.video.currentTime+=0.2;
    watch.video.dispatchEvent(new Event('timeupdate'));
  }
  await watch.detach();
  expect(await startViewing(input).restore()).toBeCloseTo(2100.2);
  expect((await listViewings())[0].round).toBe((await listViewings())[1].round);
  const shared = await exportViewing();
  expect(shared.omitted).toBe(0);
  await viewingDb.rules.clear();
  await viewingDb.facts.clear();
  await restoreViewing(JSON.parse(JSON.stringify(shared)),false);
  await play(900,'trial').detach();
  expect(await startViewing(input).restore()).toBeCloseTo(2100.2);
  await applyCorrection(await previewCorrection([b],null));
  await expect(linkEquivalent(a,b)).rejects.toThrow('解绑');
  await restoreViewing(shared,false);
  expect(await startViewing(input).restore()).toBe(1390);
  expect(await startViewing(other).restore()).toBeCloseTo(2100.2);
});

it('restoring a historical position is read-only until that selected round actually plays',async()=>{
  await play(2300,'rewatch').detach();
  const old=(await listViewings())[0];
  await play(120,'rewatch').detach();
  const selected=startViewing(input,'resume',old.id);
  expect(await selected.restore()).toBe(2300);
  expect(await startViewing(input).restore()).toBe(120);
  const video=Object.assign(new EventTarget(),{currentTime:2300,duration:2700,paused:false,seeking:false,playbackRate:1});
  const detach=selected.attach(video as unknown as HTMLVideoElement,e=>{throw e;});
  video.currentTime+=0.1;
  video.dispatchEvent(new Event('timeupdate'));
  await detach();
  expect((await listViewings())[0]).toMatchObject({round:old.round,rewatchRound:true,main:true});
  expect(await startViewing(input).restore()).toBeCloseTo(2300.1);
});

it('refuses to align conflicting seasons or cuts and ignores delayed callbacks after detach',async()=>{
  const other={...input,sourceKey:'b'};
  await play(1350,'rewatch').detach();
  await play(50,'rewatch',other).detach();
  const a=await viewingOrigin(input), b=await viewingOrigin(other);
  const common={work:'同名',season:1,episode:8,cut:'剧场'};
  await applyCorrection(await previewCorrection([a],common));
  for (const bad of [{season:2},{episode:9},{cut:'加长'}]){
    await applyCorrection(await previewCorrection([b],{...common,...bad}));
    await expect(linkEquivalent(a,b)).rejects.toThrow('不同关联');
    expect(await startViewing(other).restore()).toBe(50);
    expect(await startViewing(input).restore()).toBe(1350);
  }
});

it('preserves gaps in correction previews and rejects a stale destination',async()=>{
  const urls=['one','two','three'];
  const a={...input,episodeUrls:urls,totalEpisodes:3,mediaUrl:'one'};
  const b={...a,mediaUrl:'three',episodeIndex:2};
  const c={...a,sourceKey:'other'};
  const target={work:'剧',season:2,episode:9,cut:'完整版'};
  await play(120,'rewatch',a).detach();
  await play(150,'rewatch',b).detach();
  await play(800,'rewatch',c).detach();
  await applyCorrection(await previewCorrection([await viewingOrigin(c)],target));
  const plan=await previewCorrection([await viewingOrigin(a),await viewingOrigin(b)],target,-1);
  expect(plan.changes[1].after).toMatchObject({episode:7});
  expect(plan.changes[0].aligned[0].position).toBe(800);
  await play(900,'rewatch',c).detach();
  await expect(applyCorrection(plan)).rejects.toThrow('重新核对');
  expect(await startViewing(a).restore()).toBe(120);
});

it('groups continuous aligned playback but not a new visit, different timeline, replay or trial',async()=>{
  await play(120,'rewatch').detach();
  const [old]=await listViewings();
  const next={...old,sourceKey:'b',timestamp:old.timestamp+5000,intent:'resume' as const,intervals:[[120,125] as [number,number]]};
  expect(viewingSessions([next,old])).toHaveLength(1);
  for(const change of [{timestamp:old.timestamp+7200000},{timeline:'other'},{intent:'rewatch' as const},
    {eligible:false,intent:'trial' as const},{round:'new'}]){
    expect(viewingSessions([{...next,...change},old])).toHaveLength(2);
  }
});

it('reconstructs corrected successors for old rows and respects detach, undo and backup',async()=>{
  const episodeUrls=['a','b','c'];
  const origins=[];
  for(const [episodeIndex,mediaUrl] of episodeUrls.entries()){
    const media={...input,episodeUrls,episodeIndex,mediaUrl,totalEpisodes:3,
      nextIndex:episodeIndex<2?episodeIndex+1:undefined};
    await play(120,'rewatch',media).detach();
    const origin=await viewingOrigin(media);
    origins.push(origin);
    await applyCorrection(await previewCorrection([origin],{work:'series',season:1,episode:3-episodeIndex,cut:'original'}));
  }
  const projected=async()=> (await listViewings()).map(row=>row.nextOrigin);
  expect(await projected()).toEqual([origins[1],origins[0],undefined]);
  const snapshot=await exportViewing();
  const change=await previewCorrection([origins[1]],null);
  await applyCorrection(change);
  await restoreViewing(snapshot,false);
  expect(await projected()).toEqual([undefined,undefined,undefined]);
  await undoCorrection(change.id);
  expect(await projected()).toEqual([origins[1],origins[0],undefined]);
});

it('commits the eligibility transition on short clips even before pause',async()=>{
  const video=Object.assign(new EventTarget(),{currentTime:0,duration:6,playbackRate:1,paused:false,seeking:false});
  const detach=startViewing(input).attach(video as unknown as HTMLVideoElement);
  for(let i=0;i<5;i++){
    video.currentTime+=0.25;
    video.dispatchEvent(new Event('timeupdate'));
  }
  expect(await startViewing(input).restore()).toBe(1.25);
  await detach();
});

it('isolates a reused media address on both restore and save, retaining both histories',async()=>{
  const seven={...input,episodeLabel:'S01E07'};
  const nine={...input,episodeLabel:'S01E09'};
  await play(960,'rewatch',seven).detach();
  expect(await startViewing(nine).restore()).toBe(0);
  await play(0.25,'resume',nine).detach();
  expect(await startViewing(seven).restore()).toBe(960);
  await play(1390,'rewatch',nine).detach();
  expect(await startViewing(nine).restore()).toBe(1390);
  expect(await startViewing(seven).restore()).toBe(960);
  expect((await listViewings()).filter(r=>r.main)).toHaveLength(2);
  expect(await startViewing({...nine,episodeLabel:'S02E09'}).restore()).toBe(0);
  expect(await startViewing({...nine,title:'另一作品'}).restore()).toBe(0);
  const backup=await exportViewing();
  expect(backup.facts).toHaveLength(3);
  expect(JSON.stringify(backup)).not.toContain('private');
});

it('preserves provider repairs and isolates changes in director, cut and year',async()=>{
  const info={...input,episodeLabel:'S01E03',proof:{director:'甲',year:'2020'}};
  await play(960,'rewatch',info).detach();
  const original=await viewingOrigin(info);
  await applyCorrection(await previewCorrection([original],{work:'电影',season:1,episode:8,cut:'原版'}));
  const repaired={...info,episodeLabel:'S01E08'};
  expect(await startViewing(repaired).restore()).toBe(960);
  for(const proof of [{director:'乙'},{year:'2021'},{cut:'导演剪辑版'}]){
    expect(await startViewing({...repaired,proof}).restore()).toBe(0);
  }
  await play(100,'trial',repaired).detach();
  await play(1300,'rewatch',repaired).detach();
  expect(await startViewing(info).restore()).toBe(1300);
  const snapshot=await exportViewing();
  expect(snapshot.facts).toHaveLength(3);
  expect(snapshot.facts.every(r=>r.proof?.director==='甲')).toBe(true);
  await viewingDb.facts.clear();
  await viewingDb.rules.clear();
  expect((await restoreViewing(snapshot,false)).invalid).toBe(0);
  expect(await startViewing(info).restore()).toBe(1300);
});

it('retains the verified regular release count when a special is present before the first check',async()=>{
  const media={...input,totalEpisodes:3,episodeLabel:'S03E02',episodeLabels:['S03E02','SP1','S03E01']};
  await play(1390,'rewatch',media).detach();
  expect((await exportViewing()).facts[0].regularCount).toBe(2);
  await play(1300,'rewatch',{...media,episodeLabels:['S03E02','预告片','S03E01']}).detach();
  expect((await listViewings())[0].regularCount).toBeUndefined();
});

it('rejects a stale download snapshot after a correction, preserving its previous facts',async()=>{
  await play(1390,'rewatch').detach();
  const origin=await viewingOrigin(input);
  const download={...input,expectedTimeline:origin,expectedOrigin:origin};
  expect(await startViewing(download).restore()).toBe(1390);
  const plan=await previewCorrection([origin],{work:'新归属',season:1,episode:4,cut:'另一剪辑'});
  await applyCorrection(plan);
  await expect(startViewing(download).restore()).rejects.toThrow('时间线');
  await undoCorrection(plan.id);
  expect(await startViewing(download).restore()).toBe(1390);
});

it('does not guess between directors if the provider later omits the distinguishing evidence',async()=>{
  const a={...input,proof:{director:'甲'}};
  const b={...input,proof:{director:'乙'}};
  await play(960,'rewatch',a).detach();
  await play(1390,'rewatch',b).detach();
  expect(await startViewing(input).restore()).toBe(0);
  await play(0.25,'resume',input).detach();
  expect(await startViewing(a).restore()).toBe(960);
  expect(await startViewing(b).restore()).toBe(1390);
});
