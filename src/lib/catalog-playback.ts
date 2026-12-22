import type { SearchResultItem, VideoDetail } from './types';
import type { Work } from './catalog';
import { viewingOrigin, type Viewing } from './viewing';

export function candidateId(item:SearchResultItem) {
  return JSON.stringify([item.sourceKey,item.vodId]);
}

export function reasonToConfirm(row:Work, item:SearchResultItem) {
  if (/解说|预告|花絮|片段|影评|剪辑|特辑|幕后|trailer|teaser/i.test([item.name,item.typeName,item.remarks].join(' '))) return '非正片候选';
  if (item.name.trim()!==row.title.trim()) return '片名或季不同';
  if (!row.year || !item.year) return '年份待核实';
  if (item.year.trim()!==String(row.year)) return '年份不同';
  if (row.isTv===true && /电影|片$/.test(item.typeName ?? '') ||
      row.isTv===false && /剧|综艺/.test(item.typeName ?? '')) return '类型不同';
}

// A previous source identifies a candidate, never a position. The fresh list
// must independently match the media identity before exposing a resume link.
export function previousCandidate(row:Work, items:SearchResultItem[], history:Viewing[]) {
  const eligible = items.filter(item=>!reasonToConfirm(row,item));
  for (const record of history) {
    if (!record.main || record.binding===null || record.intent==='trial') continue;
    const source = eligible.find(item=>item.sourceKey===record.sourceKey && item.vodId===record.vodId);
    if (source) return candidateId(source);
  }
}

export async function resolveEpisodes(item:SearchResultItem, detail:VideoDetail, history:Viewing[]) {
  const {episodes,videoInfo} = detail;
  if (videoInfo.sourceKey!==item.sourceKey) return;
  const rows = history.filter(r=>r.sourceKey===item.sourceKey && r.vodId===item.vodId);
  if (!rows.length) return;
  const origins=await Promise.all(episodes.map((mediaUrl,episodeIndex)=>viewingOrigin({
    sourceKey:item.sourceKey,vodId:item.vodId,title:item.name,mediaUrl,episodeIndex,
    episodeUrls:episodes,totalEpisodes:episodes.length,
  })));
  const records = new Map(rows.map(r=>[r.origin,r.binding]));
  const current = rows.find(r=>r.main && r.binding!==null && r.intent!=='trial' &&
    !r.watched && origins.includes(r.origin));
  return { bindings:origins.map(o=>records.get(o)), current, index:current ? origins.indexOf(current.origin) : -1 };
}
