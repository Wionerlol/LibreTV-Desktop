import Dexie, { type EntityTable } from 'dexie';
import type { HistoryEntry } from './db';

export type Binding = { work: string; season: number; episode: number; cut: string };
type Target = Binding | null | 'auto';
type Intent = 'resume' | 'rewatch' | 'trial';
type Input = Pick<HistoryEntry, 'sourceKey' | 'vodId' | 'title' | 'pic' | 'episodeIndex' | 'totalEpisodes'> & {
  mediaUrl: string;
  episodeUrls?: string[];
};
type Interval = [number, number];
type Facts = HistoryEntry & {
  origin: string;
  round: string;
  sequence: number;
  intervals: Interval[];
  intent: Intent;
  eligible: boolean;
  watched: boolean;
  sustained: boolean;
};
export type Viewing = Facts & { main: boolean; timeline: string; binding?: Target };
type Revision = { id: string; target: Target; single: boolean };
type Rule = { origin: string; revisions: Revision[] };

export const viewingDb = new Dexie('libretv-viewing') as Dexie & {
  facts: EntityTable<Facts, 'id'>;
  rules: EntityTable<Rule, 'origin'>;
};
viewingDb.version(1).stores({ facts: 'id,origin,timestamp', rules: 'origin' });

// Plain HTTP deployments still expose getRandomValues, but randomUUID and
// SubtleCrypto require a secure context. Keep the same identifiers either way.
function recordId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
}

async function digest(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  if (!crypto.subtle) {
    // Next supplies the browser implementation for the bare crypto import.
    const { createHash } = await import('crypto');
    return createHash('sha256').update(bytes).digest('hex');
  }
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), n => n.toString(16).padStart(2, '0')).join('');
}

// Keep signed addresses out of the ledger. An ambiguous duplicate is tied to
// this exact list snapshot, never to the ordinal alone.
export function viewingOrigin(input: Input) {
  const urls = input.episodeUrls;
  const unique = urls && urls[input.episodeIndex] === input.mediaUrl &&
    urls.indexOf(input.mediaUrl) === urls.lastIndexOf(input.mediaUrl);
  return digest([input.sourceKey, input.vodId, input.mediaUrl,
    unique ? null : [urls, input.episodeIndex, input.totalEpisodes]]);
}

function timeline(origin: string, binding?: Target) {
  return binding && binding !== 'auto'
    ? JSON.stringify([binding.work, binding.season, binding.episode, binding.cut])
    : origin;
}

export function projectViewings(rows: Facts[], rules: Rule[]): Viewing[] {
  const bindings = new Map(rules.map(r => [r.origin, r.revisions.at(-1)?.target]));
  const active = new Set<string>();
  return [...rows].sort((a, b) => b.sequence - a.sequence).map(row => {
    const binding = bindings.get(row.origin);
    const key = timeline(row.origin, binding);
    const main = row.eligible && !active.has(key);
    if (main) active.add(key);
    return { ...row, timeline: key, main, binding };
  });
}

export function listViewings() {
  return viewingDb.transaction('r', viewingDb.facts, viewingDb.rules, async () =>
    projectViewings(await viewingDb.facts.toArray(), await viewingDb.rules.toArray()));
}

function validBinding(b: unknown): b is Binding {
  if (!b || typeof b !== 'object') return false;
  const { work, season, episode, cut } = b as Binding;
  return typeof work === 'string' && !!work.trim() && typeof cut === 'string' && !!cut.trim() &&
    Number.isSafeInteger(season) && season >= 0 && Number.isSafeInteger(episode) && episode > 0;
}

export async function previewCorrection(origins: string[], target: Target, direction: 1 | -1 = 1) {
  if (!origins.length || new Set(origins).size !== origins.length) throw new Error('请选择不同的原始分集');
  const rows = await listViewings();
  const rules = await viewingDb.rules.bulkGet(origins);
  const changes = origins.map((origin, i) => {
    const group = rows.filter(row => row.origin === origin);
    if (!group.length) throw new Error('找不到原始记录');
    const before = rules[i]?.revisions.at(-1);
    const after = target && target !== 'auto' ? { ...target, episode: target.episode + i * direction } : target;
    if (after !== null && after !== 'auto' && !validBinding(after)) throw new Error('请核对作品、季集和剪辑');
    return { origin, before, after, records: group.length, originalIndex: group[0].episodeIndex,
      exception: origins.length > 1 && !!before && (before.single || before.target === null) };
  });
  return { id: recordId(), changes };
}

export function applyCorrection(plan: Awaited<ReturnType<typeof previewCorrection>>) {
  return viewingDb.transaction('rw', viewingDb.rules, viewingDb.facts, async () => {
    for (const c of plan.changes) {
      if (c.exception) continue;
      const rule = await viewingDb.rules.get(c.origin) ?? { origin: c.origin, revisions: [] };
      if (rule.revisions.at(-1)?.id !== c.before?.id ||
        await viewingDb.facts.where('origin').equals(c.origin).count() !== c.records) {
        throw new Error('记录已变化，请重新核对');
      }
      rule.revisions.push({ id: plan.id, target: c.after, single: plan.changes.length === 1 });
      await viewingDb.rules.put(rule);
    }
  });
}

export function undoCorrection(id: string) {
  return viewingDb.transaction('rw', viewingDb.rules, async () => {
    let restored = 0;
    for (const rule of await viewingDb.rules.toArray()) {
      if (rule.revisions.at(-1)?.id !== id) continue;
      rule.revisions.pop();
      // Even empty rules protect a local undo from stale imports.
      await viewingDb.rules.put(rule);
      restored++;
    }
    return restored;
  });
}

export function unionIntervals(intervals: Interval[]) {
  const result: Interval[] = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;
    const last = result.at(-1);
    if (last && last[1] >= start) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

export function viewingStatus(intervals: Interval[], duration: number, position: number, returns = 0) {
  const played = unionIntervals(intervals).reduce((sum, [start, end]) => sum + end - start, 0);
  const sustained = played >= Math.min(360, duration * 0.2) / (1 + Math.min(2, returns) * 0.25);
  const watched = sustained && played >= duration * 0.85 && duration - position <= Math.min(240, duration * 0.08);
  return { watched, sustained };
}

let current: symbol | undefined;
// Serialize snapshots across player replacements, including delayed origin hashes.
let pendingWrites = Promise.resolve();
export function startViewing(input: Input, intent: Intent = 'resume') {
  // Sessions may be created before a decoder exists. Start the async work
  // only when a caller is ready to handle failures.
  let originPromise: Promise<string> | undefined;
  const readOrigin = () => originPromise ??= viewingOrigin(input);
  async function previous() {
    await pendingWrites;
    const origin = await readOrigin();
    const rule = await viewingDb.rules.get(origin);
    const key = timeline(origin, rule?.revisions.at(-1)?.target);
    return (await listViewings()).find(r => r.main && r.timeline === key);
  }
  return {
    async restore() {
      return intent === 'resume' ? (await previous())?.playbackPosition ?? 0 : 0;
    },
    attach(video: HTMLVideoElement, onError: (error: unknown) => void = () => {}) {
      const token = current = Symbol();
      let id = recordId();
      let last: { time: number; wall: number } | undefined;
      let intervals: Interval[] = [];
      let dirty = false;
      let lastWrite = 0;
      let lastPosition = 0;
      let seek = false;
      let queue = Promise.resolve();
      const flush = () => {
        if (!dirty || current !== token) return;
        const duration = video.duration;
        if (!Number.isFinite(duration) || duration <= 0) return;
        const position = lastPosition;
        const snapshot = intervals;
        const eventId = id;
        const timestamp = Date.now();
        const seeking = seek;
        lastWrite = performance.now();
        dirty = false;
        queue = pendingWrites = pendingWrites.then(async () => {
          const origin = await readOrigin();
          await viewingDb.transaction('rw', viewingDb.facts, viewingDb.rules, async () => {
            const rows = await listViewings();
            const rule = await viewingDb.rules.get(origin);
            const key = timeline(origin, rule?.revisions.at(-1)?.target);
            const prior = rows.find(r => r.main && r.timeline === key);
            const same = rows.find(r => r.id === eventId);
            const round = same?.round ?? (intent === 'rewatch' && !seeking ? eventId : prior?.round ?? eventId);
            const history = rows.filter(r => r.id !== eventId && r.round === round && r.timeline === key && r.eligible);
            const { sustained, watched } = viewingStatus(
              [...snapshot, ...history.flatMap(r => r.intervals)], duration, position, history.length);
            const trial = intent === 'trial' || (seeking && !!prior && prior.id !== eventId &&
              Math.abs(snapshot[0][0] - prior.playbackPosition) > 3 &&
              (snapshot[0][0] < prior.playbackPosition || !viewingStatus(snapshot, duration, position).sustained));
            const eligible = !trial && (intent === 'rewatch' || sustained || !!prior &&
              (prior.id === eventId || Math.abs(snapshot[0][0] - prior.playbackPosition) <= 3));
            const { sourceKey, vodId, title, pic, episodeIndex, totalEpisodes } = input;
            await viewingDb.facts.put({
              id: eventId, origin, sourceKey, vodId, title, pic, episodeIndex, totalEpisodes,
              sequence: (rows[0]?.sequence ?? 0) + 1, timestamp, duration, playbackPosition: position, round, intent, intervals: snapshot,
              eligible, sustained: !trial && sustained, watched: !trial && (watched || !!same?.watched),
            });
          });
        }).catch(onError);
      };
      const begin = () => {
        if (!video.paused && !video.seeking) last = { time: video.currentTime, wall: performance.now() };
      };
      const sample = () => {
        if (current !== token || !last || video.seeking) return;
        const now = performance.now();
        const time = video.currentTime;
        const delta = time - last.time;
        if (delta > 0 && delta <= ((now - last.wall) / 1000) * video.playbackRate + 0.35) {
          intervals = unionIntervals([...intervals, [last.time, time]]);
          lastPosition = time;
          dirty = true;
          if (!lastWrite || now - lastWrite >= 5000) flush();
        }
        last = { time, wall: now };
      };
      const stop = () => { sample(); last = undefined; flush(); };
      const jump = () => {
        last = undefined;
        flush();
        if (intervals.length) {
          seek = true;
          id = recordId();
          intervals = [];
          lastWrite = 0;
        }
      };
      const events = { playing: begin, timeupdate: sample, seeking: jump, seeked: begin,
        pause: stop, waiting: stop, ended: stop, ratechange: begin };
      for (const [name, fn] of Object.entries(events)) video.addEventListener(name, fn);
      begin();
      return () => {
        stop();
        if (current === token) current = undefined;
        for (const [name, fn] of Object.entries(events)) video.removeEventListener(name, fn);
        return queue;
      };
    },
  };
}

const safeText = (s: unknown): s is string =>
  typeof s === 'string' && s.length <= 2048 && !/[:/]{2}|[?&=]|bearer\s/i.test(s);
const validOrigin = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const uuid = (s: unknown): s is string => typeof s === 'string' && /^[a-f0-9-]{36}$/.test(s);
const only = (o: object, keys: string[]) => Object.keys(o).every(k => keys.includes(k));
const validRule = (rule: Rule) => validOrigin(rule?.origin) && only(rule, ['origin', 'revisions']) && Array.isArray(rule.revisions) &&
  rule.revisions.every(r => uuid(r?.id) && only(r, ['id', 'target', 'single']) && typeof r.single === 'boolean' &&
    (r.target === 'auto' || r.target === null || validBinding(r.target) &&
      only(r.target, ['work', 'season', 'episode', 'cut']) && safeText(r.target.work) && safeText(r.target.cut)));
const validFact = (row: Facts) => validOrigin(row?.origin) && uuid(row.id) && uuid(row.round) &&
  only(row, ['id','origin','sourceKey','vodId','title','pic','sourceUrl','episodeIndex','totalEpisodes',
    'sequence','timestamp','duration','playbackPosition','round','intent','intervals','eligible','sustained','watched']) &&
  [row.title, row.sourceKey, row.vodId].every(safeText) &&
  [row.sequence, row.episodeIndex, row.totalEpisodes, row.timestamp].every(n => Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER / 2) &&
  ['resume', 'rewatch', 'trial'].includes(row.intent) &&
  [row.eligible, row.sustained, row.watched].every(b => typeof b === 'boolean') &&
  Number.isFinite(row.duration) && Number.isFinite(row.playbackPosition) &&
  row.playbackPosition > 0 && row.playbackPosition <= row.duration &&
  Array.isArray(row.intervals) && row.intervals.length > 0 &&
  row.intervals.every(pair => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite) &&
    pair[0] >= 0 && pair[1] > pair[0] && pair[1] <= row.duration);

export function exportViewing() {
  return viewingDb.transaction('r', viewingDb.facts, viewingDb.rules, async () => {
    const facts = await viewingDb.facts.toArray();
    const rules = await viewingDb.rules.toArray();
    const safeFacts = facts.filter(validFact).map(row => ({ ...row, pic: undefined, sourceUrl: undefined }));
    const safeRules = rules.filter(validRule);
    return { version: 1, facts: safeFacts, rules: safeRules,
      omitted: facts.length + rules.length - safeFacts.length - safeRules.length };
  });
}

export async function restoreViewing(data: unknown, preview: boolean) {
  const counts = { added: 0, existing: 0, conflicts: 0, invalid: 0 };
  const backup = data as { version: number; facts: Facts[]; rules: Rule[] };
  if (backup?.version !== 1 || !Array.isArray(backup.facts) || !Array.isArray(backup.rules)) {
    return { ...counts, invalid: 1 };
  }
  return viewingDb.transaction(preview ? 'r' : 'rw', viewingDb.rules, viewingDb.facts, async () => {
    const rules = new Map((await viewingDb.rules.toArray()).map(r => [r.origin, r]));
    const facts = new Map((await viewingDb.facts.toArray()).map(r => [r.id, r]));
    const occupied = new Set((await listViewings()).map(r => r.timeline));
    const localOrigins = new Set(Array.from(facts.values(), r => r.origin));
    for (const rule of backup.rules) {
      if (!validRule(rule)) { counts.invalid++; continue; }
      const old = rules.get(rule.origin);
      if (old || localOrigins.has(rule.origin)) {
        if (JSON.stringify(old) === JSON.stringify(rule)) counts.existing++;
        else counts.conflicts++;
        continue;
      }
      rules.set(rule.origin, rule);
      if (!preview) await viewingDb.rules.add(rule);
      counts.added++;
    }
    for (const row of backup.facts) {
      if (!validFact(row)) { counts.invalid++; continue; }
      const old = facts.get(row.id);
      if (old) {
        if (old.origin === row.origin && old.timestamp === row.timestamp && old.playbackPosition === row.playbackPosition)
          counts.existing++;
        else counts.conflicts++;
        continue;
      }
      const key = timeline(row.origin, rules.get(row.origin)?.revisions.at(-1)?.target);
      const record = { ...row, pic: undefined, sourceUrl: undefined, eligible: row.eligible && !occupied.has(key) };
      facts.set(record.id, record);
      if (!preview) await viewingDb.facts.add(record);
      counts.added++;
    }
    return counts;
  });
}
