import { playbackState, rowEntry, type Library, type Entry } from './library';
import { mediaMatches, resolveMediaOrigin, timeline, viewingDb, type MediaProof, type Viewing } from './viewing';
import { episodeNumber } from './episode-label';

export interface DownloadOrigin {
  sourceKey: string;
  vodId: string;
  title: string;
  episodeIndex: number;
  episodeLabel?: string;
  totalEpisodes: number;
  proof?: MediaProof;
  binding?: Viewing['binding'];
  expectedOrigin?: string;
  expectedTimeline?: string;
  independent?: boolean;
}

type DownloadRef = { url: string; origin?: DownloadOrigin };

// The network location alone is neither a work nor an episode identifier.
// Legacy entries lack the immutable snapshot; only use compatible evidence
// from the same provider, never the current list ordinal or a bare URL.
export function sameDownload(saved: DownloadRef, candidate: DownloadRef) {
  const a = saved.origin, b = candidate.origin;
  if (!a || !b || !saved.url || saved.url !== candidate.url ||
      a.sourceKey !== b.sourceKey || a.vodId !== b.vodId ||
      !!a.independent !== !!b.independent || (a.binding === null) !== (b.binding === null) ||
      !mediaMatches(a,b)) return false;
  if (a.expectedOrigin && a.expectedOrigin !== b.expectedOrigin) return false;
  if (a.expectedTimeline && a.expectedTimeline !== b.expectedTimeline) return false;
  if (!a.expectedTimeline && b.expectedTimeline !== b.expectedOrigin) return false;
  if (!a.expectedOrigin && Math.max(a.totalEpisodes,b.totalEpisodes)>1 &&
      (!a.episodeLabel || !b.episodeLabel)) return false;
  return true;
}

export async function verifiedDownloadInput(task: DownloadRef & {id?:string},selected?:Viewing) {
  const origin = task.origin;
  if (!origin || origin.independent || !task.url || !Number.isSafeInteger(origin.episodeIndex) ||
      origin.episodeIndex < 0 || origin.episodeIndex >= origin.totalEpisodes ||
      (!origin.expectedOrigin && origin.totalEpisodes > 1 && !origin.episodeLabel)) return;
  const input = { ...origin, mediaUrl: task.url,
    episodeUrls: Object.assign([], { [origin.episodeIndex]: task.url }) };
  const expectedOrigin = await resolveMediaOrigin(input);
  if (origin.expectedOrigin && expectedOrigin !== origin.expectedOrigin) return;
  const revision = (await viewingDb.rules.get(expectedOrigin))?.revisions.at(-1);
  if ((origin.binding === null) !== (revision?.target === null)) return;
  const expectedTimeline = revision?.shared?.key ?? timeline(expectedOrigin, revision?.target);
  if (selected) {
    // An explicit file event may have been corrected since download. Only
    // follow its current decision if the event and file still match.
    if (!task.id || selected.localTaskId!==task.id || selected.origin!==expectedOrigin ||
        selected.timeline!==expectedTimeline || selected.binding===null ||
        selected.sourceKey!==origin.sourceKey || selected.vodId!==origin.vodId ||
        !mediaMatches(selected,origin)) return;
  } else if (origin.expectedTimeline ? origin.expectedTimeline !== expectedTimeline : expectedTimeline !== expectedOrigin) return;
  return { ...input, expectedOrigin, expectedTimeline };
}

export interface DownloadEpisode {
  origin?: DownloadOrigin;
  title: string;
  episodeLabel?: string;
  /** Projection for the picker only. Never persist a correction over the original label. */
  binding?: Viewing['binding'];
  url: string;
  watched?: boolean;
  inProgress?: boolean;
  released?: boolean;
}

// Watched status belongs to a particular active timeline and round. A
// historical completion can coexist with an unfinished repeat viewing.
export function downloadProgress(rows: Viewing[], library: Library) {
  const active = new Map(rows.filter(row => row.main).map(row => [row.timeline, row]));
  const state = playbackState(rows);
  return (key: string, origin: string, source?: Entry) => {
    const row = active.get(key);
    const entry = source?.markIdentities ? source : row && rowEntry(library, row);
    const mark = source?.episodeMarks?.[origin] ?? entry?.episodeMarks?.[origin];
    const playback = row && state(row, entry);
    const watched = row && playback?.rewatch ? row.watched : mark ?? (playback ? !playback.playing : false);
    return { watched, inProgress: !!row && !watched && row.playbackPosition > 0 };
  };
}

// Resolve an unambiguous sequence for the current season and cut. Source
// indices are retained for saving, even when labels run in reverse order.
function seasonSlots(episodes: DownloadEpisode[], current: number) {
  const slots = new Map<number, number | null>();
  const anchor = episodes[current];
  if (!anchor || anchor.binding === null) return slots;
  const from = episodeNumber(anchor.episodeLabel, anchor.binding);
  if (!from?.episode || from.season === 0) return slots;
  const source = anchor.binding;
  const counts = new Map<string, number>();
  for (const e of episodes) if (e.url) counts.set(e.url,(counts.get(e.url) ?? 0) + 1);
  episodes.forEach(({episodeLabel, binding, url}, index) => {
    if (binding === null) return;
    const n = episodeNumber(episodeLabel, binding);
    if (!n?.episode || n.season !== from.season) return;
    if (source && source !== 'auto') {
      if (!binding || binding === 'auto' || binding.work !== source.work || binding.cut !== source.cut) return;
    } else if (binding && binding !== 'auto') return;
    slots.set(n.episode, slots.has(n.episode) || (counts.get(url) ?? 0)>1 ? null : index);
  });
  if (slots.get(from.episode) !== current) slots.clear();
  return slots;
}

export function seasonSelection(episodes: DownloadEpisode[], current: number, unwatchedOnly = false) {
  return [...seasonSlots(episodes,current)].sort(([a],[b])=>a-b).flatMap(([,index]) => {
    if (index === null) return [];
    const ep = episodes[index];
    return !ep.url || ep.released === false || (unwatchedOnly && ep.watched) ? [] : [index];
  });
}

export function nextSelection(episodes: DownloadEpisode[], current: number, count: number) {
  const anchor = episodes[current];
  if (!anchor || anchor.binding === null) return [];
  const at = episodeNumber(anchor.episodeLabel,anchor.binding);
  if (at && at.episode > 0 && at.season !== 0) {
    const first = at.episode + (anchor.watched ? 1 : 0);
    const selected: number[] = [];
    const slots = seasonSlots(episodes,current);
    for (let n = first; n < first + count; n++) {
      const index = slots.get(n);
      if (index == null) break;
      selected.push(index);
    }
    return selected;
  }
  if (episodes.some(ep=>ep.episodeLabel || ep.binding !== undefined)) return [];
  const start = current + (anchor.watched ? 1 : 0);
  return episodes.flatMap((_, i) => i >= start && i < start + count ? [i] : []);
}

export function planDownloads(episodes: DownloadEpisode[], selected: number[], existing: Set<string>) {
  const seen = new Set<string>();
  return [...new Set(selected)].flatMap(index => {
    const episode = episodes[index];
    if (!episode) return [];
    const reason = episode.released === false ? '未发布' : !episode.url ? '缺少片源' :
      existing.has(episode.origin?.expectedOrigin ?? episode.url) || seen.has(episode.url) ? '已有文件或任务' : '';
    seen.add(episode.url);
    return [{ episode, index, reason }];
  });
}
