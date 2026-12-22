import { expect, it } from 'vitest';
import { canRecover, failoverCandidates } from './player-failover';
import type { Viewing } from './viewing';

const binding = { work: 'A', season: 1, episode: 8, cut: 'theatrical' };
const a = { sourceKey: 'a', origin: '1', binding, timeline: 'confirmed' } as Viewing;
const b = { ...a, sourceKey: 'b', origin: '2' };

it('requires explicit matching work, season, episode, cut and timeline on enabled sources', () => {
  expect(failoverCandidates([a,b,b], '1', ['b'])).toEqual([b]);
  expect(failoverCandidates([a,b], '1', [])).toEqual([]);
  for (const change of [{work:'B'}, {season:2}, {episode:9}, {cut:'extended'}]) {
    expect(failoverCandidates([a, {...b, binding: {...binding, ...change}}], '1', ['b'])).toEqual([]);
  }
  for (const change of [{binding:null}, {binding:'auto' as const}, {timeline:'another'}]) {
    expect(failoverCandidates([a, {...b,...change}], '1', ['b'])).toEqual([]);
    expect(failoverCandidates([{...a,...change}, b], '1', ['b'])).toEqual([]);
  }
});

it('rejects offline, paused, seeking, ended, startup and still-progressing media', () => {
  const video = { currentTime: 1390, paused: false, ended: false, seeking: false };
  expect(canRecover(video, 1390, true)).toBe(true);
  expect(canRecover(video, 1390, false)).toBe(false);
  for (const change of [{paused:true},{ended:true},{seeking:true},{currentTime:1394},{currentTime:0}]) {
    expect(canRecover({...video,...change}, 1390, true)).toBe(false);
  }
  expect(canRecover({...video,currentTime:0}, 0, true)).toBe(false);
});
