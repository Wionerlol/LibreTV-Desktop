import { episodeNumber } from './episode-label';
import type { Entry } from './library';
import type { VideoDetail } from './types';
import { viewingOrigin, type Viewing } from './viewing';

// A changed ordering, special, trailer or duplicated link is not evidence of
// another numbered episode. Playback availability is checked separately.
export async function numberedSeries(row: Viewing, detail: VideoDetail) {
  const { episodes, episodeInfo, videoInfo } = detail;
  if (row.binding !== undefined && row.binding !== 'auto' ||
      videoInfo.sourceKey !== row.sourceKey || videoInfo.title?.trim() !== row.title.trim() ||
      episodes.length < Math.max(2, row.totalEpisodes) ||
      new Set(episodes).size !== episodes.length || episodeInfo?.length !== episodes.length) return;
  const saved = episodeNumber(row.episodeLabel);
  const labels = episodeInfo.map(ep=>episodeNumber(ep.label));
  const reversed = labels[0]?.episode === episodes.length;
  if (reversed && !saved || labels.some((n,i)=>!n || n.season !== saved?.season ||
      n.episode !== (reversed ? episodes.length-i : i+1))) return;
  const index = saved ? labels.findIndex(n=>n?.episode === saved.episode) : row.episodeIndex;
  if (!episodes[index]) return;
  const origin = await viewingOrigin({ ...row, episodeIndex:index, episodeUrls: episodes,
    totalEpisodes: episodes.length, mediaUrl: episodes[index] });
  if (origin !== row.origin) return;
  if (reversed) return { count:episodes.length, reversed:true, ended:/完结|已完|全\s*\d+\s*集/.test(videoInfo.remarks ?? '') };
  return { count: episodes.length, ended: /完结|已完|全\s*\d+\s*集/.test(videoInfo.remarks ?? '') };
}

export function followChange(entry: Entry, row: Viewing, series: {count:number; ended:boolean}, now: number) {
  if (entry.follow === false || !entry.follow && (!row.sustained || series.ended || entry.removed)) return entry;
  const next = entry.follow ? entry : { ...entry, follow: true };
  if (series.count <= Math.max(row.totalEpisodes, entry.latest ?? 0, entry.observed ?? 0, entry.ignored ?? 0)) return next;
  return { ...next, latest: series.count, updated: now };
}

export function hasUpdate(entry?: Entry) {
  return !!entry?.follow && (entry.latest ?? 0) > (entry.ignored ?? 0);
}

// Persist only the identity of the newly released episodes. Starting one of
// them changes row.totalEpisodes, so it cannot serve as the batch boundary.
export async function updateOrigins(row: Viewing, entry: Entry, episodes: string[], reversed = false) {
  const start = Math.max(row.totalEpisodes, entry.latest ?? 0, entry.observed ?? 0, entry.ignored ?? 0);
  if (episodes.length <= start) return;
  const origins = hasUpdate(entry) ? [...entry.updateOrigins ?? []] : [];
  for (let order = start; order < episodes.length; order++) {
    const index = reversed ? episodes.length-1-order : order;
    origins.push(await viewingOrigin({ ...row, episodeIndex: index, totalEpisodes: episodes.length,
      mediaUrl: episodes[index], episodeUrls: episodes }));
  }
  return origins;
}

// A confirmed later season may not have been played yet. Establish the
// released baseline without inventing a play or treating old episodes as new.
export function observeRelease(entry:Entry,origins:string[],now:number) {
  if(!entry.follow || !origins.length)return entry;
  const previous=Math.max(entry.observed ?? 0,entry.latest ?? 0,entry.ignored ?? 0);
  if(!previous)return {...entry,observed:origins.length};
  if(origins.length<=previous)return entry;
  return {...entry,latest:origins.length,updated:now,updateOrigins:[
    ...hasUpdate(entry) ? entry.updateOrigins ?? [] : [],...origins.slice(previous),
  ]};
}
