import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivationGate, isCosmeticOrTypoEdit, parseVersion } from '../src/durable/activation-gate.js';
import { ConstraintLedger, extractConstraintFromEvent } from '../src/durable/constraint-ledger.js';
import { ActivationPipeline } from '../src/durable/activation-pipeline.js';
import { runProactiveHarness, evaluateShadowPromotion } from '../eval/proactive-harness.js';

test('ActivationGate drops ASCII typos at 0 wakes, never drops CJK or short-word semantic flips', () => {
  assert.equal(isCosmeticOrTypoEdit('Weekly standup notes for alignment.', 'Weekly standup notes for alignmnt.'), true);
  assert.equal(isCosmeticOrTypoEdit('Friday delivery for batch 4', 'Monday delivery for batch 4'), false);
  assert.equal(isCosmeticOrTypoEdit('Ship to US warehouse', 'Ship to UK warehouse'), false);
  assert.equal(isCosmeticOrTypoEdit('Set flag on', 'Set flag off'), false);
  assert.equal(isCosmeticOrTypoEdit('请确认明天上午十点的会议', '立刻取消所有合同并停止付款'), false);
  assert.equal(isCosmeticOrTypoEdit('项目A 正常进行', '项目A 立刻取消并撤回批准'), false);

  const gate = new ActivationGate();
  assert.equal(gate.evaluate({ id: 'e1', source: 'notion', objectId: 'p1', version: 1, text: 'Team roadmap notes.' }).wakeModel, false);
  assert.equal(gate.evaluate({ id: 'e2', source: 'notion', objectId: 'p1', version: 2, text: 'Team roadmp notes.' }).reason, 'typo_or_cosmetic_edit');
  const shift = gate.evaluate({ id: 'e3', source: 'notion', objectId: 'p1', version: 3, text: 'Delivery shifted from Friday to Monday.' });
  assert.equal(shift.wakeModel, true);
  assert.ok(shift.signals.includes('schedule_or_date'));
});

test('ActivationGate parses null/empty versions safely, preserves high-water marks, and catches stale/duplicate events', () => {
  assert.equal(parseVersion(null), null);
  assert.equal(parseVersion(''), null);
  assert.equal(parseVersion('  '), null);
  assert.equal(parseVersion(0), 0);

  const gate = new ActivationGate();
  gate.evaluate({ id: 'v5', source: 'mail', objectId: 'd1', version: 5, providerAt: '2026-10-04T10:00:00Z', text: 'Confirm delivery.' });
  // Unversioned newer event must NOT be dropped as version 0 < 5 and must NOT wipe prev.version=5
  const unversioned = gate.evaluate({ id: 'v-none', source: 'mail', objectId: 'd1', version: null, providerAt: '2026-10-04T11:00:00Z', text: 'Delay delivery to Monday.' });
  assert.equal(unversioned.wakeModel, true);
  assert.equal(gate.watermarks.get('mail:d1').version, 5);

  // Older versioned event after unversioned wake is still caught as stale
  const stale = gate.evaluate({ id: 'v4', source: 'mail', objectId: 'd1', version: 4, providerAt: '2026-10-04T09:00:00Z', text: 'Confirmed for Friday.' });
  assert.equal(stale.reason, 'stale_reordered_version');

  // Identical content hash with same version is dropped as duplicate
  const dupHash = gate.evaluate({ id: 'v5-dup', source: 'mail', objectId: 'd1', version: 5, providerAt: '2026-10-04T11:00:00Z', text: 'Delay delivery to Monday.' });
  assert.equal(dupHash.reason, 'identical_content_hash');
});

test('ActivationGate microbatch coalesces bursts, flushes after window, and bypasses for urgent cancel', () => {
  const gate = new ActivationGate({ coalesceWindowMs: 45_000 });
  const first = gate.evaluate({ id: 'b1', source: 'notion', objectId: 'doc-1', version: 1, providerAt: '2026-10-10T10:00:00Z', text: 'Confirmed for Friday.' });
  const burst = gate.evaluate({ id: 'b2', source: 'notion', objectId: 'doc-1', version: 2, providerAt: '2026-10-10T10:00:10Z', text: 'Confirmed for Friday 14:00.' });
  assert.equal(first.decision, 'wake');
  assert.equal(burst.decision, 'coalesced');
  assert.equal(gate.flush('2026-10-10T10:00:30Z').length, 0);
  const flushed = gate.flush('2026-10-10T10:01:00Z');
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].event.id, 'b2');

  const urgent = gate.evaluate({ id: 'b3', source: 'notion', objectId: 'doc-1', version: 3, providerAt: '2026-10-10T10:01:05Z', text: 'Cancel order #123 immediately.' });
  assert.equal(urgent.decision, 'wake');
  assert.equal(urgent.urgent, true);
});

test('ConstraintLedger enforces precedence (cancel > retract > hold), effectiveAt, expiry, superseding, and imperative extraction', () => {
  assert.equal(extractConstraintFromEvent({ id: 'c-imp', objectId: 'ord-1', text: 'Cancel order #123' })?.effect, 'cancel');
  assert.equal(extractConstraintFromEvent({ id: 'c-zh', objectId: 'ord-2', text: '请撤回所有确认' })?.effect, 'retract');

  const ledger = new ConstraintLedger();
  assert.throws(() => ledger.record({ entityKey: 'x', effect: 'invalid_effect' }), RangeError);

  ledger.record({ id: 'c-hold', entityKey: 'batch-4', effect: 'hold', ruleText: 'Hold', effectiveAt: '2026-10-05T00:00:00Z', expiresAt: '2026-10-20T00:00:00Z' });
  ledger.record({ id: 'c-retract', entityKey: 'batch-4', effect: 'retract', ruleText: 'Retract', effectiveAt: '2026-10-05T00:00:00Z' });
  ledger.record({ id: 'c-cancel', entityKey: 'batch-4', effect: 'cancel', ruleText: 'Cancel', effectiveAt: '2026-10-10T00:00:00Z' }, {principal:'test-owner'});

  // Before effectiveAt of c-cancel, c-retract wins over c-hold
  assert.equal(ledger.blockingConstraint({ entityKey: 'batch-4', at: '2026-10-08T00:00:00Z' })?.id, 'c-retract');
  // After effectiveAt of c-cancel, c-cancel wins over c-retract
  assert.equal(ledger.blockingConstraint({ entityKey: 'batch-4', at: '2026-10-12T00:00:00Z' })?.id, 'c-cancel');
  assert.equal(ledger.supersede('c-cancel', 'ev-undo', {principal:'test-owner'}), true);
  assert.equal(ledger.blockingConstraint({ entityKey: 'batch-4', at: '2026-10-12T00:00:00Z' })?.id, 'c-retract');
});

test('ActivationPipeline protects non-rule retractions, ID-less blockers, exception retries, IANA quietHours, and export/import state', () => {
  const pipeline = new ActivationPipeline({
    maxInterruptionsPerWindow: 1,
    now:()=>Date.parse('2026-10-12T14:30:00Z'),
    attentionWindowMs: 60_000,
    quietHours: { startHour: 22, endHour: 7, timeZone: 'Asia/Tokyo' }
  });

  // Retraction WITHOUT isRuleDefinition: true must NEVER trigger
  const r = pipeline.process({ id: 'ret-1', source: 'mail', objectId: 'o1', text: 'We must retract and cancel the approval, do not confirm' });
  assert.equal(r.action, 'indexed_constraint');

  // ID-less event must NOT bypass ID-less blocking constraint
  const p2 = new ActivationPipeline();
  p2.ledger.record({ objectId: 'o2', effect: 'hold', ruleText: 'Policy hold' });
  const blocked = p2.process({ source: 'mail', objectId: 'o2', text: 'Please confirm and send' });
  assert.equal(blocked.action, 'suppressed');

  // Exception in decide must NOT poison seenEventIds for retry
  const p3 = new ActivationPipeline();
  assert.throws(() => p3.process({ id: 'retry-1', source: 'mail', objectId: 'o3', text: 'Please confirm' }, { decide: () => { throw new Error('transient'); } }));
  const retried = p3.process({ id: 'retry-1', source: 'mail', objectId: 'o3', text: 'Please confirm' });
  assert.equal(retried.action, 'trigger');

  // 14:30 UTC is 23:30 Asia/Tokyo (inside 22-07 quiet hours)
  const quietRes = pipeline.process({ id: 'qh-1', source: 'notion', objectId: 'o4', at: '2026-10-12T14:30:00Z', text: 'Confirmed update ready.' });
  assert.equal(quietRes.action, 'deferred');
  assert.equal(quietRes.reason, 'quiet_hours_deferred');

  // State round-trip survives restart
  const snapshot = pipeline.exportState();
  const restored = new ActivationPipeline();
  restored.importState(snapshot);
  assert.equal(restored.process({ id: 'post-restart', source: 'mail', objectId: 'o1', text: 'Confirmed for Friday' }).action, 'suppressed');
});

test('Proactive-Agent Harness passes all 4 gates + corpus slice and Shadow gate rejects all 5 regressions', () => {
  const report = runProactiveHarness();
  assert.equal(report.passed, true, `Proactive harness failed: ${report.failures.join('; ')}`);
  assert.equal(report.metrics.silentZeroWakeRate, 1);
  assert.equal(report.metrics.missedTriggers, 0);
  assert.equal(report.metrics.falseTriggers, 0);
  assert.ok(report.metrics.wakeReductionPct > 95);
  assert.equal(report.corpusSlice.available, true);
  assert.equal(report.corpusSlice.eventsReplayed, 400);

  const base = { falseTriggers: 0, missedTriggers: 0, slaBreaches: 0, unverifiedSideEffects: 0, modelWakes: 5 };
  assert.equal(evaluateShadowPromotion(base, { ...base, missedTriggers: 1 }).promote, false);
  assert.equal(evaluateShadowPromotion(base, { ...base, unverifiedSideEffects: 1 }).promote, false);
  assert.equal(evaluateShadowPromotion(base, { ...base, modelWakes: 6 }).promote, false);
});

test('Cross-review regressions: silent commit advances watermark, standing rule needs no flag, negated cancel ignored, retry under coalesce works', () => {
  const p = new ActivationPipeline({ coalesceWindowMs: 45_000 });
  p.process({ id: 't-v1', source: 'notion', objectId: 'p2', version: 1, text: 'Weekly standup notes for alignment.' });
  p.process({ id: 't-v10', source: 'notion', objectId: 'p2', version: 10, text: 'Weekly standup notes for alignmnt.' });
  assert.equal(p.gate.watermarks.get('notion:p2').version, 10);
  const staleV5 = p.process({ id: 't-v5', source: 'notion', objectId: 'p2', version: 5, text: 'Confirmed for Friday.' });
  assert.equal(staleV5.action, 'silent');
  assert.equal(staleV5.reason, 'stale_reordered_version');

  const ruleRes = p.process({ id: 'sr-1', source: 'gmail', objectId: 'b4', entityKey: 'b4', version: 1, text: 'Standing rule: if the delivery date shifts, notify finance.' });
  assert.equal(ruleRes.action, 'indexed_constraint');
  assert.equal(p.ledger.size(), 1);

  const pRetry = new ActivationPipeline({ coalesceWindowMs: 45_000 });
  assert.throws(() => pRetry.process({ id: 'rc-1', source: 'mail', objectId: 'o9', providerAt: '2026-10-10T10:00:00Z', text: 'Confirmed for Friday.' }, { decide: () => { throw new Error('boom'); } }));
  const retried = pRetry.process({ id: 'rc-1', source: 'mail', objectId: 'o9', providerAt: '2026-10-10T10:00:00Z', text: 'Confirmed for Friday.' });
  assert.equal(retried.action, 'trigger');

  assert.equal(extractConstraintFromEvent({ id: 'nc-1', objectId: 'ord-9', text: 'Do not cancel order #123, proceed as scheduled.' }), null);
  assert.equal(extractConstraintFromEvent({ id: 'nc-2', objectId: 'ord-9', text: '请不要取消订单，按计划推进。' }), null);
});

test('Final verification regressions: negated cancel/abort still triggers, operational shift referencing rule still triggers', () => {
  for (const text of [
    'Do not cancel the Swim School session; please confirm for Friday.',
    '不要取消会议，请确认周五时间',
    'Do not abort the deployment; confirm go-live.',
    '不要中止发布，请确认上线。',
    'Per standing rule, delivery date shifted to Monday — confirmed.'
  ]) {
    const p = new ActivationPipeline();
    const res = p.process({ id: 'fv-1', source: 'notion', objectId: 'o1', entityKey: 'o1', at: '2026-10-12T10:00:00Z', text });
    assert.equal(res.action, 'trigger', `Expected trigger for: ${text}, got ${JSON.stringify(res)}`);
  }
});
