import { isLibrary, libraryKey, consolidate, canonicalKey } from './library';
import Dexie, { type EntityTable } from 'dexie';
import { db, exportConfig, planHistory, type ProgressEntry } from './db';
import { flushPendingPersist, PERSIST_KEY } from './persist-storage';
import { exportViewing, restoreViewing } from './viewing';

interface Snapshot {
  id: string;
  at: number;
  bytes: number;
  content: string;
}

// Keep recovery points outside the database being upgraded.
const vault = new Dexie('libretv-backups') as Dexie & { points: EntityTable<Snapshot, 'id'> };
vault.version(1).stores({ points: 'id, at' });

const flags = ['yellowFilter', 'adFilter', 'doubanEnabled', 'recommendSourceTouched', 'autoplayNext', 'imageProxyModeTouched'];
function preferences(state: Record<string, unknown>) {
  const safe: Record<string, unknown> = {};
  for (const name of flags) if (typeof state[name] === 'boolean') safe[name] = state[name];
  if (['douban', 'bangumi', 'hot-list'].includes(String(state.recommendSource)) && typeof state.recommendSource === 'string')
    safe.recommendSource = state.recommendSource;
  if (state.imageProxyMode === 'proxy' || state.imageProxyMode === 'direct') safe.imageProxyMode = state.imageProxyMode;
  return safe;
}

function readSettings(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    const settings = JSON.parse(raw);
    if (settings?.state && typeof settings.state === 'object' && !Array.isArray(settings.state)) return settings.state;
  }
  throw new Error('设置格式无效，未恢复');
}

const choices: Record<string,string[]> = {
  'libretv-theme': ['dark', 'light', 'system'],
  'libretv-autoplay': ['progressive', 'immediate'],
  'libretv-spoilers': ['strict', 'light', 'off'],
  'libretv-source-priority': ['balanced', 'quality', 'speed', 'stability'],
};

export function ratingOrder(value: string | null) {
  const platforms = ['豆瓣','IMDb','TMDB'];
  if (!value) return platforms;
  try {
    const order = JSON.parse(value);
    if (Array.isArray(order) && order.length === 3 && platforms.every(p => order.includes(p))) return order as string[];
  } catch { /* 使用默认顺序 */ }
  return platforms;
}

function localPreferences(get: (key:string) => unknown) {
  const prefs: Record<string,string> = {};
  for (const [key, valid] of Object.entries(choices)) {
    const value = get(key);
    if (typeof value === 'string' && valid.includes(value)) prefs[key] = value;
  }
  const order = get('libretv-rating-order');
  if (typeof order === 'string') prefs['libretv-rating-order'] = JSON.stringify(ratingOrder(order));
  return prefs;
}

export async function createBackup(includeSources = false): Promise<string> {
  const { data } = JSON.parse(await exportConfig());
  if (!includeSources) {
    const state = preferences(readSettings(data[PERSIST_KEY]));
    data[PERSIST_KEY] = JSON.stringify({ state });
    // Credentials may also be embedded in a path or a poster URL.
    const rows = JSON.parse(data.viewingHistory);
    for (const row of rows) {
      delete row.sourceUrl;
      delete row.pic;
    }
    data.viewingHistory = JSON.stringify(rows);
  }
  data.preferences = localPreferences(key => localStorage.getItem(key));
  const library = localStorage.getItem(libraryKey);
  if (library) {
    data.library = JSON.parse(library);
    if (!isLibrary(data.library)) throw new Error('片库数据异常，无法创建保护点');
    if (!includeSources) for (const item of Object.values(data.library.entries) as {pic?:string}[]) delete item.pic;
  }
  data.progress = await db.progress.toArray();
  data.viewing = await exportViewing();
  if (data.viewing.omitted) throw new Error('观看记录异常，无法创建保护点');
  return JSON.stringify({ name: 'LibreTV-Settings', cfgVer: '3.0.0', includeSources, data });
}

export async function listBackups() {
  return vault.points.orderBy('at').reverse().toArray();
}

const limit = 32 * 1024 * 1024;
export function rollover(points: Snapshot[], next: Snapshot) {
  let total = next.bytes;
  let count = 1;
  const remove: string[] = [];
  if (next.id !== 'upgrade') total += points.find(point => point.id === 'upgrade')?.bytes ?? 0;
  if (total > limit) throw new Error('备份空间不足，已保留原恢复点。请手动导出。');
  for (const point of points.filter(p => p.id !== next.id && p.id !== 'upgrade').sort((a,b) => b.at-a.at)) {
    if (total + point.bytes > limit || count >= 10) remove.push(point.id);
    else {
      total += point.bytes;
      count++;
    }
  }
  return remove;
}

async function savePoint(reason: 'upgrade' | 'daily' | 'import') {
  if (reason === 'upgrade' && await vault.points.get('upgrade')) return;
  const content = await createBackup();
  const now = new Date();
  const id = reason === 'daily' ? 'daily-' + now.toLocaleDateString('sv-SE') : reason;
  const next = { id, at: now.getTime(), bytes: new Blob([content]).size, content };
  await vault.transaction('rw', vault.points, async () => {
    const points = await listBackups();
    if (reason === 'upgrade' && points.some(p => p.id === id)) return;
    if (reason === 'daily' && points[0]?.content === content) return;
    const remove = rollover(points, next);
    await vault.points.put(next);
    await vault.points.bulkDelete(remove);
  });
}

export function ensureUpgradeBackup() {
  return savePoint('upgrade');
}

export async function dailyBackup() {
  await ensureUpgradeBackup();
  await savePoint('daily');
}

function array(raw: unknown): unknown[] {
  const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('备份中的记录格式无效');
  return value;
}

export function planProgress(rows: unknown[], local: ProgressEntry[]) {
  const seen = new Map(local.map(row => [row.key, row]));
  const accepted: ProgressEntry[] = [];
  let existing = 0, invalid = 0, conflicts = 0;
  for (const row of rows) {
    const entry = row as ProgressEntry;
    if (!entry || typeof entry.key !== 'string' || !entry.key ||
        ![entry.position, entry.duration, entry.updatedAt].every(n => Number.isFinite(n) && n >= 0) ||
        entry.position > entry.duration) {
      invalid++;
      continue;
    }
    const { key, position, duration, updatedAt } = entry;
    const previous = seen.get(key);
    if (!previous) {
      accepted.push({ key, position, duration, updatedAt });
      seen.set(key, entry);
    } else if (previous.position === position && previous.duration === duration && previous.updatedAt === updatedAt) existing++;
    else conflicts++;
  }
  return { accepted, existing, invalid, conflicts };
}

export type RestoreScope = { history: boolean; viewing: boolean; library: boolean; preferences: boolean; sources: boolean };

function isAddress(value: unknown) {
  if (typeof value !== 'string') return false;
  try { return ['http:', 'https:'].includes(new URL(value).protocol); }
  catch { return false; }
}

function sourceSettings(state: Record<string, unknown>) {
  const output: Record<string, unknown> = {};
  for (const key of ['customAPIs', 'liveSubscriptions', 'subscriptions', 'selectedKeys', 'liveSelectedUrls', 'liveFavorites']) {
    if (!(key in state)) continue;
    const rows = state[key];
    if (!Array.isArray(rows) || !rows.every(row => {
      if (key === 'selectedKeys') return typeof row === 'string';
      if (key === 'liveSelectedUrls' || key === 'liveFavorites') return typeof row === 'string';
      if (!isAddress(row?.url) || (row.name !== undefined && typeof row.name !== 'string')) return false;
      if (key === 'customAPIs') return typeof row.key === 'string' && typeof row.name === 'string' && (!row.detail || isAddress(row.detail));
      if (key === 'liveSubscriptions') return Array.isArray(row.fromSubscriptions) && row.fromSubscriptions.every(isAddress) && (!row.epg || isAddress(row.epg));
      return true;
    })) throw new Error('来源设置格式无效，未恢复');
    output[key] = rows;
  }
  return output;
}

export async function restoreBackup(content: string, scope: RestoreScope, preview = true) {
  const file = JSON.parse(content);
  if (file?.name !== 'LibreTV-Settings' || !file.data || typeof file.data !== 'object' || Array.isArray(file.data))
    throw new Error('不是有效的 LibreTV 备份');
  const data = file.data;
  const history = scope.history ? array(data.viewingHistory) : [];
  const progress = scope.history ? array(data.progress) : [];
  const state = scope.preferences || scope.sources ? readSettings(data[PERSIST_KEY]) : {};
  const patch = {
    ...(scope.preferences ? preferences(state) : {}),
    ...(scope.sources ? sourceSettings(state) : {}),
  };
  const prefs = scope.preferences ? localPreferences(key => data.preferences?.[key]) : {};
  const settings = Object.keys(patch).length + Object.keys(prefs).length;
  if (scope.library && data.library !== undefined && !isLibrary(data.library)) throw new Error('片库格式无效');
  function checkSources() {
    const current = readSettings(localStorage.getItem(PERSIST_KEY));
    if (scope.sources && Object.keys(sourceSettings(state)).some(key => Array.isArray(current[key]) && current[key].length))
      throw new Error('已有来源，请取消选择来源后重试');
  }
  if (scope.sources) {
    flushPendingPersist();
    checkSources();
  }
  if (!preview) {
    await ensureUpgradeBackup();
    await savePoint('import');
  }
  const viewing = scope.viewing && data.viewing !== undefined
    ? await restoreViewing(data.viewing, preview)
    : { added: 0, existing: 0, conflicts: 0, invalid: 0 };
  // Recompute the diff under the write lock. A player may have saved a newer
  // position while the preview dialog was still open.
  const summary = await db.transaction(preview ? 'r' : 'rw', db.history, db.progress, async () => {
    const h = planHistory(history, await db.history.toArray());
    const p = planProgress(progress, await db.progress.toArray());
    if (!preview) {
      if (h.accepted.length) await db.history.bulkAdd(h.accepted);
      if (p.accepted.length) await db.progress.bulkAdd(p.accepted);
    }
    return {
      added: h.accepted.length + p.accepted.length + viewing.added,
      existing: h.existing + p.existing + viewing.existing,
      conflicts: h.conflicts + p.conflicts + viewing.conflicts,
      invalid: h.invalid + p.invalid + viewing.invalid,
      capacity: h.capacity,
      settings,
    };
  });
  if (scope.library && data.library !== undefined) {
    const raw = localStorage.getItem(libraryKey);
    const library = raw ? JSON.parse(raw) : { entries: {}, lists: [] };
    if (raw && !isLibrary(library)) throw new Error('请先核实本机片库');
    const imported = data.library;
    for (const [key, value] of Object.entries(imported.entries)) {
      if (canonicalKey(library,key)!==key && Object.hasOwn(library.entries,canonicalKey(library,key))) {
        summary.conflicts++;
      } else if (Object.hasOwn(library.entries, key)) {
        if (JSON.stringify(value) === JSON.stringify(library.entries[key])) summary.existing++;
        else summary.conflicts++;
      } else {
        Object.defineProperty(library.entries, key, { value, enumerable: true });
        summary.added++;
      }
    }
    for (const list of imported.lists) {
      const previous = library.lists.find((item: {id:string}) => item.id === list.id);
      if (!previous) {
        library.lists.push(list);
        summary.added++;
      } else if (JSON.stringify(previous) === JSON.stringify(list)) summary.existing++;
      else summary.conflicts++;
    }
    // Local detachments and newer associations outrank archived links.
    for (const field of ['sources','seasons'] as const) {
      for (const [id,value] of Object.entries(imported[field] ?? {})) {
        const previous=library[field]?.[id];
        if(previous!==undefined){
          if(JSON.stringify(previous)===JSON.stringify(value))summary.existing++;
          else summary.conflicts++;
          continue;
        }
        const links={...library[field],[id]:value};
        if(!isLibrary({...library,[field]:links})){summary.conflicts++;continue;}
        library[field]=links;
        summary.added++;
      }
    }
    if (!raw) {
      library.pin = imported.pin;
      library.orders = imported.orders;
      library.sorting = imported.sorting;
    }
    if (!preview) localStorage.setItem(libraryKey, JSON.stringify(consolidate(library)));
  }
  if (settings && !preview) {
    flushPendingPersist();
    if (scope.sources) checkSources();
    for (const [key, value] of Object.entries(prefs)) localStorage.setItem(key, value);
    const raw = localStorage.getItem(PERSIST_KEY);
    const current = readSettings(raw);
    const envelope = raw ? JSON.parse(raw) : {};
    localStorage.setItem(PERSIST_KEY, JSON.stringify({ ...envelope, state: { ...current, ...patch } }));
  }
  return summary;
}
