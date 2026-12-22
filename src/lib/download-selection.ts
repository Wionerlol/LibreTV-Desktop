export interface DownloadEpisode {
  title: string;
  episodeLabel?: string;
  url: string;
  watched?: boolean;
  released?: boolean;
}

export function nextSelection(episodes: DownloadEpisode[], current: number, count: number) {
  const start = current + (episodes[current]?.watched ? 1 : 0);
  return episodes.flatMap((_, i) => i >= start && i < start + count ? [i] : []);
}

export function planDownloads(episodes: DownloadEpisode[], selected: number[], existing: Set<string>) {
  const seen = new Set(existing);
  return episodes.flatMap((episode, index) => {
    if (!selected.includes(index)) return [];
    const reason = episode.released === false ? '未发布' : !episode.url ? '缺少片源' :
      seen.has(episode.url) ? '已有文件或任务' : '';
    seen.add(episode.url);
    return [{ episode, index, reason }];
  });
}
