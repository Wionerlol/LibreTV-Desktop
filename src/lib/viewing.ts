import { episodeLabel, episodeNumber } from './episode-label';
import type { VideoInfo } from './types';
import Dexie, { type EntityTable } from 'dexie';
import type { HistoryEntry } from './db';

export type Binding = { work: string; season: number; episode: number; cut: string };
type Target = Binding | null | 'auto';
type Intent = 'resume' | 'rewatch' | 'trial';
export type MediaProof = {title?:string; year?:string; director?:string; cut?:string};
export type Input = Pick<HistoryEntry, 'sourceKey' | 'vodId' | 'title' | 'pic' | 'episodeIndex' | 'totalEpisodes'> & {
  episodeLabel?: string;
  proof?: MediaProof;
  localTaskId?: string;
  legacyPosition?: boolean;
  expectedOrigin?: string;
  expectedTimeline?: string;
  nextLabel?: string;
  episodeLabels?: (string|undefined)[];
  nextIndex?: number;
  mediaUrl: string;
  episodeUrls?: string[];
};
type Interval = [number, number];
type Facts = HistoryEntry & {
  origin: string;
  address?: string;
  localTaskId?: string;
  regularCount?: number;
  proof?: MediaProof;
  episodeLabel?: string;
  nextOrigin?: string;
  rewatchRound?: boolean;
  round: string;
  sequence: number;
  intervals: Interval[];
  intent: Intent;
  eligible: boolean;
  watched: boolean;
  sustained: boolean;
};
export type Viewing = Facts & { main: boolean; timeline: string; sharedWork?: string; binding?: Target };
type Revision = {
  id: string; target: Target; single: boolean; shared?: { key: string; work: string };
  confirmedMedia?: string;
};
type Rule = {
  origin: string;
  revisions: Revision[];
  members?: string[];
  sourceState?: 'confirmed-before-play' | 'removed';
};

export type ViewingRules = ReadonlyMap<string, Rule>;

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

export async function mediaDigest(value: unknown) {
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
  return mediaDigest([input.sourceKey, input.vodId, input.mediaUrl,
    unique ? null : [urls, input.episodeIndex, input.totalEpisodes]]);
}

const edition = /导演剪辑版?|院线版?|未删减版?|无删减版?|加长版?|删减版?|特别版|完整版|剧场版|预告片?|解说|花絮|片段|抢先|枪版|精编|番外|特辑|trailer|teaser|\buncut\b|theatrical cut|extended cut|director['’]s cut/ig;
function cuts(...parts:(string|undefined)[]) {
  return [...new Set(parts.join(' ').toLowerCase().match(edition))].sort().join(' ');
}

// Keep descriptive evidence only. Never store an upstream response, URL or credentials.
export function mediaProof(info?:Partial<VideoInfo>):MediaProof {
  const text=(value?:string)=>safeText(value) ? value.trim() || undefined : undefined;
  return {title:text(info?.title),year:text(info?.year),director:text(info?.director),
    cut:cuts(info?.typeName,info?.remarks) || undefined};
}

export function mediaEvidence(input: Pick<Input, 'title' | 'proof' | 'episodeLabel'>) {
  return JSON.stringify([input.proof, input.episodeLabel]);
}

// A paused cutover has no played fact to match against yet. Only normalize
// exact episode numbers, keeping missing seasons, cuts and all proof intact.
// The original digest remains readable for confirmations saved before this change.
async function confirmationEvidence(input: Pick<Input, 'title' | 'proof' | 'episodeLabel'>) {
  const raw = mediaEvidence(input);
  const normalized = episodeNumber(input.episodeLabel)
    ? mediaEvidence({ ...input, episodeLabel: episodeLabel(0, input.episodeLabel) }) : raw;
  return Promise.all((normalized === raw ? [raw] : [normalized, raw]).map(mediaDigest));
}

// Spaces inside a name are not provider list delimiters.
export function sameDirector(a?:string,b?:string){
  const names=(text?:string)=>(text ?? '').split(/[、,，/|;；\n]+/)
    .map(name=>name.trim().replace(/\s+/g,' ').toLowerCase()).filter(Boolean);
  const other=names(b);
  return names(a).some(name=>other.includes(name));
}

type Evidence = Pick<Viewing,'title'|'episodeLabel'|'proof'|'binding'>;
export function mediaMatches(saved:Evidence,target:Evidence) {
  const title=(item:Evidence)=>(item.proof?.title || item.title).trim();
  if(title(saved)!==title(target))return false;
  const a=saved.proof,b=target.proof;
  if(a?.year && b?.year && a.year!==b.year)return false;
  if(a?.director && b?.director && !sameDirector(a.director,b.director))return false;
  if((a?.cut ?? '')!==(b?.cut ?? '') || cuts(saved.episodeLabel)!==cuts(target.episodeLabel))return false;
  const label=(item:Evidence)=>item.episodeLabel?.trim().replace(/^正片$/,'') ?? '';
  if(label(saved)===label(target))return true;
  const before=episodeNumber(saved.episodeLabel);
  const after=episodeNumber(target.episodeLabel);
  if(!after)return false;
  if(before && before.episode===after.episode && before.season===after.season)return true;
  const correction=saved.binding;
  return !!correction && correction!=='auto' && correction.episode===after.episode && correction.season===after.season;
}

// Keep the original digest for compatible history and corrections. A reused
// address gets a separate identity without rewriting existing facts or rules.
export async function resolveMediaOrigin(input: Input, rows?: Viewing[], rules?: ViewingRules) {
  const state = rows ? { rows, rules: rules ?? new Map() } : await readViewingState();
  return (await inspectMediaOrigin(input, state.rows, state.rules)).origin;
}

function requiresOriginalRecord(rule: Rule | undefined, evidence: string[]) {
  if (!rule) return false;
  const revision = rule.revisions.at(-1);
  if (rule.sourceState === 'removed') return true;
  if (!revision || revision.target === 'auto' && !revision.shared) return false;
  // An older confirmation without media evidence cannot anchor an address.
  return rule.sourceState !== 'confirmed-before-play' || !revision.confirmedMedia || !evidence.includes(revision.confirmedMedia);
}

export async function inspectMediaOrigin(input: Input, rows: Viewing[], rules: ViewingRules) {
  const address = await viewingOrigin(input);
  const records = rows.filter(r => r.origin === address || r.address === address);
  const groups=new Map<string,Viewing[]>();
  for(const row of records){
    const group=groups.get(row.origin) ?? [];
    group.push(row);
    groups.set(row.origin,group);
  }
  const compatible:string[]=[];
  const confirmed:string[]=[];
  const direct=new Set<string>();
  const evidence = await confirmationEvidence(input);
  const unverified = (origin: string) => !groups.has(origin) && requiresOriginalRecord(rules.get(origin), evidence);
  const result = (origin: string) => ({
    origin,
    raw: address,
    reused: origin !== address && !groups.get(origin)?.some(r => r.eligible || r.main) &&
      (unverified(address) || !!groups.get(address)?.some(r => r.eligible || r.main)),
  });
  for(const [origin,group] of groups){
    const active=group.filter(r=>r.eligible || r.main);
    const anchors=active.length ? active : group;
    if(!anchors.length)continue;
    if(!matchesHistory(anchors,input))continue;
    compatible.push(origin);
    if(anchors.some(r=>mediaMatches({...r,binding:undefined},input)))direct.add(origin);
    // A short play during a metadata outage must not shadow either known edition.
    if(anchors.some(r=>(!input.proof?.director || r.proof?.director) &&
        (!input.proof?.year || r.proof?.year)))confirmed.push(origin);
  }
  // A repaired label can also match a correction on a different record.
  // Its own recorded source label takes precedence over that inferred match.
  if (compatible.length > 1 && direct.size === 1) return result([...direct][0]);
  if (confirmed.length === 1) return result(confirmed[0]);
  if (compatible.length === 1) return result(compatible[0]);
  if (!groups.has(address) && !unverified(address) && !compatible.length) return result(address);
  // More than one edition fits a partial response. Never fall back to
  // whichever edition happened to claim the original address first.
  const n=episodeNumber(input.episodeLabel);
  const proof=input.proof;
  let origin = await mediaDigest(['media-v2',address,(proof?.title || input.title).trim(),
    n ? [n.season,n.episode] : input.episodeLabel?.trim(),proof?.year,proof?.director,cuts(input.episodeLabel,proof?.cut)]);
  // A previously corrected replacement can itself be deleted and reused.
  const originalReplacement = origin;
  while (unverified(origin)) origin = await mediaDigest(['media-v2-unverified', origin]);
  const resolved = result(origin);
  return { ...resolved, reused: resolved.reused ||
    origin !== originalReplacement && !groups.get(origin)?.some(r => r.eligible || r.main) };
}

// After a provider repairs a label, both its original label and the confirmed
// target are valid. Always retain the first label as evidence across sessions.
function matchesHistory(records:Viewing[],input:Input) {
  if(!records.length)return true;
  const first=records.reduce((a,b)=>a.sequence<b.sequence?a:b);
  return mediaMatches(first,input) && records.every(row=>mediaMatches(
    first.binding && first.binding!=='auto' ? {...row,episodeLabel:first.episodeLabel} : row,input));
}

export function timeline(origin: string, binding?: Target) {
  return binding && binding !== 'auto'
    ? JSON.stringify([binding.work, binding.season, binding.episode, binding.cut])
    : origin;
}

export function projectViewings(rows: Facts[], rules: Rule[]): Viewing[] {
  const bindings = new Map(rules.map(r => [r.origin, r.revisions.at(-1)]));
  // A provider can repair a label while a manual binding is active.
  // Undo then leaves two different labels on one stored origin. Project
  // incompatible facts onto a stable separate identity derived from their
  // first event, without rewriting raw addresses, positions or backups.
  const groups=new Map<string,{anchor:Facts;origin:string}[]>();
  const members=new Map<string,string>();
  for(const rule of rules)for(const id of rule.members ?? [])members.set(id,rule.origin);
  const projected=[...rows].sort((a,b)=>a.sequence-b.sequence).map(row=>{
    const group=groups.get(row.origin) ?? [];
    const derived=row.origin.slice(0,32)+row.id.replaceAll('-','');
    // Older backups have no member list, but their split rules already
    // encode the first event ID. Respect that decision even after deletion.
    const pinned=members.get(row.id) ?? (bindings.has(derived) ? derived : undefined);
    const match=group.find(({anchor})=>mediaMatches(anchor,row)) ??
      group.find(({anchor,origin})=>mediaMatches({...anchor,binding:bindings.get(origin)?.target},row));
    const origin=pinned?.startsWith(row.origin.slice(0,32)) ? pinned :
      match?.origin ?? (group.length ? derived : row.origin);
    if(!group.some(item=>item.origin===origin))group.push({anchor:row,origin});
    groups.set(row.origin,group);
    return origin===row.origin ? row : {...row,origin,address:row.address ?? row.origin};
  });
  // Older records saved the next source slot before manual corrections.
  // Rebuild only from unambiguous origins in the same provider, season and cut.
  const slot = (row: Facts, target: Binding, delta = 0) =>
    JSON.stringify([row.sourceKey,row.vodId,target.work,target.season,target.cut,target.episode + delta]);
  const corrected = new Map<string,string | null>();
  for (const row of projected) {
    const target = bindings.get(row.origin)?.target;
    if (!target || target === 'auto') continue;
    const id = slot(row,target);
    if (!corrected.has(id)) corrected.set(id,row.origin);
    else if (corrected.get(id)!==row.origin) corrected.set(id,null);
  }
  const active = new Set<string>();
  return projected.reverse().map(row => {
    const revision = bindings.get(row.origin);
    const binding = revision?.target;
    const key = revision?.shared?.key ?? timeline(row.origin, binding);
    const main = row.eligible && !active.has(key);
    if (main) active.add(key);
    const nextOrigin = binding && binding!=='auto'
      ? binding.season && corrected.get(slot(row,binding))===row.origin
        ? corrected.get(slot(row,binding,1)) ?? undefined : undefined
      : binding===null || row.nextOrigin && bindings.get(row.nextOrigin)?.target===null ? undefined : row.nextOrigin;
    return { ...row, nextOrigin, timeline: key, main, binding, sharedWork: revision?.shared?.work };
  });
}

// Group only adjacent, continuous positions. Keep every original record so
// trial positions and split sources can still be reopened independently.
export function viewingSessions(rows: Viewing[]) {
  const sessions: Viewing[][] = [];
  for (const row of rows) {
    const session = sessions.at(-1);
    const later = session?.at(-1);
    const start = later?.intervals[0]?.[0];
    const elapsed = later?.intervals.reduce((sum,[a,b])=>sum+b-a,0) ?? 0;
    if (session && later && later.timeline === row.timeline && later.round === row.round &&
        later.eligible && row.eligible && later.intent !== 'rewatch' && start !== undefined &&
        Math.abs(row.playbackPosition-start) <= 3 && later.timestamp >= row.timestamp &&
        later.timestamp-row.timestamp <= (elapsed+300)*1000) session.push(row);
    else sessions.push([row]);
  }
  return sessions;
}

export function readViewingState() {
  return viewingDb.transaction('r', viewingDb.facts, viewingDb.rules, async () => {
    const facts = await viewingDb.facts.toArray();
    const rules = await viewingDb.rules.toArray();
    return { rows: projectViewings(facts, rules), rules: new Map(rules.map(rule => [rule.origin, rule])) };
  });
}

export async function listViewings() {
  return (await readViewingState()).rows;
}

export function removeViewing(id: string, sequence: number) {
  return viewingDb.transaction('rw', viewingDb.rules, viewingDb.facts, async () => {
    const original = await viewingDb.facts.get(id);
    if (!original || original.sequence !== sequence) throw Error('记录已变化');
    const rows = await listViewings();
    const row = rows.find(event => event.id === id);
    if (row) {
      // Keep the manual decision without retaining deleted playback information.
      // Restoring the original fact makes the decision usable again.
      await rememberSplits(rows);
      const rule = await viewingDb.rules.get(row.origin);
      if (rule && !rows.some(event => event.origin === row.origin && event.id !== id)) {
        await viewingDb.rules.put({ ...rule, sourceState: 'removed' });
      }
    }
    await viewingDb.facts.delete(id);
    return original;
  });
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
  const originals = origins.map(origin => rows.find(r => r.origin === origin));
  if (origins.length > 1 && target && target !== 'auto' && originals.some((row,i) =>
    !row || row.sourceKey !== originals[0]?.sourceKey || row.vodId !== originals[0]?.vodId ||
    (i > 0 && row.episodeIndex <= (originals[i-1]?.episodeIndex ?? -1)))) {
    throw new Error('源内位置重复或顺序已变化，请逐集确认');
  }
  const changes = origins.map((origin, i) => {
    const group = rows.filter(row => row.origin === origin);
    if (!group.length) throw new Error('找不到原始记录');
    const before = rules[i]?.revisions.at(-1);
    const after = target && target !== 'auto' ? { ...target, episode: target.episode + (group[0].episodeIndex - originals[0]!.episodeIndex) * direction } : target;
    if (after !== null && after !== 'auto' && !validBinding(after)) throw new Error('请核对作品、季集和剪辑');
    const aligned = after && after !== 'auto' ? rows.filter(row => row.origin !== origin &&
      row.timeline === timeline(origin,after) && row.main) : [];
    return { origin, before, after, records: group.length, originalIndex: group[0].episodeIndex,
      originalLabel: group[0].episodeLabel, positions: group.map(row=>row.playbackPosition),
      aligned: aligned.map(row=>({origin:row.origin,position:row.playbackPosition,sequence:row.sequence})),
      lastSequence:group[0].sequence,
      exception: origins.length > 1 && !!before && (before.single || before.target === null) };
  });
  return { id: recordId(), changes };
}

// Freeze the identities exposed by a split, without editing the facts.
// All events in the projected group survive deletion of its first event.
async function rememberSplits(rows:Viewing[]) {
  if(!rows.some(row=>row.address))return;
  const raw=new Map((await viewingDb.facts.toArray()).map(row=>[row.id,row.origin]));
  const groups=new Map<string,string[]>();
  for(const row of rows){
    if(raw.get(row.id)===row.origin)continue;
    const ids=groups.get(row.origin) ?? [];
    ids.push(row.id);
    groups.set(row.origin,ids);
  }
  for(const [origin,ids] of groups){
    const rule=await viewingDb.rules.get(origin) ?? {origin,revisions:[]};
    const members=[...new Set([...(rule.members ?? []),...ids])];
    if(members.length!==rule.members?.length)await viewingDb.rules.put({...rule,members});
  }
}

export function applyCorrection(plan: Awaited<ReturnType<typeof previewCorrection>>) {
  return viewingDb.transaction('rw', viewingDb.rules, viewingDb.facts, async () => {
    const rows = await listViewings();
    for (const c of plan.changes) {
      if (c.exception) continue;
      const destination = timeline(c.origin,c.after);
      const aligned = c.after && c.after !== 'auto' ? rows.filter(row=>row.origin!==c.origin &&
        row.timeline===destination && row.main) : [];
      if (rows.find(row=>row.origin===c.origin)?.sequence !== c.lastSequence ||
          aligned.length !== c.aligned.length || aligned.some((row,i)=>row.sequence!==c.aligned[i].sequence ||
          row.origin!==c.aligned[i].origin || row.playbackPosition!==c.aligned[i].position))
        throw new Error('已预览的位置发生变化，请重新核对');
    }
    await rememberSplits(rows);
    for (const c of plan.changes) {
      if (c.exception) continue;
      const rule = await viewingDb.rules.get(c.origin) ?? { origin: c.origin, revisions: [] };
      if (rule.revisions.at(-1)?.id !== c.before?.id ||
        rows.filter(r=>r.origin===c.origin).length !== c.records) {
        throw new Error('记录已变化，请重新核对');
      }
      rule.revisions.push({ id: plan.id, target: c.after, single: plan.changes.length === 1 });
      await viewingDb.rules.put(rule);
    }
  });
}

// A confirmed pair shares only this media timeline. Never invent a season,
// episode or cut from a title, and never override a detached origin.
export async function linkEquivalent(from: string, to: string,
  targetMedia: Pick<Input, 'title' | 'proof' | 'episodeLabel'>,
  sourceMedia?: Pick<Input, 'title' | 'proof' | 'episodeLabel'>) {
  if (!validOrigin(from) || !validOrigin(to) || from === to) throw new Error('请核对来源');
  const [evidence] = await confirmationEvidence(targetMedia);
  const sourceEvidence = sourceMedia ? await confirmationEvidence(sourceMedia) : [];
  await pendingWrites;
  return viewingDb.transaction('rw', viewingDb.rules, viewingDb.facts, async () => {
    const [a,b] = await viewingDb.rules.bulkGet([from,to]);
    const left = a?.revisions.at(-1);
    const right = b?.revisions.at(-1);
    if (left?.target === null || right?.target === null) throw new Error('已手动解绑，请先在历史中恢复关联');
    const explicit = (r?: Revision) => r?.target && r.target !== 'auto' ? r.target : undefined;
    const target = explicit(left) ?? explicit(right);
    if (target && (left?.shared || right?.shared) ||
        explicit(left) && explicit(right) && timeline(from,left?.target) !== timeline(to,right?.target) ||
        left?.shared && right?.shared && left.shared.key !== right.shared.key) {
      throw new Error('两个版本已有不同关联，请在历史中核对');
    }
    const rows = await listViewings();
    // A paused intermediate source has no viewing fact. Reuse only its
    // verified link to a surviving timeline, without inventing playback.
    const current = rows.find(r => r.origin === from) ??
      (left?.shared && a?.sourceState === 'confirmed-before-play' && !requiresOriginalRecord(a, sourceEvidence)
        ? rows.find(r => r.timeline === left.shared?.key) : undefined);
    if (!current) throw new Error('请先播放当前分集后再确认同版');
    const beforePlay = !rows.some(row => row.origin === to);
    const proof = targetMedia.proof;
    if (beforePlay && (!proof?.title ||
        !(proof.year || proof.director || proof.cut || episodeNumber(targetMedia.episodeLabel)))) {
      // A successful manual cutover can use this position once. Sparse
      // metadata cannot grant an unplayed address a persistent timeline.
      return false;
    }
    const shared = target ? undefined : left?.shared ?? right?.shared ?? {
      key: recordId(), work: JSON.stringify([current.sourceKey,current.vodId]),
    };
    const id = recordId();
    for (const [origin,rule] of [[from,a],[to,b]] as const) {
      const old = rule?.revisions.at(-1);
      if (old?.shared || explicit(old)) continue;
      const next: Rule = rule ?? { origin, revisions: [] };
      const pending = origin === to && beforePlay;
      if (pending) next.sourceState = 'confirmed-before-play';
      next.revisions.push({ id, single:true, target:target ?? 'auto', shared,
        confirmedMedia:pending ? evidence : undefined });
      await viewingDb.rules.put(next);
    }
    return true;
  });
}

export function undoCorrection(id: string) {
  return viewingDb.transaction('rw', viewingDb.rules, viewingDb.facts, async () => {
    let restored = 0;
    for (const rule of await viewingDb.rules.toArray()) {
      if (rule.revisions.at(-1)?.id !== id) continue;
      rule.revisions.pop();
      // Even empty rules protect a local undo from stale imports.
      await viewingDb.rules.put(rule);
      restored++;
    }
    if(restored)await rememberSplits(await listViewings());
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

// A continuing round retains its position and completion evidence. Only
// actual viewing after removal can reverse the user's home-page choice.
export function sustainedAfter(rows: Viewing[], row: Viewing, hiddenAt = Infinity) {
  if (!row.sustained || row.timestamp <= hiddenAt) return false;
  const recent = rows.filter(r => r.timeline === row.timeline && r.round === row.round &&
    r.timestamp > hiddenAt && r.eligible && r.intent !== 'trial');
  return viewingStatus(recent.flatMap(r => r.intervals), row.duration, row.playbackPosition,
    Math.max(0, viewingSessions(recent).length - 1)).sustained;
}

// A provider list can contain specials. Only persist a regular-season
// baseline when every slot can be classified without guessing.
function regularCount(input:Input) {
  const labels=input.episodeLabels;
  const current=episodeNumber(input.episodeLabel);
  if(!labels || labels.length!==input.totalEpisodes || !current?.episode || current.season===0)return;
  const episodes=new Set<number>();
  for(const label of labels){
    const n=episodeNumber(label);
    if(n?.season===0 || !n && /^(?:特别篇|番外|剧场版|SP)\s*\d*$/i.test(label?.trim() ?? ''))continue;
    if(!n?.episode || n.season!==current.season || episodes.has(n.episode))return;
    episodes.add(n.episode);
  }
  if(episodes.has(current.episode) && episodes.size===Math.max(...episodes))return episodes.size;
}

let current: symbol | undefined;
// Serialize snapshots across player replacements, including delayed origin hashes.
let pendingWrites = Promise.resolve();
export function startViewing(input: Input, intent: Intent = 'resume', resumeEvent?: string) {
  // Sessions may be created before a decoder exists. Start the async work
  // only when a caller is ready to handle failures.
  const count=regularCount(input);
  let originPromise: Promise<string> | undefined;
  let nextPromise: Promise<string> | undefined;
  let cachedIndex: number | undefined;
  function nextOrigin() {
    const i = input.nextIndex;
    if (i === undefined || !input.episodeUrls?.[i] || i === input.episodeIndex) return;
    if (i !== cachedIndex) { cachedIndex=i; nextPromise=undefined; }
    return nextPromise ??= resolveMediaOrigin({...input, episodeLabel:input.nextLabel, episodeIndex:i, mediaUrl:input.episodeUrls[i]});
  }
  const readOrigin = () => originPromise ??= resolveMediaOrigin(input);
  let evidencePromise: Promise<string[]> | undefined;
  const readEvidence = () => evidencePromise ??= confirmationEvidence(input);
  function verify(origin:string,key:string,rows:Viewing[],rule:Rule|undefined,evidence:string[]) {
    const group = rows.filter(row => row.origin === origin);
    if(input.expectedOrigin && input.expectedOrigin!==origin ||
       input.expectedTimeline && input.expectedTimeline!==key ||
       !group.length && requiresOriginalRecord(rule,evidence) ||
       !matchesHistory(group.filter(row => row.eligible),input))
      throw Error('媒体归属或时间线已变化，请重新核对');
  }
  async function previous() {
    await pendingWrites;
    const origin = await readOrigin();
    const { rows, rules } = await readViewingState();
    const rule = rules.get(origin);
    const key = rule?.revisions.at(-1)?.shared?.key ?? timeline(origin, rule?.revisions.at(-1)?.target);
    verify(origin,key,rows,rule,await readEvidence());
    return rows.find(r => r.timeline === key &&
      (resumeEvent ? r.id === resumeEvent && r.origin === origin && r.eligible : r.main));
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
      let savedSustained = false;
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
          const address=await viewingOrigin(input);
          const successor = await nextOrigin();
          const evidence = await readEvidence();
          await viewingDb.transaction('rw', viewingDb.facts, viewingDb.rules, async () => {
            const rows = await listViewings();
            const rule = await viewingDb.rules.get(origin);
            const key = rule?.revisions.at(-1)?.shared?.key ?? timeline(origin, rule?.revisions.at(-1)?.target);
            verify(origin,key,rows,rule,evidence);
            const selected = intent === 'resume' && resumeEvent && !seeking
              ? rows.find(r => r.id === resumeEvent && r.origin === origin && r.timeline === key && r.eligible)
              : undefined;
            const prior = selected ?? rows.find(r => r.main && r.timeline === key);
            if (resumeEvent && !seeking && !selected) throw new Error('所选记录已变化，请重新选择');
            const same = rows.find(r => r.id === eventId);
            // An old card has a position but no round identity. Once a main
            // position exists, even sustained playback from that card is a
            // separate visit. Only an explicit resumeEvent selects an old round.
            const replay = input.legacyPosition && intent === 'resume' && !resumeEvent &&
              (same?.intent === 'trial' || !!prior && prior.id !== eventId);
            const round = same?.round ?? (replay || intent === 'rewatch' && !seeking ? eventId : prior?.round ?? eventId);
            const history = rows.filter(r => r.id !== eventId && r.round === round && r.timeline === key && r.eligible);
            const { sustained, watched } = viewingStatus(
              [...snapshot, ...history.flatMap(r => r.intervals)], duration, position, history.length);
            // A legacy link or a seek before the first sample can begin far
            // from the current round without emitting a previous interval.
            // Such a sample must qualify on its own, never on borrowed time.
            const trial = replay || intent === 'trial' || ((seeking || intent === 'resume') && !!prior && prior.id !== eventId &&
              Math.abs(snapshot[0][0] - prior.playbackPosition) > 3 &&
              (snapshot[0][0] < prior.playbackPosition || !viewingStatus(snapshot, duration, position).sustained));
            const eligible = !trial && (intent === 'rewatch' || sustained || !!prior &&
              (prior.id === eventId || Math.abs(snapshot[0][0] - prior.playbackPosition) <= 3));
            const { sourceKey, vodId, title, pic, episodeIndex, totalEpisodes } = input;
            await viewingDb.facts.put({
              id: eventId, origin, sourceKey, vodId, title, pic, episodeIndex, totalEpisodes,
              regularCount:count,
              localTaskId:safeText(input.localTaskId) ? input.localTaskId : undefined,
              address:origin!==address ? address : undefined,
              proof:input.proof,
              nextOrigin: successor ?? (prior?.origin === origin ? prior.nextOrigin : undefined),
              episodeLabel: safeText(input.episodeLabel) ? input.episodeLabel : undefined,
              rewatchRound: !trial && (same?.rewatchRound || (intent === 'rewatch' && !seeking) ||
                history.some(r => r.rewatchRound || r.intent === 'rewatch')),
              sequence: (rows[0]?.sequence ?? 0) + 1, timestamp, duration, playbackPosition: position, round, intent: replay ? 'trial' : intent, intervals: snapshot,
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
          // Short clips can qualify before the next periodic write. Persist
          // the transition immediately even if navigation skips pause.
          const qualified = !savedSustained && viewingStatus(intervals,video.duration,time).sustained;
          if (qualified) savedSustained = true;
          if (qualified || !lastWrite || now - lastWrite >= 5000) flush();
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
          savedSustained = false;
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
function validShared(value: NonNullable<Revision['shared']>) {
  if (!value || !only(value,['key','work']) || !uuid(value.key) || typeof value.work !== 'string') return false;
  try {
    const pair: unknown = JSON.parse(value.work);
    return Array.isArray(pair) && pair.length === 2 && pair.every(safeText) && JSON.stringify(pair) === value.work;
  } catch { return false; }
}
const validRule = (rule: Rule) => validOrigin(rule?.origin) && only(rule, ['origin', 'revisions', 'members', 'sourceState']) &&
  (rule.sourceState === undefined || rule.sourceState === 'removed' || rule.sourceState === 'confirmed-before-play') &&
  (rule.members===undefined || Array.isArray(rule.members) && rule.members.every(uuid) &&
    rule.members.some(id=>id.replaceAll('-','')===rule.origin.slice(32))) && Array.isArray(rule.revisions) &&
  rule.revisions.every(r => uuid(r?.id) && only(r, ['id', 'target', 'single','shared','confirmedMedia']) &&
    (r.confirmedMedia === undefined || validOrigin(r.confirmedMedia)) &&
    (r.shared === undefined || r.target === 'auto' && validShared(r.shared)) && typeof r.single === 'boolean' &&
    (r.target === 'auto' || r.target === null || validBinding(r.target) &&
      only(r.target, ['work', 'season', 'episode', 'cut']) && safeText(r.target.work) && safeText(r.target.cut)));
const validFact = (row: Facts) => validOrigin(row?.origin) && uuid(row.id) && uuid(row.round) &&
  only(row, ['id','origin','sourceKey','vodId','title','pic','sourceUrl','episodeIndex','totalEpisodes',
    'address','localTaskId','regularCount','proof','episodeLabel','nextOrigin','rewatchRound','sequence','timestamp','duration','playbackPosition','round','intent','intervals','eligible','sustained','watched']) &&
  (row.regularCount===undefined || Number.isSafeInteger(row.regularCount) && row.regularCount>0 && row.regularCount<=row.totalEpisodes) &&
  (row.localTaskId===undefined || safeText(row.localTaskId)) &&
  (row.address===undefined || validOrigin(row.address)) &&
  (row.proof===undefined || !!row.proof && typeof row.proof==='object' && !Array.isArray(row.proof) &&
    only(row.proof,['title','year','director','cut']) && Object.values(row.proof).every(v=>v===undefined || safeText(v))) &&
  (row.nextOrigin === undefined || validOrigin(row.nextOrigin)) &&
  (row.episodeLabel === undefined || safeText(row.episodeLabel)) &&
  (row.rewatchRound === undefined || typeof row.rewatchRound === 'boolean') &&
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
    const localOrigins = new Set([
      ...Array.from(facts.values(), row => row.origin),
      ...projectViewings([...facts.values()], [...rules.values()]).map(row => row.origin),
    ]);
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
    const localIds = new Set(facts.keys());
    const incoming: Facts[] = [];
    for (const row of backup.facts) {
      if (!validFact(row)) { counts.invalid++; continue; }
      const old = facts.get(row.id);
      if (old) {
        if (old.origin === row.origin && old.timestamp === row.timestamp && old.playbackPosition === row.playbackPosition)
          counts.existing++;
        else counts.conflicts++;
        continue;
      }
      facts.set(row.id, row);
      incoming.push(row);
      counts.added++;
    }
    // A backup can add a split rule and its viewing in separate imports.
    // Compare the effective timelines only after projecting the split.
    const projected = projectViewings([...facts.values()], [...rules.values()]);
    const occupied = new Set(projected.filter(row => row.eligible && localIds.has(row.id)).map(row => row.timeline));
    const keys = new Map(projected.map(row => [row.id, row.timeline]));
    for (const row of incoming) {
      if (!preview) await viewingDb.facts.add({
        ...row, pic: undefined, sourceUrl: undefined,
        eligible: row.eligible && !occupied.has(keys.get(row.id)!),
      });
    }
    return counts;
  });
}
