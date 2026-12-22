import { expect, it } from 'vitest';
import { arrangeCards, libraryCards, pendingUpdates, listCards, matchCard, moveCards, type Card } from './library-wall-model';
import type { Viewing } from '@/lib/viewing';

const cards: Card[] = ['a', 'b', 'c'].map((id, i) => ({
  id, title: id, added: i, playing: false, completed: false, watchedCount: 0,
  want: true, score: [8.2, 8.9, undefined][i], platform: '豆瓣', removed: i === 1,
}));
it('updates smart rules independently from converted membership and excludes hidden and unknown ratings', () => {
  const smart = { title: '高分', id: '1', members: [], rule: JSON.stringify({ tab: '想看', score: 8 }) };
  const members = listCards(cards, smart).map(card => card.id);
  expect(members).toEqual(['a']);
  const changed = cards.map(card => ({ ...card, want: false }));
  expect(listCards(changed, smart)).toEqual([]);
  expect(listCards(changed, { ...smart, rule: undefined, members }).map(card => card.id)).toEqual(['a']);
  expect(matchCard(cards[1], { tab: '想看' })).toBe(true);
});
it('retains manual order after sorting and preserves relative order of moves', () => {
  const order = ['b', 'c', 'a'];
  expect(arrangeCards(cards, order, '评分/desc').map(card => card.id)).toEqual(['b', 'a', 'c']);
  expect(arrangeCards(cards, order, '自定义').map(card => card.id)).toEqual(order);
  expect(moveCards(order, ['a', 'c'], 'b')).toEqual(['c', 'a', 'b']);
  expect(moveCards(order, ['b'], 'a', true)).toEqual(['c', 'a', 'b']);
  expect(moveCards(order, ['a', 'b'], 'c', true)).toEqual(['c', 'b', 'a']);
  expect(moveCards(order, ['b'], 'b', true)).toBe(order);
  expect(order).toEqual(['b', 'c', 'a']);
});
it('keeps trial history off the wall and deduplicates multiple main episodes', () => {
  const row = { main: true, sourceKey: 'x', vodId: '1', title: '剧', timestamp: 10 } as Viewing;
  const data = { entries: {}, lists: [] };
  expect(libraryCards([row], data)).toEqual([]);
  expect(libraryCards([{ ...row, sustained: true }, { ...row, sustained: true, episodeIndex: 2 }], data)).toHaveLength(1);
});

it('counts one watched timeline once even with marks and multiple sources', () => {
  const a = { origin:'a', timeline:'same', watched:true, sourceKey:'x', vodId:'1', main:true,
    sustained:true, sharedWork:'show', episodeLabel:'第8集', playbackPosition:1390 } as Viewing;
  const other = { ...a, main:false, sourceKey:'y', origin:'b' };
  const [card] = libraryCards([a,other], {entries:{show:{title:'剧',added:1,episodeMarks:{a:true,b:true}}},lists:[]});
  expect(card.watchedCount).toBe(1);
});

it('preserves new episode counts on open, decreases only on completion, keeps following', () => {
  const show = {title:'剧',added:1,follow:true,latest:10,updateOrigins:['nine','ten']};
  const nine = {main:true,origin:'nine',timeline:'nine',sharedWork:'show',watched:false,totalEpisodes:10} as Viewing;
  const ten = {...nine,origin:'ten',timeline:'ten'};
  const read = (rows:Viewing[]) => libraryCards(rows,{entries:{show},lists:[]})[0];
  const done = {...nine,watched:true};
  expect(pendingUpdates(read([]))).toBe(2);
  expect(pendingUpdates(read([nine]))).toBe(2);
  expect(pendingUpdates(read([ten,done]))).toBe(1);
  const caughtUp = read([{...ten,watched:true},done]);
  expect(pendingUpdates(caughtUp)).toBe(0);
  expect(caughtUp.follow).toBe(true);
  expect(pendingUpdates({...read([nine]),ignored:10})).toBe(0);
});
