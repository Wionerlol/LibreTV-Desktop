import { episodeNumber, stepEpisode } from './episode-label';
import type { SearchResultItem, VideoDetail } from './types';
import { seasonNumber, type Work } from './catalog';
import { inspectMediaOrigin, mediaEvidence, mediaProof, sameDirector, readViewingState, type Viewing, type ViewingRules } from './viewing';

export function candidateId(item:SearchResultItem) {
  return JSON.stringify([item.sourceKey,item.vodId]);
}

export function sourceKind(type='') {
  // 剧情片 and 喜剧片 are both movie categories. A standalone 剧
  // inside a genre is not evidence that the work is a series.
  if (/电影|片$/.test(type.trim())) return 'movie';
  if (/电视剧|连续剧|剧集|综艺|剧$/.test(type.trim())) return 'series';
}

export function reasonToConfirm(row:Work, item:SearchResultItem) {
  if (/解说|预告|花絮|片段|影评|剪辑|特辑|幕后|trailer|teaser/i.test([item.name,item.typeName,item.remarks].join(' '))) return '非正片候选';
  if (item.name.trim()!==row.title.trim()) return '片名或季不同';
  if (!row.year || !item.year) return '年份待核实';
  if (item.year.trim()!==String(row.year)) return '年份不同';
  const kind=sourceKind(item.typeName);
  if ((row.isTv===true && kind==='movie') || (row.isTv===false && kind==='series')) return '类型不同';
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

// Keep the provider digest and the verified identity separate. A reused
// URL can still be opened explicitly for trial, never as the old episode.
export async function inspectEpisodes(sourceKey:string,vodId:string,detail:VideoDetail,rows?:Viewing[],fallbackTitle='',rules?:ViewingRules) {
  const state = rows ? { rows, rules: rules ?? new Map() } : await readViewingState();
  const history = state.rows;
  const proof=mediaProof(detail.videoInfo);
  return Promise.all(detail.episodes.map(async (mediaUrl,episodeIndex)=>{
    const episodeLabel=detail.episodeInfo?.[episodeIndex]?.label;
    const input={sourceKey,vodId,title:detail.videoInfo.title || fallbackTitle,episodeIndex,mediaUrl,proof,episodeLabel,
      episodeUrls:detail.episodes,totalEpisodes:detail.episodes.length};
    const resolved = await inspectMediaOrigin(input, history, state.rules);
    const prior = history.find(row => row.origin === resolved.origin && (row.eligible || row.main));
    return { ...resolved, prior, evidence: mediaEvidence(input) };
  }));
}

export async function resolveEpisodes(item:SearchResultItem, detail:VideoDetail, history:Viewing[], rules?:ViewingRules) {
  const {videoInfo} = detail;
  if (videoInfo.sourceKey!==item.sourceKey) return;
  const rows = history.filter(r=>r.sourceKey===item.sourceKey && r.vodId===item.vodId);
  const items=await inspectEpisodes(item.sourceKey,item.vodId,detail,rows,item.name,rules);
  const origins=items.map(item=>item.origin);
  const reused=items.map(item=>item.reused);
  const records = new Map(rows.map(r=>[r.origin,r.binding]));
  const current = rows.find(r=>r.main && r.binding!==null && r.intent!=='trial' &&
    !r.watched && origins.includes(r.origin));
  return { origins, reused, watched:origins.map(origin=>rows.some(r=>r.origin===origin && r.watched)), bindings:origins.map(o=>records.get(o)), current, index:current ? origins.indexOf(current.origin) : -1 };
}

// Search results alone may be a remake. Compare independent fields from
// the source detail too, and never infer a cut or share its timeline here.
const parts = (s?:string) => (s ?? '').split(/[、,，/|\s]+/).filter(Boolean);
const overlap = (a?:string,b?:string) => parts(a).some(x=>parts(b).includes(x));
const variant = /未删减|无删减|加长版?|删减版?|uncut|extended cut|theatrical cut|特别版|导演剪辑|抢先|枪版|解说|预告|片段|精编|花絮|特辑|番外|trailer|teaser/i;
export function metadataConflict(proof:Pick<Work,'title'|'year'|'directors'|'isTv'|'region'>,detail:VideoDetail):boolean {
  const info=detail.videoInfo;
  if (info.title && info.title.trim()!==proof.title.trim()) return true;
  if (proof.year && info.year && info.year.trim()!==String(proof.year)) return true;
  if (variant.test([info.title,info.typeName,info.remarks].join(' '))) return true;
  if (proof.region && info.area && !overlap(proof.region,info.area)) return true;
  if (proof.directors && info.director && !sameDirector(proof.directors,info.director)) return true;
  const kind=sourceKind(info.typeName);
  return (proof.isTv===true && kind==='movie') || (proof.isTv===false && kind==='series');
}

export function clearMatch(row:Work,item:SearchResultItem,detail:VideoDetail,confirmed=false) {
  const info=detail.videoInfo;
  if (reasonToConfirm(row,item) || info.sourceKey!==item.sourceKey || !info.title ||
    metadataConflict(row,detail) || variant.test([item.typeName,item.remarks].join(' '))) return false;
  const region=info.area || item.area;
  if (row.region && item.area && !overlap(row.region,item.area)) return false;
  // A prior confirmation can supply missing evidence, never override a
  // current contradiction on the same reused source ID.
  if (confirmed) return true;
  const type=info.typeName || item.typeName;
  const genreMatch=!!type && parts(row.genre).some(x=>type.includes(x));
  const alignedType=row.isTv ? sourceKind(type)==='series' || /动漫/.test(type ?? '') : row.isTv===false && sourceKind(type)==='movie';
  return sameDirector(row.directors,info.director) || sameDirector(row.cast,info.actor) ||
    (overlap(row.region,region) && (genreMatch || alignedType));
}

export function episodeFits(row:Pick<Work,'title'>,detail:VideoDetail,index:number,binding?:Viewing['binding']) {
  if (index<0 || !detail.episodes[index] || binding===null) return false;
  const label=detail.episodeInfo?.[index]?.label;
  if (variant.test(label ?? '')) return false;
  const requested=seasonNumber(row.title);
  if(binding && binding!=='auto'){
    const title=row.title.trim();
    const series=title.replace(/(?:第[一二三四五六七八九十两\d]+季|Season\s*\d+|S\d+)$/iu,'').trim();
    if(binding.work.trim()!==title && binding.work.trim()!==series)return false;
  }
  const actual=episodeNumber(label,binding)?.season;
  return actual===undefined || actual===(requested ?? 1);
}

export function firstPlayable(row:Work,detail:VideoDetail,bindings:Viewing['binding'][]=[]) {
  const valid=(index:number)=>/^https?:\/\//i.test(detail.episodes[index] ?? '') &&
    detail.episodes.indexOf(detail.episodes[index])===detail.episodes.lastIndexOf(detail.episodes[index]);
  if (row.isTv===false && detail.episodes.length===1 && !variant.test(detail.episodeInfo?.[0]?.label ?? '')) {
    return valid(0) && episodeFits(row,detail,0,bindings[0]) ? 0 : -1;
  }
  if (!row.isTv) return -1;
  const first=detail.episodes.flatMap((_,index)=>{
    if(!episodeFits(row,detail,index,bindings[index]))return [];
    const n=episodeNumber(detail.episodeInfo?.[index]?.label,bindings[index]);
    return n?.episode===1 && n.season!==0 ? [index] : [];
  });
  return first.length===1 && valid(first[0]) ? first[0] : -1;
}

export function nearby(detail:VideoDetail,index:number,bindings:Viewing['binding'][]=[]) {
  if (index<0) return [];
  const indices=[index];
  for (const direction of [-1,1] as const) {
    let pos=index;
    for(let n=0;n<2;n++){
      const step=stepEpisode(detail,pos,direction,bindings);
      if (!step || step.cross) break;
      pos=step.index;
      if (direction===1) indices.push(pos);
      else indices.unshift(pos);
    }
  }
  return indices;
}
