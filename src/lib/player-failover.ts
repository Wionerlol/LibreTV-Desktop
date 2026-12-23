import type { Viewing } from './viewing';

// Only explicit timeline bindings support automatic substitution. Title,
// list order, equal duration and a prior manual preview are insufficient.
export function failoverCandidates(rows: Viewing[], origin: string, enabled: string[]) {
  const current = rows.find(row => row.origin === origin);
  if (!current?.binding || !current.timeline || (current.binding === 'auto' && !current.sharedWork)) return [];
  const binding = current.binding;
  const seen = new Set<string>();
  return rows.filter(row => {
    const other = row.binding;
    if (!other || row.sourceKey === current.sourceKey ||
      !enabled.includes(row.sourceKey) || seen.has(row.origin) ||
      row.timeline !== current.timeline) return false;
    if (binding === 'auto') {
      if (other !== 'auto' || row.sharedWork !== current.sharedWork) return false;
    } else if (other === 'auto' || other.work !== binding.work || other.season !== binding.season ||
        other.episode !== binding.episode || other.cut !== binding.cut) return false;
    seen.add(row.origin);
    return true;
  });
}

export function canRecover(video: Pick<HTMLVideoElement, 'paused' | 'ended' | 'seeking' | 'currentTime'>,
  position: number, online: boolean, acceptedSuggestion = false) {
  // Explicitly accepting a switch remains valid if the viewer pauses during preparation.
  return online && (acceptedSuggestion || !video.paused) && !video.ended && !video.seeking &&
    Number.isFinite(position) && position > 0 && video.currentTime === position;
}

// Report once per loaded source. A waiting event by itself is not a failure.
export function bufferingWatch() {
  let waits: number[] = [];
  let notified = false;
  return (video: Pick<HTMLVideoElement, 'paused' | 'ended' | 'seeking' | 'currentTime'>,
    online: boolean, now: number) => {
    if (notified || !canRecover(video, video.currentTime, online)) return false;
    waits = waits.filter(t => now - t < 60_000);
    if (now - (waits.at(-1) ?? -Infinity) < 2500) return false;
    waits.push(now);
    notified = waits.length >= 3;
    return notified;
  };
}

// Only terminal decoder/manifest errors and exhausted detail lookups enter
// this path. Being paused before the first frame is normal.
export function canRecoverStartup(video: Pick<HTMLVideoElement, 'ended' | 'seeking' | 'currentTime' | 'readyState' | 'error'> | null,
  online: boolean, missingDetail: boolean) {
  if (!online) return false;
  if (!video) return missingDetail;
  return !video.ended && !video.seeking && (video.readyState < 2 || !!video.error);
}
