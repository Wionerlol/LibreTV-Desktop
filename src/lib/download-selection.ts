import type { Viewing } from './viewing';
import { episodeNumber } from './episode-label';

export interface DownloadEpisode {
  title: string;
  episodeLabel?: string;
  /** Projection for the picker only. Never persist a correction over the original label. */
  binding?: Viewing['binding'];
  url: string;
  watched?: boolean;
  released?: boolean;
}

export function nextSelection(episodes: DownloadEpisode[], current: number, count: number) {
  const numbered = episodes.map(ep=>ep.binding === null ? undefined : episodeNumber(ep.episodeLabel, ep.binding));
  const at = numbered[current];
  if (at && at.episode > 0 && at.season !== 0) {
    const first = at.episode + (episodes[current].watched ? 1 : 0);
    const selected: number[] = [];
    for (let n = first; n < first + count; n++) {
      const source = episodes[current].binding;
      const matches = numbered.flatMap((ep,i) => {
        if (ep?.episode !== n || ep.season !== at.season) return [];
        const target = episodes[i].binding;
        if (source && source !== 'auto' || target && target !== 'auto') {
          if (!source || source === 'auto' || !target || target === 'auto' ||
            source.work !== target.work || source.cut !== target.cut) return [];
        }
        return [i];
      });
      if (matches.length!==1) break;
      selected.push(matches[0]);
    }
    return selected;
  }
  if (episodes.some(ep=>ep.episodeLabel || ep.binding !== undefined)) return [];
  const start = current + (episodes[current]?.watched ? 1 : 0);
  return episodes.flatMap((_, i) => i >= start && i < start + count ? [i] : []);
}

export function planDownloads(episodes: DownloadEpisode[], selected: number[], existing: Set<string>) {
  const seen = new Set(existing);
  return [...new Set(selected)].flatMap(index => {
    const episode = episodes[index];
    if (!episode) return [];
    const reason = episode.released === false ? '未发布' : !episode.url ? '缺少片源' :
      seen.has(episode.url) ? '已有文件或任务' : '';
    seen.add(episode.url);
    return [{ episode, index, reason }];
  });
}
