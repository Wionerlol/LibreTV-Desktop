import type { VideoDetail } from './types';
import type { Viewing } from './viewing';

type Numbered = { season?: number; episode: number };
type Binding = Viewing['binding'];

// Source order is never an episode number. Exact matches only for sequencing:
// a trailer, alternate cut or combined episode must not drive autoplay.
export function episodeNumber(label?: string, binding?: Binding): Numbered | undefined {
  if (binding && binding !== 'auto') return { season: binding.season, episode: binding.episode };
  const text = label?.trim() ?? '';
  const explicit = /^(?:S(\d{1,3})\s*E(\d{1,5})|第\s*(\d{1,3})\s*季\s*第\s*(\d{1,5})\s*[集话話])$/i.exec(text);
  if (explicit) return { season: Number(explicit[1] ?? explicit[3]), episode: Number(explicit[2] ?? explicit[4]) };
  const single = /^(?:第\s*(\d{1,5})\s*[集话話]|(?:EP?\s*)?(\d{1,5}))$/i.exec(text);
  if (single) return { episode: Number(single[1] ?? single[2]) };
}

export function episodeLabel(index: number, label?: string, binding?: Binding): string {
  const n = episodeNumber(label, binding);
  if (n) return n.season === undefined ? '第' + n.episode + '集' :
    'S' + String(n.season).padStart(2, '0') + 'E' + String(n.episode).padStart(2, '0');
  // Never leak a synopsis or a signed URL through the anti-spoiler view.
  return label?.trim().match(/^(?:特别篇|番外|剧场版|预告片?|SP)\s*\d{0,5}$/i)?.[0] ?? '源第 ' + (index + 1) + ' 项';
}

export function episodeLabelAt(detail: VideoDetail, index: number): string {
  return episodeLabel(index, detail.episodeInfo?.[index]?.label);
}

export function stepEpisode(detail: VideoDetail, index: number, step: 1 | -1, bindings: Binding[] = []) {
  const numbers = detail.episodes.map((_, i) => bindings[i] === null ? undefined :
    episodeNumber(detail.episodeInfo?.[i]?.label, bindings[i]));
  const from = numbers[index];
  if (!from?.episode || from.season === 0) return;
  const matches = (season: number | undefined, episode: number) => numbers.flatMap((n, i) =>
    n && n.episode === episode && n.season === season ? [i] : []);
  if (matches(from.season, from.episode).length !== 1) return;
  let targets = matches(from.season, from.episode + step);
  let cross = false;
  if (!targets.length && step === 1 && from.season && numbers.every((n, i) =>
    n ? n.season !== undefined && (n.season !== from.season || n.episode <= from.episode) :
      bindings[i] !== null && /^(?:特别篇|番外|剧场版|SP)\s*\d*$/i.test(detail.episodeInfo?.[i]?.label.trim() ?? ''))) {
    targets = matches(from.season + 1, 1);
    cross = true;
  }
  if (targets.length !== 1) return;
  const target = targets[0];
  const link = detail.episodes[target];
  if (!link || link === detail.episodes[index] || detail.episodes.indexOf(link) !== detail.episodes.lastIndexOf(link)) return;
  if (bindings[index] && bindings[index] !== 'auto' || bindings[target] && bindings[target] !== 'auto') {
    const a = bindings[index], b = bindings[target];
    if (!a || a === 'auto' || !b || b === 'auto' || a.work !== b.work || a.cut !== b.cut) return;
  }
  return { index: target, cross };
}

// A gap, silently detached entry or alternate cut cannot prove the season ended.
export function atSeasonEnd(detail: VideoDetail, index: number, bindings: Binding[]) {
  // A source-level route was confirmed against its original work and cut.
  // Episode-level edits retain their own navigation, but cannot authorize
  // leaving that work for another provider ID, even after a complete remap.
  if (bindings.some(binding => binding !== undefined && binding !== 'auto')) return false;
  if (new Set(detail.episodes).size !== detail.episodes.length || !detail.episodes[index]) return false;
  const numbers = detail.episodes.map((_,i) => episodeNumber(detail.episodeInfo?.[i]?.label));
  const current = numbers[index];
  if (!current?.episode || current.season === 0) return false;
  const used = new Set<number>();
  for (const [i,n] of numbers.entries()) {
    if (n?.season === 0 || !n && /^(?:特别篇|番外|剧场版|SP)\s*\d*$/i.test(detail.episodeInfo?.[i]?.label.trim() ?? '')) continue;
    if (!n?.episode || n.season !== current.season || n.episode > current.episode || used.has(n.episode)) return false;
    used.add(n.episode);
  }
  return used.size === current.episode;
}

// The stored successor uses the same corrected step as the player. Cross-season
// continuation needs explicit confirmation and is never a home-page shortcut.
export function episodeNavigation(detail: VideoDetail, index: number, bindings: Binding[]) {
  const next = stepEpisode(detail, index, 1, bindings);
  return {
    next,
    previous: stepEpisode(detail, index, -1, bindings),
    nextIndex: next && !next.cross ? next.index : undefined,
  };
}
