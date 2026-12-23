import { expect, it } from 'vitest';
import { asWork, charts } from './catalog';
import { candidateId, previousCandidate, reasonToConfirm, resolveEpisodes } from './catalog-playback';
import { viewingOrigin, type Viewing } from './viewing';

const work=asWork({id:'1',title:'样本 第二季',year:2024,isTv:true,cover:''},charts[4]);
const item={sourceKey:'s',sourceName:'站点',vodId:'v',name:work.title,year:'2024'};
const saved={sourceKey:'s',vodId:'v',main:true,intent:'resume',episodeIndex:72,title:work.title} as Viewing;

it('does not assign a film by search order, title or year alone',()=>{
  const trailer={...item,typeName:'预告片'};
  const older={...item,year:'2004'};
  expect(previousCandidate(work,[trailer,older,item],[])).toBeUndefined();
  expect(previousCandidate(work,[trailer,older,item],[{...saved,binding:null}])).toBeUndefined();
  expect(previousCandidate(work,[trailer,older,item],[{...saved,sourceKey:'other'}])).toBeUndefined();
  expect(previousCandidate(work,[trailer,older,{...item,vodId:'2'}],[saved])).toBeUndefined();
  expect(previousCandidate(work,[trailer,older,item],[saved])).toBe(candidateId(item));
  expect(reasonToConfirm(work,{...item,remarks:'电影解说'})).toBe('非正片候选');
  expect(reasonToConfirm(work,{...item,year:undefined})).toBe('年份待核实');
});

it('resolves the corrected episode in a refreshed season rather than reusing an old index',async()=>{
  const episodes=Array.from({length:100},(_,i)=>'episode-'+(i+1));
  const origin=await viewingOrigin({...saved,episodeUrls:episodes,mediaUrl:episodes[72],totalEpisodes:episodes.length});
  const history=[{...saved,origin,binding:{work:'series',season:2,episode:73,cut:'default'}}];
  const detail={videoInfo:{sourceKey:'s',sourceName:'站点'},episodes:['insert',...episodes]};
  const resolved=await resolveEpisodes(item,detail,history);
  expect(resolved?.index).toBe(73);
  expect(resolved?.bindings[73]).toEqual(history[0].binding);
  expect((await resolveEpisodes(item,detail,[{...history[0],binding:null}]))?.current).toBeUndefined();
  expect((await resolveEpisodes(item,{...detail,episodes:['other']},history))?.current).toBeUndefined();
});

import { clearMatch, firstPlayable, nearby } from './catalog-playback';

it('requires independent confirmation before suggesting first play and rejects trailers and conflicting remakes',()=>{
  const episode={...item,area:'中国大陆',typeName:'国产剧'};
  const detail={videoInfo:{sourceKey:'s',sourceName:'站点',title:item.name},episodes:['https://movie.invalid/a']};
  expect(clearMatch(work,item,detail)).toBe(false);
  const candidate={...work,region:'中国大陆'};
  expect(clearMatch(candidate,episode,detail)).toBe(true);
  expect(clearMatch(candidate,episode,{...detail,videoInfo:{...detail.videoInfo,year:'2022'}})).toBe(false);
  expect(clearMatch(candidate,episode,{...detail,videoInfo:{...detail.videoInfo,remarks:'预告'}})).toBe(false);
  expect(clearMatch(candidate,{...episode,area:'法国'},detail)).toBe(false);
});

it('quick pick uses real nearby episode labels, preserves reversed order mapping and stops at gaps',()=>{
  const detail={
    videoInfo:{sourceKey:'s',sourceName:'站点'},
    episodes:[19,18,17,16,15,1].map(i=>'https://video.invalid/'+i),
    episodeInfo:[19,18,17,16,15,1].map(i=>({label:'第'+i+'集'})),
  };
  expect(firstPlayable(work,detail)).toBe(5);
  expect(firstPlayable(work,{...detail,episodeInfo:undefined})).toBe(-1);
  expect(nearby(detail,2)).toEqual([4,3,2,1,0]);
  expect(nearby(detail,2,[undefined,null])).toEqual([4,3,2]);
  expect(nearby(detail,5)).toEqual([5]);
});

it('starts with the corrected first episode instead of the first source label',()=>{
  const detail={videoInfo:{sourceKey:'s',sourceName:'站点'},
    episodes:['https://video.invalid/a','https://video.invalid/b'],
    episodeInfo:[{label:'S01E01'},{label:'S01E02'}]};
  const bindings=[2,1].map(episode=>({work:'样本',season:2,cut:'main',episode}));
  expect(firstPlayable(work,detail,bindings)).toBe(1);
  expect(firstPlayable(work,detail,bindings.map(b=>({...b,work:'另一部'})))).toBe(-1);
  expect(firstPlayable(work,detail,[bindings[0],null])).toBe(-1);
});

it.each(['剧情片','喜剧片','动作片'])('accepts a film classified as %s without treating it as a show',typeName=>{
  const film={...work,isTv:false,region:'中国大陆'};
  const source={...item,area:'中国大陆',typeName};
  expect(reasonToConfirm(film,source)).toBeUndefined();
  expect(clearMatch(film,source,{episodes:['https://media.invalid/a'],videoInfo:{
    sourceKey:item.sourceKey,sourceName:item.sourceName,title:item.name,typeName,
  }})).toBe(true);
  expect(reasonToConfirm(film,{...source,typeName:'国产剧'})).toBe('类型不同');
  expect(reasonToConfirm(work,source)).toBe('类型不同');
});

it.each(['第二季','第2季','S02','Season 2'])('keeps the first episode in the requested season %s',suffix=>{
  const target={...work,title:'样本 '+suffix};
  const detail={videoInfo:{sourceKey:'s',sourceName:'站点'},episodes:['https://media.invalid/one'],episodeInfo:[{label:'S01E01'}]};
  expect(firstPlayable(target,detail)).toBe(-1);
  expect(firstPlayable(target,{...detail,episodeInfo:[{label:'S02E01'}]})).toBe(0);
  expect(firstPlayable(target,{...detail,episodes:[...detail.episodes,'https://media.invalid/two'],episodeInfo:[{label:'S01E01'},{label:'S02E01'}]})).toBe(1);
});

it('rechecks the current director and variant even after a manual match',()=>{
  const row={...work,directors:'甲'};
  const detail={episodes:['https://media.invalid/a'],videoInfo:{sourceKey:'s',sourceName:'站点',title:item.name,director:'甲'}};
  expect(clearMatch(row,item,detail,true)).toBe(true);
  for(const change of [{director:'乙'},{remarks:'预告片'}]){
    expect(clearMatch(row,item,{...detail,videoInfo:{...detail.videoInfo,...change}},true)).toBe(false);
  }
});

it('keeps reused addresses out of quick resume until the new episode has independent evidence',async()=>{
  const episodes=['https://example.invalid/slot'];
  const origin=await viewingOrigin({...saved,episodeUrls:episodes,mediaUrl:episodes[0],totalEpisodes:1,episodeIndex:0});
  const old={...saved,origin,eligible:true,episodeLabel:'S02E07',watched:true};
  const detail={videoInfo:{sourceKey:'s',sourceName:'站点',title:item.name},episodes,episodeInfo:[{label:'S02E09'}]};
  const result=await resolveEpisodes(item,detail,[old]);
  expect(result).toMatchObject({reused:[true],watched:[false],index:-1});
  expect(result!.origins[0]).not.toBe(origin);
  const recent={...old,watched:false,episodeLabel:'S02E09',address:origin,origin:result!.origins[0]};
  expect(await resolveEpisodes(item,detail,[recent,old])).toMatchObject({reused:[false],current:recent,index:0});
  detail.episodeInfo[0].label='S02E07';
  expect(await resolveEpisodes(item,detail,[recent,old])).toMatchObject({origins:[origin],watched:[true]});
});

it('requires a full director name and rejects partial cast matches when identifying a remake',async()=>{
  const {clearMatch}=await import('./catalog-playback');
  const subject={...work,directors:'John Smith',cast:'Ann Wang',region:undefined};
  const videoInfo={sourceKey:'s',sourceName:'站点',title:work.title,year:'2024'};
  const check=(director?:string,remarks?:string)=>clearMatch(subject,item,
    {episodes:['one'],videoInfo:{...videoInfo,director,actor:'Ann Zhao',remarks}});
  expect(check('John Smith')).toBe(true);
  expect(check('John Baker')).toBe(false);
  expect(check()).toBe(false);
  expect(check('John Smith','未删减')).toBe(false);
});
