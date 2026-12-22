import { describe, expect, it } from 'vitest';
import { planProgress, ratingOrder, rollover } from './backup';
import { planHistory } from './db';

describe('恢复前差异与空间保护', () => {
  it('合并新旧身份，重试与迟到的旧进度不覆盖现有记录', () => {
    const original = { sourceCode: 'film', vod_id: 1, playbackPosition: 1390, timestamp: 1 };
    const modern = { sourceKey: 'film', vodId: '1', playbackPosition: 1860, timestamp: 2 };
    const imported = planHistory([original, modern, null], []);
    expect(imported).toMatchObject({ invalid: 1, conflicts: 1 });
    expect(imported.accepted).toHaveLength(1);
    expect(imported.accepted[0].playbackPosition).toBe(1860);
    expect(planHistory([original, modern], imported.accepted)).toMatchObject({ accepted: [], existing: 1, conflicts: 1 });
    expect(planHistory([{ ...original, timestamp: 3 }], imported.accepted).accepted).toEqual([]);
  });

  it('分集进度只补缺，不用最远位置或导入日期决定重看中的进度', () => {
    const current = { key: 'drama_12_8', position: 120, duration: 2700, updatedAt: 2 };
    const another = { ...current, key: 'drama_12_9' };
    expect(planProgress([current, null, another, another, { ...current, position: 2300, updatedAt: 3 },
      { ...current, position: Infinity }], [current])).toEqual({
      accepted: [another], existing: 2, invalid: 2, conflicts: 1,
    });
  });

  it('轮转时保护升级前快照，空间不足不要删除唯一可用副本', () => {
    const point = { id: 'upgrade', at: 0, bytes: 100, content: 'ok' };
    const daily = Array.from({ length: 12 }, (_, i) => ({ ...point, id: String(i), at: i }));
    expect(rollover([point,...daily], { ...point, id: 'new' })).toEqual(['2','1','0']);
    expect(() => rollover([point], { ...point, id: 'new', bytes: 32 * 1024 * 1024 })).toThrow('空间不足');
  });

  it('不接受重复的评分平台', () => {
    expect(ratingOrder('["IMDb","IMDb","TMDB"]')).toEqual(['豆瓣','IMDb','TMDB']);
    expect(ratingOrder('["IMDb","豆瓣","TMDB"]')).toEqual(['IMDb','豆瓣','TMDB']);
  });
});
