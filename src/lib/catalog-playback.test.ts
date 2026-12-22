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
  expect(firstPlayable(work,detail,[bindings[0],null])).toBe(-1);
});
