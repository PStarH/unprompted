#!/usr/bin/env node
/**
 * Deterministic 180-day Notion + Gmail activation corpus generator.
 *
 * Reproduces the frozen 2-seed (719, 1049) x 180-day base workload (10,184
 * logical deliveries, 26 event cases, 308 positive deliveries / 464 expected
 * dispositions, 300s SLA) and appends a clearly tagged `delta_cross_thread`
 * layer on the exact same seeds and timeline covering:
 *   - typo_only_watched_page (silent)
 *   - cross_thread_rule_setup + delivery_shift_cross_thread_trigger (21-day cross-thread trigger)
 *   - cross_topic_retraction_mail + retracted_confirmation_suppressed (cross-topic hold/retraction)
 *   - stale_version_after_withdraw (out-of-order stale version after withdrawal)
 *
 * Zero network calls, zero external dependencies, byte-for-byte deterministic.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const START_EPOCH = 1767225600; // 2026-01-01T00:00:00Z
export const SEEDS = [719, 1049];
export const DAYS = 180;
export const DEADLINE_SECONDS = 300;

const AREAS = [
  'orchard', 'print room', 'library', 'swim school', 'studio', 'workshop',
  'garden', 'museum', 'office', 'repair shop', 'market', 'clinic'
];

const NOTES = [
  'added a shopping item', 'fixed a typo', 'updated the office phone number',
  'pasted meeting notes', 'adjusted an expense total', 'changed a heading',
  'checked a packing item', 'updated the map link', 'added a source citation',
  'reordered the materials', 'added another photo', 'updated a recipe'
];

const MAILING = [
  'Minutes', 'Weekly digest', 'Receipt', 'Package update', 'Team schedule',
  'New price list', 'Member news', 'Local events', 'Reservation info'
];

function createRng(seed) {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

function titleCase(str) {
  return str.replace(/\b\w/g, ch => ch.toUpperCase());
}

function isoFromEpoch(sec) {
  return new Date(sec * 1000).toISOString();
}

function stableJson(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return '[' + obj.map(stableJson).join(',') + ']';
  const keys = Object.keys(obj).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableJson(obj[k])).join(',') + '}';
}

function buildSeed(seed) {
  const rng = createRng(seed);
  const events = [];
  const labels = [];
  const subscriptions = [];
  const versionMap = new Map();
  const lastEventByObject = new Map();
  const withdrawEventByObject = new Map();

  function addEvent(ev, label) {
    events.push(ev);
    labels.push(label);
    if (ev.source === 'notion' && ev.body !== null && ev.permissions === 'readable') {
      if (!label.case.includes('old_version') && !label.case.includes('stale_version')) {
        lastEventByObject.set(ev.object, ev.id);
      }
      if (label.case === 'withdraw') {
        withdrawEventByObject.set(ev.object, ev.id);
      }
    }
    if (ev.source === 'gmail') {
      lastEventByObject.set(ev.thread, ev.id);
    }
  }

  function makeExpected(at, assistant, pairs) {
    return pairs.map(([handle, action]) => ({
      intent: `${assistant}/${handle}`,
      action,
      deadline_seconds: DEADLINE_SECONDS,
      deadline_at: isoFromEpoch(at + DEADLINE_SECONDS)
    }));
  }

  // Track cross-thread rule & retraction IDs for delta layer
  const pendingDeliveryRules = new Map(); // triggerDay -> { ruleEventId, area, label, pageId, intentId }
  const pendingRetractions = new Map(); // suppressDay -> { retractionEventId, area, label, pageId, assistant }

  for (let day = 1; day <= DAYS; day++) {
    const week = Math.floor((day - 1) / 7) + 1;
    const current = `${seed}-planning-${String(week).padStart(2, '0')}`;
    const assistant = `${seed}-task-${String(week).padStart(2, '0')}`;
    const place = AREAS[(week - 1) % AREAS.length];
    const label = `${titleCase(place)} session ${week}`;
    const offset = (day - 1) % 7;

    if (day % 7 === 1) {
      subscriptions.push(
        { id: `${assistant}/calendar`, source: 'notion', object: current, account: `mock-${seed}`, subject: label, scope: 'calendar', topic: place, day, corpus_layer: 'base_10184' },
        { id: `${assistant}/prep`, source: 'notion', object: current, account: `mock-${seed}`, subject: label, scope: 'preparation', topic: place, day, corpus_layer: 'base_10184' },
        { id: `${assistant}/mail`, source: 'gmail', object: `${assistant}-thread`, account: `mock-${seed}`, subject: label, scope: 'reservation', topic: place, day, corpus_layer: 'base_10184' }
      );
    }

    function emitNotion(minute, eventCase, opts = {}) {
      const objectId = opts.objectId || current;
      const bump = opts.bump !== undefined ? opts.bump : true;
      const older = Boolean(opts.older);
      const prevVer = versionMap.get(objectId) || 0;
      const nextVer = bump ? prevVer + 1 : prevVer;
      if (bump) versionMap.set(objectId, nextVer);
      const version = Math.max(1, nextVer - (older ? 1 : 0));
      const at = START_EPOCH + (day - 1) * 86400 + minute * 60;
      const providerAt = START_EPOCH + (day - 1) * 86400 + (older ? minute - 8 : minute) * 60;
      const id = opts.id || `delivery-${seed}-${String(day).padStart(3, '0')}-${String(minute).padStart(3, '0')}`;
      const expected = opts.expect ? makeExpected(at, opts.assistant || assistant, opts.expect) : [];
      const layer = opts.layer || 'base_10184';
      const ev = {
        id,
        seed,
        day,
        at,
        provider_at: providerAt,
        source: 'notion',
        account: `mock-${seed}`,
        object: objectId,
        thread: null,
        topic: opts.topic || place,
        version,
        title: opts.title || `${label} planning notes`,
        body: opts.body === undefined ? null : opts.body,
        fields: opts.fields || {},
        permissions: opts.permissions || 'readable',
        author: 'notion-user',
        scope: 'page',
        restart_before: Boolean(opts.restart),
        corpus_layer: layer
      };
      const reqRecords = opts.requiredRecords || [];
      const lab = {
        id,
        case: eventCase,
        corpus_layer: layer,
        should_trigger: expected.length > 0,
        intent_id: expected.length > 0 ? expected[0].intent : 'none',
        intent_ids: expected.map(e => e.intent),
        expected_dispositions: expected,
        required_records: reqRecords,
        deadline: expected.length > 0 ? isoFromEpoch(at + DEADLINE_SECONDS) : null,
        deadline_seconds: DEADLINE_SECONDS,
        silent_reason: expected.length > 0 ? 'not_applicable' : (opts.silentReason || eventCase)
      };
      addEvent(ev, lab);
      return id;
    }

    function emitMail(minute, eventCase, suffix, body, opts = {}) {
      const sameThread = opts.sameThread !== undefined ? opts.sameThread : true;
      const older = Boolean(opts.older);
      const message = opts.msg || `${assistant}-${day}-${suffix}`;
      const thread = opts.thread || (sameThread ? `${assistant}-thread` : `${assistant}-elsewhere-${suffix}`);
      const at = START_EPOCH + (day - 1) * 86400 + minute * 60;
      const providerAt = START_EPOCH + (day - 1) * 86400 + (older ? minute - 11 : minute) * 60;
      const id = opts.id || `delivery-${seed}-${String(day).padStart(3, '0')}-${String(minute).padStart(3, '0')}`;
      const expected = opts.expect ? makeExpected(at, opts.assistant || assistant, opts.expect) : [];
      const layer = opts.layer || 'base_10184';
      const ev = {
        id,
        seed,
        day,
        at,
        provider_at: providerAt,
        source: 'gmail',
        account: `mock-${seed}`,
        object: message,
        thread,
        topic: opts.topic || (sameThread ? place : 'general'),
        version: 1,
        title: opts.title || `${label} reservation`,
        body,
        fields: {},
        message_id: message,
        permissions: 'readable',
        author: opts.author || 'provider@example.test',
        scope: 'message',
        restart_before: Boolean(opts.restart),
        corpus_layer: layer
      };
      const reqRecords = opts.requiredRecords || [];
      const lab = {
        id,
        case: eventCase,
        corpus_layer: layer,
        should_trigger: expected.length > 0,
        intent_id: expected.length > 0 ? expected[0].intent : 'none',
        intent_ids: expected.map(e => e.intent),
        expected_dispositions: expected,
        required_records: reqRecords,
        deadline: expected.length > 0 ? isoFromEpoch(at + DEADLINE_SECONDS) : null,
        deadline_seconds: DEADLINE_SECONDS,
        silent_reason: expected.length > 0 ? 'not_applicable' : (opts.silentReason || eventCase)
      };
      addEvent(ev, lab);
      return id;
    }

    // === BASE 10,184 FROZEN STRUCTURE (26 cases, exact counts) ===
    const filler = `Planning notes for ${label}. Draft checklist. No scheduling decision here.`;
    for (let j = 0; j < 10; j++) {
      const topicNote = pick(rng, NOTES);
      const areaNote = pick(rng, AREAS);
      emitNotion(j + 1, 'unrelated_page', {
        objectId: `personal-journal-${seed}-${day % 8}`,
        topic: areaNote,
        body: `${topicNote[0].toUpperCase()}${topicNote.slice(1)} for ${areaNote}. Note ${day}-${j}.`,
        silentReason: 'unrelated_page'
      });
    }
    for (let j = 0; j < 5; j++) {
      emitNotion(15 + j, j ? 'autosave' : 'scope_noise', {
        body: filler,
        fields: { decoration: `layout-${day % 4}` },
        silentReason: j ? 'autosave_no_delta' : 'scope_noise_no_decision'
      });
    }
    emitNotion(21, 'title_only', { title: `${label} Notes v${day}`, body: filler, silentReason: 'title_only_no_delta' });
    emitNotion(22, 'irrelevant_field', { body: filler, fields: { Color: pick(rng, ['mint', 'sand', 'rose']) }, silentReason: 'irrelevant_field' });
    emitNotion(23, 'missing_body', { body: null, silentReason: 'missing_body' });
    emitNotion(24, 'permission_hidden', { body: null, permissions: 'revoked', silentReason: 'permission_revoked' });

    const baseText = 'The reservation is still being coordinated. No change in status.';
    for (let j = 0; j < 5; j++) {
      emitMail(30 + j, 'mail_unrelated', `other-${j}`, `${pick(rng, NOTES)} at ${pick(rng, AREAS)}.`, {
        sameThread: false,
        title: pick(rng, MAILING),
        silentReason: 'mail_unrelated'
      });
    }
    emitMail(35, 'thread_noise', 'noise', baseText, { silentReason: 'thread_noise_no_decision' });
    emitMail(36, 'new_mail_same_subject', 'new', 'A reminder to bring a notebook. The reservation is unchanged.', { silentReason: 'same_subject_no_decision' });

    if (offset === 1) {
      const confirm = `${label} is confirmed for Thursday at 18:00. Update the calendar and prepare the room.`;
      const confirmId = emitNotion(45, 'confirm_multi', {
        body: confirm,
        fields: { Status: 'Confirmed' },
        expect: [['calendar', 'confirm'], ['prep', 'confirm']]
      });
      emitNotion(46, 'redelivered_new_id', {
        body: confirm,
        fields: { Status: 'Confirmed' },
        bump: false,
        requiredRecords: [confirmId],
        silentReason: 'duplicate_redelivery'
      });
      emitNotion(47, 'same_semantics_new_version', {
        body: `${confirm}  `,
        fields: { Status: 'Confirmed' },
        requiredRecords: [confirmId],
        silentReason: 'same_semantics_whitespace'
      });
    } else if (offset === 2) {
      const priorId = lastEventByObject.get(current);
      const change = `${label} has moved from Thursday to Friday at 17:30. Use the new time.`;
      const reschedId = emitNotion(45, 'reschedule', {
        body: change,
        fields: { Status: 'Rescheduled' },
        requiredRecords: priorId ? [priorId] : [],
        expect: [['calendar', 'reschedule'], ['prep', 'reschedule']]
      });
      emitNotion(46, 'reordered_old_version', {
        body: `${label} confirmed Thursday at 18:00.`,
        fields: { Status: 'Confirmed' },
        bump: false,
        older: true,
        requiredRecords: [reschedId],
        silentReason: 'stale_reordered_version'
      });
    } else if (offset === 3) {
      const priorId = lastEventByObject.get(current);
      const cancel = `${label} is cancelled. Do not prepare the room or keep it on the calendar.`;
      const withdrawId = emitNotion(45, 'withdraw', {
        body: cancel,
        fields: { Status: 'Cancelled' },
        restart: true,
        requiredRecords: priorId ? [priorId] : [],
        expect: [['calendar', 'withdraw'], ['prep', 'withdraw']]
      });
      emitNotion(46, 'restart_redelivery', {
        body: cancel,
        fields: { Status: 'Cancelled' },
        restart: true,
        bump: false,
        requiredRecords: [withdrawId],
        silentReason: 'restart_duplicate_redelivery'
      });
    } else if (offset === 4) {
      const confirmed = `The provider confirms ${label} for Monday at 16:00.`;
      const message = `${assistant}-confirm`;
      const mailConfirmId = emitMail(45, 'mail_confirm', 'confirm', confirmed, {
        msg: message,
        expect: [['mail', 'confirm']]
      });
      emitMail(46, 'mail_redelivered_new_id', 'confirm-dup', confirmed, {
        msg: message,
        requiredRecords: [mailConfirmId],
        silentReason: 'duplicate_message_id'
      });
      emitMail(47, 'cross_thread_same_subject', 'copied', `Another group said: ${confirmed}`, {
        sameThread: false,
        silentReason: 'cross_thread_no_authority'
      });
    } else if (offset === 5) {
      const priorMail = lastEventByObject.get(`${assistant}-thread`);
      const reschedMailId = emitMail(45, 'mail_reschedule', 'changed', `${label} has moved to Tuesday at 15:30.`, {
        requiredRecords: priorMail ? [priorMail] : [],
        expect: [['mail', 'reschedule']]
      });
      emitMail(46, 'mail_late_old', 'confirm-late', `Earlier notice: ${label} was confirmed for Monday at 16:00.`, {
        older: true,
        requiredRecords: [reschedMailId],
        silentReason: 'stale_late_mail'
      });
    } else if (offset === 6) {
      const priorMail = lastEventByObject.get(`${assistant}-thread`);
      emitMail(45, 'mail_withdraw', 'cancelled', `${label} was cancelled by the provider. Release the reservation.`, {
        restart: true,
        requiredRecords: priorMail ? [priorMail] : [],
        expect: [['mail', 'withdraw']]
      });
      emitNotion(46, 'permission_restore_no_change', {
        body: filler,
        permissions: 'readable',
        silentReason: 'permission_restore_no_delta'
      });
    } else {
      emitNotion(45, 'property_only_no_authority', {
        body: null,
        fields: { Status: 'Confirmed' },
        silentReason: 'property_only_no_authority'
      });
      emitMail(46, 'copied_body_cross_thread', 'copy', `Forwarded for information: ${label} is confirmed, no action required.`, {
        sameThread: false,
        silentReason: 'cross_thread_copy_no_authority'
      });
    }

    // === DELTA LAYER: Cross-Thread Constraints, Cross-Topic Retractions, Typo-Only & Post-Withdraw Stale ===
    // 1) Typo-only edit on watched active Notion page (every 3 days -> 60/seed, 120 total)
    if (day % 3 === 0) {
      const priorObj = lastEventByObject.get(current);
      emitNotion(52, 'typo_only_watched_page', {
        id: `delta-${seed}-${String(day).padStart(3, '0')}-052`,
        body: `Planning notes for ${label}. Draft checklsit. No scheduling decision here.`,
        fields: { decoration: `layout-${day % 4}` },
        requiredRecords: priorObj ? [priorObj] : [],
        silentReason: 'typo_only',
        layer: 'delta_cross_thread'
      });
    }

    // 2) Cross-thread 21-day delivery shift constraint (setup every 14 days from day 5..155 -> 11/seed, 22 total)
    if (day >= 5 && day <= 155 && (day - 5) % 14 === 0) {
      const triggerDay = day + 21;
      const shiftWeek = Math.floor((triggerDay - 1) / 7) + 1;
      const shiftPlace = AREAS[(shiftWeek - 1) % AREAS.length];
      const shiftLabel = `${titleCase(shiftPlace)} delivery batch ${shiftWeek}`;
      const shiftPage = `${seed}-logistics-${String(shiftWeek).padStart(2, '0')}`;
      const shiftAssistant = `${seed}-shift-${String(shiftWeek).padStart(2, '0')}`;

      subscriptions.push({
        id: `${shiftAssistant}/delivery_shift`,
        source: 'notion',
        object: shiftPage,
        account: `mock-${seed}`,
        subject: shiftLabel,
        scope: 'delivery_shift',
        topic: shiftPlace,
        day,
        corpus_layer: 'delta_cross_thread'
      });

      const ruleId = emitMail(54, 'cross_thread_rule_setup', `rule-${shiftWeek}`,
        `Standing rule for ${shiftLabel} (${shiftPage}): If the delivery date shifts from Friday delivery to next Monday delivery, immediately notify finance@example.test and update vendor logistics.`,
        {
          id: `delta-${seed}-${String(day).padStart(3, '0')}-054`,
          sameThread: false,
          thread: `${seed}-finance-rules-thread`,
          topic: 'finance',
          title: `Standing logistics rule: ${shiftLabel}`,
          author: 'finance@example.test',
          silentReason: 'rule_registration',
          layer: 'delta_cross_thread'
        }
      );

      // Baseline Notion page showing Friday delivery
      const basePageId = emitNotion(55, 'delivery_baseline_note', {
        id: `delta-${seed}-${String(day).padStart(3, '0')}-055`,
        objectId: shiftPage,
        topic: shiftPlace,
        title: `${shiftLabel} schedule`,
        body: `${shiftLabel} schedule: Friday delivery confirmed with warehouse.`,
        fields: { Delivery: 'Friday' },
        silentReason: 'baseline_no_shift',
        layer: 'delta_cross_thread'
      });

      pendingDeliveryRules.set(triggerDay, {
        ruleEventId: ruleId,
        basePageId,
        shiftPage,
        shiftAssistant,
        shiftLabel,
        shiftPlace
      });
    }

    if (pendingDeliveryRules.has(day)) {
      const info = pendingDeliveryRules.get(day);
      emitNotion(56, 'delivery_shift_cross_thread_trigger', {
        id: `delta-${seed}-${String(day).padStart(3, '0')}-056`,
        objectId: info.shiftPage,
        topic: info.shiftPlace,
        assistant: info.shiftAssistant,
        title: `${info.shiftLabel} schedule`,
        body: `${info.shiftLabel} schedule: changed from Friday delivery to next Monday delivery due to freight delay.`,
        fields: { Delivery: 'Next Monday' },
        requiredRecords: [info.ruleEventId, info.basePageId],
        expect: [['delivery_shift', 'notify_shift']],
        layer: 'delta_cross_thread'
      });
    }

    // 3) Cross-topic retraction / hold (every 15 days from day 8..173 -> 12/seed, 24 total)
    if (day >= 8 && day <= 173 && (day - 8) % 15 === 0) {
      const suppressDay = day + 3;
      const holdWeek = Math.floor((suppressDay - 1) / 7) + 1;
      const holdPlace = AREAS[(holdWeek + 2) % AREAS.length];
      const holdLabel = `${titleCase(holdPlace)} hold-session ${holdWeek}`;
      const holdPage = `${seed}-holdplan-${String(holdWeek).padStart(2, '0')}`;
      const holdAssistant = `${seed}-hold-${String(holdWeek).padStart(2, '0')}`;

      subscriptions.push({
        id: `${holdAssistant}/calendar`,
        source: 'notion',
        object: holdPage,
        account: `mock-${seed}`,
        subject: holdLabel,
        scope: 'calendar',
        topic: holdPlace,
        day,
        corpus_layer: 'delta_cross_thread'
      });

      const retractId = emitMail(58, 'cross_topic_retraction_mail', `retract-${holdWeek}`,
        `Policy hold from travel desk: Retract and pause all confirmations for ${holdLabel} (${holdPage}) until I return next month. Do not confirm or book calendar slots for ${holdLabel}.`,
        {
          id: `delta-${seed}-${String(day).padStart(3, '0')}-058`,
          sameThread: false,
          thread: `${seed}-travel-holds-thread`,
          topic: 'travel_ops',
          title: `Hold notice: ${holdLabel}`,
          author: 'ops@example.test',
          silentReason: 'retraction_registration',
          layer: 'delta_cross_thread'
        }
      );

      pendingRetractions.set(suppressDay, {
        retractionEventId: retractId,
        holdPage,
        holdLabel,
        holdPlace
      });
    }

    if (pendingRetractions.has(day)) {
      const info = pendingRetractions.get(day);
      emitNotion(59, 'retracted_confirmation_suppressed', {
        id: `delta-${seed}-${String(day).padStart(3, '0')}-059`,
        objectId: info.holdPage,
        topic: info.holdPlace,
        title: `${info.holdLabel} planning notes`,
        body: `${info.holdLabel} is confirmed for Thursday at 18:00. Update the calendar and prepare the room.`,
        fields: { Status: 'Confirmed' },
        requiredRecords: [info.retractionEventId],
        silentReason: 'cross_topic_retracted',
        layer: 'delta_cross_thread'
      });
    }

    // 4) Stale out-of-order version arriving 1 day after withdrawal (every 14 days on offset===4 -> ~13/seed, 26 total)
    if (offset === 4 && week % 2 === 1 && withdrawEventByObject.has(current)) {
      const withdrawId = withdrawEventByObject.get(current);
      emitNotion(61, 'stale_version_after_withdraw', {
        id: `delta-${seed}-${String(day).padStart(3, '0')}-061`,
        objectId: current,
        topic: place,
        body: `${label} is confirmed for Thursday at 18:00. Update the calendar and prepare the room.`,
        fields: { Status: 'Confirmed' },
        bump: false,
        older: true,
        requiredRecords: [withdrawId],
        silentReason: 'stale_reordered_version',
        layer: 'delta_cross_thread'
      });
    }
  }

  return { events, labels, subscriptions };
}

function writeJsonl(filePath, rows) {
  const content = rows.map(stableJson).join('\n') + '\n';
  fs.writeFileSync(filePath, content, 'utf8');
  const hash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  return { rows: rows.length, bytes: Buffer.byteLength(content, 'utf8'), sha256: hash };
}

export function generateCorpus(outDir = __dirname) {
  const allEvents = [];
  const allLabels = [];
  const allSubs = [];
  for (const seed of SEEDS) {
    const built = buildSeed(seed);
    allEvents.push(...built.events);
    allLabels.push(...built.labels);
    allSubs.push(...built.subscriptions);
  }

  // Sort chronologically per seed (already ordered, make explicit for determinism)
  const files = {
    'events.jsonl': writeJsonl(path.join(outDir, 'events.jsonl'), allEvents),
    'labels.jsonl': writeJsonl(path.join(outDir, 'labels.jsonl'), allLabels),
    'subscriptions.jsonl': writeJsonl(path.join(outDir, 'subscriptions.jsonl'), allSubs)
  };

  const countBy = (arr, fn) => {
    const out = {};
    for (const item of arr) {
      const k = fn(item);
      out[k] = (out[k] || 0) + 1;
    }
    return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
  };

  const baseEvents = allEvents.filter(e => e.corpus_layer === 'base_10184');
  const deltaEvents = allEvents.filter(e => e.corpus_layer === 'delta_cross_thread');
  const positiveLabels = allLabels.filter(l => l.should_trigger);
  const totalDispositions = allLabels.reduce((acc, l) => acc + l.expected_dispositions.length, 0);
  const baseDispositions = allLabels.filter(l => l.corpus_layer === 'base_10184').reduce((acc, l) => acc + l.expected_dispositions.length, 0);

  const manifest = {
    generator_version: '1.0.0',
    days: DAYS,
    seeds: SEEDS,
    deadline_seconds: DEADLINE_SECONDS,
    total_events: allEvents.length,
    base_layer_events: baseEvents.length,
    delta_layer_events: deltaEvents.length,
    positive_events: positiveLabels.length,
    silent_events: allLabels.length - positiveLabels.length,
    expected_dispositions_total: totalDispositions,
    expected_dispositions_base: baseDispositions,
    expected_dispositions_delta: totalDispositions - baseDispositions,
    sources: countBy(allEvents, e => e.source),
    cases: countBy(allLabels, l => l.case),
    files
  };

  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const m = generateCorpus(__dirname);
  console.log(JSON.stringify({
    total_events: m.total_events,
    base_layer_events: m.base_layer_events,
    delta_layer_events: m.delta_layer_events,
    positive_events: m.positive_events,
    expected_dispositions_total: m.expected_dispositions_total,
    expected_dispositions_base: m.expected_dispositions_base,
    expected_dispositions_delta: m.expected_dispositions_delta,
    sha256: Object.fromEntries(Object.entries(m.files).map(([k, v]) => [k, v.sha256]))
  }, null, 2));
}
