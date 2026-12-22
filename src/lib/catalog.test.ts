import { expect, it } from 'vitest';
import { asWork, charts, compareScores, matchRating, type Scores } from './catalog';

it('keeps equally numbered works and their ratings separate across providers', () => {
  const item = { id: '1', title: 'A', cover: '', rating: '8.2' };
  const film = asWork(item, charts[1]);
  const anime = asWork(item, charts[5]);
  expect(film.key).not.toBe(anime.key);
  expect(anime.scores).toEqual({ Bangumi: 8.2 });
});

it('only substitutes on confirmed absence, never a timeout or a low score', () => {
  const filter = { platform: '豆瓣', min: 8, rule: 'default' } as const;
  const missing = { 豆瓣: null, IMDb: 8.6 };
  expect(matchRating({ 豆瓣: 7.8, IMDb: 8.6 }, filter).status).toBe('excluded');
  expect(matchRating({ IMDb: 8.6 }, filter).status).toBe('pending');
  expect(matchRating(missing, filter).score?.platform).toBe('IMDb');
  expect(matchRating(missing, { ...filter, rule: 'strict' }).status).toBe('excluded');
  expect(matchRating({ IMDb: 8.6 }, { ...filter, rule: 'any' }).status).toBe('included');
});

it('retains primary, replacement and missing groups in both directions', () => {
  const rows: Scores[] = [{},{豆瓣: 9.7},{ IMDb: 8.6 },{ IMDb: 8.1 }];
  for (const asc of [true,false]) {
    const sorted = [...rows].sort((a,b) => compareScores(a,b,'IMDb',asc));
    expect(sorted.slice(2)).toEqual([rows[1], rows[0]]);
    expect(sorted[0].IMDb).toBe(asc ? 8.1 : 8.6);
  }
});
