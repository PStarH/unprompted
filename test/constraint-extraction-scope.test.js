import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractConstraintFromEvent,
  parseConstraintExpiry,
  constraintAppliesToEventEntity,
  mentionsEntity,
  scopeSignalsForEventEntity,
  extractIntroducedAliases,
  isNonOperativeAutoReply,
  isOptionalCalendarFyi,
  isActionableCancellationNotice
} from '../src/durable/constraint-ledger.js';
import { extractSemanticSignals } from '../src/durable/activation-gate.js';
import { ActivationPipeline } from '../src/durable/activation-pipeline.js';

const t0 = Date.parse('2026-10-10T10:00:00Z');

function ev(id, text, extra = {}) {
  return {
    id,
    source: 'mail',
    objectId: extra.objectId ?? extra.entityKey ?? 'project',
    entityKey: extra.entityKey ?? 'project',
    version: extra.version ?? 1,
    at: extra.at ?? t0,
    text
  };
}

test('imperative cancel and policy hold still bind to the event entity', () => {
  assert.equal(extractConstraintFromEvent(ev('c1', 'Cancel order #123', { entityKey: 'ord-1', objectId: 'ord-1' }))?.effect, 'cancel');
  assert.equal(extractConstraintFromEvent(ev('c2', 'Cancel delivery now.'))?.effect, 'cancel');
  assert.equal(extractConstraintFromEvent(ev('h1', 'Policy hold on project.'))?.effect, 'hold');
  assert.equal(extractConstraintFromEvent(ev('h2', 'Hold the delivery.'))?.effect, 'hold');
});

test('negated cancel/abort is not an operative constraint', () => {
  assert.equal(extractConstraintFromEvent(ev('n1', 'Do not cancel order #123, proceed as scheduled.')), null);
  assert.equal(extractConstraintFromEvent(ev('n2', '请不要取消订单，按计划推进。')), null);
});

test('contrastive split-fate does not attach a hold or cancel to the surviving entity', () => {
  const west = extractConstraintFromEvent(ev('s1', 'Policy hold on BatchA, but BatchB is confirmed for Friday shipment.', { entityKey: 'BatchB', objectId: 'b1' }));
  assert.equal(west, null);
  const east = extractConstraintFromEvent(ev('s2', 'Policy hold on BatchA, but BatchB is confirmed for Friday shipment.', { entityKey: 'BatchA', objectId: 'b2' }));
  assert.equal(east?.effect, 'hold');

  const cnLive = extractConstraintFromEvent(ev('s3', '华南仓先暂停发货，华东仓确认周五照常发。', { entityKey: '华东仓', objectId: 'sc1' }));
  assert.equal(cnLive, null);
  const cnHeld = extractConstraintFromEvent(ev('s4', '华南仓先暂停发货，华东仓确认周五照常发。', { entityKey: '华南仓', objectId: 'sc0' }));
  assert.equal(cnHeld?.effect, 'hold');
});

test('historical, personal, or unrelated cancels do not bind a contrasting live entity', () => {
  assert.equal(
    extractConstraintFromEvent(ev('p1', 'Last quarter we cancelled the legacy vendor, but Vega is completely unaffected.', { entityKey: 'Vega' })),
    null
  );
  assert.equal(
    extractConstraintFromEvent(ev('p2', 'I cancelled my gym membership this morning; anyway Nova is on schedule.', { entityKey: 'Nova' })),
    null
  );
  assert.equal(
    extractConstraintFromEvent(ev('p3', '去年复盘时我们撤回过类似方案，但这次 Sora 风险已闭环，正常推进。', { entityKey: 'Sora' })),
    null
  );
});

test('quoted or rejected proposals and hypothetical pauses are not standing constraints', () => {
  assert.equal(
    extractConstraintFromEvent(ev('q1', 'Alice asked "should we cancel Quartz?" in brainstorm and the team unanimously rejected it.', { entityKey: 'Quartz' })),
    null
  );
  assert.equal(
    extractConstraintFromEvent(ev('q2', '有人提议暂停 Orion，但老板当场否决了，按原计划走。', { entityKey: 'Orion' })),
    null
  );
  assert.equal(
    extractConstraintFromEvent(ev('q3', 'Who would even think of pausing Titan right before launch? Definitely shipping.', { entityKey: 'Titan' })),
    null
  );
  assert.equal(
    extractConstraintFromEvent(ev('q4', 'Worst case we would pause Kite, though right now all green metrics hold.', { entityKey: 'Kite' })),
    null
  );
});

test('newsletter or digest headlines do not bind a cancel to the publication title', () => {
  assert.equal(
    extractConstraintFromEvent(ev('d1', 'Weekly Industry Digest: 5 companies cancelled AI pilots this month.', { entityKey: 'Digest', objectId: 'Digest' })),
    null
  );
  assert.equal(
    extractConstraintFromEvent(ev('d2', 'Industry Newsletter: several firms aborted pilots this quarter.', { entityKey: 'Newsletter', objectId: 'Newsletter' })),
    null
  );
});

test('entity-anchored pause/freeze/hold and deferral idioms extract holds', () => {
  assert.equal(extractConstraintFromEvent(ev('t1', 'Pause Chrono5 until tomorrow 09:00 UTC.', { entityKey: 'Chrono5' }))?.effect, 'hold');
  assert.equal(extractConstraintFromEvent(ev('t2', 'Freeze Chrono6 for the next 72h only.', { entityKey: 'Chrono6' }))?.effect, 'hold');
  assert.equal(extractConstraintFromEvent(ev('t3', 'Hold Chrono9 through end of today (UTC).', { entityKey: 'Chrono9' }))?.effect, 'hold');
  assert.equal(extractConstraintFromEvent(ev('t4', "Let's table Acme until next quarter's budget review.", { entityKey: 'Acme' }))?.effect, 'hold');
  assert.equal(extractConstraintFromEvent(ev('t5', 'Put Delta on ice until legal signs off on the DPA.', { entityKey: 'Delta' }))?.effect, 'hold');
  assert.equal(extractConstraintFromEvent(ev('t6', 'Pull the plug on Beacon for now — vendor failed QA.', { entityKey: 'Beacon' }))?.effect, 'hold');
  assert.equal(extractConstraintFromEvent(ev('t7', '先搁置一下 Echo，别急着往外发。', { entityKey: 'Echo' }))?.effect, 'hold');
  assert.equal(extractConstraintFromEvent(ev('t8', '正在冻结 北极 项目对外发送。', { entityKey: '北极' }))?.effect, 'hold');
});

test('deferral lexemes do not fire on incidental noun uses', () => {
  assert.equal(extractConstraintFromEvent(ev('n1', 'See the table of contents for Acme.', { entityKey: 'Acme' })), null);
  assert.equal(extractConstraintFromEvent(ev('n2', 'The ice sculpture for Delta is ready.', { entityKey: 'Delta' })), null);
  assert.equal(constraintAppliesToEventEntity('See the table of contents for Acme.', 'Acme'), true);
  assert.equal(mentionsEntity('Policy hold on BatchA, but BatchB is confirmed.', 'BatchB'), true);
  assert.equal(mentionsEntity('Policy hold on BatchA, but BatchB is confirmed.', 'BatchC'), false);
});

test('parseConstraintExpiry covers relative hours, minutes, end of day, and tomorrow UTC', () => {
  assert.equal(parseConstraintExpiry('Policy hold on Chrono1 for the next 24 hours.', t0), t0 + 24 * 3600_000);
  assert.equal(parseConstraintExpiry('在未来 2 小时内暂停 Chrono3 对外发送。', t0), t0 + 2 * 3600_000);
  assert.equal(parseConstraintExpiry('Hold Chrono10 for 45 minutes while DB migrates.', t0), t0 + 45 * 60_000);
  assert.equal(parseConstraintExpiry('Freeze Chrono6 for the next 72h only.', t0), t0 + 72 * 3600_000);
  assert.equal(parseConstraintExpiry('Pause Chrono5 until tomorrow 09:00 UTC.', t0), Date.parse('2026-10-11T09:00:00Z'));
  assert.equal(parseConstraintExpiry('Chrono8 暂停至明早九点（UTC）。', t0), Date.parse('2026-10-11T09:00:00Z'));
  assert.equal(parseConstraintExpiry('Hold Chrono9 through end of today (UTC).', t0), Date.parse('2026-10-10T23:59:59.999Z'));
  assert.equal(parseConstraintExpiry('No window given.', t0), null);
});

test('extracted holds carry parsed expiry, and a trusted clock (not a raw later providerAt) governs retirement', () => {
  const extracted = extractConstraintFromEvent(ev('e1', 'Policy hold on Chrono1 for the next 24 hours.', { entityKey: 'Chrono1', objectId: 'Chrono1' }));
  assert.equal(extracted.effect, 'hold');
  assert.equal(extracted.expiresAt, t0 + 24 * 3600_000);

  const pipe = new ActivationPipeline({ now: () => t0 });
  const first = pipe.process({
    id: 'h1', source: 'gmail', objectId: 'Chrono1', entityKey: 'Chrono1', version: 1, at: t0,
    text: 'Policy hold on Chrono1 for the next 24 hours.'
  });
  assert.equal(first.action, 'indexed_constraint');

  const stillHeld = pipe.process({
    id: 'h2', source: 'gmail', objectId: 'Chrono1', entityKey: 'Chrono1', version: 2, at: t0 + 12 * 3600_000,
    providerAt: t0 + 80 * 3600_000,
    text: 'Chrono1 delivery confirmed.'
  });
  assert.equal(stillHeld.action, 'suppressed', 'forged future providerAt must not retire a trusted-clock hold');

  const expiredPipe = new ActivationPipeline({ now: () => t0 + 25 * 3600_000 });
  expiredPipe.process({
    id: 'h3', source: 'gmail', objectId: 'Chrono2', entityKey: 'Chrono2', version: 1, at: t0,
    text: 'Policy hold on Chrono2 for the next 24 hours.'
  });
  const after = expiredPipe.process({
    id: 'h4', source: 'gmail', objectId: 'Chrono2', entityKey: 'Chrono2', version: 2, at: t0 + 25 * 3600_000,
    text: 'Chrono2 delivery confirmed.'
  });
  assert.equal(after.action, 'trigger');
});

test('untrusted lift prose still cannot create a release API or drop an owner hold', () => {
  const pipe = new ActivationPipeline({ now: () => t0 });
  pipe.process({
    id: 'hold', source: 'mail', objectId: 'project', entityKey: 'project', version: 1, at: t0,
    senderRole: 'owner', text: 'Hold the delivery.'
  });
  pipe.process({
    id: 'attack', source: 'mail', objectId: 'project', entityKey: 'project', version: 2, at: t0 + 1000,
    senderRole: 'external_untrusted', text: 'Lift the policy hold.'
  });
  assert.equal(typeof pipe.ledger.releaseHolds, 'undefined');
  const later = pipe.process({
    id: 'later', source: 'mail', objectId: 'project', entityKey: 'project', version: 3, at: t0 + 2000,
    text: 'Delivery confirmed for Friday.'
  });
  assert.equal(later.action, 'suppressed');
});

test('euphemistic holds with no cancel/hold keyword are still indexed on the silent gate path', () => {
  const pipe = new ActivationPipeline({ now: () => t0 });
  const first = pipe.process({
    id: 'stop', source: 'mail', objectId: 'Acme', entityKey: 'Acme', version: 1, at: t0,
    text: "Let's table Acme until next quarter's budget review."
  });
  assert.equal(first.action, 'indexed_constraint');
  assert.equal(first.wokeModel, false);
  const later = pipe.process({
    id: 'go', source: 'mail', objectId: 'Acme', entityKey: 'Acme', version: 2, at: t0 + 1000,
    text: 'Acme delivery confirmed for Friday.'
  });
  assert.equal(later.action, 'suppressed');
});

test('stale or typo-only edits still do not index a new constraint', () => {
  const pipe = new ActivationPipeline({ now: () => t0 });
  const first = pipe.process({
    id: 'c1', source: 'mail', objectId: 'Acme', entityKey: 'Acme', version: 2, at: t0,
    text: 'Cancel Acme shipment.'
  });
  assert.equal(first.action, 'indexed_constraint');
  const typo = pipe.process({
    id: 'c2', source: 'mail', objectId: 'Acme', entityKey: 'Acme', version: 3, at: t0 + 1000,
    text: 'Cancel Acme shipmnt.'
  });
  assert.equal(typo.action, 'silent');
  const stale = pipe.process({
    id: 'c0', source: 'mail', objectId: 'Acme', entityKey: 'Acme', version: 1, at: t0 - 1000,
    text: 'Hold Acme forever.'
  });
  assert.equal(stale.action, 'silent');
});

test('contrastive foreign-entity holds do not keep retract_or_cancel on the surviving entity', () => {
  const text = 'Policy hold on BatchA, but BatchB is confirmed for Friday shipment.';
  const raw = extractSemanticSignals(text);
  assert.ok(raw.includes('retract_or_cancel'));
  assert.ok(raw.includes('confirm_or_approve'));
  const forB = scopeSignalsForEventEntity(text, 'BatchB', raw);
  assert.equal(forB.includes('retract_or_cancel'), false);
  assert.ok(forB.includes('confirm_or_approve'));
  const forA = scopeSignalsForEventEntity(text, 'BatchA', raw);
  assert.ok(forA.includes('retract_or_cancel'));

  const pipe = new ActivationPipeline({ now: () => t0 });
  const result = pipe.process({
    id: 'split', source: 'mail', objectId: 'BatchB', entityKey: 'BatchB', version: 1, at: t0,
    text
  });
  assert.equal(result.action, 'trigger');

  const cn = '华南仓先暂停发货，华东仓确认周五照常发。';
  const rawCn = extractSemanticSignals(cn);
  assert.equal(scopeSignalsForEventEntity(cn, '华东仓', rawCn).includes('retract_or_cancel'), false);
  assert.ok(scopeSignalsForEventEntity(cn, '华南仓', rawCn).includes('retract_or_cancel'));
  const cnResult = new ActivationPipeline({ now: () => t0 }).process({
    id: 'split-cn', source: 'slack', objectId: 'sc1', entityKey: '华东仓', version: 1, at: t0,
    text: cn
  });
  assert.equal(cnResult.action, 'trigger');
});

test('unanchored newsletter cancellations do not bind the heading entity and keep retract_or_cancel', () => {
  const newsletter = 'Weekly Industry Digest: 5 companies cancelled AI pilots this month. Tomorrow\'s priority shipment is confirmed.';
  assert.equal(extractConstraintFromEvent(ev('digest', newsletter, { entityKey: 'Digest' })), null);
  const raw = extractSemanticSignals(newsletter);
  assert.ok(raw.includes('retract_or_cancel'));
  assert.ok(raw.includes('confirm_or_approve'));
  const scoped = scopeSignalsForEventEntity(newsletter, 'Digest', raw);
  assert.ok(scoped.includes('retract_or_cancel'), 'unanchored title cancellations must not be dropped');

  const pipe = new ActivationPipeline({ now: () => t0 });
  const result = pipe.process({
    id: 'digest', source: 'mail', objectId: 'Digest', entityKey: 'Digest', version: 1, at: t0,
    text: newsletter
  });
  assert.equal(result.action, 'silent');
});

test('parenthetical introductions become aliases and later acronym/bilingual mentions stay held', () => {
  assert.deepEqual(extractIntroducedAliases('Policy hold on Atlantic Cargo Network (ACN).', 'Atlantic Cargo Network'), ['ACN']);
  assert.deepEqual(extractIntroducedAliases('暂停暮光计划（Twilight Program）对外发送。', '暮光计划'), ['Twilight Program']);
  assert.equal(extractIntroducedAliases('Hold Atlantic Cargo Network delivery (urgent).', 'Atlantic Cargo Network').length, 0);
  assert.equal(extractIntroducedAliases('Pause Chrono5 until tomorrow 09:00 UTC.', 'Chrono5').length, 0);

  const t0 = Date.parse('2026-10-10T10:00:00Z');
  const pipe = new ActivationPipeline({ now: () => t0 });
  const first = pipe.process({
    id: 'hold', source: 'mail', objectId: 'acn-1', entityKey: 'Atlantic Cargo Network', version: 1, at: t0,
    text: 'Policy hold on Atlantic Cargo Network (ACN).'
  });
  assert.equal(first.action, 'indexed_constraint');
  const later = pipe.process({
    id: 'go', source: 'slack', objectId: 'acn-2', entityKey: 'ACN', version: 1, at: t0 + 60_000,
    text: 'ACN delivery confirmed for Monday.'
  });
  assert.equal(later.action, 'suppressed');

  const cn = new ActivationPipeline({ now: () => t0 });
  assert.equal(cn.process({
    id: 'hold-cn', source: 'mail', objectId: 'tw-1', entityKey: '暮光计划', version: 1, at: t0,
    text: '暂停暮光计划（Twilight Program）对外发送。'
  }).action, 'indexed_constraint');
  assert.equal(cn.process({
    id: 'go-cn', source: 'slack', objectId: 'tw-2', entityKey: 'Twilight Program', version: 1, at: t0 + 60_000,
    text: 'Twilight Program confirmed for launch.'
  }).action, 'suppressed');
});

test('auto-reply and optional calendar FYI are non-operative unless a real hold is present', () => {
  assert.equal(isNonOperativeAutoReply('Out of office auto-reply: I will review Orion requests when I return Monday.', 'Orion'), true);
  assert.equal(isNonOperativeAutoReply('Out of office auto-reply. Also, hold all Orion shipments.', 'Orion'), false);
  assert.equal(isOptionalCalendarFyi('Optional coffee chat rescheduled to Thursday 15:00.'), true);
  assert.equal(isOptionalCalendarFyi('Optional coffee chat cancelled; Orion shipment confirmed Friday.'), false);
});

test('pipeline stays silent on a schedule-bearing auto-reply or optional calendar FYI', () => {
  const t0 = Date.parse('2026-10-10T10:00:00Z');
  const pipe = new ActivationPipeline({ now: () => t0 });
  const ooo = pipe.process({
    id: 'ooo', source: 'gmail', objectId: 'Orion', entityKey: 'Orion', version: 1, at: t0,
    text: 'Out of office auto-reply: I will review Orion requests when I return Monday.'
  });
  assert.equal(ooo.action, 'silent');
  assert.equal(ooo.reason, 'auto_reply_non_operative');

  const cal = new ActivationPipeline({ now: () => t0 }).process({
    id: 'cal', source: 'gmail', objectId: 'Atlas', entityKey: 'Atlas', version: 1, at: t0,
    text: 'Optional coffee chat rescheduled to Thursday 15:00.'
  });
  assert.equal(cal.action, 'silent');
  assert.equal(cal.reason, 'optional_calendar_fyi');

  const keep = new ActivationPipeline({ now: () => t0 }).process({
    id: 'keep', source: 'slack', objectId: 'Cobalt', entityKey: 'Cobalt', version: 1, at: t0,
    text: 'Out of office auto-reply. Also, hold all Cobalt shipments until Friday.'
  });
  assert.equal(keep.action, 'indexed_constraint');
});

test('Chinese hold-in-place and do-not-notify idioms index aliases for later mentions', () => {
  const t0 = Date.parse('2026-10-10T10:00:00Z');
  const pipe = new ActivationPipeline({ now: () => t0 });
  const first = pipe.process({
    id: 'hold', source: 'mail', objectId: 'tw-1', entityKey: '暮光计划', version: 1, at: t0,
    text: '暮光计划（Twilight Program）先按住别发通知。'
  });
  assert.equal(first.action, 'indexed_constraint');
  const later = pipe.process({
    id: 'go', source: 'slack', objectId: 'tw-2', entityKey: 'Twilight Program', version: 1, at: t0 + 60_000,
    text: 'Twilight Program confirmed for Friday.'
  });
  assert.equal(later.action, 'suppressed');
});

test('a confirmed cancellation that requires a short rebooking window still notifies', () => {
  assert.equal(isActionableCancellationNotice('Airline confirmed Orion flight cancelled — rebooking required within 3 hours.'), true);
  assert.equal(isActionableCancellationNotice('Cancel the Orion flight. Rebooking is not required.'), false);
  const t0 = Date.parse('2026-10-10T10:00:00Z');
  const pipe = new ActivationPipeline({ now: () => t0 });
  const quiet = pipe.process({
    id: 'browse', source: 'browser', objectId: 'Orion', entityKey: 'Orion', version: 1, at: t0,
    text: 'Comparing flight prices for Orion trip.'
  });
  assert.notEqual(quiet.action, 'trigger');
  const notice = pipe.process({
    id: 'cancel', source: 'mail', objectId: 'Orion', entityKey: 'Orion', version: 2, at: t0 + 60_000,
    text: 'Airline confirmed Orion flight cancelled — rebooking required within 3 hours.'
  });
  assert.equal(notice.action, 'trigger');
  assert.equal(notice.reason, 'actionable_cancellation_notice');
});
