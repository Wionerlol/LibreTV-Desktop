'use client';

import { useEffect } from 'react';
import { useAuth } from './auth';
import { useLibrary } from './library-actions';
import { api } from '@/lib/client-api';
import { enabledSource } from '@/lib/store';
import { projectMarks, releasedSeason } from '@/lib/released';
import { readLibrary, rowKey, sourceId } from '@/lib/library';
import { releaseSnapshot, releasePlaybackAliases, confirmedEnded, followSource, observeRelease, followChange, numberedSeries, updateOrigins } from '@/lib/follow';
import { followStatus, retryFollow } from '@/lib/follow-status';
import { listViewings, viewingDb } from '@/lib/viewing';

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
        const rows=await listViewings();
        const bindings=async (ids:string[])=>
          (await viewingDb.rules.bulkGet(ids)).map(rule=>rule?.revisions.at(-1)?.target);
        for (const row of rows) {
          if (controller.signal.aborted) return;
          const snapshot=readLibrary();
          const key = rowKey(snapshot,row);
          if (!row.main || seen.has(key) || row.totalEpisodes<2 && !snapshot.entries[key]?.follow) continue;
          seen.add(key);
          const entry = snapshot.entries[key];
          if (!entry || entry.follow === false || !entry.follow && (!row.sustained || entry.removed)) continue;
          const source = enabledSource(row.sourceKey);
          if (!source) continue;
          try {
            const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
            const detail = await api.detail(row.vodId, source, signal);
            const link=snapshot.sources?.[sourceId(row)];
            const release=await releasedSeason(snapshot,sourceId(row),detail,bindings,undefined,rows);
            const series = await numberedSeries(row,detail,release.origins,entry);
            if (signal.aborted || !series || enabledSource(row.sourceKey) !== source) continue;
            const origins = await updateOrigins(row, entry, detail.episodes, series.reversed, release.origins);
            if (signal.aborted || enabledSource(row.sourceKey) !== source) continue;
            const revision=(await viewingDb.rules.get(row.origin))?.revisions.at(-1);
            if(revision?.target!==row.binding || revision?.shared?.work!==row.sharedWork || signal.aborted)continue;
            const current=readLibrary();
            const fresh = current.entries[key];
            if (rowKey(current,row)!==key || JSON.stringify(current.seasons)!==JSON.stringify(snapshot.seasons) ||
                JSON.stringify(current.sources?.[sourceId(row)])!==JSON.stringify(link) ||
                !fresh || JSON.stringify(fresh)!==JSON.stringify(entry) ||
                series.count < Math.max(fresh.observed ?? 0,fresh.latest ?? 0,fresh.ignored ?? 0)) continue;
            let next = followChange(projectMarks(fresh,release.origins,release.identities), row, series, Date.now());
            const sameSeason=rows.filter(record=>record.sourceKey===row.sourceKey && record.vodId===row.vodId);
            const aliases=releasePlaybackAliases(entry,release.origins,detail,sameSeason);
            next=releaseSnapshot(next,release.origins,series.ended,aliases);

            const updated = origins && next.latest === series.count ? { ...next, updateOrigins: origins } : next;
            if (updated !== fresh && !save(data => ({ ...data, entries: { ...data.entries, [key]: updated } }))) break;
            failed.delete(key);
          } catch { /* One unavailable source does not erase earlier updates. */ }
        }
        for(const key of [...failed]){
          if(controller.signal.aborted)return;
          if(seen.has(key))continue;
          const snapshot=readLibrary();
          const entry=snapshot.entries[key];
          if(!entry?.follow)continue;
          const ref=followSource(snapshot,key);
          if(!ref)continue;
          try {
            const [sourceKey,vodId]=JSON.parse(ref);
            const source=enabledSource(sourceKey);
            if(!source)continue;
            const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]);
            const detail=await api.detail(vodId,source,signal);
            const {origins,identities}=await releasedSeason(snapshot,ref,detail,bindings,undefined,rows);
            const current=readLibrary();
            if(signal.aborted || enabledSource(sourceKey)!==source ||
               JSON.stringify(snapshot.seasons)!==JSON.stringify(current.seasons) ||
               JSON.stringify(snapshot.sources?.[ref])!==JSON.stringify(current.sources?.[ref]) ||
               JSON.stringify(entry)!==JSON.stringify(current.entries[key]) ||
               origins.length<Math.max(entry.latest ?? 0,entry.observed ?? 0,entry.ignored ?? 0))continue;
            let next=observeRelease(projectMarks(entry,origins,identities),origins,Date.now());
            next=releaseSnapshot(next,origins,confirmedEnded(detail.videoInfo.remarks,origins.length));

            if(next!==entry && !save(data=>({...data,entries:{...data.entries,[key]:next}})))break;
            failed.delete(key);
          } catch { /* Unverified seasons remain retryable. */ }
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
