import { episodeLabel, episodeNavigation } from './episode-label';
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

it('uses the same corrected next episode as playback, preserving the original source snapshot', () => {
  const episodes = Array.from({length:10}, (_,i) => ({
    url: 'https://sample.invalid/'+i, title: 'show', episodeLabel: 'S01E'+String(i+1).padStart(2,'0'),
    binding: {work:'show', season:1, episode:10-i, cut:'main'},
  }));
  const info = {videoInfo:{sourceKey:'s',sourceName:'S'}, episodes:episodes.map(e=>e.url),
    episodeInfo:episodes.map(ep=>({label:ep.episodeLabel}))};
  const bindings = episodes.map(ep=>ep.binding);
  for(let i=0;i<10;i++) {
    const navigation=episodeNavigation(info,i,bindings);
    expect(navigation.nextIndex).toBe(i>0 ? i-1 : undefined);
    expect(navigation.previous?.index).toBe(i<9 ? i+1 : undefined);
    expect(episodeLabel(i, episodes[i].episodeLabel,bindings[i])).toBe('S01E'+String(10-i).padStart(2,'0'));
  }
  const {next,nextIndex} = episodeNavigation(info,2,bindings);
  expect(nextIndex).toBe(1);
  expect(info.episodes[nextIndex!]).toBe(episodes[1].url);
  expect(next).toEqual({index:1,cross:false});
  const selected = nextSelection(episodes,2,3);
  expect(selected).toEqual([2,1,0]);
  expect(selected.map(i=>episodeLabel(i, episodes[i].episodeLabel,bindings[i]))).toEqual(['S01E08','S01E09','S01E10']);
  expect(planDownloads(episodes,selected,new Set([episodes[1].url])).filter(r=>!r.reason).map(r=>r.index)).toEqual([2,0]);
  expect(nextSelection(episodes.map((e,i)=>i===1?{...e,binding:null}:e),2,3)).toEqual([2]);
  expect(episodes[2].episodeLabel).toBe('S01E03');
});
