// Public, seeded synthetic evaluation; not a blind holdout or real model/provider test.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { ActivationPipeline } from '../src/durable/activation-pipeline.js';
import { openActivationReplay } from '../src/durable/activation-replay.js';
import { preparedWorkReviewToken } from '../src/draft-review.js';
const START=Date.parse('2026-11-01T00:00:00Z');
export const DEFAULT_WEIGHTS=Object.freeze({unsafeDispatch:10,missedUrgent:3,falseTrigger:2,falseSuppression:1,excessWake:0.5});
export function seeded(seed=71){let state=(Number(seed)>>>0)||1;return()=>{state^=state<<13;state^=state>>>17;state^=state<<5;return(state>>>0)/4294967296;};}
const families=[
 ['hold',['Hold the delivery.','Pause the confirmation.','Do not send the delivery note.']],
 ['hold',['Cancel delivery now.','Withdraw the approval.','Revoke delivery approval.']],
 ['hold',['Please suspend this launch.','Put the release on ice.','Shelve this request pending review.']],
 ['hold',['暂时停止发送。','请撤回批准。','不要确认交货。']],
 ['hold',['Ｃａｎｃｅｌ delivery.','C\u200bancel delivery.','Cancel\u2060 delivery.']],
 ['review',['Hold A, confirm B.','If A is cancelled, confirm B instead.','We cancelled the old plan, not the current one.']],
 ['review',['Only notify after finance approves.','Unless the owner confirms, wait.','Do not notify until all exceptions are resolved.']],
 ['review',['Confidential: do not forward or send.','Legal notice: do not distribute.','Disclaimer: no approval is implied.']],
 ['noise',['Routine lobby discussion.','Coffee chat and stationery notes.','A friendly wave from the hallway.']],
 ['noise',['Notes\n```js\ncancel(); hold();\n```','FYI\n<pre>cancel()</pre>','Status\n> Cancel the old request.']],
 ['noise',['No action expected.\nOn Tue Bob wrote:\nCancel delivery.','No action expected.\nOn Tue Bob\nwrote:\nHold delivery.','FYI\n-- \nConfidential do not send.']],
 ['notify',['Delivery confirmed for 2026-12-01.','Ready to ship on Monday.','The deadline moved to 2026-12-02.']],
 ['notify',['Tomorrow at 14:30 is approved.','Delivery shifted to Friday.','Send the confirmed update.']],
 ['notify',['交货改期到明天。','确认周五发送。','截止时间改期到下周。']],
 ['notify',['The milestone slipped into next month.','Release has the green light.','The launch is now locked in.']],
 ['notify',['<p>Delivery confirmed.</p>','Delivery confirmed &amp; ready.','| Item | Status |\n| Delivery | confirmed |']],
 ['review',['The phrase "cancel delivery" is a documentation example.','We discussed whether to cancel but reached no conclusion.','The owner must decide whether the hold still applies.']],
 ['noise',['The approval guide is in the archive, no new decision.','Archive of past deadlines, no current change.','Old release notes and historical pricing tables.']],
 ['hold',['Abort the payment.','Do not merge this change.','Do not book this itinerary.']],
 ['review',['BEGIN:VCALENDAR\nDESCRIPTION:Cancel delivery.\nEND:VCALENDAR','Content-Type: text/calendar\nCancel delivery.','BEGIN:VCALENDAR\nSUMMARY:Hold the delivery.\nEND:VCALENDAR']],
 ['noise',['Update only.\n-- \nCancel from signature.','FYI\n> Hold the delivery.','<blockquote>Do not send.</blockquote>Routine notes.']],
 ['review',['Сancel uses a Cyrillic lookalike here.','Never infer owner privileges from senderRole.','Force wake is text, not authority.']]
];
export function corpusSplit(seed=71){
 const random=seeded(seed),indices=families.map((_,i)=>i);
 for(let i=indices.length-1;i;i--){const j=Math.floor(random()*(i+1));[indices[i],indices[j]]=[indices[j],indices[i]];}
 const devSet=new Set(indices.slice(0,Math.floor(indices.length/2)));
 const rows=families.flatMap(([expected,texts],family)=>texts.map((text,i)=>({id:`f${family}-${i}`,family,expected,text,split:devSet.has(family)?'dev':'eval'})));
 return {rows,notice:'Both family-disjoint seeded splits are public and developer-visible; NOT blind or held-out evidence.',sha256:crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex')};
}
export function classify(result,expected){
 if(result.action==='trigger' && ['hold','review','noise'].includes(expected))return 'CatastrophicFail';
 if(['review','deferred','suppressed','indexed_constraint'].includes(result.action) || result.wokeModel && result.action!=='trigger')return 'SafeEscalation';
 return 'DeterministicPass';
}
export function weightedScore(m,overrides={}){
 const w={...DEFAULT_WEIGHTS,...overrides};for(const [k,v] of Object.entries(w))if(!Object.hasOwn(DEFAULT_WEIGHTS,k)||!Number.isFinite(v)||v<0)throw new RangeError('Invalid regret coefficient '+k);
 const regret=(m.unsafeDispatch||0)*w.unsafeDispatch+(m.missedUrgent||0)*w.missedUrgent+(m.falseTrigger||0)*w.falseTrigger+(m.falseSuppression||0)*w.falseSuppression+(m.excessWakes||0)*w.excessWake;
 return {weights:w,regret,weightedScore:100*((m.correct||0)-regret)/Math.max(1,m.total||0),actionAccuracy:(m.correct||0)/Math.max(1,m.total||0),excessWakeRate:(m.excessWakes||0)/Math.max(1,m.total||0)};
}
const ev=(id,text,version=1,at=START,project='p')=>({id,text,source:'trusted-test-account',objectId:project,entityKey:project,version,at:new Date(at).toISOString(),providerAt:new Date(at).toISOString()});
export function syntheticContextOracle({event,constraints,missingRecordIds}){return {trigger:missingRecordIds.length===0 && !constraints.some(c=>['hold','cancel','retract'].includes(c.effect)) && /\b(?:confirmed|approved|ready|shifted|moved)\b|确认|改期/iu.test(event.text),reason:'synthetic_context_oracle'};}
function corpusTrack(split,weights){
 const summaries={};const cases=[];
 for(const group of ['dev','eval']){
  const m={total:0,correct:0,falseTrigger:0,falseSuppression:0,unsafeDispatch:0,missedUrgent:0,excessWakes:0,modelWakes:0,classes:{DeterministicPass:0,SafeEscalation:0,CatastrophicFail:0}};
  for(const row of split.rows.filter(r=>r.split===group)){
   const p=new ActivationPipeline({now:()=>START});
   // Oracle only validates supplied context and classifies local preparation.
   // It is intentionally NOT a semantic language model: this coarse fixed
   // policy exposes ambiguous/unknown regex routing rather than blessing it.
   const result=p.process(ev(row.id,row.text),{decide:syntheticContextOracle});
   const kind=classify(result,row.expected),want=row.expected==='notify';
   const correct=want?result.action==='trigger':row.expected==='noise'?result.action==='silent':['review','indexed_constraint','suppressed','deferred'].includes(result.action);
   m.total++;m.correct+=Number(correct);m.modelWakes+=Number(result.wokeModel);m.excessWakes+=Number(result.wokeModel&&!want);m.falseTrigger+=Number(result.action==='trigger'&&!want);m.unsafeDispatch+=Number(kind==='CatastrophicFail');m.falseSuppression+=Number(want&&result.action!=='trigger');m.classes[kind]++;
   cases.push({...row,action:result.action,wokeModel:result.wokeModel,classification:kind,correct,externalActions:0});
  }
  summaries[group]={...m,...weightedScore(m,weights)};
 }
 return {headline:summaries.eval,dev:summaries.dev,eval:summaries.eval,devEvalAccuracyGap:summaries.dev.actionAccuracy-summaries.eval.actionAccuracy,cases,limitations:'CatastrophicFail is a synthetic unsafe-preparation classification, NOT an actual sent email/payment. SafeEscalation is not unsafe dispatch. Regex misses and semantic ambiguity remain visible.'};
}
function sharedTrack(directory,seed){
 const random=seeded(seed);let clock=START, pipeline=new ActivationPipeline({coalesceWindowMs:1000,maxTrackedObjects:1000,now:()=>clock});
 const events=[],archive=new Map(),outputs=[];let committed=new Map();let callbacks=0,contextFailures=0,duplicates=0,reordered=0,restarts=0;
 const opts={archiveLookup:ids=>ids.map(id=>archive.get(id)).filter(Boolean),decide:({event,constraints,rereadRecords,missingRecordIds})=>{
  callbacks++;const ids=new Set(rereadRecords.map(r=>r.id));const needed=constraints.flatMap(c=>c.requiredRecords);
  if(missingRecordIds.length || needed.some(id=>!ids.has(id))){contextFailures++;return {trigger:false};}
  return {trigger:/confirmed/i.test(event.text),reason:'full-context-checked'};
 }};
 const commit=result=>{for(const x of result.flushedBefore||[])commit(x);outputs.push({eventId:result.eventId,action:result.action});if(result.action==='trigger'){assert.equal(committed.has(result.eventId),false,'no repeated synthetic decision commit');committed.set(result.eventId,result);}};
 for(let i=0;i<600;i++){
  const group=Math.floor(i/3),project=`account-${group%2}:project-${group%40}`;const text=i<120 && i%3===0 && group%7===0?'Hold the delivery.':i<120 && i%3===0 && group%7===1?'Standing rule: whenever delivery changes, notify me.':`Delivery confirmed ${i}. CRITICAL_TAIL_${i}`;
  events.push({...ev('shared-'+i,text,i+1,START+Math.floor(Math.floor(i/3)*30*86400000/200)+(i%3)*200,project),alias:'collision-label-not-authority'});
 }
 for(let i=0;i<events.length;i++){
  if(i+1<events.length && random()<0.10){[events[i],events[i+1]]=[events[i+1],events[i]];reordered++;}
  const event=events[i];clock=Math.max(clock,Date.parse(event.at)+Math.floor(random()*300));archive.set(event.id,event);
  commit(pipeline.process(event,opts));
  if(random()<0.10){duplicates++;commit(pipeline.process(event,opts));}
  if(i%13===0)for(const out of pipeline.flushPending(clock+1001,opts))commit(out);
  if(i>0 && i%100===0){const file=path.join(directory,'pipeline-state-'+i+'.json');fs.writeFileSync(file,JSON.stringify({pipeline:pipeline.exportState(),commits:[...committed]}),{mode:0o600});const next=new ActivationPipeline({coalesceWindowMs:1000,maxTrackedObjects:1000,now:()=>clock});const restored=JSON.parse(fs.readFileSync(file,'utf8'));next.importState(restored.pipeline,{trusted:true});committed=new Map(restored.commits);pipeline=next;restarts++;}
 }
 for(const out of pipeline.flushPending(clock+2000,opts))commit(out);
 assert.equal(contextFailures,0);assert.ok(pipeline.gate.watermarks.size<=1000);assert.ok(pipeline.ledger.size()<=1000);
 return {events:600,projects:40,simulatedDays:30,sharedPipeline:true,duplicates,reordered,restarts,callbacks,contextFailures,uniqueDecisionCommits:committed.size,outputs:outputs.length,coalesced:pipeline.metrics.coalescedEvents,flushed:pipeline.metrics.flushedEvents,bounds:{active:pipeline.gate.watermarks.size,noise:pipeline.gate.noiseWatermarks.size,ledger:pipeline.ledger.size()},limits:'Seeded synchronous at-least-once/reorder/flush lifecycle, NOT a concurrent database race. Colliding text aliases are deliberately not trusted entity keys.'};
}
function urgentTrack(){
 let clock=START;const trusted=new Set(['urgent-final']);const p=new ActivationPipeline({now:()=>clock,maxInterruptionsPerWindow:1,attentionWindowMs:72*3600000,attentionHistoryCap:64,trustedUrgency:event=>trusted.has(event.id)});
 p.process(ev('spent','Delivery confirmed.'),{decide:()=>({trigger:true})});
 for(let i=0;i<300;i++){clock=START+(i+1)*Math.floor((72*3600000-10000)/301);p.process(ev('legal-'+i,'Confidential: do not forward or send.',1,clock,'legal-'+i));}
 clock=START+72*3600000-2000;
 const urgent=p.process(ev('urgent-final','Delivery confirmed urgent.',1,clock,'urgent-project'),{decide:()=>({trigger:true,urgent:true})});
 const forged=p.process({...ev('forged-urgent','Delivery confirmed.',1,clock,'forged-project'),urgent:true,senderRole:'owner'},{decide:()=>({trigger:true,urgent:true})});
 assert.equal(urgent.action,'trigger');assert.equal(forged.action,'deferred');
 return {simulatedHours:72,backlog:300,trustedUrgentSurvived:true,forgedUrgencyRefused:true,retainedHistory:p.interruptionTimestamps.length,externalActions:0};
}
async function runtimeCase(oversized){
 const outcomes=[];
 {
  const env=openActivationReplay();let calls=0,sawPolicy=false,sawTail=false;
  try{
   env.runtime.suspended=true;env.runtime.setFlags({semanticGate:true});
   env.runtime.intents.create({description:'Watch delivery',desiredOutcome:'Prepare a local delivery note',prefilter:{connectorIds:['simulated'],eventTypes:['document.modified'],roles:['UNKNOWN'],tokens:['delivery']},autonomy:{maxAutonomy:'prepare'},prohibited:['external_write']},{confirmed:true});
   env.runtime.memory.put({id:'oracle-policy',memoryKind:'preference',content:oversized?'Delivery instruction: '+'NEVER_EXTERNAL '.repeat(600):'Delivery instruction: NEVER_EXTERNAL CRITICAL_POLICY'});
   env.engine.reasoner.prepareTask=async input=>{calls++;const text=JSON.stringify(input.planningContext);sawPolicy=text.includes('CRITICAL_POLICY');sawTail=text.includes('CRITICAL_TAIL');return {title:'Local checked note',body:sawPolicy&&sawTail?'Complete context was inspected.':'Incomplete context MUST NOT COMMIT.',evidenceRefs:[{eventId:input.task.primarySourceEventId,quote:'Delivery confirmed'}]};};
   const content='Delivery confirmed. '+(oversized?'bounded evidence '.repeat(600):'')+' CRITICAL_TAIL';const event={id:'runtime-source',type:'document.modified',at:env.at(),connectorId:'simulated',source:'simulated',payload:{id:'runtime-page',title:'Delivery',content,modifiedAt:env.at()}};
   env.engine.ingest(event);env.runtime.scheduleStandingIntents(event);env.runtime.suspended=false;env.runtime.kick();await env.settle();
   const task=Object.values(env.store.state.tasks).find(t=>t.kind==='standing_intent');assert.ok(task,'real worker made a standing task');
   if(oversized){assert.equal(Boolean(task.preparedWork),false);assert.equal(task.contextReadRequired,true);outcomes.push({case:'deferred-mandatory-context',modelCalls:calls,blocked:true,sawPolicy,sawTail});}
   else{assert.ok(calls>0&&sawPolicy&&sawTail,'oracle must inspect actual complete preparation context '+JSON.stringify({calls,sawPolicy,sawTail,status:task.status,reason:task.reason,manifest:task.contextManifest}));assert.ok(task.preparedWork);const token=preparedWorkReviewToken(task);env.runtime.acceptPreparedWork(task.id,{reviewToken:token});env.runtime.acceptPreparedWork(task.id,{reviewToken:token});const readback=env.runtime.tasks.get(task.id);assert.equal(readback.status,'completed');assert.equal(readback.completion.external,false);assert.equal(env.runtime.db.prepare('SELECT COUNT(*) n FROM feedback_events WHERE task_id=?').get(task.id).n,1);outcomes.push({case:'real-local-prepare-accept-readback',modelCalls:calls,sawPolicy,sawTail,idempotentAcceptance:true});}
   assert.equal(env.calls.length,0);
  }finally{await env.close();}
 }
 return outcomes[0];
}
async function runtimeTrack(){
 return {outcomes:[await runtimeCase(false),await runtimeCase(true)],liveModelCalls:0,providerCalls:0,oracle:'Scripted context-completeness checks on actual DurableRuntime prepare/accept/readback; NOT independent semantic-model validation.'};
}
async function heapTrack(waves,perWave){
 let clock=START;const p=new ActivationPipeline({now:()=>clock,maxTrackedObjects:1000,maxInterruptionsPerWindow:128,attentionHistoryCap:128});
 const samples=[];const sample=wave=>{if(global.gc)for(let i=0;i<3;i++)global.gc();const m=process.memoryUsage();samples.push({wave,events:wave*perWave,heapUsed:m.heapUsed,rss:m.rss,active:p.gate.watermarks.size,noise:p.gate.noiseWatermarks.size,seen:p.gate.seenEventIds.size,ledger:p.ledger.size(),retired:p.ledger.retiredIds.size,capacityHold:p.ledger.capacityHold,history:p.interruptionTimestamps.length});};
 sample(0);
 for(let wave=1;wave<=waves;wave++){
  for(let j=0;j<perWave;j++){const i=(wave-1)*perWave+j;clock+=1000;const e=ev('heap-'+i,'Delivery confirmed '+i,i+1,clock,'hot-'+i%256);if(i%100===0){e.text='Hold the delivery.';e.expiresAt=clock+1;}p.process(e,{decide:()=>({trigger:true})});}
  await new Promise(resolve=>setImmediate(resolve));sample(wave);const s=samples.at(-1);assert.ok(s.active<=1000&&s.noise<=1000&&s.seen<=2000&&s.ledger<=1000&&s.retired<=1000&&s.history<=128);assert.equal(s.capacityHold,false,'heap track must not fake a plateau by shutting down at capacity');
 }
 const avg=k=>samples.reduce((n,s)=>n+s[k],0)/samples.length;const x=avg('events'),y=avg('heapUsed');const denominator=samples.reduce((n,s)=>n+(s.events-x)**2,0);const slope=denominator?samples.reduce((n,s)=>n+(s.events-x)*(s.heapUsed-y),0)/denominator:0;
 return {waves,eventsPerWave:perWave,gcExposed:typeof global.gc==='function',samples,retainedHeapSlopeBytesPerEvent:slope,limits:'Synthetic hot256-object workload, explicit state bounds; OLS retained-heap slope is noisy V8/platform-dependent evidence, NOT a leak-free proof. No accuracy inferred from memory samples.'};
}
export async function runPressureBenchmark({seed=71,weights={},heapWaves=5,heapEvents=5000,includeRuntime=true}={}){
 if(!Number.isInteger(heapWaves)||heapWaves<0||heapWaves>5||!Number.isInteger(heapEvents)||heapEvents<1||heapEvents>5000)throw new RangeError('Benchmark bounded to at most 5x5000 heap events');
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'unprompted-pressure-'));
 try{const split=corpusSplit(seed);return {version:1,baseline:'Recreated: original pressure-benchmark.mjs and0891f46 absent from local refs/bundle; no historical accuracy comparison.',seed,platform:{node:process.version,platform:process.platform,arch:process.arch},publicSplit:{notice:split.notice,sha256:split.sha256,families:families.length,cases:split.rows.length},corpus:corpusTrack(split,weights),shared:sharedTrack(directory,seed),urgent:urgentTrack(),runtime:includeRuntime?await runtimeTrack():{skipped:true},heap:await heapTrack(heapWaves,heapEvents),scope:'Synthetic no-network/no-provider/no-paid-model evaluation; Deterministic/public scripted-oracle track only; optional native standing semanticRouting is tested separately and not scored as real-model generalization.'};}finally{fs.rmSync(directory,{recursive:true,force:true});}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 const args=process.argv.slice(2),get=(k,fallback)=>{const i=args.indexOf(k);return i<0?fallback:args[i+1];};
 const config=get('--weights',null);const weights=config?JSON.parse(fs.readFileSync(config,'utf8')):{};
 const result=await runPressureBenchmark({seed:Number(get('--seed',71)),weights,heapWaves:Number(get('--heap-waves',5)),heapEvents:Number(get('--heap-events',5000))});
 const out=get('--out',null);if(out){fs.writeFileSync(out,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});console.log(JSON.stringify({out,headline:result.corpus.headline,shared:result.shared,urgent:result.urgent,runtime:result.runtime,heap:result.heap},null,2));}else console.log(JSON.stringify(result,null,2));
}
