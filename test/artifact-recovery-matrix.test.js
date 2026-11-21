import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fixture,request } from './helpers/artifact-fixture.js';
import { SqliteStore } from '../src/durable/store.js';
import { WorkEngine } from '../src/engine.js';
import { DurableRuntime } from '../src/durable/runtime.js';
import { PermissionPolicy } from '../src/permissions.js';
for(const id of ['google','microsoft','notion','apple_notes','apple_reminders'])for(const phase of ['recovered','outage-persists','grant-revoked'])test(`${id}: accepted artifact survives closed-DB ${phase} without redispatch`,async t=>{
 const c=await fixture(t,id);let unavailable=true;
 const fail=()=>{throw Object.assign(Error('PRIVATE_FAULT_READBACK'),{status:503});};
 if(['apple_notes','apple_reminders'].includes(id)){
  const key=id==='apple_notes'?'readNotes':'readReminders',original=c.connection.connector.bridge[key];c.connection.connector.bridge[key]=async(...args)=>unavailable?fail():original(...args);
 }else{
  const original=c.connection.connector.fetchImpl;c.connection.connector.fetchImpl=async(url,options)=>options.method==='GET'&&unavailable?fail():original(url,options);
 }
 request(c);await c.engine.whenSettled();await c.runtime.whenIdle();
 let task=c.runtime.tasks.get(c.taskId),artifact=task.artifactRequests[0],execution=c.runtime.ledger.byKey(artifact.key);
 assert.equal(c.connection.writes.length,1);assert.equal(artifact.status,'unknown');assert.notEqual(execution.status,'verified');assert.doesNotMatch(artifact.error||'',/PRIVATE_FAULT_READBACK/);
 await c.runtime.close();await c.engine.whenSettled();c.store.close();
 c.store=new SqliteStore(path.join(c.directory,'state.json'));c.engine=new WorkEngine(c.store,{policy:new PermissionPolicy({shadow:false})});c.runtime=new DurableRuntime(c.engine,{tickMs:1000000,artifactConnectionFor:provider=>provider===id?c.connection:null});
 if(phase==='grant-revoked')c.runtime.artifacts.revoke(c.grant.id);
 unavailable=phase==='outage-persists';
 if(phase==='outage-persists')await assert.rejects(c.runtime.reconcileExecution(execution.id),/provider confirmation/);
 else await c.runtime.reconcileExecution(execution.id);await c.engine.whenSettled();
 const recovered=c.runtime.ledger.byKey(artifact.key);assert.equal(c.connection.writes.length,1,'reconciliation must never issue a second write');
 if(phase==='outage-persists')assert.notEqual(recovered.status,'verified');
 else assert.ok(['verified','unknown'].includes(recovered.status),'revocation may restrict readback but cannot cause redispatch');
 if(phase==='recovered')assert.equal(recovered.status,'verified','independent provider readback must recover the accepted receipt');
 if(phase==='grant-revoked')assert.throws(()=>request(c),{code:'ARTIFACT_NOT_AUTHORIZED'});else request(c);await c.engine.whenSettled();assert.equal(c.connection.writes.length,1,'same reviewed request stays idempotent after restart/revocation');
});
