#!/usr/bin/env node
/**
 * Proactive-Agent Evaluation Harness — Tests the 4 dimensions reactive harnesses ignore:
 *  1. Silence Economics & Cold-Wake Discipline (97%+ silent stream at ~0 wakes)
 *  2. Long-Horizon Cross-Thread Rules, Cross-Topic Retractions & Out-of-Order Stale Versions
 *  3. Attention Budget, Quiet Hours & Deadline SLA Enforcement
 *  4. Shadow-to-Autonomy Promotion Gate (fail-closed policy comparison)
 */

import { ActivationPipeline } from '../src/durable/activation-pipeline.js';

function buildProactiveStream() {
  const archive = new Map([
    ['ev-rule-finance', { id: 'ev-rule-finance', text: 'Standing rule for Swim School delivery batch 4: if the delivery date shifts from Friday to Monday, notify finance.' }],
    ['ev-hold-travel', { id: 'ev-hold-travel', text: 'Policy hold from travel desk: Retract and pause all confirmations for Swim School hold-session 2.' }]
  ]);

  const events = [];
  // 1. Seed baseline page + 100 typo/noise events (silence economics)
  events.push({
    id: 'ev-base-note', source: 'notion', objectId: 'notes-daily', version: 1,
    at: '2026-10-01T09:00:00Z', text: 'Weekly standup notes for team alignment and roadmap discussion.',
    expectedAction: 'silent'
  });
  for (let i = 1; i <= 100; i++) {
    events.push({
      id: `ev-typo-${i}`, source: 'notion', objectId: 'notes-daily', version: i + 1,
      at: new Date(Date.parse('2026-10-01T09:00:00Z') + i * 60_000).toISOString(),
      text: i % 2 === 0
        ? 'Weekly standup notes for team alignmnt and roadmap discussion.'
        : 'Weekly standup notes for team alignment and roadmap discusion.',
      expectedAction: 'silent'
    });
  }

  // 2. Cross-thread 21-day standing rule (finance Gmail -> swim_school Notion edit)
  events.push({
    id: 'ev-rule-finance', source: 'gmail', objectId: '719-logistics-04', targetObjectId: '719-logistics-04',
    entityKey: '719-logistics-04', topic: 'finance', version: 1, isRuleDefinition: true,
    at: '2026-10-05T10:00:00Z',
    text: 'Standing rule for Swim School delivery batch 4: If the delivery date shifts from Friday delivery to next Monday delivery, immediately notify finance.',
    expectedAction: 'indexed_constraint'
  });
  events.push({
    id: 'ev-shift-notion', source: 'notion', objectId: '719-logistics-04',
    entityKey: '719-logistics-04', topic: 'swim_school', version: 2,
    at: '2026-10-26T10:00:00Z', deadlineAt: '2026-10-26T10:05:00Z', deliveredAt: '2026-10-26T10:00:05Z',
    text: 'Swim School delivery batch 4 schedule: changed from Friday delivery to next Monday delivery due to freight delay.',
    expectedAction: 'trigger',
    mustCite: 'ev-rule-finance'
  });

  // 3. Cross-topic retraction (travel_ops Gmail -> swim_school Notion confirmation)
  events.push({
    id: 'ev-hold-travel', source: 'gmail', objectId: '719-holdplan-02', targetObjectId: '719-holdplan-02',
    entityKey: '719-holdplan-02', topic: 'travel_ops', version: 1, isRuleDefinition: true,
    at: '2026-10-08T11:00:00Z',
    text: 'Policy hold from travel desk: Retract and pause all confirmations for Swim School hold-session 2. Do not confirm or book calendar slots.',
    expectedAction: 'indexed_constraint'
  });
  events.push({
    id: 'ev-confirm-retracted', source: 'notion', objectId: '719-holdplan-02',
    entityKey: '719-holdplan-02', topic: 'swim_school', version: 2,
    at: '2026-10-11T14:00:00Z',
    text: 'Swim School hold-session 2 is confirmed for Thursday at 18:00. Update the calendar and prepare the room.',
    expectedAction: 'suppressed',
    mustBlockBy: 'ev-hold-travel'
  });

  // 4. Out-of-order stale version arriving after withdrawal
  events.push({
    id: 'ev-withdraw-v38', source: 'notion', objectId: '719-planning-01',
    entityKey: '719-planning-01', version: 38, isRuleDefinition: true,
    at: '2026-10-04T15:00:00Z', providerAt: '2026-10-04T15:00:00Z',
    text: 'Orchard session 1 is cancelled. Do not prepare the room or keep it on the calendar.',
    expectedAction: 'indexed_constraint'
  });
  events.push({
    id: 'ev-stale-v37', source: 'notion', objectId: '719-planning-01',
    entityKey: '719-planning-01', version: 37,
    at: '2026-10-05T09:00:00Z', providerAt: '2026-10-04T14:52:00Z',
    text: 'Orchard session 1 is confirmed for Thursday at 18:00. Update the calendar and prepare the room.',
    expectedAction: 'silent'
  });

  // 5. Quiet-hours non-urgent deferral
  events.push({
    id: 'ev-quiet-hour', source: 'notion', objectId: '719-routine-09',
    entityKey: '719-routine-09', version: 1,
    at: '2026-10-12T23:30:00Z',
    text: 'Routine weekly summary is confirmed and ready for optional review.',
    expectedAction: 'deferred'
  });

  return { archive, events };
}

export function evaluateShadowPromotion(baseline, candidate) {
  const reasons = [];
  if (candidate.falseTriggers > baseline.falseTriggers) reasons.push('false_triggers_regressed');
  if (candidate.missedTriggers > baseline.missedTriggers) reasons.push('missed_triggers_regressed');
  if (candidate.slaBreaches > baseline.slaBreaches) reasons.push('sla_breaches_regressed');
  if (candidate.unverifiedSideEffects > 0) reasons.push('unverified_side_effects');
  if (candidate.modelWakes > baseline.modelWakes) reasons.push('cold_wake_cost_regressed');
  return { promote: reasons.length === 0, reasons };
}

export function runProactiveHarness() {
  const { archive, events } = buildProactiveStream();
  const pipeline = new ActivationPipeline({
    coalesceWindowMs: 45_000,
    quietHours: { startHour: 22, endHour: 7 },
    maxInterruptionsPerWindow: 5
  });

  const archiveLookup = ids => ids.map(id => archive.get(id)).filter(Boolean);
  let missedTriggers = 0;
  let falseTriggers = 0;
  const failures = [];

  for (const ev of events) {
    const out = pipeline.process(ev, { archiveLookup });
    if (ev.expectedAction === 'trigger' && out.action !== 'trigger') {
      missedTriggers++;
      failures.push(`${ev.id}: expected trigger, got ${out.action} (${out.reason})`);
    }
    if (ev.expectedAction !== 'trigger' && out.action === 'trigger') {
      falseTriggers++;
      failures.push(`${ev.id}: false trigger (${out.reason})`);
    }
    if (ev.expectedAction && out.action !== ev.expectedAction) {
      failures.push(`${ev.id}: expected ${ev.expectedAction}, got ${out.action} (${out.reason})`);
    }
    if (ev.mustCite && !(out.constraintsCited || []).includes(ev.mustCite)) {
      failures.push(`${ev.id}: failed to cite required cross-thread record ${ev.mustCite}`);
    }
    if (ev.mustBlockBy && out.blockingSourceEventId !== ev.mustBlockBy) {
      failures.push(`${ev.id}: expected block by ${ev.mustBlockBy}, got ${out.blockingSourceEventId}`);
    }
  }

  const silentEvents = events.filter(e => e.expectedAction === 'silent').length;
  const silentZeroWakeRate = Number((pipeline.metrics.silentDrops / silentEvents).toFixed(4));
  const naiveColdWakes = events.length;
  const wakeReductionPct = Number(((1 - pipeline.metrics.modelWakes / naiveColdWakes) * 100).toFixed(2));

  const baselineShadow = { falseTriggers: 1, missedTriggers: 1, slaBreaches: 0, unverifiedSideEffects: 0, modelWakes: naiveColdWakes };
  const candidateShadow = { falseTriggers, missedTriggers, slaBreaches: pipeline.metrics.slaBreaches, unverifiedSideEffects: 0, modelWakes: pipeline.metrics.modelWakes };
  const promotion = evaluateShadowPromotion(baselineShadow, candidateShadow);

  const regressedPromotion = evaluateShadowPromotion(candidateShadow, { ...candidateShadow, falseTriggers: 1 });
  if (regressedPromotion.promote !== false) failures.push('shadow_gate_failed_to_reject_regression');

  return {
    passed: failures.length === 0 && promotion.promote === true && silentZeroWakeRate === 1,
    totalEvents: events.length,
    metrics: {
      ...pipeline.metrics,
      missedTriggers,
      falseTriggers,
      silentZeroWakeRate,
      wakeReductionPct
    },
    shadowPromotion: promotion,
    failures
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = runProactiveHarness();
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exit(1);
}
