'use client';

import { useEffect } from 'react';
import { useAuth } from './auth';
import { useLibrary } from './library-actions';
import { api } from '@/lib/client-api';
import { enabledSource } from '@/lib/store';
import { readLibrary, workKey } from '@/lib/library';
import { followChange, numberedSeries } from '@/lib/follow';
import { listViewings } from '@/lib/viewing';

export function FollowChecks() {
  const { verified } = useAuth();
  const { save } = useLibrary();
  useEffect(() => {
    if (!verified) return;
    const controller = new AbortController();
    let timer: number;
    async function check() {
      try {
        const seen = new Set<string>();
        for (const row of await listViewings()) {
          if (controller.signal.aborted) return;
          const key = workKey(row);
          if (!row.main || row.totalEpisodes < 2 || seen.has(key)) continue;
          seen.add(key);
          const entry = readLibrary().entries[key];
          if (!entry || entry.follow === false || !entry.follow && (!row.sustained || entry.removed)) continue;
          const source = enabledSource(row.sourceKey);
          if (!source) continue;
          try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
            const series = await numberedSeries(row, await api.detail(row.vodId, source, signal));
            if (signal.aborted || !series || enabledSource(row.sourceKey) !== source) continue;
            const fresh = readLibrary().entries[key];
            if (!fresh || fresh.added !== entry.added) continue;
            const next = followChange(fresh, row, series, Date.now());
            if (next !== fresh && !save(data => ({ ...data, entries: { ...data.entries, [key]: next } }))) break;
          } catch { /* One unavailable source does not erase earlier updates. */ }
        }
      } catch { /* Storage read failures are surfaced by the library. */ }
      if (!controller.signal.aborted) timer = window.setTimeout(check, 30 * 60_000);
    }
    timer = window.setTimeout(check, 3000);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [verified, save]);
  return null;
}
