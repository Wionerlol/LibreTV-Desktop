import { expect, it } from 'vitest';
import { atSeasonEnd, episodeLabel, episodeLabelAt, stepEpisode } from './episode-label';

function list(...labels: string[]) {
  return { episodes: labels.map((_,i)=>'https://example.invalid/'+i),
    episodeInfo:labels.map(label=>({label})), videoInfo:{sourceKey:'a',sourceName:'a'} };
}

it('labels the actual episode after insertion and keeps unknown positions separate', () => {
  expect(episodeLabelAt(list('预告','第09集','08'),1)).toBe('第9集');
  expect(episodeLabelAt(list('预告','第09集','08'),2)).toBe('第8集');
  expect(episodeLabel(0,'剧透')).toBe('源第 1 项');
  expect(episodeLabel(1,'第9集',{work:'a',season:2,episode:1,cut:'a'})).toBe('S02E01');
  expect(episodeLabel(1,'第9集',null)).toBe('第9集');
});

it('orders a reversed list without skipping a sequence gap or duplicating an episode', () => {
  expect(stepEpisode(list('第9集','第8集','第7集'),1,1)).toEqual({index:0,cross:false});
  expect(stepEpisode(list('第9集','第8集','第7集'),1,-1)).toEqual({index:2,cross:false});
  expect(stepEpisode(list('1','3'),0,1)).toBeUndefined();
  expect(stepEpisode(list('1','2','2'),0,1)).toBeUndefined();
  expect(stepEpisode(list('1','2'),0,1,[null])).toBeUndefined();
  expect(stepEpisode(list('1','2'),0,1,[undefined,null])).toBeUndefined();
});

it('requires an explicit next season and skips extras', () => {
  expect(stepEpisode(list('S01E09','SP1','S02E01'),0,1)).toEqual({index:2,cross:true});
  expect(stepEpisode(list('S01E09','S01E11','S02E01'),0,1)).toBeUndefined();
  expect(stepEpisode(list('S01E09','S03E01'),0,1)).toBeUndefined();
  expect(stepEpisode(list('S01E09','S02E01','片花'),0,1)).toBeUndefined();
  expect(stepEpisode(list('S01E09','S02E01'),0,1,[undefined,null])).toBeUndefined();
});

it('only treats a unique complete positive sequence as an explicit season boundary', () => {
  expect(atSeasonEnd(list('S01E02','S01E01','SP1'),0,[])).toBe(true);
  expect(atSeasonEnd(list('S01E02','S01E01','SP1'),1,[])).toBe(false);
  expect(atSeasonEnd(list('S01E02','S01E01'),0,[undefined,null])).toBe(false);
  expect(atSeasonEnd(list('S01E03','S01E01'),0,[])).toBe(false);
  expect(atSeasonEnd(list('S01E02','S01E02'),0,[])).toBe(false);
});
