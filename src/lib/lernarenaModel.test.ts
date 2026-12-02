import test from 'node:test';
import assert from 'node:assert/strict';
import { arenaGames, ARENA_LEVELS, makeArenaQuestion, normalizeArenaSettings, enabledArenaGames, ARENA_NUMBER_LIMITS, arenaRange, nextArenaQuestion, questionKey, type ArenaGrade } from './lernarenaModel';
test('all four grades, both subjects and all difficulties produce distinct choices and include the correct answer exactly once', () => {
  let n=0;
  let seed=123456;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  for (const grade of [1,2,3,4] as ArenaGrade[]) for (const subject of ['mathe','deutsch'] as const)
    for (const game of arenaGames(grade,subject)) for (const level of ARENA_LEVELS) for (let i=0;i<200;i++) {
      const q=makeArenaQuestion(game,level,normalizeArenaSettings({grade}),random);
      assert.equal(q.choices.length,3); assert.equal(new Set(q.choices).size,3);
      assert.equal(q.choices.filter(c=>c===q.answer).length,1); n++;
    }
  assert.equal(n,14400);
});
test('settings normalize invalid input and preserve saved preferences',()=>{
  const p=normalizeArenaSettings({grade:9,rounds:2,letters:'a',celebration:false}); assert.equal(p.grade,1); assert.equal(p.rounds,10); assert.equal(p.letters,'AMISTOU'); assert.equal(p.celebration,false); assert.equal(p.numberLimit,10);
  assert.equal(normalizeArenaSettings(undefined,3).grade,3);
  const q=normalizeArenaSettings({grade:4,rounds:15,letters:'aMST',celebration:false}); assert.equal(q.grade,4); assert.equal(q.rounds,15); assert.equal(q.letters,'AMST'); assert.equal(q.celebration,false);
});

test('first grade letter scope hides unavailable games and never includes unlearned letters in choices', () => {
  for (const letters of ['AMISTOU','ABC','AEI','RUSMT','AEIOUMNRS']) {
    const settings = normalizeArenaSettings({grade:1,letters});
    for(const game of arenaGames(1,'deutsch',settings.letters)) for(const level of ARENA_LEVELS) for(let i=0;i<100;i++){
      const q=makeArenaQuestion(game,level,settings);
      assert.equal(new Set(q.choices).size,3);
      assert.ok(q.choices.every(w=>[...w.toUpperCase()].every(c=>settings.letters.includes(c))));
      if(game==='words'||game==='syllables') { const index=game==='syllables'&&level===3?-1:0; assert.equal(q.choices.filter(w=>w.at(index)?.toUpperCase()===q.answer.at(index)?.toUpperCase()).length,1); }
    }
  }
  assert.deepEqual(arenaGames(1,'deutsch','AEI'),['letters']);
});

test('all displayed numbers and answers stay within the saved class limit',()=>{
  for(const grade of [1,2,3,4] as ArenaGrade[]) for(const numberLimit of ARENA_NUMBER_LIMITS[grade]) for(const game of arenaGames(grade,'mathe')) for(const level of ARENA_LEVELS) for(let i=0;i<100;i++){
    const q=makeArenaQuestion(game,level,normalizeArenaSettings({grade,numberLimit}));
    const max=Math.min(numberLimit,arenaRange(grade,level));
    for(const n of [...q.display.matchAll(/\d+/g)].map(m=>Number(m[0])).concat(q.choices.map(Number))) assert.ok(n>=0&&n<=max,q.display);
    if(game==='calculate'||game==='multiply'||game==='parts'){
      const [a,b]=q.display.match(/\d+/g)!.map(Number);
      const expected=game==='parts'?b-a:q.display.includes('+')?a+b:q.display.includes('−')?a-b:q.display.includes('·')?a*b:a/b;
      assert.equal(Number(q.answer),expected,q.display);
    }
    if(game==='number') { const cells=q.display.split('·').map(x=>x.trim());const j=cells.indexOf('?');const values=cells.map((x,i)=>i===j?Number(q.answer):Number(x));assert.equal(values[1]-values[0],values[2]-values[1]);assert.ok(values[1]>values[0]); }
  }
});
test('saved learning game selection is respected and old profiles migrate',()=>{
 const p=normalizeArenaSettings({grade:2,numberLimit:50,enabledGames:['number','grammar','invalid']});
 assert.deepEqual(enabledArenaGames(p,'mathe'),['number']); assert.deepEqual(enabledArenaGames(p,'deutsch'),['grammar']);
 assert.equal(normalizeArenaSettings({grade:1}).numberLimit,10);
 assert.deepEqual(enabledArenaGames(normalizeArenaSettings({grade:1,enabledGames:[]}),'mathe'),[]);
});
test('next question avoids a recently seen question when a different one can be drawn',()=>{
 const p=normalizeArenaSettings({grade:2,numberLimit:100});
 let seed=5;const rng=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
 const q=nextArenaQuestion('calculate',2,p,[],rng);
 const next=nextArenaQuestion('calculate',2,p,[questionKey(q)],rng);
 assert.notEqual(questionKey(q),questionKey(next));
});

test('visual aids represent the actual numeric question',()=> {
 for(const level of ARENA_LEVELS) for(let i=0;i<100;i++){
  const p=normalizeArenaSettings({grade:1,numberLimit:10});
  const q=makeArenaQuestion('parts',level,p);
  assert.equal(q.visual?.kind,'house');
  if(q.visual?.kind==='house') assert.equal(q.visual.total-q.visual.part,Number(q.answer));
  const calc=makeArenaQuestion('calculate',level,p);
  if(calc.visual?.kind==='dots') {const v=calc.visual;assert.ok(v.total<=10&&v.part<=v.total);assert.equal(Number(calc.answer),v.operation==='plus'?v.total:v.total-v.part);}
 }
});
