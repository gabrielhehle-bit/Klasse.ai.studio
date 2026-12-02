import test from 'node:test';
import assert from 'node:assert/strict';
import { arenaGames, ARENA_LEVELS, makeArenaQuestion, normalizeArenaSettings, type ArenaGrade } from './lernarenaModel';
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
  assert.deepEqual(normalizeArenaSettings({grade:9,rounds:2,letters:'a',celebration:false}),{grade:1,rounds:10,letters:'AMISTOU',celebration:false});
  assert.equal(normalizeArenaSettings(undefined,3).grade,3);
  assert.deepEqual(normalizeArenaSettings({grade:4,rounds:15,letters:'aMST',celebration:false}),{grade:4,rounds:15,letters:'AMST',celebration:false});
});

test('first grade letter scope hides unavailable games and never includes unlearned letters in choices', () => {
  for (const letters of ['AMISTOU','ABC','AEI','RUSMT','AEIOUMNRS']) {
    const settings = normalizeArenaSettings({grade:1,letters});
    for(const game of arenaGames(1,'deutsch',settings.letters)) for(const level of ARENA_LEVELS) for(let i=0;i<100;i++){
      const q=makeArenaQuestion(game,level,settings);
      assert.equal(new Set(q.choices).size,3);
      assert.ok(q.choices.every(w=>[...w.toUpperCase()].every(c=>settings.letters.includes(c))));
      if(game==='words'||game==='syllables') assert.equal(q.choices.filter(w=>w[0].toUpperCase()===q.answer[0].toUpperCase()).length,1);
    }
  }
  assert.deepEqual(arenaGames(1,'deutsch','AEI'),['letters']);
});
