import { expect, it } from 'vitest';
import { assessSwitch, switchHits } from './switch-candidates';
const series={sourceKey:'b',sourceName:'B',vodId:'series',name:'同名',year:'2016',typeName:'韩剧'};
const film={...series,vodId:'film',typeName:'电影'};
const detail={videoInfo:{...series,title:series.name},episodes:Array.from({length:16},(_,i)=>String(i)),
  episodeInfo:Array.from({length:16},(_,i)=>({label:'第'+(i+1)+'集'}))};
const current={...detail,videoInfo:{...detail.videoInfo,sourceKey:'a'}};
it.each([true,false])('keeps the 2016 series even when movie-first is %s',movieFirst=>{
  const hits=switchHits('同名',[...(movieFirst?[film,series]:[series,film]),series,
    {...film,name:'同名 解说',vodId:'extra'},{...film,name:'同名2',vodId:'other'}]);
  expect(hits).toHaveLength(2);
  const score=hits.map(r=>assessSwitch(current,'第1集',r,r===film?
    {...detail,videoInfo:{...film,title:r.name},episodes:['film']}:detail));
  expect(score[movieFirst?1:0]).toEqual({rank:3,index:0});
  expect(score[movieFirst?0:1].rank).toBe(0);
});
it('never preselects a conflicting edition, season, ambiguous slot or missing evidence',()=>{
  for(const remarks of ['预告','导演剪辑版','电影解说'])
    expect(assessSwitch(current,'第1集',{...series,remarks},detail).rank).toBe(0);
  for(const target of [{...detail,episodeInfo:[{label:'S02E01'}]},
    {...detail,episodeInfo:[{label:'第1集'},{label:'第1集'}]},
    {...detail,videoInfo:{...detail.videoInfo,title:undefined}}]){
    expect(assessSwitch(current,'第1集',series,target).index).toBe(-1);
  }
  expect(assessSwitch(current,'第1集',series).rank).toBe(-1);
  expect(assessSwitch(current,'第1集',series,{...detail,episodeInfo:[...detail.episodeInfo].reverse()}).index).toBe(15);
});
