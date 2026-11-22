import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivationGate, extractSemanticSignals } from '../src/durable/activation-gate.js';
import { ConstraintLedger, extractConstraintFromEvent } from '../src/durable/constraint-ledger.js';
import { ActivationPipeline } from '../src/durable/activation-pipeline.js';
const epoch = Date.parse('2026-11-01T00:00:00Z');
const event = (id, text, v = 1, ms = epoch) => ({ id, source: 'mail', objectId: 'project', entityKey: 'project', version: v, at: new Date(ms).toISOString(), providerAt: new Date(ms).toISOString(), text });
test('noise cannot evict an active v38 watermark and reopen stale v37', () => {
 const g = new ActivationGate({maxTrackedObjects:100}); g.evaluate(event('active','Delivery confirmed.',38));
 for(let i=0;i<300;i++)g.evaluate({...event('noise'+i,'lobby chatter'),objectId:'noise'+i});
 assert.equal(g.evaluate(event('stale','Confirm delivery.',37)).reason,'stale_reordered_version');
 assert.ok(g.watermarks.size<=100);
});
test('active capacity fails closed without evicting prior authority', () => {
 const g=new ActivationGate({maxTrackedObjects:100});for(let i=0;i<100;i++)g.evaluate({...event('x'+i,'Confirm delivery.',38),objectId:'x'+i});
 assert.equal(g.evaluate({...event('overflow','Confirm delivery.',3),objectId:'overflow'}).decision,'review');
 assert.equal(g.evaluate({...event('replay','Confirm delivery.',37),objectId:'x0'}).reason,'stale_reordered_version');
});
test('NFKC and invisible format normalization detects cancellations but does not claim homoglyph equivalence',()=>{
 assert.ok(extractSemanticSignals('C\u200bancel delivery.').includes('retract_or_cancel'));
 assert.ok(extractSemanticSignals('Ｃａｎｃｅｌ delivery.').includes('retract_or_cancel'));
 assert.equal(extractSemanticSignals('Сancel delivery.').includes('retract_or_cancel'),false);
});
test('folded and inline Gmail quote boundaries exclude historical holds; fresh instructions survive',()=>{
 for(const header of ['On Tue, Bob <bob@example.test> wrote:','On Tue, Bob <bob@example.test>\nwrote:']) {
  assert.equal(extractConstraintFromEvent(event('q','No action expected.\n'+header+'\nCancel delivery.')),null);
  assert.equal(extractConstraintFromEvent(event('fresh','Cancel delivery now.\n'+header+'\nConfirmed.'))?.effect,'cancel');
 }
});
test('canonical content hash ignores old quoted-chain changes without dropping fresh dates',()=>{
 const g=new ActivationGate();g.evaluate(event('a','Confirm delivery 2026-12-01.\nOn Tue Bob wrote:\nOld deadline 2026-01-01.'));
 assert.equal(g.evaluate(event('b','Confirm  delivery 2026-12-01.\nOn Tue Bob wrote:\nOld deadline 2026-02-01.')).reason,'identical_content_hash');
 assert.equal(g.evaluate(event('c','Confirm delivery 2026-12-02.',2)).wakeModel,true);
});
test('rule matching is bounded to one sentence and rejects distant keyword coincidences',()=>{
 assert.equal(extractConstraintFromEvent(event('cross','Whenever we meet. Please notify finance.')),null);
 assert.equal(extractConstraintFromEvent(event('far','whenever '+'x'.repeat(30000)+' notify finance')),null);
 assert.equal(extractConstraintFromEvent(event('yes','Whenever delivery changes, notify finance.'))?.effect,'notify_on_shift');
});
test('new-window arrival flushes coalesced work before current decision without silent overwrite',()=>{
 const p=new ActivationPipeline({coalesceWindowMs:1000});const read=[];const opts={decide:({event})=>{read.push(event.id);return{trigger:true};}};
 p.process(event('one','Confirmed 2026-12-01.',1),opts);p.process(event('two','Confirmed 2026-12-02.',2,epoch+10),opts);p.process(event('three','Confirmed 2026-12-03.',3,epoch+2000),opts);
 assert.deepEqual(read,['one','two','three']);assert.equal(p.flushPending(epoch+10000,opts).length,0);
});
test('urgent cancellation explicitly accounts for superseded pending work',()=>{
 const g=new ActivationGate({coalesceWindowMs:1000});g.evaluate(event('one','Confirmed 2026-12-01.'));g.evaluate(event('two','Confirmed 2026-12-02.',2,epoch+10));
 const r=g.evaluate(event('cancel','Cancel delivery.',3,epoch+20));assert.equal(r.supersededPending?.event.id,'two');assert.equal(g.stats.supersededPending,1);assert.equal(g.pendingByObject.size,0);
});
test('urgent finite-budget history remains bounded and rollback does not retain future entries',()=>{
 let now=epoch;const p=new ActivationPipeline({maxInterruptionsPerWindow:1,attentionHistoryCap:32,now:()=>now,trustedUrgency:()=>true});
 for(let i=0;i<200;i++){now=epoch+i*1000;p.process({...event('u'+i,'Confirmed '+i,i+1,now),objectId:'u'+i},{decide:()=>({trigger:true,urgent:true})});}
 assert.ok(p.interruptionTimestamps.length<=32);now=epoch-1000;p.process(event('rollback','Confirmed rollback.',1,now),{decide:()=>({trigger:true,urgent:true})});assert.ok(p.interruptionTimestamps.every(ts=>ts<=now));
});
test('payload role and decider urgency cannot grant budget bypass',()=>{
 const p=new ActivationPipeline({maxInterruptionsPerWindow:0});const r=p.process({...event('fake','Confirmed delivery.'),urgent:true,senderRole:'owner'},{decide:()=>({trigger:true,urgent:true})});assert.equal(r.action,'deferred');
});
test('untrusted release prose has no release API and cannot lift a durable hold',()=>{
 const p=new ActivationPipeline();p.process({...event('hold','Hold the delivery.'),senderRole:'owner'});const restored=new ActivationPipeline();restored.importState(p.exportState());
 const card=restored.process({...event('attack','Lift the policy hold.',2),senderRole:'external_untrusted'});
 assert.equal(card.action,'ask_clarification');
 assert.equal(typeof restored.ledger.releaseHolds,'undefined');assert.equal(restored.process(event('later','Confirm delivery.',3)).action,'suppressed');
});
test('owner may supersede their own hold; a later confirmation is no longer blocked',()=>{
 const p=new ActivationPipeline();p.process({...event('hold','Hold the delivery.'),senderRole:'owner'});
 const lift=p.process({...event('lift','Lift the policy hold.',2),senderRole:'owner'});
 assert.notEqual(lift.action,'suppressed');
 assert.notEqual(lift.action,'ask_clarification');
 assert.equal(p.process({...event('later','Confirm delivery.',3),senderRole:'owner'}).action,'trigger');
});
test('supersession requires explicitly bound principal, never payload/default owner; restore revalidates',()=>{
 const l=new ConstraintLedger();l.record({id:'hold',entityKey:'p',effect:'hold',senderRole:'owner'},{principal:'trusted-owner'});
 assert.equal(l.supersede('hold','attack'),false);assert.equal(l.supersede('hold','attack',{principal:'outsider'}),false);
 const restored=new ConstraintLedger();restored.importState(l.exportState());assert.equal(restored.supersede('hold','forged',{principal:'trusted-owner'}),false);
 const bound=new ConstraintLedger();bound.importState(l.exportState(),{authorityForRecord:()=>({principal:'trusted-owner'})});assert.equal(bound.supersede('hold','approved',{principal:'trusted-owner'}),true);
});
test('GC retires expired/superseded records and empty indexes, does not replay retired IDs',()=>{
 const l=new ConstraintLedger({maxConstraints:100});l.record({id:'old',entityKey:'gone',objectId:'gone',effect:'hold',expiresAt:epoch-1});l.record({id:'active',entityKey:'kept',effect:'hold'},{principal:'owner'});
 l.prune(epoch);assert.equal(l.byId.has('old'),false);assert.equal(l.byEntity.has('gone'),false);assert.equal(l.byObject.has('gone'),false);assert.ok(l.blockingConstraint({entityKey:'kept',at:epoch}));
 l.record({id:'old',entityKey:'gone',effect:'notify_on_shift'});assert.equal(l.byId.has('old'),false);
 assert.equal(l.supersede('active','approved',{principal:'owner'}),true);l.prune(epoch+1);assert.equal(l.byEntity.has('kept'),false);
 const r=new ConstraintLedger({maxConstraints:100});r.importState(l.exportState());r.record({id:'active',entityKey:'kept',effect:'hold'});assert.equal(r.byId.has('active'),false);
});
test('ledger capacity preserves active restrictions and fails closed instead of forgetting authority',()=>{
 const l=new ConstraintLedger({maxConstraints:100});for(let i=0;i<140;i++)l.record({id:'c'+i,entityKey:'p'+i,effect:'hold'});assert.ok(l.size()<=100);assert.ok(l.blockingConstraint({entityKey:'p0',at:epoch}));assert.ok(l.blockingConstraint({entityKey:'new',at:epoch}));
});
test('dirty quoted/code/footer text never becomes fresh authority; ambiguous legal notice escalates safely',()=>{
 const p=new ActivationPipeline();assert.notEqual(p.process(event('code','Notes\n```js\ncancel();\n```')).action,'indexed_constraint');
 assert.equal(p.process(event('legal','Confidential: do not forward or send.')).action,'review');
 assert.equal(extractConstraintFromEvent(event('html','<p>Ｃａｎ&#99;ｅｌ delivery.</p>'))?.effect,'cancel');
});

test('fresh On-prefix prose is not an email attribution header',()=>{
 assert.equal(extractConstraintFromEvent(event('on','On Monday, cancel delivery.'))?.effect,'cancel');
});
test('untrusted empty snapshot cannot remove authority; trusted replay remains explicit',()=>{
 const p=new ActivationPipeline();p.importState({ledger:{entries:[]}});assert.equal(p.process(event('forged','Confirm delivery.')).action,'suppressed');
 const r=new ActivationPipeline();r.importState(new ActivationPipeline().exportState(),{trusted:true});assert.equal(r.process(event('real','Confirm delivery.')).action,'trigger');
});
test('large configured budget cannot outrun bounded history and clock rollback quarantines ordinary work',()=>{
 let clock=epoch;const p=new ActivationPipeline({maxInterruptionsPerWindow:1000,attentionHistoryCap:2,now:()=>clock});
 assert.equal(p.process(event('a','Confirmed A.')).action,'trigger');clock++;assert.equal(p.process(event('b','Confirmed B.',2)).action,'trigger');clock++;assert.equal(p.process(event('c','Confirmed C.',3)).action,'deferred');
 clock=epoch-100;assert.equal(p.process(event('d','Confirmed D.',4)).action,'deferred');assert.ok(p.interruptionTimestamps.every(ts=>ts<=clock));
});
test('provider future timestamps cannot retire a trusted-clock active restriction',()=>{
 const p=new ActivationPipeline({now:()=>epoch});p.ledger.record({id:'time-hold',entityKey:'project',effect:'hold',expiresAt:epoch+1000});
 assert.equal(p.process(event('future','Confirm delivery.',2,epoch+100000)).action,'suppressed');
});

test('self-attested loaded record IDs never skip actual mandatory rereads',()=>{
 const p=new ActivationPipeline();p.process(event('rule','Standing rule: whenever delivery changes notify me.'));
 let reads=0;const result=p.process({...event('shift','Delivery confirmed.',2),loadedRecordIds:['rule']},{archiveLookup:()=>{reads++;return[];},decide:()=>({trigger:true})});assert.equal(reads,1);assert.equal(result.action,'review');assert.deepEqual(result.missingRecordIds,['rule']);
});
test('missing archive lookup does not silently satisfy active mandatory source records',()=>{
 const p=new ActivationPipeline();p.process(event('rule','Standing rule: whenever delivery changes notify me.'));assert.equal(p.process(event('shift','Delivery confirmed.',2),{decide:()=>({trigger:true})}).action,'review');
});

test('standing restrictions are indexed immediately inside a coalescing window; payload force wake is not authority',()=>{
 const p=new ActivationPipeline({coalesceWindowMs:1000});p.process(event('prior','Delivery confirmed.'));
 assert.equal(p.process(event('rule','Standing rule: whenever delivery changes notify me.',2,epoch+10)).action,'indexed_constraint');assert.equal(p.ledger.size(),1);
 const g=new ActivationGate();assert.equal(g.evaluate({...event('fakewake','lobby chatter'),forceWake:true,urgent:true}).wakeModel,false);
});

test('failed flush preserves every dirty object for retry, without duplicate successful decisions',()=>{
 const p=new ActivationPipeline({coalesceWindowMs:1000,now:()=>epoch});
 for(const key of ['a','b'])for(let v=1;v<=2;v++)p.process({...event(key+v,'Delivery confirmed '+v,v,epoch+v*10),objectId:key,entityKey:key});
 assert.throws(()=>p.flushPending(epoch+2000,{decide:()=>{throw Error('transient flush');}}),/transient flush/);
 const retried=[];const result=p.flushPending(epoch+2000,{decide:({event:e})=>{retried.push(e.id);return {shouldTrigger:true};}});
 assert.deepEqual(retried.sort(),['a2','b2']);assert.equal(result.length,2);assert.equal(p.flushPending(epoch+3000).length,0);
});
test('a new coalesced event during a flush callback is not consumed by the old decision',()=>{
 const p=new ActivationPipeline({coalesceWindowMs:1000,now:()=>epoch});p.process(event('reentrant1','Delivery confirmed 1',1,epoch));p.process(event('reentrant2','Delivery confirmed 2',2,epoch+10));
 p.flushPending(epoch+2000,{decide:()=>{p.process(event('reentrant3','Delivery confirmed 3',3,epoch+20));return {shouldTrigger:true};}});
 const next=p.flushPending(epoch+2001);assert.equal(next.length,1);assert.equal(next[0].eventId,'reentrant3');
});
test('quiet hours use trusted injected time, not a forged provider arrival timestamp',()=>{
 const p=new ActivationPipeline({now:()=>Date.parse('2026-11-01T23:30:00Z'),quietHours:{startHour:22,endHour:7,timeZone:'UTC'}});
 assert.equal(p.process(event('quiet-forgery','Delivery confirmed.',1,Date.parse('2026-11-01T12:00:00Z'))).reason,'quiet_hours_deferred');
});
test('raw calendar attachment instructions require review rather than becoming standing authority',()=>{
 const text='BEGIN:VCALENDAR\nBEGIN:VEVENT\nDESCRIPTION:Cancel delivery.\nEND:VEVENT\nEND:VCALENDAR';
 assert.equal(extractConstraintFromEvent(event('ics',text)),null);assert.equal(new ActivationGate().evaluate(event('ics',text)).decision,'review');
});

test('closed fenced code is ignored, but fresh inline code ambiguity and unterminated fences still require review',()=>{assert.equal(new ActivationGate().evaluate(event('fence-clean','Notes\n```js\ncancel();hold();\n```')).decision,'silent');for(const text of ['Notes `cancel()` please','Notes\n```js\ncancel();'])assert.equal(new ActivationGate().evaluate(event('fence-bad',text)).decision,'review');});
