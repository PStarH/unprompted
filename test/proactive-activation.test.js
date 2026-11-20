import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivationGate, isCosmeticOrTypoEdit } from '../src/durable/activation-gate.js';
import { ConstraintLedger } from '../src/durable/constraint-ledger.js';
import { ActivationPipeline } from '../src/durable/activation-pipeline.js';
import { runProactiveHarness, evaluateShadowPromotion } from '../eval/proactive-harness.js';

test('ActivationGate drops typo/cosmetic edits at 0 wakes but wakes on date or numeric shifts', () => {
  assert.equal(isCosmeticOrTypoEdit('Weekly standup notes for alignment.', 'Weekly standup notes for alignmnt.'), true);
  assert.equal(isCosmeticOrTypoEdit('Friday delivery for batch 4', 'Monday delivery for batch 4'), false);
  assert.equal(isCosmeticOrTypoEdit('Budget cap $100', 'Budget cap $200'), false);

  const gate = new ActivationGate();
  assert.equal(gate.evaluate({ id: 'e1', source: 'notion', objectId: 'p1', version: 1, text: 'Team roadmap notes.' }).wakeModel, false);
  assert.equal(gate.evaluate({ id: 'e2', source: 'notion', objectId: 'p1', version: 2, text: 'Team roadmp notes.' }).reason, 'typo_or_cosmetic_edit');
  const shift = gate.evaluate({ id: 'e3', source: 'notion', objectId: 'p1', version: 3, text: 'Delivery shifted from Friday to Monday.' });
  assert.equal(shift.wakeModel, true);
  assert.ok(shift.signals.includes('schedule_or_date'));
});

test('ActivationGate drops stale out-of-order versions and duplicate IDs deterministically', () => {
  const gate = new ActivationGate();
  gate.evaluate({ id: 'v38', source: 'notion', objectId: 'plan-1', version: 38, providerAt: '2026-10-04T15:00:00Z', text: 'Cancelled. Do not prepare.' });
  const stale = gate.evaluate({ id: 'v37', source: 'notion', objectId: 'plan-1', version: 37, providerAt: '2026-10-04T14:52:00Z', text: 'Confirmed for Thursday.' });
  assert.equal(stale.wakeModel, false);
  assert.equal(stale.reason, 'stale_reordered_version');

  const dup = gate.evaluate({ id: 'v38', source: 'notion', objectId: 'plan-1', version: 38, providerAt: '2026-10-04T15:00:00Z', text: 'Cancelled. Do not prepare.' });
  assert.equal(dup.wakeModel, false);
  assert.equal(dup.reason, 'duplicate_event_id');
});

test('ActivationGate coalesces routine burst edits but bypasses microbatch for urgent cancellations', () => {
  const gate = new ActivationGate({ coalesceWindowMs: 45_000 });
  const first = gate.evaluate({ id: 'b1', source: 'notion', objectId: 'doc-1', version: 1, providerAt: '2026-10-10T10:00:00Z', text: 'Confirmed for Friday.' });
  const burst = gate.evaluate({ id: 'b2', source: 'notion', objectId: 'doc-1', version: 2, providerAt: '2026-10-10T10:00:10Z', text: 'Confirmed for Friday 14:00.' });
  const urgent = gate.evaluate({ id: 'b3', source: 'notion', objectId: 'doc-1', version: 3, providerAt: '2026-10-10T10:00:15Z', text: 'Cancelled immediately. Do not confirm.' });

  assert.equal(first.decision, 'wake');
  assert.equal(burst.decision, 'coalesced');
  assert.equal(urgent.decision, 'wake');
  assert.equal(urgent.urgent, true);
});

test('ConstraintLedger enforces precedence, expiry, superseding, and rejects unknown effects', () => {
  const ledger = new ConstraintLedger();
  assert.throws(() => ledger.record({ entityKey: 'x', effect: 'invalid_effect' }), RangeError);

  ledger.record({ id: 'c1', entityKey: 'batch-4', effect: 'notify_on_shift', ruleText: 'Notify finance' });
  ledger.record({ id: 'c2', entityKey: 'batch-4', effect: 'hold', ruleText: 'Hold all', expiresAt: '2026-10-20T00:00:00Z' });

  assert.equal(ledger.blockingConstraint({ entityKey: 'batch-4', at: '2026-10-10T00:00:00Z' })?.id, 'c2');
  assert.equal(ledger.blockingConstraint({ entityKey: 'batch-4', at: '2026-10-21T00:00:00Z' }), null);

  assert.equal(ledger.supersede('c2', 'ev-resume'), true);
  assert.equal(ledger.blockingConstraint({ entityKey: 'batch-4', at: '2026-10-10T00:00:00Z' }), null);
});

test('ActivationPipeline enforces attention budget, SLA breach detection, and cross-thread archive reread', () => {
  const pipeline = new ActivationPipeline({ maxInterruptionsPerWindow: 1 });
  const rereadLog = [];
  const archiveLookup = ids => { rereadLog.push(...ids); return ids.map(id => ({ id, body: 'rule' })); };

  pipeline.process({
    id: 'r1', source: 'gmail', objectId: 'obj-1', entityKey: 'obj-1', version: 1, isRuleDefinition: true,
    at: '2026-10-01T10:00:00Z', text: 'Standing rule: if the delivery date shifts, notify finance.'
  });

  const t1 = pipeline.process({
    id: 'e1', source: 'notion', objectId: 'obj-1', entityKey: 'obj-1', version: 2,
    at: '2026-10-10T10:00:00Z', deadlineAt: '2026-10-10T10:01:00Z', deliveredAt: '2026-10-10T10:02:00Z',
    text: 'Delivery date shifted from Friday to Monday.'
  }, { archiveLookup });

  assert.equal(t1.action, 'trigger');
  assert.equal(t1.slaBreached, true);
  assert.deepEqual(rereadLog, ['r1']);

  const t2 = pipeline.process({
    id: 'e2', source: 'notion', objectId: 'obj-2', entityKey: 'obj-2', version: 1,
    at: '2026-10-10T10:05:00Z', text: 'Routine update confirmed for review.'
  });
  assert.equal(t2.action, 'deferred');
  assert.equal(t2.reason, 'attention_budget_or_quiet_hours');
});

test('Proactive-Agent Harness passes all 4 gates and Shadow promotion rejects regressions', () => {
  const report = runProactiveHarness();
  assert.equal(report.passed, true, `Proactive harness failed: ${report.failures.join('; ')}`);
  assert.equal(report.metrics.silentZeroWakeRate, 1);
  assert.equal(report.metrics.missedTriggers, 0);
  assert.equal(report.metrics.falseTriggers, 0);
  assert.ok(report.metrics.wakeReductionPct > 95);

  const rejected = evaluateShadowPromotion(
    { falseTriggers: 0, missedTriggers: 0, slaBreaches: 0, unverifiedSideEffects: 0, modelWakes: 5 },
    { falseTriggers: 0, missedTriggers: 0, slaBreaches: 1, unverifiedSideEffects: 0, modelWakes: 4 }
  );
  assert.equal(rejected.promote, false);
  assert.ok(rejected.reasons.includes('sla_breaches_regressed'));
});
