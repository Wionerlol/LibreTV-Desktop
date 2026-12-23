import Hls, { type HlsConfig } from 'hls.js';
import { createHlsLoader } from '@/lib/hls-loader';
import { isDirectMedia } from '@/lib/preview';

// A thumbnail needs a seeked event and a canvas. A source handoff needs
// actual playback at the requested position. Use an isolated, muted decoder
// without a viewing session, leaving the original player in place.
export function probeSwitch(url:string, seconds:number, signal:AbortSignal, adFilter:boolean) {
  return new Promise<number>((resolve,reject)=>{
    const video=document.createElement('video');
    video.muted=true;
    video.playsInline=true;
    video.crossOrigin='anonymous';
    let hls:Hls|undefined;
    let stage=isDirectMedia(url)?'视频加载':'清单加载';
    let done=false;
    let started=false;
    let proxy=false;
    const finish=(error?:string)=>{
      if(done)return;
      done=true;
      const duration=video.duration;
      signal.removeEventListener('abort',abort);
      video.onerror=video.onloadedmetadata=video.onplaying=video.ontimeupdate=null;
      video.pause();
      hls?.destroy();
      video.removeAttribute('src');
      video.load();
      if(error)reject(new Error(error));
      else resolve(duration);
    };
    const abort=()=>finish(stage+'超时');
    if(signal.aborted)return abort();
    signal.addEventListener('abort',abort,{once:true});
    const check=()=>{
      if(!started || video.paused || video.seeking || video.readyState<2 || !video.videoWidth)return;
      if(Math.abs(video.currentTime-seconds)<1)finish();
    };
    video.onplaying=video.ontimeupdate=check;
    video.onloadedmetadata=()=>{
      if(started || done)return;
      if(!Number.isFinite(video.duration) || seconds>=video.duration)return finish('目标时长与位置不符，请独立播放');
      stage='定位或解码';
      started=true;
      if(seconds>0)video.currentTime=seconds;
      void video.play().catch(()=>finish('目标视频无法起播'));
    };
    video.onerror=()=>finish(video.error?.code===2?'视频网络请求失败':'视频格式或解码失败');
    const load=(address:string)=>{
      const instance=new Hls({
        startPosition:seconds,enableWorker:true,startLevel:-1,maxBufferHole:0.5,
        fragLoadingMaxRetry:6,manifestLoadingMaxRetry:3,
        loader:createHlsLoader(Hls,{blockAd:adFilter}) as unknown as HlsConfig['loader'],
      });
      hls=instance;
      instance.on(Hls.Events.MANIFEST_PARSED,()=>{stage='分片加载';});
      instance.on(Hls.Events.ERROR,(_,err)=>{
        if(done || hls!==instance || !err.fatal)return;
        if(!proxy && !started && err.type===Hls.ErrorTypes.NETWORK_ERROR && /^https?:/.test(url)){
          proxy=true;
          instance.destroy();
          stage='代理清单加载';
          load('/api/proxy?url='+encodeURIComponent(url));
          return;
        }
        finish(stage+'失败（'+err.details+'）');
      });
      instance.loadSource(address);
      instance.attachMedia(video);
    };
    try {
      if(isDirectMedia(url))video.src=url;
      else load(url);
    } catch { finish(stage+'失败'); }
  });
}
