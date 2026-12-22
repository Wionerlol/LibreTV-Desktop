import type { Viewing } from './viewing';

// Only explicit timeline bindings support automatic substitution. Title,
// list order, equal duration and a prior manual preview are insufficient.
export function failoverCandidates(rows: Viewing[], origin: string, enabled: string[]) {
  const current = rows.find(row => row.origin === origin);
  if (!current || !current.binding || current.binding === 'auto') return [];
  const binding = current.binding;
  const seen = new Set<string>();
  return rows.filter(row => {
    const other = row.binding;
    if (!other || other === 'auto' || row.sourceKey === current.sourceKey ||
      !enabled.includes(row.sourceKey) || seen.has(row.origin) ||
      other.work !== binding.work || other.season !== binding.season ||
      other.episode !== binding.episode || other.cut !== binding.cut ||
      row.timeline !== current.timeline) return false;
    seen.add(row.origin);
    return true;
  });
}

export function canRecover(video: Pick<HTMLVideoElement, 'paused' | 'ended' | 'seeking' | 'currentTime'>,
  position: number, online: boolean) {
  return online && !video.paused && !video.ended && !video.seeking &&
    Number.isFinite(position) && position > 0 && video.currentTime === position;
}
