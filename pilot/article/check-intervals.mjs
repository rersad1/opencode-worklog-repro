// Pilot implementation 2342d39, see ../module-overlay/.
// Verbatim function from context-builder.js:45-59. The test harness below is separate.
import assert from 'node:assert/strict';
import os from 'node:os';
import {performance} from 'node:perf_hooks';
export function coverageIntervals(ranges, union) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const output = [];
  for (const range of sorted) {
    const last = output.at(-1);
    const exact = last && last.start === range.start && last.end === range.end;
    if (exact || (union && last && range.start <= last.end)) {
      last.end = Math.max(last.end, range.end);
      last.sources.push(...range.sources);
    } else {
      output.push({ ...range, sources: [...range.sources] });
    }
  }
  return output;
}

// The same fragment activation function as utility.js:29-67 (pilot build).
export const maxActivation = Number.MAX_SAFE_INTEGER;
const eventOrder = (a, b) => a.logicalStep - b.logicalStep || a.messageIndex - b.messageIndex ||
  a.partIndex - b.partIndex || (a.eventKey < b.eventKey ? -1 : Number(a.eventKey !== b.eventKey));

export function replayUtility(events, currentStep, halfLife) {
  const ledger = [...events.values()].sort(eventOrder);
  const states = new Map();
  for (const event of ledger) {
    const { targetLineageId, logicalStep, weight, kind } = event;
    if (!Number.isSafeInteger(logicalStep) || logicalStep < 1 || logicalStep > currentStep) {
      throw new RangeError('invalid logical event step');
    }
    let state = states.get(targetLineageId);
    if (!state) {
      state = { activation: 0, activationStep: null, lastDirectReadStep: null, impulse: 0 };
      states.set(targetLineageId, state);
    }
    if (state.activationStep !== logicalStep) {
      state.activation = state.activationStep === null ? 0 :
        decay(Math.min(maxActivation, state.activation + state.impulse), logicalStep - state.activationStep, halfLife);
      state.activationStep = logicalStep;
      state.impulse = 0;
    }
    state.impulse = Math.min(maxActivation, state.impulse + weight);
    if (kind === 'direct_read') state.lastDirectReadStep = logicalStep;
  }
  for (const [id, state] of states) {
    const { activationStep, lastDirectReadStep } = state;
    const activation = Math.min(maxActivation, state.activation + state.impulse);
    states.set(id, Object.freeze({ activation, activationStep, lastDirectReadStep,
      score: decay(activation, currentStep - activationStep, halfLife) }));
  }
  return { ledger, states };
}

export function decay(value, age, halfLife) {
  if (!Number.isSafeInteger(age) || age < 0) throw new RangeError('invalid logical age');
  return value * 2 ** (-(age / halfLife));
}

const ranges = [];
for(let a=0;a<5;a++) for(let b=a+1;b<=5;b++) ranges.push([a,b]);
const rows = list => list.map(([start,end],i)=>({start,end,sources:[i]}));
function verify(list) {
  const x = rows(list), result = coverageIntervals(x,true);
  const expected = new Set(), actual = new Set();
  for(const [a,b] of list) for(let k=a;k<b;k++) expected.add(k);
  let stop=-1;
  for(const block of result){
    assert(block.start>stop && block.start<block.end);
    stop=block.end;
    for(let k=block.start;k<block.end;k++){
      assert(!actual.has(k));
      actual.add(k);
    }
    for(const id of block.sources) assert(block.start<=x[id].start && block.end>=x[id].end);
  }
  assert.deepEqual(actual,expected);
  assert.deepEqual(result.flatMap(r=>r.sources).sort((a,b)=>a-b),x.map((_,i)=>i));
}
let count=0;
function all(list){
  verify(list); count++;
  if(list.length<4) for(const range of ranges) all([...list,range]);
}
all([]);
assert.equal(count,54241);
assert.deepEqual(coverageIntervals(rows([[9,30],[24,40],[41,45]]),true).map(b=>[b.start,b.end]),[[9,40],[41,45]]);
const ledger=[ [2,1,'direct_read'],[6,1,'direct_read'],[9,0.5,'related_edit'] ].map(([logicalStep,weight,kind],i)=>({targetLineageId:'file',logicalStep,weight,kind,eventKey:String(i)}));
const scores=Array.from({length:11},(_,i)=>replayUtility(ledger.filter(e=>e.logicalStep<=i+2),i+2,8).states.get('file').score);
assert(scores[3]<0.8 && scores[4]>=0.8);
let seed=20261217;
function rnd(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/2**32;}
let checksum=0;
const times=[];
for(const m of [100,1000,10000,100000]){
 const x=rows(Array.from({length:m},()=>{const a=Math.floor(rnd()*m*32);return [a,a+1+Math.floor(rnd()*64)];}));
 const repetitions=Math.max(1,Math.floor(100000/m));
 for(let k=0;k<8;k++) checksum+=coverageIntervals(x,true).length;
 const t=[];
 for(let k=0;k<21;k++){
   const start=performance.now();
   for(let j=0;j<repetitions;j++) checksum+=coverageIntervals(x,true).length;
   t.push((performance.now()-start)/repetitions);
 }
 t.sort((a,b)=>a-b);
 times.push({m,repetitions,q1_ms:t[5],median_ms:t[10],q3_ms:t[15]});
}
console.log(JSON.stringify({version:process.version,platform:process.platform,cpu:os.cpus()[0].model,ordered_inputs:count,score_by_step_from_2:scores,times,checksum},null,2));
