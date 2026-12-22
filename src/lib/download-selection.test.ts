import { expect, it } from 'vitest';
import { nextSelection, planDownloads } from './download-selection';

it('uses a fixed range even if a member is already saved or missing', () => {
  const episodes = Array.from({ length: 12 }, (_, i) => ({ title: String(i + 1), url: 'media-' + i }));
  const selected = nextSelection(episodes, 7, 3);
  const plan = planDownloads(episodes, selected, new Set(['media-8']));
  expect(plan.map(row => row.episode.title)).toEqual(['8', '9', '10']);
  expect(plan.filter(row => !row.reason).map(row => row.index)).toEqual([7, 9]);
  expect(planDownloads(episodes, [], new Set())).toEqual([]);
  expect(nextSelection([{ ...episodes[0], watched: true }, episodes[1]], 0, 3)).toEqual([1]);
});

it('selects the next real episode numbers in playback order after a reverse insertion',()=>{
  const episodes=['第10集','预告','第9集','第8集'].map((episodeLabel,i)=>({url:String(i),title:episodeLabel,episodeLabel}));
  const selection=nextSelection(episodes,3,3);
  expect(selection).toEqual([3,2,0]);
  expect(planDownloads(episodes,selection,new Set(['2'])).filter(x=>!x.reason).map(x=>x.index)).toEqual([3,0]);
  expect(nextSelection([...episodes,episodes[2]],3,3)).toEqual([3]);
  expect(nextSelection(episodes,1,3)).toEqual([]);
});
