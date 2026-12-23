import { expect, it, vi } from 'vitest';
import { liveSession, liveStartupError, liveStatus, releaseVideo } from './live-session';

it('连续切台中的旧回调与旧代理请求不能重获播放权', async () => {
  const play = vi.fn();
  function ready(current: () => boolean, title: string) {
    return Promise.resolve().then(() => {
      if (current()) play(title);
    });
  }
  const a = liveSession();
  const b = liveSession();
  const c = liveSession();
  const obsoleteA = ready(a.attempt(), 'A');
  a.close();
  const obsoleteB = ready(b.attempt(), 'B');
  b.close();
  const direct = ready(c.attempt(), 'C 直连');
  const fallback = ready(c.attempt(), 'C 代理');
  await Promise.all([fallback, obsoleteB, obsoleteA, direct]);
  expect(play.mock.calls).toEqual([['C 代理']]);
});

it('会话关闭使尚未起播的最后频道及其重试失效', () => {
  const channel = liveSession();
  const ready = channel.attempt();
  expect(ready()).toBe(true);
  channel.close();
  channel.close();
  expect(ready()).toBe(false);
  expect(channel.attempt()()).toBe(false);
  expect(channel.active()).toBe(false);
});

it('先静音，再停止播放并解除流地址', () => {
  const order: string[] = [];
  const video = {
    muted: false,
    pause() { expect(this.muted).toBe(true); order.push('pause'); },
    removeAttribute(name: string) { order.push(name); },
    load() { order.push('load'); },
  };
  releaseVideo(video as unknown as HTMLVideoElement);
  expect(order).toEqual(['pause', 'src', 'load']);
});

it('区分断网、授权失效与地址过期', () => {
  expect(liveStatus(false, 403)).toContain('断开');
  expect(liveStatus(true, 403)).toContain('授权');
  expect(liveStatus(true, 410)).toContain('地址');
  expect(liveStatus(true, 502)).toBeUndefined();
});

it.each([401, 403, 404, 410])('起播超时保留更具体的 HTTP %d 提示', status => {
  const error = liveStatus(true, status)!;
  expect(error).toBeTruthy();
  expect(liveStartupError(error, true)).toBe(error);
});

it('没有起播错误时仍提示断网或加载超时', () => {
  expect(liveStartupError('', false)).toContain('断开');
  expect(liveStartupError('', true)).toContain('超时');
});
