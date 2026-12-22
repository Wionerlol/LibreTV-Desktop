import type { Entry } from './library';
import type { VideoDetail } from './types';
import { viewingOrigin, type Viewing } from './viewing';

// A changed ordering, special, trailer or duplicated link is not evidence of
// another numbered episode. Playback availability is checked separately.
export async function numberedSeries(row: Viewing, detail: VideoDetail) {
  const { episodes, episodeInfo, videoInfo } = detail;
  if (row.binding !== undefined && row.binding !== 'auto' ||
      videoInfo.sourceKey !== row.sourceKey || videoInfo.title?.trim() !== row.title.trim() ||
      episodes.length < Math.max(2, row.totalEpisodes) || !episodes[row.episodeIndex] ||
      new Set(episodes).size !== episodes.length || episodeInfo?.length !== episodes.length ||
      !episodeInfo.every(({ label }, i) => {
        const n = /^(?:第\s*)?(\d{1,5})(?:\s*[集话話])?$/u.exec(label.trim());
        return n && Number(n[1]) === i + 1;
      })) return;
  const origin = await viewingOrigin({ ...row, episodeUrls: episodes,
    totalEpisodes: episodes.length, mediaUrl: episodes[row.episodeIndex] });
  if (origin !== row.origin) return;
  return { count: episodes.length, ended: /完结|已完|全\s*\d+\s*集/.test(videoInfo.remarks ?? '') };
}

export function followChange(entry: Entry, row: Viewing, series: {count:number; ended:boolean}, now: number) {
  if (entry.follow === false || !entry.follow && (!row.sustained || series.ended || entry.removed)) return entry;
  const next = entry.follow ? entry : { ...entry, follow: true };
  if (series.count <= Math.max(row.totalEpisodes, entry.latest ?? 0, entry.ignored ?? 0)) return next;
  return { ...next, latest: series.count, updated: now };
}

export function hasUpdate(entry?: Entry) {
  return !!entry?.follow && (entry.latest ?? 0) > (entry.ignored ?? 0);
}

// Persist only the identity of the newly released episodes. Starting one of
// them changes row.totalEpisodes, so it cannot serve as the batch boundary.
export async function updateOrigins(row: Viewing, entry: Entry, episodes: string[]) {
  const start = Math.max(row.totalEpisodes, entry.latest ?? 0, entry.ignored ?? 0);
  if (episodes.length <= start) return;
  const origins = hasUpdate(entry) ? [...entry.updateOrigins ?? []] : [];
  for (let index = start; index < episodes.length; index++) {
    origins.push(await viewingOrigin({ ...row, episodeIndex: index, totalEpisodes: episodes.length,
      mediaUrl: episodes[index], episodeUrls: episodes }));
  }
  return origins;
}
