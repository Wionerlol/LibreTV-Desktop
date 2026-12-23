import { sourceKind } from './catalog-playback';
import { episodeNumber } from './episode-label';
import { mediaProof, sameDirector } from './viewing';
import type { SearchResultItem, VideoDetail } from './types';

export function switchHits(title: string, list: SearchResultItem[]) {
  const seen = new Set<string>();
  return list.filter(item => {
    const key = JSON.stringify([item.sourceKey, String(item.vodId)]);
    if (!item.vodId || !title.trim() || item.name?.trim() !== title.trim() || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

// A matching title is only a search hit. Rank by independent work evidence
// before considering a preferred source, quality or detail response time.
export function assessSwitch(current: VideoDetail | undefined, label: string, result: SearchResultItem, detail?: VideoDetail) {
  const unknown = {rank: 1, index: -1};
  if (!detail?.episodes.length) return {rank: -1, index: -1};
  const a = current?.videoInfo, b = detail.videoInfo;
  const from = sourceKind(a?.typeName) ?? ((current?.episodes.length ?? 0)>1 ? 'series' : undefined);
  const kind = sourceKind(b.typeName) ?? sourceKind(result.typeName);
  const year = b.year || result.year;
  const incompatible = b.sourceKey !== result.sourceKey || (b.title && b.title.trim() !== result.name.trim()) ||
    [b.year,result.year].some(y=>y && a?.year && y !== a.year) ||
    [b.typeName,result.typeName].some(t=>from && sourceKind(t) && sourceKind(t)!==from) ||
    (a?.director && b.director && !sameDirector(a.director,b.director)) ||
    mediaProof(a).cut !== mediaProof(b).cut ||
    /解说|预告|花絮|片段|trailer|teaser/i.test([result.typeName,result.remarks,b.typeName,b.remarks].join(' ')) ||
    (mediaProof(result).cut && mediaProof(result).cut !== mediaProof(a).cut);
  if (incompatible) return {rank: 0, index: -1};
  if (!current || !a?.title || a.title.trim()!==b.title?.trim()) return unknown;
  const ep = episodeNumber(label);
  const matches = detail.episodes.flatMap((_,i)=>{
    const n=episodeNumber(detail.episodeInfo?.[i]?.label);
    return ep && n && n.episode===ep.episode && n.season===ep.season ? [i] : [];
  });
  const index = matches.length===1 ? matches[0] : from==='movie' && detail.episodes.length===1 ? 0 : -1;
  if (index<0 || !a.year || a.year!==year || !kind || from!==kind) return unknown;
  const corroborated = sameDirector(a.director,b.director) ||
    (from==='series' && current.episodes.length>1 && current.episodes.length===detail.episodes.length);
  return corroborated ? {rank: 3, index} : {rank: 2, index: -1};
}
