import { expect,it } from 'vitest';
import { preferredResumeFile, resumeChoices } from './resume-choice';
import type { Viewing } from './viewing';
import type { DownloadTaskEntry } from './db';

const online={sourceKey:'s',vodId:'v',title:'剧集',episodeLabel:'S01E08',eligible:true,main:true,
  origin:'web',timeline:'web',intent:'resume',playbackPosition:1390} as Viewing;
const file={...online,sourceKey:'local',vodId:'task',origin:'local',timeline:'local',playbackPosition:2100};
const task={id:'task',status:'completed'} as DownloadTaskEntry;
const origin={...online,independent:true};
it('offers unverified local and online positions without mutating either fact',()=>{
  const choices=resumeChoices('web',[file,online],[{...task,origin}],new Map());
  expect(choices?.online.playbackPosition).toBe(1390);
  expect(choices?.files[0].row.playbackPosition).toBe(2100);
  expect(resumeChoices('local',[file,online],[{...task,origin}],new Map())).toEqual(choices);
  expect(resumeChoices('web',[{...file,localTaskId:'task',sourceKey:'s',vodId:'v'},online],[{...task,origin}],new Map())).toEqual(
    expect.objectContaining({online}));
});
it('never offers another season, detached slot, trial or shared timeline as a conflict',()=>{
  for(const change of [{episodeLabel:'S02E08'},{vodId:'other'},{binding:null},{title:'另一剧集'}])
    expect(resumeChoices('web',[file,online],[{...task,origin:{...origin,...change}}],new Map())).toBeUndefined();
  for(const change of [{timeline:'web'},{main:false},{eligible:false},{intent:'trial' as const}])
    expect(resumeChoices('web',[{...file,...change},online],[{...task,origin}],new Map())).toBeUndefined();
});

const clip={...online,origin:'B',timeline:'B',localTaskId:'task',playbackPosition:2100,id:'cut'} as Viewing;
const saved={...task,origin:{...origin,expectedOrigin:'B',expectedTimeline:'B',independent:false}};
it('respects live detachment and reassignment even after an isolated playback of the same file',()=>{
  for(const binding of [null,{work:'剧集',season:1,episode:9,cut:'导演版'},{work:'新剧',season:1,episode:8,cut:'导演版'}]){
    const changed={...clip,binding};
    const decisions = new Map([['B', binding]]);
    expect(resumeChoices('web',[changed,online],[saved],decisions)).toBeUndefined();
    expect(resumeChoices('web',[file,changed,online],[saved],decisions)).toBeUndefined();
    expect(resumeChoices('web',[file,online],[saved],decisions)).toBeUndefined();
    expect(resumeChoices('local',[file,online],[saved],decisions)).toBeUndefined();
  }
  const isolated={...file,playbackPosition:600,id:'offline'};
  const choices=resumeChoices('web',[isolated,clip,online],[saved],new Map());
  expect(choices?.files.map(f=>f.row.playbackPosition)).toEqual([600,2100]);
  const sameEpisode={...clip,binding:{work:'剧集',season:1,episode:8,cut:'导演版'}};
  expect(resumeChoices('web',[sameEpisode,online],[saved],new Map())?.files[0].row).toBe(sameEpisode);
});
it('retains the online timeline even if its most recent position came from the same-cut file',()=>{
  const newest={...online,localTaskId:'same',playbackPosition:1450};
  const tasks=[saved,{...saved,id:'same',origin:{...saved.origin,expectedOrigin:'web',expectedTimeline:'web'}}];
  for(const key of ['web','B']){
    const result=resumeChoices(key,[newest,clip,{...online,main:false}],tasks,new Map());
    expect(result?.online).toBe(newest);
    expect(result?.files.map(f=>f.row)).toEqual([clip]);
  }
});

it('rejects a recycled provider ID when either the year or the full director name conflicts', () => {
  const current = {...online, proof:{title:online.title, year:'2020', director:'John Smith'}};
  const matches = {...origin, proof:{...current.proof, director:'John Smith、乙', cut:'导演版'}};
  for (const key of ['web', 'local']) {
    expect(resumeChoices(key,[current,file],[{...task,origin:matches}],new Map())?.files[0].row).toBe(file);
    for (const proof of [{...matches.proof, year:'2024'}, {...matches.proof, director:'John Baker'}]) {
      expect(resumeChoices(key,[current,file],[{...task,origin:{...matches,proof}}],new Map())).toBeUndefined();
      const inOutage = [{...current,proof:undefined},file,{...current,main:false}];
      expect(resumeChoices(key,inOutage,[{...task,origin:{...matches,proof}}],new Map())).toBeUndefined();
    }
  }
});

it('offers manually matched episodes across providers without equating their cuts or positions', () => {
  const binding = {work:'同一作品',season:1,episode:8,cut:'原版'};
  const current = {...online, binding};
  const variant = {...binding, cut:'导演版'};
  const download = {...saved,origin:{...saved.origin,sourceKey:'other',vodId:'another',
    title:'不同译名',episodeLabel:'第1集'}};
  const decisions = new Map([['B',variant]]);
  for (const key of ['web','local']) {
    const result = resumeChoices(key,[file,current],[download],decisions);
    expect(result?.online.playbackPosition).toBe(1390);
    expect(result?.files[0].row.playbackPosition).toBe(2100);
    expect(resumeChoices(key,[file,current],[download],new Map())).toBeUndefined();
    expect(resumeChoices(key,[file,current],[download],new Map([['B',{...variant,season:2}]]))).toBeUndefined();
  }
});

it('keeps the requested timeline when both editions have distinct online and file histories', () => {
  const recent = {...online,localTaskId:'same',playbackPosition:1450};
  const oldA = {...online,main:false};
  const oldB = {...clip,main:false,localTaskId:undefined,playbackPosition:1900};
  const taskA = {...task,id:'same',origin:{...origin,expectedOrigin:'web',expectedTimeline:'web'}};
  const rows = [recent,clip,oldA,oldB], tasks = [taskA,saved], rules = new Map();
  expect(resumeChoices('B',rows,tasks,rules)).toMatchObject({online:clip,files:[{row:recent}]});
  expect(resumeChoices('web',rows,tasks,rules)).toMatchObject({online:recent,files:[{row:clip}]});
});

it('uses an undone decision instead of reviving the correction captured when saving the file', () => {
  const recorded = {...saved,origin:{...saved.origin,binding:{work:'剧集',season:1,episode:9,cut:'导演版'}}};
  expect(resumeChoices('web',[file,online],[recorded],new Map())).toBeUndefined();
  const restored = resumeChoices('web',[file,online],[recorded],new Map([['B',undefined]]));
  expect(restored?.files[0].row).toBe(file);
});

it('prefers only the latest eligible use of an existing completed file on the requested origin', () => {
  const played = {...clip,origin:'web',timeline:'web'};
  expect(preferredResumeFile('web',[played],[saved])).toEqual({row:played,task:saved});
  expect(preferredResumeFile('local',[file],[saved])).toEqual({row:file,task:saved});
  expect(preferredResumeFile('web',[online,{...played,main:false}],[saved])).toBeUndefined();
  expect(preferredResumeFile('web',[{...played,intent:'trial'}],[saved])).toBeUndefined();
  expect(preferredResumeFile('web',[played],[{...saved,status:'paused'}])).toBeUndefined();
});
