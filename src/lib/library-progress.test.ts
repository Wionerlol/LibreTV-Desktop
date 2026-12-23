import { expect, it } from 'vitest';
import { libraryCards, pendingUpdates } from '@/components/library-wall-model';
import { emptyLibrary, resumeRows, workKey, type Entry } from './library';
import type { Viewing } from './viewing';

const film = {sourceKey:'source',vodId:'1',title:'电影',totalEpisodes:1,episodeIndex:0,
  main:true,eligible:true,sustained:true,intent:'resume',timestamp:100,origin:'a',timeline:'t',
  round:'round',watched:false,duration:2700,playbackPosition:1390,intervals:[[0,1390]]} as Viewing;
const series = {...film,title:'剧集',totalEpisodes:8,episodeIndex:7};
const trial = {...film,intent:'trial' as const,eligible:false,main:false,sustained:false,
  timestamp:300,playbackPosition:10,intervals:[[0,10]] as Viewing['intervals']};
function project(rows:Viewing[], flags:Partial<Entry>) {
  const entry={title:rows[0].title,added:1,...flags};
  const data={lists:[],entries:{[workKey(rows[0])]:entry}};
  return {home:resumeRows(rows,data).current,wall:libraryCards(rows,data)};
}

it('E-02/05 keeps updates and short previews from restoring a hidden show or changing its marks',()=>{
  const flags={hidden:true,hiddenAt:200,star:true,follow:true,latest:9,updateOrigins:['nine']};
  const preview={...trial,title:series.title,episodeIndex:8,totalEpisodes:9,origin:'nine',timeline:'nine'};
  const hidden=project([preview,series],flags);
  expect(hidden.home).toEqual([]);
  expect(hidden.wall).toHaveLength(1);
  expect(hidden.wall[0]).toMatchObject({star:true,follow:true,row:{playbackPosition:1390}});
  expect(pendingUpdates(hidden.wall[0])).toBe(1);
  const resumed={...series,timestamp:400,playbackPosition:1800};
  expect(project([resumed,preview,{...series,main:false}],flags).home).toEqual([resumed]);
});

it('E-04/35 restores manually or by continued viewing without reversing a follow cancellation',()=>{
  const removed={follow:false,hidden:true,hiddenAt:200};
  expect(project([series],removed).home).toEqual([]);
  expect(project([series],{...removed,hidden:false}).home).toEqual([series]);
  const later={...series,timestamp:400,playbackPosition:1860};
  const restored=project([later],JSON.parse(JSON.stringify(removed)));
  expect(restored.home).toEqual([later]);
  expect(restored.wall[0]).toMatchObject({follow:false,row:{playbackPosition:1860}});
  expect(project([later],{...removed,follow:true}).wall[0].follow).toBe(true);
});

it('E-19 marking a movie and undoing the mark leaves actual viewing intervals intact',()=>{
  const rows=structuredClone([film]);
  const marked=project(rows,{watched:true});
  expect(marked.home).toEqual([]);
  expect(marked.wall[0]).toMatchObject({completed:true});
  expect(project(rows,{watched:false}).home).toEqual([film]);
  expect(rows).toEqual([film]);
});

it('E-30/31 distinguishes a trial, explicit watchlist membership and a finished non-favorite',()=>{
  expect(libraryCards([trial],emptyLibrary)).toEqual([]);
  const added=project([trial],{want:true});
  expect(added.wall).toHaveLength(1);
  expect(added.wall[0]).toMatchObject({want:true,playing:false});
  expect(added.home).toEqual([]);
  expect(trial.playbackPosition).toBe(10);
  const completed=libraryCards([{...film,watched:true}],emptyLibrary);
  expect(completed).toHaveLength(1);
  expect(completed[0].completed).toBe(true);
  expect(completed[0].star).toBeFalsy();
});
