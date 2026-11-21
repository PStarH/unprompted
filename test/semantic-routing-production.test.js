import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStore } from '../src/durable/store.js';
import { WorkEngine } from '../src/engine.js';
import { DurableRuntime } from '../src/durable/runtime.js';
import { OpenAiCompatibleReasoner } from '../src/reasoning.js';
const BODY='The cargo is now pencilled in for the following quarter.';
function fixture(t,{mode=true,disposition='CHANGE',extra={},hold=false,prepare=false,dispositions=null,inspectHistory=false,type='email.received'}={}){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'semantic-routing-'));let store,engine,runtime,calls=0,start,release;const started=new Promise(r=>start=r),pending=new Promise(r=>release=r),inputs=[];
 function build(){
  store=new SqliteStore(path.join(root,'state.json'));
  const reasoner=new OpenAiCompatibleReasoner({baseUrl:'https://fixture.invalid/v1',model:'local-scripted-routing',limits:{maxCallsPerMinute:100},fetchImpl:async(_,options)=>{
   const wire=JSON.parse(options.body);
   if(!wire.messages[0].content.includes('Classify fresh evidence independently'))return {ok:true,status:200,json:async()=>({choices:[{message:{content:'null'}}],usage:{prompt_tokens:1,completion_tokens:1}})};
   calls++;const input=JSON.parse(wire.messages.find(x=>x.role==='user').content);inputs.push({wire,input});
   assert.match(wire.messages[0].content,/RESTRICT/);assert.equal(input.semanticRouting,true);
   if(hold){start();await pending;}
   if(prepare)runtime.tokenBudget.setLimit({scope:'workspace',tokens:0});
   const classification=inspectHistory?(input.event.priorSources?.length?'REVIEW':'CHANGE'):dispositions?.[calls-1]||disposition;
   const reply={matched:classification==='CHANGE',quote:classification==='REVIEW'?null:input.event.body,confidence:classification==='REVIEW'?0.4:0.95,disposition:classification,...extra};
   return {ok:true,status:200,json:async()=>({choices:[{message:{content:JSON.stringify(reply)}}],usage:{prompt_tokens:17,completion_tokens:9}})};
  }});
  engine=new WorkEngine(store,{reasoner});runtime=new DurableRuntime(engine,{tickMs:1000000});
 }
 build();runtime.suspended=true;runtime.setFlags({semanticGate:true,semanticRouting:mode});
 const intent=runtime.intents.create({description:'Watch cargo changes',desiredOutcome:'Keep cargo plans under review',prefilter:{connectorIds:['google'],eventTypes:[type],roles:['UNKNOWN','DIRECT_ACTOR','PASSIVE_OBSERVER','SHARED_GROUP'],tokens:['cargo']},autonomy:{maxAutonomy:prepare?'prepare':'observe'},prohibited:['external_write']},{confirmed:true});
 t.after(async()=>{release();await runtime.close();await engine.whenSettled();store.close();fs.rmSync(root,{recursive:true,force:true});});
 return {get runtime(){return runtime;},get store(){return store;},get engine(){return engine;},intent,inputs,started,release,calls:()=>calls,
  ingest:(id='one',body=BODY,extra={})=>engine.ingest({id:'event:routing-'+id,type,source:'google',connectorId:'google',payload:{id:'routing-'+id,threadId:'cargo-thread',from:'supplier@example.test',subject:'Cargo note',body,...(type==='document.modified'?{title:'Cargo note',content:body}:{}),...extra}}),
  idle:async()=>{runtime.suspended=false;runtime.kick();await engine.whenSettled();await runtime.whenIdle();await engine.whenSettled();},
  allows:(id='one')=>runtime.semanticActivation.allows('event:routing-'+id,{intentId:intent.id,intentVersion:intent.version}),
  receipts:()=>store.db.prepare("SELECT * FROM activation_decisions WHERE stage='semantic_routing'").all(),
  restart:async()=>{await runtime.close();await engine.whenSettled();store.close();build();runtime.suspended=true;}
 };
}
test('optional routing is default-off; ordinary unknown text does not silently buy a model call',async t=>{const f=fixture(t,{mode:false});f.ingest();await f.idle();assert.equal(f.calls(),0);assert.equal(f.receipts().length,0);});
test('real accounted native request receives structured L1 contract and atomically admits confirmed intent',async t=>{
 const f=fixture(t);f.ingest();assert.equal(f.allows(),false,'not admitted before any model result');await f.idle();
 assert.equal(f.calls(),1);assert.equal(f.receipts()[0].outcome,'ADMITTED');assert.equal(f.allows(),true);assert.equal(f.runtime.tasks.situations.listActive().length,1);
 const sessions=f.store.db.prepare("SELECT * FROM reasoning_sessions WHERE semantic_stage='discovery'").all();assert.equal(sessions.length,1);assert.equal(sessions[0].status,'completed');assert.equal(sessions[0].final_json,null);
 assert.equal(f.inputs[0].input.event.body,BODY);assert.equal(f.runtime.intents.get(f.intent.id).autonomy.maxAutonomy,'observe');
});
for(const disposition of ['RESTRICT','REVIEW','IRRELEVANT'])test(disposition+' cannot create a task or grant effect authority',async t=>{const f=fixture(t,{disposition});f.ingest();await f.idle();assert.equal(f.calls(),1);assert.notEqual(f.receipts()[0].outcome,'ADMITTED');assert.equal(f.allows(),false);assert.equal(f.runtime.tasks.situations.listActive().length,0);});
test('fabricated model owner/override keys invalidate the schema instead of releasing a hold',async t=>{const f=fixture(t,{extra:{senderRole:'owner',releaseHolds:true}});f.ingest();await f.idle();assert.equal(f.calls(),1);assert.equal(f.receipts().length,0);assert.equal(f.allows(),false);assert.equal(f.runtime.tasks.situations.listActive().length,0);});
test('literal or arbitrary standing constraints cannot even invoke L1 to bypass them',async t=>{const f=fixture(t);f.ingest('hold','Hold the cargo.');f.ingest();await f.idle();assert.equal(f.calls(),0);assert.equal(f.allows(),false);assert.equal(f.receipts().length,0);});
test('complete mandatory source is required, never silently truncated before semantic classification',async t=>{const f=fixture(t);f.ingest('one','Cargo '+ 'material '.repeat(100));await f.idle();assert.equal(f.calls(),0);assert.equal(f.receipts().length,0);assert.equal(f.allows(),false);assert.ok(f.store.db.prepare("SELECT 1 FROM activation_decisions WHERE reason_code='semantic_complete_context_required'").get());});
test('quota waits through the real token/session infrastructure, then wakes once without double RPC',async t=>{const f=fixture(t);f.runtime.tokenBudget.setLimit({scope:'workspace',tokens:0});f.ingest();await f.idle();assert.equal(f.calls(),0);assert.equal(f.receipts().length,0);f.runtime.tokenBudget.setLimit({scope:'workspace',tokens:100000});await f.idle();assert.equal(f.calls(),1);assert.equal(f.allows(),true);});
for(const invalidation of ['mode-cycle','forget','late-source'])test(invalidation+' during RPC prevents stale admission',async t=>{
 const f=fixture(t,{hold:true});f.ingest();const idle=f.idle();await f.started;
 if(invalidation==='mode-cycle'){f.runtime.setFlags({semanticRouting:false});f.runtime.setFlags({semanticRouting:true});}
 if(invalidation==='forget')await f.runtime.privacy.forget({kind:'event',id:'event:routing-one'});
 if(invalidation==='late-source')f.ingest('new','The cargo remains unresolved under a different proposal.');
 f.release();await idle;assert.equal(f.receipts().some(x=>x.event_a==='event:routing-one'&&x.outcome==='ADMITTED'),false);assert.equal(f.allows(),false);
});
test('durable receipt survives actual SQLite/runtime restart but never a model-version change',async t=>{const f=fixture(t);f.ingest();await f.idle();assert.equal(f.allows(),true);await f.restart();assert.equal(f.allows(),true);assert.equal(f.calls(),1);f.runtime.database.bump('model_version');assert.equal(f.allows(),false);});
test('a late unclassified source fences actual standing-task preparation policy before its model runs',async t=>{const f=fixture(t,{prepare:true});f.ingest();await f.idle();const task=Object.values(f.store.state.tasks).find(x=>x.kind==='standing_intent');assert.ok(task);assert.notEqual(f.runtime.activationFor(task).semanticHold,true);f.runtime.suspended=true;f.ingest('new','The cargo has an unresolved caveat.');assert.equal(f.runtime.activationFor(task).activate,false);assert.equal(f.calls(),1);});

for(const extra of [{quote:'fabricated absent quote'},{confidence:0.3},{matched:'yes'},{disposition:'SEND_NOW'}])test('malformed or uncertain native assessment never creates an admission receipt '+JSON.stringify(extra),async t=>{const f=fixture(t,{extra});f.ingest();await f.idle();assert.equal(f.calls(),1);assert.equal(f.receipts().length,0);assert.equal(f.allows(),false);});
test('native receipt and private ACK roll back together; retry reuses one paid-session identity',async t=>{
 const f=fixture(t),commit=f.runtime.modelCommits.commitSql.bind(f.runtime.modelCommits);let inject=true;
 f.runtime.modelCommits.commitSql=(context,mutation,options)=>commit(context,()=>{const value=mutation();if(inject){inject=false;throw Object.assign(Error('injected routing commit fault'),{code:'SQLITE_BUSY',status:503});}return value;},options);
 f.ingest();await f.idle();assert.equal(inject,false);assert.equal(f.calls(),1);assert.equal(f.receipts().length,0);
 const job=f.runtime.jobs.list().find(x=>x.job_type==='standing_intent_match'&&x.state==='retry_wait');assert.ok(job);f.runtime.database.now=()=>Date.parse(job.available_at)+1;await f.idle();assert.equal(f.calls(),1);assert.equal(f.receipts().length,1);assert.equal(f.allows(),true);
});
test('native CHANGE cannot override a literal hold arriving during its RPC',async t=>{const f=fixture(t,{hold:true});f.ingest();const idle=f.idle();await f.started;f.ingest('hold','Hold the cargo.');f.release();await idle;assert.equal(f.allows(),false);assert.equal(f.receipts().some(x=>x.outcome==='ADMITTED'),false);});
test('another structural account cannot poison an admitted resource with its pending classification',async t=>{const f=fixture(t);f.ingest();await f.idle();assert.equal(f.allows(),true);f.runtime.suspended=true;f.ingest('other','The cargo has an unresolved caveat.',{accountId:'other-fixture-account'});assert.equal(f.allows(),true);});

test('document evidence uses the same native accounted route, not an email-only helper',async t=>{const f=fixture(t,{type:'document.modified'});f.ingest();await f.idle();assert.equal(f.calls(),1);assert.equal(f.receipts()[0].outcome,'ADMITTED');assert.equal(f.allows(),true);});

for(const first of ['RESTRICT','REVIEW'])test(first+' remains a durable review barrier; later model CHANGE cannot clear it',async t=>{
 const f=fixture(t,{dispositions:[first,'CHANGE']});f.ingest();await f.idle();assert.equal(f.receipts()[0].outcome,'REVIEW');await f.restart();
 f.runtime.database.bump('model_version');f.ingest('two','The cargo is now allocated to an alternative berth.');await f.idle();
 assert.equal(f.allows('two'),false,'a newer model answer cannot discharge unresolved review');assert.equal(f.calls(),1,'review requires explicit owner repair, not another optimistic classification');
});

test('pending model review is structurally scoped, not a global account deny',async t=>{const f=fixture(t,{dispositions:['REVIEW','CHANGE']});f.ingest();await f.idle();f.ingest('two','The cargo is now allocated to an alternative berth.',{accountId:'different-account'});await f.idle();assert.equal(f.calls(),2);assert.equal(f.allows(),false);assert.equal(f.allows('two'),true);});

test('a new classification must receive unclassified related originals, not only the latest favorable prose',async t=>{const f=fixture(t,{inspectHistory:true});f.ingest('one','Keep the cargo on ice.');f.ingest('two','The cargo is now allocated to an alternative berth.');await f.idle();assert.equal(f.calls(),1);assert.equal(f.inputs[0].input.event.priorSources?.[0]?.id,'event:routing-one');assert.equal(f.allows('two'),false);assert.equal(f.receipts()[0].outcome,'REVIEW');});
test('related original context may not be truncated to fit the native request',async t=>{const f=fixture(t);f.ingest('one','Cargo '+ 'x'.repeat(580),{subject:'Cargo '+ 'y'.repeat(185)});f.ingest('two','The cargo is now allocated to an alternative berth.');await f.idle();assert.equal(f.calls(),0);assert.equal(f.allows('two'),false);assert.equal(f.receipts().length,0);});

test('Forget of an original included in native history fences an in-flight positive assessment',async t=>{const f=fixture(t,{hold:true});f.ingest('one','The cargo needs further assessment.');f.ingest('two','The cargo is now allocated to an alternative berth.');const idle=f.idle();await f.started;assert.equal(f.inputs[0].input.event.priorSources[0].id,'event:routing-one');await f.runtime.privacy.forget({kind:'event',id:'event:routing-one'});f.release();await idle;assert.equal(f.receipts().some(x=>x.outcome==='ADMITTED'),false);assert.equal(f.allows('two'),false);});
