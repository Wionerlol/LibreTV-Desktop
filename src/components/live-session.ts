// Each async decoder setup belongs to one selection and one transport attempt.
// Invalidate before releasing an engine: destroy() can itself emit callbacks.
export function liveSession() {
  let attempt = 0;
  let closed = false;
  return {
    attempt() {
      const id = ++attempt;
      return () => !closed && attempt === id;
    },
    close() {
      closed = true;
      attempt++;
    },
    active: () => !closed,
  };
}

export function releaseVideo(video: HTMLVideoElement) {
  video.muted = true;
  video.pause();
  video.removeAttribute('src');
  video.load();
}

export function liveStatus(online: boolean, code?: number) {
  if (!online) return '网络已断开，恢复连接后请重试';
  if (code === 401 || code === 403) return '频道未授权或授权已过期，请核对订阅';
  if (code === 404 || code === 410) return '频道地址已失效，请刷新订阅或选择其他频道';
}

export function liveStartupError(error: string, online: boolean) {
  return error || liveStatus(online) || '频道加载超时，请重试或选择其他频道';
}
