import type { DoubanItem, SearchResponse } from './types';

// Preserve letters, digits and season qualifiers. This key narrows retrieval
// only. The player still checks the unmodified title and metadata.
function compact(title: string) {
  return title.normalize('NFKC').replace(/[\s,、。.!！?？:：·・「」『』“”"'…]+/gu,'').toLowerCase();
}

export async function searchAnimeSources(
  row: DoubanItem, search: (title:string)=>Promise<SearchResponse>, signal: AbortSignal,
): Promise<SearchResponse & { incomplete?: boolean }> {
  const names = [...new Set([row.title,row.originalTitle,...(row.aliases ?? [])]
    .filter((name):name is string=>!!name?.trim()).map(name=>name.trim()))].slice(0,4);
  const keys = new Set(names.map(compact).filter(Boolean));
  const queries = [...new Set([...names,...keys].map(name=>name.slice(0,100)))].slice(0,4);
  const result: SearchResponse = {list:[],failures:[]};
  const seen = new Set<string>();
  let failed = false;
  // Two at once at most. A complete match can skip punctuation fallbacks.
  for (let i=0;i<queries.length;i+=2) {
    signal.throwIfAborted();
    const batch = await Promise.allSettled(queries.slice(i,i+2).map(async title=>search(title)));
    signal.throwIfAborted();
    for (const response of batch) {
      if (response.status==='rejected') { failed=true; continue; }
      result.failures.push(...response.value.failures);
      for (const item of response.value.list) {
        const id = JSON.stringify([item.sourceKey,item.vodId]);
        if (seen.has(id) || !keys.has(compact(item.name))) continue;
        seen.add(id);
        result.list.push(item);
      }
    }
    if (result.list.some(item=>item.name===row.title && item.year===String(row.year)) && i+2>=names.length) break;
  }
  if (failed && !result.list.length) throw new Error('番剧片源查询未完成');
  return failed ? {...result,incomplete:true} : result;
}
