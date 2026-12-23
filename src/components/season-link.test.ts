import { beforeEach, expect, it, vi } from 'vitest';
import { compatibleSwitch, episodeHref, inspectEpisodes, nextSeasonHref, playbackConflict, verifyTransition } from './season-link';
import { atSeasonEnd } from '@/lib/episode-label';
import { viewingOrigin, type Viewing } from '@/lib/viewing';

const fixture = vi.hoisted(() => ({
  library: {
    entries:{},lists:[],
    sources:{ '["a","1"]':{subject:'豆瓣/one',title:'剧集 第1季',manual:true}, '["a","2"]':{subject:'豆瓣/two',title:'剧集 第2季',manual:true} },
    seasons:{'豆瓣/one':{next:'豆瓣/two',fromSource:'["a","1"]',toSource:'["a","2"]'}},
  },
  source:{key:'a',name:'A',url:'https://example.invalid'},
  rules:new Map<string,unknown>(),
  rows:[] as Viewing[],
  detail:vi.fn(),
}));
vi.mock('@/lib/client-api',()=>({api:{detail:fixture.detail}}));
vi.mock('@/lib/store',()=>({enabledSource:()=>fixture.source}));
vi.mock('@/lib/library',async (load)=>({...await load<typeof import('@/lib/library')>(),readLibrary:()=>fixture.library}));
vi.mock('./library-actions',()=>({useLibrary:()=>({library:fixture.library})}));
vi.mock('@/lib/viewing', async (load)=>({...await load<typeof import('@/lib/viewing')>(),
  listViewings:async()=>fixture.rows,readViewingState:async()=>({rows:fixture.rows,rules:fixture.rules}),viewingDb:{rules:{get:async(key:string)=>fixture.rules.get(key),bulkGet:async (keys:string[])=>keys.map(k=>fixture.rules.get(k))}}}));

function detail(id:string) {
  return {videoInfo:{sourceKey:'a',sourceName:'A',title:'剧集 第'+id+'季'},
    episodes:[1,2].map(n=>'https://example.invalid/'+id+'/'+n+'.mp4'),
    episodeInfo:[1,2].map(n=>({label:'S0'+id+'E0'+n}))};
}
function media(id:string,index:number) {
  const data=detail(id);
  return viewingOrigin({sourceKey:'a',vodId:id,title:data.videoInfo.title,episodeIndex:index,totalEpisodes:2,
    mediaUrl:data.episodes[index],episodeUrls:data.episodes});
}
const correction = {work:'另一作品',season:1,episode:2,cut:'另一剪辑'};
async function attempt(bindings:Viewing['binding'][]) {
  for(const [i,target] of bindings.entries()) if(target!==undefined) fixture.rules.set(await media('1',i),{revisions:[{target}]});
  const end=atSeasonEnd(detail('1'),1,bindings);
  const href=await nextSeasonHref('a','1',new AbortController().signal);
  return {end,hasNext:!!href};
}
beforeEach(()=>{
  fixture.rules.clear();
  fixture.rows=[];
  fixture.detail.mockReset().mockImplementation(async id=>detail(id));
});
it('continues the original confirmed route',async()=>{
  expect(await attempt([])).toEqual({end:true,hasNext:true});
});
it('blocks a foreign work and cut on the last episode',async()=>{
  expect(await attempt([undefined,correction])).toEqual({end:false,hasNext:false});
});
it('blocks remapping both source episodes to season three',async()=>{
  expect(await attempt([1,2].map(episode=>({...correction,episode,season:3})))).toEqual({end:false,hasNext:false});
});
it('blocks a detached final episode',async()=>{
  expect(await attempt([undefined,null])).toEqual({end:false,hasNext:false});
});

it('validates the original media again when a stale homepage action or countdown commits',async()=>{
  const original=await media('1',1);
  const enter=()=>nextSeasonHref('a','1',new AbortController().signal,original);
  const href=await enter();
  expect(href).toContain('id=2');
  expect(await nextSeasonHref('a','1',new AbortController().signal,await media('1',0))).toBeUndefined();
  fixture.rules.set(original,{revisions:[{target:correction}]});
  expect(await enter()).toBeUndefined();
  const persisted=JSON.stringify([...fixture.rules]);
  fixture.rules.clear();
  for(const [key,rule] of JSON.parse(persisted))fixture.rules.set(key,rule);
  expect(await enter()).toBeUndefined();
  fixture.rules.set(original,{revisions:[]});
  expect(await enter()).toBe(href);
  fixture.rules.set(original,{revisions:[{target:null}]});
  expect(await enter()).toBeUndefined();
  fixture.rules.set(original,{revisions:[{target:null},{target:'auto'}]});
  expect(await enter()).toBe(href);
});

it('rejects an edit while the second season is loading or new episodes after a previous check',async()=>{
  const original=await media('1',1);
  const enter=()=>nextSeasonHref('a','1',new AbortController().signal,original);
  fixture.detail.mockImplementation(async id=>{
    if(id==='2') fixture.rules.set(original,{revisions:[{target:null}]});
    return detail(id);
  });
  expect(await enter()).toBeUndefined();
  fixture.rules.clear();
  fixture.detail.mockImplementation(async id=>{
    const d=detail(id);
    if(id==='1') {
      d.episodes.push('https://example.invalid/1/3.mp4');
      d.episodeInfo.push({label:'S01E03'});
    }
    return d;
  });
  expect(await enter()).toBeUndefined();
});

it('requires both identities and a current, uncancelled association',async()=>{
  const original=await media('1',1);
  const stop=new AbortController();
  const enter=()=>nextSeasonHref('a','1',stop.signal,original);
  fixture.rules.set(await media('2',0),{revisions:[{target:null}]});
  expect(await enter()).toBeUndefined();
  fixture.rules.clear();
  fixture.detail.mockImplementation(async id=>{
    const d=detail(id);
    if(id==='1')d.episodes[1]='https://example.invalid/other.mp4';
    return d;
  });
  expect(await enter()).toBeUndefined();
  fixture.detail.mockImplementation(async id=>{
    if(id==='2')stop.abort();
    return detail(id);
  });
  expect(await enter()).toBeUndefined();
});

it('rejects known metadata contradictions before restoring a matching media URL',()=>{
  const library = structuredClone(fixture.library);
  Object.assign(library.sources['["a","1"]'],{proof:{title:'剧集 第1季',directors:'张甲',year:2021,isTv:true}});
  const original=detail('1');
  const check=(changes:Record<string,string>)=>playbackConflict(library,'a','1',{
    ...original,videoInfo:{...original.videoInfo,...changes},
  },1);
  expect(check({director:'张甲',year:'2021',typeName:'电视剧'})).toBe(false);
  expect(check({director:'李乙'})).toBe(true);
  expect(check({year:'2022'})).toBe(true);
  expect(check({remarks:'先导预告片'})).toBe(true);
  expect(check({typeName:'电影'})).toBe(true);
  expect(check({title:'剧集 第3季'})).toBe(true);
  for(const label of ['S03E02','预告片']) {
    const changed=detail('1');
    changed.episodeInfo[1].label=label;
    expect(playbackConflict(library,'a','1',changed,1)).toBe(true);
  }
});

it('keeps raw edition history isolated on a reused provider URL',()=>{
  const data={entries:{},lists:[]};
  const original=detail('1');
  const prior={title:original.videoInfo.title,episodeLabel:'S01E02'};
  const check=(label:string)=>playbackConflict(data,'a','1',{...original,
    episodeInfo:[{label:'S01E01'},{label}]},1,prior);
  expect(check('S01E02')).toBe(false);
  for(const changed of ['S01E01','S02E02','导演剪辑版','删减版','预告片']) expect(check(changed)).toBe(true);
  expect(playbackConflict(data,'a','1',original,1,{...prior,episodeLabel:'导演剪辑版'})).toBe(true);
  const title='剧集 第1季 导演剪辑版';
  original.videoInfo.title=title;
  expect(playbackConflict(data,'a','1',original,1,prior)).toBe(true);
  expect(playbackConflict(data,'a','1',original,1,{...prior,title})).toBe(false);
});

it('accepts a provider label repaired to the explicit episode, but rejects unrelated changes',()=>{
  const data={entries:{},lists:[]};
  const input=detail('1');
  const prior={title:input.videoInfo.title,episodeLabel:'S01E03',binding:{work:'剧集',episode:8,season:1,cut:'original'}};
  const check=(label:string)=>playbackConflict(data,'a','1',{...input,episodeInfo:[{label}]},0,prior);
  expect(check('S01E03')).toBe(false);
  expect(check('S01E08')).toBe(false);
  expect(check('S01E09')).toBe(true);
  expect(check('S02E08')).toBe(true);
  expect(check('预告片')).toBe(true);
});

async function watchFixture(priorLabel?:string,binding?:Viewing['binding']){
  const d=detail('1');
  d.episodeInfo=[{label:'S01E08'},{label:'S01E09'}];
  const original=await media('1',1);
  if(priorLabel)fixture.rows=[{origin:original,episodeLabel:priorLabel,episodeIndex:1,
    eligible:true,main:true,sourceKey:'a',vodId:'1',title:d.videoInfo.title,playbackPosition:960,binding} as Viewing];
  fixture.detail.mockResolvedValue(d);
  const params=new URLSearchParams({source:'a',id:'1',origin:'old',position:'1390',resumeEvent:'old'});
  const target=(await inspectEpisodes('a','1',d))[1];
  const href=()=>episodeHref(params,1,d.episodes[1],target.origin);
  const inspect=()=>verifyTransition(href(),new AbortController().signal);
  return {target,href,params,inspect,d,original};
}

it('does not resume episode seven on a manual or automatic jump to nine on a reused URL',async()=>{
  const {target,href,inspect,original}=await watchFixture('S01E07');
  expect(target.reused).toBe(true);
  expect(target.origin).not.toBe(original);
  expect(href()).toContain('origin='+target.origin);
  expect(await inspect()).toBeUndefined();
});

it('preserves matching and newly confirmed identities but never transfers the previous episode offset',async()=>{
  for(const {label,binding} of [{label:'S01E09',binding:undefined},
    {label:'S01E07',binding:{...correction,episode:9}},{label:undefined,binding:undefined}]) {
    fixture.rows=[];
    const {target,href,inspect,original}=await watchFixture(label,binding);
    expect(target.origin).toBe(original);
    expect(target.reused).toBe(false);
    expect(href()).not.toMatch(/position|resumeEvent/);
    expect((await inspect())?.origin).toBe(original);
  }
});

it('retains independent trial on a director conflict and resets the previous position',async()=>{
  const {params,href,inspect,d}=await watchFixture('S01E09');
  Object.assign(fixture.library.sources['["a","1"]'],{proof:{title:d.videoInfo.title,directors:'甲'}});
  Object.assign(d.videoInfo,{director:'乙'});
  try {
    expect(await inspect()).toBeUndefined();
    for(const flag of ['mode','intent']){
      params.set(flag,'trial');
      expect(href()).toContain('mode=trial');
      expect(href()).not.toMatch(/position|resumeEvent/);
      expect(await inspect()).toBeDefined();
      params.delete(flag);
    }
  } finally { Reflect.deleteProperty(fixture.library.sources['["a","1"]'],'proof'); }
});

it('checks the latest label and source after preview decoding, including the next season',async()=>{
  const {inspect,d}=await watchFixture('S01E09');
  expect(await inspect()).toBeDefined();
  d.episodeInfo[1].label='S01E10';
  expect(await inspect()).toBeUndefined();
  fixture.detail.mockImplementation(async id=>detail(id));
  fixture.rows=[{...fixture.rows[0],origin:await media('2',0),title:detail('2').videoInfo.title,vodId:'2',episodeLabel:'S02E07'}];
  expect(await nextSeasonHref('a','1',new AbortController().signal)).toBeUndefined();
});

it('rechecks both sides before carrying a position or returning to a previous version',()=>{
  const from={title:'剧集',episodeLabel:'S01E09',proof:{director:'甲',year:'2020'}};
  expect(compatibleSwitch(from,{...from,episodeLabel:'第9集'})).toBe(true);
  expect(compatibleSwitch(from,{...from,episodeLabel:'S02E09'})).toBe(false);
  expect(compatibleSwitch(from,{...from,episodeLabel:'S01E07'})).toBe(false);
  expect(compatibleSwitch(from,{...from,episodeLabel:'预告片'})).toBe(false);
  expect(compatibleSwitch(from,{...from,proof:{director:'乙'}})).toBe(false);
  expect(compatibleSwitch(from,{...from,proof:{cut:'导演剪辑版'}})).toBe(false);
  expect(compatibleSwitch(from,{...from,binding:null})).toBe(false);
});

it('scopes corrected legacy positions, history events and offline choices to one navigation',()=>{
  const params=new URLSearchParams('source=a&id=1&index=0&origin=old&position=1390&legacy=1&generic=1&mode=trial&historyEvent=old&resumeEvent=old&intent=resume');
  const next=new URL(episodeHref(params,1,'https://example.org/9','next'),'https://example.org');
  for(const key of ['legacy','generic','historyEvent','resumeEvent','position','intent'])
    expect(next.searchParams.has(key)).toBe(false);
  expect(next.searchParams.get('origin')).toBe('next');
  expect(next.searchParams.get('mode')).toBe('trial');
  expect(params.get('legacy')).toBe('1');
});
