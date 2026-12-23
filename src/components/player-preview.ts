import type Artplayer from 'artplayer';
import Hls, { type HlsConfig } from 'hls.js';
import { createHlsLoader } from '@/lib/hls-loader';
import { isDirectMedia, previewQueue } from '@/lib/preview';
import { formatTime } from '@/lib/utils';

// Use a separate muted decoder. No play(), changes to the main media, or progress listeners.
export function decodePreview(url: string, seconds: number, signal: AbortSignal, adFilter: boolean) {
  return new Promise<HTMLCanvasElement>((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';
    let hls: Hls | undefined;
    let closed = false;
    function close() {
      closed = true;
      signal.removeEventListener('abort', fail);
      video.onseeked = video.onloadedmetadata = video.onerror = null;
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
    }
    function fail() {
      if (closed) return;
      close();
      reject(new Error('无法解码目标帧'));
    }
    if (signal.aborted) return fail();
    signal.addEventListener('abort', fail, { once: true });
    video.onerror = fail;
    video.onloadedmetadata = () => {
      if (!Number.isFinite(video.duration) || seconds >= video.duration) return fail();
      video.currentTime = seconds;
    };
    video.onseeked = () => {
      if (video.readyState < 2 || !video.videoWidth || Math.abs(video.currentTime - seconds) > 0.25) return fail();
      const canvas = document.createElement('canvas');
      canvas.width = 256;
      canvas.height = Math.round(256 * video.videoHeight / video.videoWidth);
      if (canvas.height > 512) return fail();
      const context = canvas.getContext('2d');
      if (!context) return fail();
      try {
        context.drawImage(video, 0, 0, canvas.width, canvas.height);
        close();
        resolve(canvas);
      } catch { fail(); }
    };
    try {
      if (isDirectMedia(url)) {
        video.src = url;
      } else {
        hls = new Hls({
          startPosition: seconds, startLevel: 0, enableWorker: false,
          maxBufferLength: 2, maxMaxBufferLength: 4, maxBufferSize: 4_000_000,
          backBufferLength: 0, fragLoadingMaxRetry: 0, manifestLoadingMaxRetry: 0,
          loader: createHlsLoader(Hls, { blockAd: adFilter }) as unknown as HlsConfig['loader'],
        });
        hls.on(Hls.Events.ERROR, (_, error) => { if (error.fatal) fail(); });
        hls.loadSource(url);
        hls.attachMedia(video);
      }
    } catch { fail(); }
  });
}

export function mountPreview(art: Artplayer, url: string, adFilter: boolean) {
  const { $progress: track, $player: player } = art.template;
  const box = document.createElement('div');
  box.style.cssText = 'position:absolute;display:none;z-index:90;pointer-events:none;background:#101318ee;border:1px solid #fff3;color:white;text-align:center;font:12px/24px system-ui;border-radius:8px;overflow:hidden;box-shadow:0 4px 18px #0008';
  player.append(box);
  let current: number | undefined;
  const queue = previewQueue(
    (time, signal) => decodePreview(url, time, signal, adFilter),
    (time, state, canvas) => {
      box.replaceChildren();
      if (canvas) {
        canvas.style.cssText = 'display:block;width:100%;max-height:110px;object-fit:contain';
        box.append(canvas);
      }
      box.append(formatTime(time) + (state === 'loading' ? ' · 取帧中' : state === 'ready' ? '' : ' · 预览暂不可用'));
    },
  );
  function move(e: MouseEvent) {
    const rect = track.getBoundingClientRect();
    const bounds = player.getBoundingClientRect();
    const duration = art.video.duration;
    if (!rect.width || !Number.isFinite(duration) || duration <= 0) return leave();
    const width = Math.min(180, Math.floor(bounds.width * 0.55));
    box.style.width = width + 'px';
    box.style.left = Math.max(0, Math.min(bounds.width - width, e.clientX - bounds.left - width / 2)) + 'px';
    box.style.bottom = bounds.bottom - rect.top + 24 + 'px';
    box.style.display = 'block';
    current = Math.floor(Math.max(0, Math.min(duration - 0.01, (e.clientX - rect.left) / rect.width * duration)));
    queue.request(current, art.video.seeking || art.video.readyState < 3);
  }
  function yieldToPlayback() {
    if (current !== undefined) queue.request(current, true);
  }
  function leave() {
    current = undefined;
    queue.cancel();
    box.style.display = 'none';
    box.replaceChildren();
  }
  track.addEventListener('mousemove', move);
  track.addEventListener('mouseleave', leave);
  art.video.addEventListener('waiting', yieldToPlayback);
  art.video.addEventListener('seeking', yieldToPlayback);
  return () => {
    leave();
    box.remove();
    track.removeEventListener('mousemove', move);
    track.removeEventListener('mouseleave', leave);
    art.video.removeEventListener('waiting', yieldToPlayback);
    art.video.removeEventListener('seeking', yieldToPlayback);
  };
}
