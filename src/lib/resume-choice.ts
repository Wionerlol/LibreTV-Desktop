import type { Viewing } from './viewing';
import type { DownloadOrigin } from './download-selection';
import type { DownloadTaskEntry } from './db';
import { episodeNumber } from './episode-label';
import { sameDirector } from './viewing';

type Task = DownloadTaskEntry & { origin?: DownloadOrigin };
type Decisions = ReadonlyMap<string, Viewing['binding']>;

export function preferredResumeFile(origin: string, rows: Viewing[], tasks: Task[]) {
  const row = rows.find(item => item.origin === origin && item.main && item.eligible && item.intent !== 'trial');
  if (!row) return;
  const id = row.sourceKey === 'local' ? row.vodId : row.localTaskId;
  const task = id && tasks.find(item => item.id === id && item.status === 'completed');
  if (task) return { row, task };
}

function explicit(binding: Viewing['binding']) {
  return binding && binding !== 'auto' ? binding : undefined;
}

function matches(row: Viewing, source: DownloadOrigin, rows: Viewing[]) {
  if (row.binding === null || source.binding === null) return false;
  const online = explicit(row.binding), local = explicit(source.binding);
  if (online && local) {
    if (online.work !== local.work) return false;
  } else if (row.sourceKey !== source.sourceKey || row.vodId !== source.vodId ||
      (row.proof?.title || row.title).trim() !== (source.proof?.title || source.title).trim() ||
      (online?.work ?? row.title).trim() !== (local?.work ?? source.title).trim()) return false;
  const from = episodeNumber(row.episodeLabel, row.binding);
  const to = episodeNumber(source.episodeLabel, source.binding);
  const episodeMatches = from && to ? from.episode === to.episode && from.season === to.season :
    !from && !to && row.totalEpisodes === 1 && source.totalEpisodes === 1;
  if (!episodeMatches) return false;
  const proof = source.proof;
  // A subsequent response without metadata cannot erase prior evidence of
  // a conflict on this origin.
  return !rows.some(previous => {
    if (previous.origin !== row.origin || !previous.eligible) return false;
    const known = previous.proof;
    return !!(known?.year && proof?.year && known.year !== proof.year ||
      known?.director && proof?.director && !sameDirector(known.director, proof.director));
  });
}

// Pair positions for a one-time choice, never as evidence for sharing seconds.
// A file's name and list ordinal cannot identify a work or an episode.
export function resumeChoices(origin:string, rows:Viewing[], tasks:Task[], decisions: Decisions) {
  const main = rows.filter(row => row.main && row.eligible && row.intent !== 'trial');
  const target = main.find(row => row.origin === origin);
  if (!target || target.binding === null) return;
  const candidates = main.flatMap(row => {
    const id = row.sourceKey === 'local' ? row.vodId : row.localTaskId;
    const task = id && tasks.find(t => t.id === id);
    if (!task || !task.origin || row.binding === null) return [];
    const source = task.origin;
    // The saved decision can outlive all of its playback facts. A detached
    // file's later independent playback cannot revive the old assignment.
    const assigned = source.expectedOrigin;
    const current = assigned && decisions.has(assigned) ? decisions.get(assigned) : source.binding;
    if (current === null) return [];
    const binding = explicit(row.binding) ?? current;
    return [{ row, task, source: { ...source, binding } }];
  });
  const local = candidates.find(c => c.row === target);
  // The last access method is not the timeline's identity.
  const onlineTimelines = new Set(rows.filter(row =>
    row.sourceKey !== 'local' && !row.localTaskId && row.eligible && row.intent !== 'trial')
    .map(row => row.timeline));
  const hasOnline = (row: Viewing) => row.sourceKey !== 'local' && onlineTimelines.has(row.timeline);
  const online = !local || hasOnline(target) ? target :
    main.find(row => hasOnline(row) && matches(row, local.source, rows));
  if (!online || online.sourceKey === 'local') return;
  const files = candidates.filter(c => c.row.timeline !== online.timeline && matches(online, c.source, rows));
  if (files.length) return { online, files };
}
