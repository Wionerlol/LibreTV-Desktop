import { expect,it } from 'vitest';
import { resumeChoices } from './resume-choice';
import type { Viewing } from './viewing';
import type { DownloadTaskEntry } from './db';

const online={sourceKey:'s',vodId:'v',title:'剧集',episodeLabel:'S01E08',eligible:true,main:true,
  origin:'web',timeline:'web',intent:'resume',playbackPosition:1390} as Viewing;
const file={...online,sourceKey:'local',vodId:'task',origin:'local',timeline:'local',playbackPosition:2100};
const task={id:'task',status:'completed'} as DownloadTaskEntry;
const origin={...online,independent:true};
it('offers unverified local and online positions without mutating either fact',()=>{
  const choices=resumeChoices('web',[file,online],[{...task,origin}]);
  expect(choices?.online.playbackPosition).toBe(1390);
  expect(choices?.files[0].row.playbackPosition).toBe(2100);
  expect(resumeChoices('local',[file,online],[{...task,origin}])).toEqual(choices);
  expect(resumeChoices('web',[{...file,localTaskId:'task',sourceKey:'s',vodId:'v'},online],[{...task,origin}])).toEqual(
    expect.objectContaining({online}));
});
it('never offers another season, detached slot, trial or shared timeline as a conflict',()=>{
  for(const change of [{episodeLabel:'S02E08'},{vodId:'other'},{binding:null},{title:'另一剧集'}])
    expect(resumeChoices('web',[file,online],[{...task,origin:{...origin,...change}}])).toBeUndefined();
  for(const change of [{timeline:'web'},{main:false},{eligible:false},{intent:'trial' as const}])
    expect(resumeChoices('web',[{...file,...change},online],[{...task,origin}])).toBeUndefined();
});

const clip={...online,origin:'B',timeline:'B',localTaskId:'task',playbackPosition:2100,id:'cut'} as Viewing;
const saved={...task,origin:{...origin,expectedOrigin:'B',expectedTimeline:'B',independent:false}};
it('respects live detachment and reassignment even after an isolated playback of the same file',()=>{
  for(const binding of [null,{work:'剧集',season:1,episode:9,cut:'导演版'},{work:'新剧',season:1,episode:8,cut:'导演版'}]){
    const changed={...clip,binding};
    expect(resumeChoices('web',[changed,online],[saved])).toBeUndefined();
    expect(resumeChoices('web',[file,changed,online],[saved])).toBeUndefined();
  }
  const isolated={...file,playbackPosition:600,id:'offline'};
  const choices=resumeChoices('web',[isolated,clip,online],[saved]);
  expect(choices?.files.map(f=>f.row.playbackPosition)).toEqual([600,2100]);
  const sameEpisode={...clip,binding:{work:'剧集',season:1,episode:8,cut:'导演版'}};
  expect(resumeChoices('web',[sameEpisode,online],[saved])?.files[0].row).toBe(sameEpisode);
});
it('retains the online timeline even if its most recent position came from the same-cut file',()=>{
  const newest={...online,localTaskId:'same',playbackPosition:1450};
  const tasks=[saved,{...saved,id:'same',origin:{...saved.origin,expectedOrigin:'web',expectedTimeline:'web'}}];
  for(const key of ['web','B']){
    const result=resumeChoices(key,[newest,clip,{...online,main:false}],tasks);
    expect(result?.online).toBe(newest);
    expect(result?.files.map(f=>f.row)).toEqual([clip]);
  }
});
