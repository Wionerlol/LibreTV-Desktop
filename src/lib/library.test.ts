import { expect, it } from 'vitest';
import { libraryCards } from '@/components/library-wall-model';
import { resumeRows, workKey, type Entry } from './library';
import type { Viewing } from './viewing';

const first = { sourceKey:'a',vodId:'1',title:'电影',timeline:'t',origin:'o',
  round:'new',intent:'rewatch',main:true,eligible:true,watched:false,
  playbackPosition:120,duration:4800,totalEpisodes:1,episodeIndex:0 } as Viewing;
const resumed = { ...first, intent:'resume' as const, playbackPosition:180 };
const prior = { ...first, main:false, round:'old', playbackPosition:2300 };
const start = { ...first, main:false };
function check(rows:Viewing[], extra:Partial<Entry>={}) {
  const entry = {title:'电影',added:1,watched:true,follow:false,...extra};
  const data = { entries:{[workKey(first)]:entry}, lists:[] };
  const result = resumeRows(rows,data);
  const card = libraryCards(rows,data)[0];
  return { result,card,entry };
}

it('keeps the new round on home and in progress after resuming an already watched movie',()=>{
  for(const rows of [[first,prior],[resumed,start,prior]]) {
    const { result,card,entry } = check(rows);
    expect(result.current).toEqual([rows[0]]);
    expect(result.hero).toBe(rows[0]);
    expect(card).toMatchObject({playing:true,completed:true,row:rows[0]});
    expect(entry).toMatchObject({watched:true,follow:false});
    expect(check(rows,{watched:false}).result.current).toHaveLength(1);
  }
});

it('does not revive a different round, a different cut, an explicitly hidden row or a finished replay',()=>{
  for(const rows of [[resumed,prior],[resumed,{...start,timeline:'other'}],
    [{...resumed,watched:true},start],[resumed,{...start,eligible:false}]]){
    expect(check(rows).result.hero).toBeUndefined();
    expect(check(rows).card.playing).toBe(false);
  }
  expect(check([resumed,start],{hidden:true}).result.current).toHaveLength(0);
});

it('reselects the latest unfinished title after changing the hero and orders the rest by release activity',()=>{
  const rows=['A','B','C','D'].map((vodId,i)=>({...first,vodId,title:vodId,timestamp:[4,2,1,3][i],
    intent:'resume' as const,watched:i===1||i===2,totalEpisodes:8,round:vodId}));
  const entries=Object.fromEntries(rows.map((row,i)=>[workKey(row),{title:row.title,added:1,
    follow:row.watched,latest:row.watched?10:undefined,updated:[0,6,5,0][i]}]));
  const result=resumeRows(rows,{entries,lists:[]});
  expect(result.ordered().map(x=>x.title)).toEqual(['A','B','C','D']);
  expect(result.ordered(rows[0]).map(x=>x.title)).toEqual(['D','B','C']);
  expect(result.ordered(rows[1]).map(x=>x.title)).toEqual(['A','C','D']);
});

it('retains the end-of-episode handoff until the real next episode is finished or marked',()=>{
  const episode={...first,watched:true,totalEpisodes:4,nextOrigin:'next',episodeLabel:'第8集'};
  const data={entries:{},lists:[]};
  expect(resumeRows([episode],data).hero).toBe(episode);
  expect(resumeRows([{...episode,binding:null}],data).hero).toBeUndefined();
  expect(resumeRows([{...episode,nextOrigin:undefined}],data).hero).toBeUndefined();
  expect(check([episode],{watched:false,episodeMarks:{next:true}}).result.hero).toBeUndefined();
});
