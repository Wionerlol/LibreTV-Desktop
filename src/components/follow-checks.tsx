'use client';

import { useEffect } from 'react';
import { useAuth } from './auth';
import { useLibrary } from './library-actions';
import { api } from '@/lib/client-api';
import { enabledSource } from '@/lib/store';
import { readLibrary, workKey } from '@/lib/library';
import { followChange, numberedSeries, updateOrigins } from '@/lib/follow';
import { followStatus, retryFollow } from '@/lib/follow-status';
import { listViewings } from '@/lib/viewing';

export function FollowChecks() {
  const { verified } = useAuth();
  const { save } = useLibrary();
  useEffect(() => {
    if (!verified) return;
    const controller = new AbortController();
    let timer: number;
    let running = false;
    async function check() {
      if (running || controller.signal.aborted) return;
      running = true;
      clearTimeout(timer);
      const failed = new Set<string>();
      followStatus.publish({ ...followStatus.get(), checking: true });
      try {
        const seen = new Set<string>();
        for (const [key, entry] of Object.entries(readLibrary().entries)) {
          if (entry.follow) failed.add(key);
        }
        for (const row of await listViewings()) {
          if (controller.signal.aborted) return;
          const key = workKey(row,readLibrary());
          if (!row.main || row.totalEpisodes < 2 || seen.has(key)) continue;
          seen.add(key);
          const entry = readLibrary().entries[key];
          if (!entry || entry.follow === false || !entry.follow && (!row.sustained || entry.removed)) continue;
          const source = enabledSource(row.sourceKey);
          if (!source) continue;
          try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
            const detail = await api.detail(row.vodId, source, signal);
            const series = await numberedSeries(row, detail);
            if (signal.aborted || !series || enabledSource(row.sourceKey) !== source) continue;
            const origins = await updateOrigins(row, entry, detail.episodes, series.reversed);
            if (signal.aborted || enabledSource(row.sourceKey) !== source) continue;
            const fresh = readLibrary().entries[key];
            if (workKey(row,readLibrary())!==key || !fresh || fresh.added !== entry.added || fresh.follow !== entry.follow ||
                fresh.ignored !== entry.ignored || fresh.latest !== entry.latest || series.count < (fresh.latest ?? 0)) continue;
            const next = followChange(fresh, row, series, Date.now());
            const updated = origins && next.latest === series.count ? { ...next, updateOrigins: origins } : next;
            if (updated !== fresh && !save(data => ({ ...data, entries: { ...data.entries, [key]: updated } }))) break;
            failed.delete(key);
          } catch { /* One unavailable source does not erase earlier updates. */ }
        }
      } catch { /* Storage read failures are surfaced by the library. */ }
      running = false;
      if (controller.signal.aborted) return;
      followStatus.publish({ failed: [...failed], checking: false });
      timer = window.setTimeout(check, 30 * 60_000);
    }
    timer = window.setTimeout(check, 3000);
    window.addEventListener(retryFollow, check);
    return () => {
      window.removeEventListener(retryFollow, check);
      controller.abort();
      clearTimeout(timer);
      followStatus.publish();
    };
  }, [verified, save]);
  return null;
}
