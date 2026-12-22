import { api } from '@/lib/client-api';
import { enabledSource } from '@/lib/store';
import { linkedSources, releasedSeason } from '@/lib/released';
import { readLibrary, type Library } from '@/lib/library';
import { viewingDb } from '@/lib/viewing';

export async function releasedSeries(data:Library,id:string,through?:string) {
  const refs=linkedSources(data,id,!!through);
  const signal=AbortSignal.timeout(12000);
  const batches=[];
  for(const ref of refs.size ? refs.values() : [id]){
    const [sourceKey,vodId]=JSON.parse(ref);
    const source=enabledSource(sourceKey);
    if(!source)throw Error('来源未启用');
    const detail=await api.detail(vodId,source,signal);
    batches.push(await releasedSeason(data,ref,detail,async origins=>
      (await viewingDb.rules.bulkGet(origins)).map(rule=>rule?.revisions.at(-1)?.target),ref===id?through:undefined));
    if(signal.aborted || enabledSource(sourceKey)!==source)throw Error('来源已变化');
  }
  const fresh=readLibrary();
  if(JSON.stringify(fresh.seasons)!==JSON.stringify(data.seasons) ||
    JSON.stringify(fresh.sources)!==JSON.stringify(data.sources))throw Error('关联已变化');
  return batches;
}
