import { afterEach, expect, it, vi } from 'vitest';
import { api, onUnauthorized } from './client-api';
import { guardRequest } from './api-guard';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('keeps source search accessible during a metadata outage and still reports missing server configuration', async () => {
  vi.stubGlobal('window', new EventTarget());
  const notify = vi.fn();
  const unsubscribe = onUnauthorized(notify);
  try {
    vi.stubEnv('PASSWORD', '');
    const setup = guardRequest(new Request('https://app.invalid/api/douban'));
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: '资料暂时不可用' }, { status: 503 }))
      .mockResolvedValueOnce(setup)
      .mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal('fetch', fetch);
    await expect(api.searchWorks('样本')).rejects.toThrow('资料暂时不可用');
    expect(notify).not.toHaveBeenCalled();
    await expect(api.searchWorks('样本')).rejects.toThrow('服务器未配置密码');
    expect(notify.mock.calls[0][0].detail).toBe('setup');
    await expect(api.searchWorks('样本')).rejects.toThrow('需要登录');
    expect(notify).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
  }
});
