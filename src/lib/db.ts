import Dexie, { type EntityTable } from 'dexie';
import type { SourceConfig } from './types';
// 仅类型引入：store.ts 运行时会引用本模块，反向只取类型不会形成运行时循环
import type { LiveProbeEntry } from './store';
import { PERSIST_KEY, flushPendingPersist } from './persist-storage';

/**
 * IndexedDB 持久化（替代旧版 localStorage 数据库）：
 * - 观看历史不再冗余存储全集 URL 列表（旧版长剧 × 50 条极易撑爆 5MB 配额），
 *   只存定位信息（sourceKey+vodId+index），进入播放页时按需重新拉详情，
 *   顺带免费获得「剧集更新同步」能力。
 * - v2：直播测活缓存从 localStorage（随 zustand persist 整体重写）迁入独立表，
 *   高频写入不再拖累设置快照的序列化。
 */

export interface HistoryEntry {
  /** Explicit source match only. Original ordinal and time remain intact. */
  confirmedEpisode?: {origin:string; evidence:string; label:string};
  /** 主键：`${sourceKey}_${vodId}` */
  id: string;
  sourceKey: string;
  sourceUrl?: string;
  vodId: string;
  title: string;
  pic?: string;
  episodeIndex: number;
  totalEpisodes: number;
  playbackPosition: number;
  duration: number;
  timestamp: number;
}

export interface ProgressEntry {
  key: string; // `${sourceKey}_${vodId}_${episodeIndex}`
  position: number;
  duration: number;
  updatedAt: number;
}

export interface SearchHistoryEntry {
  text: string;
  timestamp: number;
}

export interface SegmentMetaEntry {
  /** Cache Storage 中的 key（归一化的分片绝对地址，或同源代理地址） */
  key: string;
  /** 所属剧集：`${source}:${vodId}:${episodeIndex}`，用于按集淘汰 */
  episodeKey: string;
  /** 片段序号（1 基，便于排查） */
  index: number;
  bytes: number;
  /** 预取时记录的真实耗时（毫秒），loader 命中缓存时合成进 hls.js stats 防 ABR 误判 */
  costMs: number;
  lastAccess: number;
}

export type DownloadStatus = 'waiting' | 'downloading' | 'paused' | 'completed' | 'error';

export interface DownloadTaskEntry {
  id: string;
  /** 播放页 m3u8 地址（直连或代理形式，入队时的原样） */
  url: string;
  title: string;
  /** 输出格式 */
  format: 'TS' | 'MP4';
  status: DownloadStatus;
  finished: number;
  total: number;
  errorNum: number;
  desktopRecoveryBlocked?: boolean;
  createdAt: number;
  updatedAt: number;
}

export const db = new Dexie('libretv') as Dexie & {
  history: EntityTable<HistoryEntry, 'id'>;
  progress: EntityTable<ProgressEntry, 'key'>;
  searchHistory: EntityTable<SearchHistoryEntry, 'text'>;
  liveProbe: EntityTable<LiveProbeEntry & { url: string }, 'url'>;
  segmentMeta: EntityTable<SegmentMetaEntry, 'key'>;
  downloads: EntityTable<DownloadTaskEntry, 'id'>;
};

db.version(1).stores({
  history: 'id, timestamp',
  progress: 'key, updatedAt',
  searchHistory: 'text, timestamp',
});

// v2 仅新增表；Dexie 会自动继承低版本的表结构
db.version(2).stores({
  liveProbe: 'url',
});

// v3：视频片段缓存元数据（Cache Storage 存字节、这里存 LRU 索引）与离线下载任务
db.version(3).stores({
  segmentMeta: 'key, episodeKey, lastAccess',
  downloads: 'id, createdAt',
});

export const MAX_HISTORY = 100;
export const MAX_SEARCH_HISTORY = 10;

export async function upsertHistory(entry: Omit<HistoryEntry, 'id'>): Promise<void> {
  const id = `${entry.sourceKey}_${entry.vodId}`;
  const existing = await db.history.get(id);
  const sameEpisode = existing?.episodeIndex === entry.episodeIndex;
  const merged: HistoryEntry = {
    ...existing,
    ...entry,
    confirmedEpisode:entry.confirmedEpisode,
    id,
    playbackPosition: entry.playbackPosition > 10 || !sameEpisode ? entry.playbackPosition : existing?.playbackPosition ?? 0,
    duration: entry.duration || (sameEpisode && existing?.duration) || 0,
    timestamp: Date.now(),
  };
  await db.history.put(merged);
  // 淘汰最旧记录
  const count = await db.history.count();
  if (count > MAX_HISTORY) {
    const oldest = await db.history.orderBy('timestamp').limit(count - MAX_HISTORY).toArray();
    await db.history.bulkDelete(oldest.map((o) => o.id));
  }
}

export async function updateHistoryProgress(
  sourceKey: string,
  vodId: string,
  position: number,
  duration: number
): Promise<void> {
  const id = `${sourceKey}_${vodId}`;
  const existing = await db.history.get(id);
  if (!existing) return;
  if (Math.abs(existing.playbackPosition - position) < 2 && Math.abs(existing.duration - duration) < 2) return;
  await db.history.update(id, {
    playbackPosition: position,
    duration,
    timestamp: Date.now(),
  });
}

export async function removeHistory(sourceKey: string, vodId: string): Promise<void> {
  await db.history.delete(`${sourceKey}_${vodId}`);
}

export async function clearAllHistory(): Promise<void> {
  // 一并清进度表：否则从历史重新打开时可能取到已清空的旧进度
  await Promise.all([db.history.clear(), db.progress.clear()]);
}

export function progressKeyOf(sourceKey: string, vodId: string, episodeIndex: number): string {
  return `${sourceKey}_${vodId}_${episodeIndex}`;
}

export async function saveProgress(sourceKey: string, vodId: string, episodeIndex: number, position: number, duration: number): Promise<void> {
  if (!duration || position < 1) return;
  await db.progress.put({
    key: progressKeyOf(sourceKey, vodId, episodeIndex),
    position,
    duration,
    updatedAt: Date.now(),
  });
}

export async function clearProgress(sourceKey: string, vodId: string, episodeIndex: number): Promise<void> {
  await db.progress.delete(progressKeyOf(sourceKey, vodId, episodeIndex));
}

export async function addSearchHistory(text: string): Promise<void> {
  const t = text.trim().slice(0, 50);
  if (!t) return;
  await db.searchHistory.put({ text: t, timestamp: Date.now() });
  const count = await db.searchHistory.count();
  if (count > MAX_SEARCH_HISTORY) {
    const oldest = await db.searchHistory.orderBy('timestamp').limit(count - MAX_SEARCH_HISTORY).toArray();
    await db.searchHistory.bulkDelete(oldest.map((o) => o.text));
  }
}

export async function removeSearchHistory(text: string): Promise<void> {
  await db.searchHistory.delete(text);
}

export async function clearSearchHistory(): Promise<void> {
  await db.searchHistory.clear();
}

/** 撤销「清空搜索记录」：按原时间戳回填，保持原有顺序 */
export async function restoreSearchHistory(entries: SearchHistoryEntry[]): Promise<void> {
  if (entries.length === 0) return;
  await db.searchHistory.bulkPut(entries);
}

// —— 直播测活缓存（TTL 过滤由调用方负责，本层只管存取） ——

export async function loadLiveProbeResults(): Promise<Record<string, LiveProbeEntry>> {
  const rows = await db.liveProbe.toArray();
  const out: Record<string, LiveProbeEntry> = {};
  for (const r of rows) out[r.url] = r;
  return out;
}

export async function saveLiveProbeResults(entries: Record<string, LiveProbeEntry>): Promise<void> {
  const rows = Object.entries(entries).map(([url, e]) => ({ ...e, url }));
  if (rows.length > 0) await db.liveProbe.bulkPut(rows);
}

export async function clearLiveProbeResultsDb(): Promise<void> {
  await db.liveProbe.clear();
}

// —— 配置导入导出（兼容旧版 LibreTV-Settings JSON 结构的导出格式） ——

export async function exportConfig(): Promise<string> {
  // 导出前 flush：把节流缓冲中的最新设置落盘，避免导出的是 800ms 前的旧快照
  flushPendingPersist();
  const history = await db.history.toArray();
  const settings = localStorage.getItem(PERSIST_KEY);

  const data: Record<string, unknown> = {
    viewingHistory: JSON.stringify(history),
  };
  if (settings) data[PERSIST_KEY] = settings;

  return JSON.stringify({
    name: 'LibreTV-Settings',
    time: Date.now().toString(),
    cfgVer: '2.0.0',
    data,
  });
}

interface ConfigImportResult {
  historyImported: number;
  historySkipped: number;
  invalidHistoryRows: number;
}

function historyIdentifier(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
}

function historyNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function normalizeHistoryRow(row: unknown): HistoryEntry | undefined {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return;
  const item = row as Record<string, unknown>;
  const sourceKey = historyIdentifier(item.sourceKey) ?? historyIdentifier(item.sourceCode) ?? historyIdentifier(item.sourceName);
  const vodId = historyIdentifier(item.vodId) ?? historyIdentifier(item.vod_id);
  if (!sourceKey || !vodId) return;

  const match=item.confirmedEpisode as HistoryEntry['confirmedEpisode'];
  const valid=match && typeof match.origin==='string' && /^[a-f0-9]{64}$/.test(match.origin) &&
    typeof match.evidence==='string' && match.evidence.length<=4096 &&
    typeof match.label==='string' && match.label.length<=256 &&
    !/https?:|[\u0000-\u001f]/i.test(match.label+match.evidence);
  return {
    ...(valid ? {confirmedEpisode:{origin:match.origin,evidence:match.evidence,label:match.label}} : {}),
    id: `${sourceKey}_${vodId}`,
    sourceKey,
    vodId,
    ...(typeof item.sourceUrl === 'string' ? { sourceUrl: item.sourceUrl } : {}),
    ...(typeof item.pic === 'string' ? { pic: item.pic } : {}),
    title: typeof item.title === 'string' && item.title ? item.title : '未知视频',
    episodeIndex: historyNumber(item.episodeIndex),
    totalEpisodes: historyNumber(item.totalEpisodes, Array.isArray(item.episodes) ? item.episodes.length : 0),
    playbackPosition: historyNumber(item.playbackPosition),
    duration: historyNumber(item.duration),
    timestamp: historyNumber(item.timestamp),
  };
}

export async function importConfig(content: string): Promise<ConfigImportResult> {
  const config = JSON.parse(content) as {
    name?: string;
    data?: Record<string, unknown>;
  };
  if (config?.name !== 'LibreTV-Settings') throw new Error('配置文件格式不正确');
  const data = config.data || {};
  const settings = data[PERSIST_KEY];
  const history = data['viewingHistory'];
  const rows: unknown = typeof history === 'string' ? JSON.parse(history) : history;
  if (rows !== undefined && !Array.isArray(rows)) throw new Error('观看历史格式不正确');

  function writeSettings() {
    if (typeof settings !== 'string') return;
    // 关键：先 flush 节流缓冲中的旧状态再写导入配置，否则缓冲会在
    // 之后 flush 时用导入前的旧状态覆盖刚写入的配置（导入静默丢失）
    flushPendingPersist();
    localStorage.setItem(PERSIST_KEY, settings);
  }

  if (!rows?.length) {
    writeSettings();
    return { historyImported: 0, historySkipped: 0, invalidHistoryRows: 0 };
  }

  const historyImported = await db.transaction('rw', db.history, async () => {
    const plan = planHistory(rows, await db.history.toArray());
    if (plan.accepted.length > 0) await db.history.bulkPut(plan.accepted);
    writeSettings();
    return plan;
  });
  return {
    historyImported: historyImported.accepted.length,
    historySkipped: rows.length - historyImported.accepted.length,
    invalidHistoryRows: historyImported.invalid,
  };
}

// Matching a legacy source id does not establish episode or cut identity.
// Keep local rows intact even when an imported timestamp is further ahead.
export function planHistory(rows: unknown[], local: HistoryEntry[]) {
  let invalid = 0;
  let existing = 0;
  let conflicts = 0;
  const incoming = new Map<string, HistoryEntry>();
  for (const row of rows) {
    const entry = normalizeHistoryRow(row);
    if (!entry) {
      invalid++;
      continue;
    }
    const previous = incoming.get(entry.id);
    if (previous) {
      if (JSON.stringify(previous) === JSON.stringify(entry)) existing++;
      else conflicts++;
    }
    if (!previous || entry.timestamp > previous.timestamp) incoming.set(entry.id, entry);
  }

  const current = new Map(local.map((row) => [row.id, row]));
  const accepted: HistoryEntry[] = [];
  let capacity = 0;
  for (const entry of [...incoming.values()].sort((a, b) => b.timestamp - a.timestamp)) {
    const saved = current.get(entry.id);
    if (saved) {
      if (JSON.stringify(normalizeHistoryRow(saved)) === JSON.stringify(entry)) existing++;
      else conflicts++;
    } else if (current.size + accepted.length >= MAX_HISTORY) capacity++;
    else accepted.push(entry);
  }
  return { accepted, existing, conflicts, invalid, capacity };
}

export type { SourceConfig };
