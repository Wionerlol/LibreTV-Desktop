import { expect, it } from 'vitest';
import { bufferingWatch, canRecoverStartup, canRecover, failoverCandidates } from './player-failover';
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

it('allows a confirmed shared timeline only within its original work until detached', () => {
  const left = { ...a, binding: 'auto' as const, sharedWork: 'x' };
  const right = { ...b, binding: 'auto' as const, sharedWork: 'x' };
  expect(failoverCandidates([left,right], '1', ['b'])).toEqual([right]);
  for (const change of [{sharedWork:'y'},{sharedWork:undefined},{binding:null},{timeline:'another'}]) {
    expect(failoverCandidates([left,{...right,...change}], '1', ['b'])).toEqual([]);
  }
});

it('reports repeated distinct waits once, never counting startup, offline, seeking or a single burst', () => {
  const watch = bufferingWatch();
  const v = { currentTime: 123, paused: false, ended: false, seeking: false };
  expect(watch({...v,currentTime:0}, true,0)).toBe(false);
  expect(watch({...v,seeking:true}, true,3000)).toBe(false);
  expect(watch(v,false,6000)).toBe(false);
  expect(watch(v,true,9000)).toBe(false);
  expect(watch(v,true,9100)).toBe(false);
  expect(watch(v,true,12000)).toBe(false);
  expect(watch(v,true,75000)).toBe(false);
  expect(watch(v,true,78000)).toBe(false);
  expect(watch(v,true,81000)).toBe(true);
  expect(watch(v,true,85000)).toBe(false);
});

it('distinguishes exhausted startup failures from playable paused media and lost connections', () => {
  const video = {error:null, readyState:0, seeking:false, ended:false, currentTime:0};
  expect(canRecoverStartup(video,true,false)).toBe(true);
  expect(canRecoverStartup({...video,readyState:3},true,false)).toBe(false);
  expect(canRecoverStartup({...video,seeking:true},true,false)).toBe(false);
  expect(canRecoverStartup(video,false,false)).toBe(false);
  expect(canRecoverStartup(null,true,true)).toBe(true);
  expect(canRecoverStartup(null,true,false)).toBe(false);
  expect(canRecoverStartup(null,false,true)).toBe(false);
});

it('preserves a deliberate switch while paused without enabling automatic failover', () => {
  const video = { currentTime: 1390, paused: true, ended: false, seeking: false };
  expect(canRecover(video, 1390, true)).toBe(false);
  expect(canRecover(video, 1390, true, true)).toBe(true);
  expect(canRecover(video, 1390, false, true)).toBe(false);
  for (const change of [{ended:true}, {seeking:true}, {currentTime:0}]) {
    expect(canRecover({...video,...change}, 1390, true, true)).toBe(false);
  }
});
