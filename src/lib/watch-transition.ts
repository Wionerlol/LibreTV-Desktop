import { episodeNumber } from './episode-label';

// A decoder that has not loaded metadata yet also reports zero. Keep the
// stored fallback in that case, but honour an actual seek to the beginning.
export function switchPosition(video: Pick<HTMLVideoElement, 'currentTime' | 'readyState'> | null) {
  if (!video) return;
  const time = video.currentTime;
  if (Number.isFinite(time) && (time > 0 || (time === 0 && video.readyState >= 1))) return time;
}

// A legacy confirmation stores the original [proof, label]. Only equivalent
// numbered labels may differ. Missing year, director or season still blocks.
export function sameConfirmedEpisode(saved: string, current?: string) {
  if (!current) return false;
  if (saved === current) return true;
  try {
    const before: unknown = JSON.parse(saved);
    const after: unknown = JSON.parse(current);
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== 2 || after.length !== 2 ||
        typeof before[1] !== 'string' || typeof after[1] !== 'string' ||
        JSON.stringify(before[0]) !== JSON.stringify(after[0])) return false;
    const a = episodeNumber(before[1]);
    const b = episodeNumber(after[1]);
    return !!a && !!b && a.episode === b.episode && a.season === b.season;
  } catch {
    return false;
  }
}
