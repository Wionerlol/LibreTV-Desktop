import { episodeNumber, stepEpisode } from './episode-label';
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
  const origins=await Promise.all(episodes.map((mediaUrl,episodeIndex)=>viewingOrigin({
    sourceKey:item.sourceKey,vodId:item.vodId,title:item.name,mediaUrl,episodeIndex,
    episodeUrls:episodes,totalEpisodes:episodes.length,
  })));
  const records = new Map(rows.map(r=>[r.origin,r.binding]));
  const current = rows.find(r=>r.main && r.binding!==null && r.intent!=='trial' &&
    !r.watched && origins.includes(r.origin));
  return { origins, watched:origins.map(origin=>rows.some(r=>r.origin===origin && r.watched)), bindings:origins.map(o=>records.get(o)), current, index:current ? origins.indexOf(current.origin) : -1 };
}

// Search results alone may be a remake. Compare independent fields from
// the source detail too, and never infer a cut or share its timeline here.
const parts = (s?:string) => (s ?? '').split(/[、,，/|\s]+/).filter(Boolean);
const overlap = (a?:string,b?:string) => parts(a).some(x=>parts(b).includes(x));
const variant = /加长版|删减版|特别版|导演剪辑|抢先|枪版|解说|预告|片段|精编|花絮|特辑|番外|trailer|teaser/i;
export function clearMatch(row:Work,item:SearchResultItem,detail:VideoDetail) {
  const info=detail.videoInfo;
  if (reasonToConfirm(row,item) || info.sourceKey!==item.sourceKey ||
    info.title?.trim()!==row.title.trim() || (info.year && info.year.trim()!==String(row.year)) ||
    variant.test([info.title,info.remarks,info.typeName,item.typeName,item.remarks].join(' '))) return false;
  if (reasonToConfirm(row,{...item,typeName:info.typeName ?? item.typeName})) return false;
  const region=info.area || item.area;
  if (row.region && region && !overlap(row.region,region)) return false;
  if (row.directors && info.director && !overlap(row.directors,info.director)) return false;
  const type=info.typeName || item.typeName;
  const genreMatch=!!type && parts(row.genre).some(x=>type.includes(x));
  const alignedType=row.isTv ? /剧|连续|动漫|综艺/.test(type ?? '') : row.isTv===false && /电影|片$/.test(type ?? '');
  return overlap(row.directors,info.director) || overlap(row.cast,info.actor) ||
    (overlap(row.region,region) && (genreMatch || alignedType));
}

export function firstPlayable(row:Work,detail:VideoDetail,bindings:Viewing['binding'][]=[]) {
  const valid=(index:number)=>/^https?:\/\//i.test(detail.episodes[index] ?? '') &&
    detail.episodes.indexOf(detail.episodes[index])===detail.episodes.lastIndexOf(detail.episodes[index]);
  if (row.isTv===false && detail.episodes.length===1 && !variant.test(detail.episodeInfo?.[0]?.label ?? '')) {
    return valid(0) ? 0 : -1;
  }
  if (!row.isTv) return -1;
  const first=detail.episodes.flatMap((_,index)=>{
    if(bindings[index]===null)return [];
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
