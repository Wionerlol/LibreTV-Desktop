import { expect, it } from 'vitest';
import { sameConfirmedEpisode, switchPosition } from './watch-transition';
import { mediaEvidence } from './viewing';

const proof = { title: '晴空 第一季', year: '2020', director: '甲' };
const evidence = (episodeLabel: string, changes = {}) =>
  mediaEvidence({ title: proof.title, proof: { ...proof, ...changes }, episodeLabel });
const old = evidence('S01E08');

it('takes the live clock both before and after preparing another source, including zero', () => {
  const video = { currentTime: 1390, readyState: 4 };
  expect(switchPosition(video)).toBe(1390);
  video.currentTime += 4;
  expect(switchPosition(video)).toBe(1394);
  video.currentTime = 0;
  expect(switchPosition(video)).toBe(0);
  video.currentTime = 1;
  expect(switchPosition(video)).toBe(1);
});

it('distinguishes the uninitialized decoder from a seek to zero after metadata', () => {
  expect(switchPosition(null)).toBeUndefined();
  expect(switchPosition({ currentTime: 0, readyState: 0 })).toBeUndefined();
  expect(switchPosition({ currentTime: NaN, readyState: 4 })).toBeUndefined();
  expect(switchPosition({ currentTime: 0, readyState: 1 })).toBe(0);
});

it.each(['S01E08', 's01e08', 'S01E8', '第1季第8集'])('accepts an equivalent confirmed episode %s in either direction', label => {
  expect(sameConfirmedEpisode(old, evidence(label))).toBe(true);
  expect(sameConfirmedEpisode(evidence(label), old)).toBe(true);
});

it('blocks ambiguous, different and malformed evidence on legacy replay', () => {
  for (const other of [
    evidence('第8集'), evidence('S02E08'), evidence('S01E09'), evidence('S01E08 预告'),
    evidence('S01E8', { director: '乙' }), evidence('第1季第8集', { cut: '导演剪辑版' }),
    evidence('S01E8', { year: '2022' }), evidence('S01E8', { year: undefined }),
    evidence('S01E8', { title: '晴空 第二季' }), '{}', '[', JSON.stringify([proof, ['S01E08']]),
  ]) {
    expect(sameConfirmedEpisode(old, other)).toBe(false);
    expect(sameConfirmedEpisode(other, old)).toBe(false);
  }
  expect(sameConfirmedEpisode(old, undefined)).toBe(false);
  expect(sameConfirmedEpisode(evidence('特别篇一'), evidence('特别篇二'))).toBe(false);
});
