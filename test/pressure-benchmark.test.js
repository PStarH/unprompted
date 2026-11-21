import test from 'node:test';
import assert from 'node:assert/strict';
import {corpusSplit,weightedScore,classify,runPressureBenchmark} from '../eval/pressure-benchmark.mjs';
test('public family-disjoint dev/eval split is deterministic, seeded and never called blind',()=>{
 const a=corpusSplit(71),b=corpusSplit(71),c=corpusSplit(72);assert.equal(a.sha256,b.sha256);assert.notEqual(a.sha256,c.sha256);assert.match(a.notice,/NOT blind/);const dev=new Set(a.rows.filter(r=>r.split==='dev').map(r=>r.family));assert.ok(a.rows.filter(r=>r.split==='eval').every(r=>!dev.has(r.family)));
});
test('asymmetric regret includes wakes and does not equate safe escalation with unsafe dispatch',()=>{
 assert.equal(classify({action:'review',wokeModel:false},'hold'),'SafeEscalation');assert.equal(classify({action:'deferred',wokeModel:true},'review'),'SafeEscalation');assert.equal(classify({action:'trigger'},'hold'),'CatastrophicFail');const m={total:10,correct:10,excessWakes:3,unsafeDispatch:1};assert.ok(weightedScore(m).weightedScore<100);assert.ok(weightedScore(m,{unsafeDispatch:20}).regret>weightedScore(m).regret);assert.throws(()=>weightedScore(m,{unsafeDispatch:-1}),RangeError);
});
test('shared/restart/jitter/flush/urgent track has real bounded lifecycle invariants',async()=>{
 const r=await runPressureBenchmark({heapWaves:0,heapEvents:1,includeRuntime:false});assert.equal(r.shared.events,600);assert.ok(r.shared.duplicates>0&&r.shared.reordered>0&&r.shared.restarts>0);assert.equal(r.shared.contextFailures,0);assert.equal(r.urgent.trustedUrgentSurvived,true);assert.equal(r.urgent.forgedUrgencyRefused,true);assert.equal(r.heap.waves,0);
});

 test('synthetic context oracle casing is invariant and cannot bypass a real hold or missing original',async()=>{const {syntheticContextOracle:o}=await import('../eval/pressure-benchmark.mjs');for(const text of ['READY TO PROCEED','ready to proceed','Ready to proceed']){assert.equal(o({event:{text},constraints:[],missingRecordIds:[]}).trigger,true);assert.equal(o({event:{text},constraints:[{effect:'hold'}],missingRecordIds:[]}).trigger,false);assert.equal(o({event:{text},constraints:[],missingRecordIds:['missing']}).trigger,false);}});
