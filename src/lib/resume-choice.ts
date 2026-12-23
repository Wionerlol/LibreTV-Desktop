import type { Viewing } from './viewing';
import type { DownloadOrigin } from './download-selection';
import type { DownloadTaskEntry } from './db';
import { episodeNumber } from './episode-label';

type Task=DownloadTaskEntry & {origin?:DownloadOrigin};

// Pair positions for a one-time choice, never as evidence for sharing seconds.
// A file's name and list ordinal cannot identify a work or an episode.
export function resumeChoices(origin:string, rows:Viewing[], tasks:Task[]) {
  const main=rows.filter(row=>row.main && row.eligible && row.intent!=='trial');
  const target=main.find(row=>row.origin===origin);
  if(!target || target.binding===null)return;
  const candidates=main.flatMap(row=>{
    const id=row.sourceKey==='local' ? row.vodId : row.localTaskId;
    const task=id && tasks.find(t=>t.id===id);
    if(!task || !task.origin || row.binding===null)return [];
    const source=task.origin;
    // The picker snapshot predates edits. A later independent playback
    // still belongs to that file and cannot revive its old assignment.
    const assigned=source.expectedOrigin && rows.find(r=>r.origin===source.expectedOrigin);
    const binding=row.binding && row.binding!=='auto' ? row.binding :
      assigned ? assigned.binding : source.binding;
    if(binding===null || source.binding===null)return [];
    return [{row,task,source:{...source,binding}}];
  });
  const matches=(row:Viewing,source:DownloadOrigin)=>{
    if(row.sourceKey!==source.sourceKey || row.vodId!==source.vodId || row.binding===null ||
        source.binding===null || row.title.trim()!==source.title.trim())return false;
    const work=(r:DownloadOrigin|Viewing)=>r.binding && r.binding!=='auto' ? r.binding.work : r.title;
    if(work(row).trim()!==work(source).trim())return false;
    const a=episodeNumber(row.episodeLabel,row.binding), b=episodeNumber(source.episodeLabel,source.binding);
    if(a && b)return a.episode===b.episode && a.season===b.season;
    return !a && !b && row.totalEpisodes===1 && source.totalEpisodes===1;
  };
  const local=candidates.find(c=>c.row===target);
  // The last access method is not the timeline's identity.
  const online=local ? main.find(r=>r.sourceKey!=='local' && matches(r,local.source) &&
    rows.some(h=>h.timeline===r.timeline && h.eligible && h.intent!=='trial' && !h.localTaskId)) : target;
  if(!online || online.sourceKey==='local')return;
  const files=candidates.filter(c=>c.row.timeline!==online.timeline && matches(online,c.source));
  if(files.length)return {online,files};
}
