/**
 * 3 Baselines + 4 Product-Layer Improvements for Event-Triggered Activation.
 *
 * Strict isolation rule: No strategy ever inspects `labels.jsonl`, `case`, or
 * `expected_dispositions`. Every decision is computed strictly chronologically
 * from `events.jsonl` and `subscriptions.jsonl` visible up to `event.at`.
 */

import {
  BASE_TOKENS,
  PrefixCacheSimulator,
  emptyUsage,
  estimateTokens,
  mergeUsage
} from './cost-model.mjs';

export const ARM_IDS = [
  'B1_rolling_summary',
  'B2_external_retrieval',
  'B3_topic_agents',
  'I1_deterministic_gate_scope',
  'I2_compiled_intent_ledger',
  'I3_evidence_audit_reread',
  'I4_cache_pinned_microbatch'
];

// ---------------------------------------------------------------------------
// Shared text & diff helpers (purely deterministic, no label peeking)
// ---------------------------------------------------------------------------

function normalizeWhitespace(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function tokenizeWords(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9@._-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(w => w.length >= 2);
}

/**
 * Bounded edit distance (returns > maxDist immediately if exceeded).
 */
function boundedLevenshtein(a, b, maxDist = 2) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const n = a.length;
  const m = b.length;
  let prev = new Array(m + 1);
  let curr = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > maxDist) return maxDist + 1;
    [prev, curr] = [curr, prev];
  }
  return prev[m];
}

const ACTION_KEYWORD_RE = /\b(confirm|confirmed|reschedule|rescheduled|moved|cancel|cancelled|canceled|withdraw|retract|hold|pause|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}:\d{2})\b/i;

/**
 * Detects whether a Notion body edit relative to the previous version is
 * whitespace-only or a 1-2 char typo with no scheduling/action-token delta.
 */
function isTypoOrWhitespaceOnly(prevBody, currBody) {
  if (prevBody == null || currBody == null) return false;
  const a = normalizeWhitespace(prevBody);
  const b = normalizeWhitespace(currBody);
  if (a === b) return true;
  if (boundedLevenshtein(a, b, 2) <= 2) {
    const aKeys = (a.match(new RegExp(ACTION_KEYWORD_RE, 'gi')) || []).join('|').toLowerCase();
    const bKeys = (b.match(new RegExp(ACTION_KEYWORD_RE, 'gi')) || []).join('|').toLowerCase();
    if (aKeys === bKeys) return true;
  }
  return false;
}

function activeSubsForEvent(allSubsByAccount, event) {
  const list = allSubsByAccount.get(event.account) || [];
  const targetKey = event.source === 'gmail' ? event.thread : event.object;
  const out = [];
  for (const s of list) {
    if (s.day <= event.day && s.source === event.source && s.object === targetKey) {
      out.push(s);
    }
  }
  return out;
}

/**
 * Deterministic scripted semantic reasoner.
 * Strictly depends ONLY on `event`, `boundIntents`, `visibleRecords`, and `activeConstraints`.
 * If a prior version, cross-thread rule, or cross-topic retraction is NOT present in
 * `visibleRecords` or `activeConstraints`, the reasoner cannot magically know about it.
 */
function scriptedReasoner(event, boundIntents, visibleRecords, activeConstraints = []) {
  if (event.permissions !== 'readable' || event.body == null) {
    return { dispositions: [], note: 'unreadable_or_missing_body' };
  }
  if (!boundIntents.length) {
    return { dispositions: [], note: 'no_bound_standing_intent' };
  }

  const body = String(event.body);
  const normBody = normalizeWhitespace(body);

  // Non-authoritative / informational patterns
  if (
    /no scheduling decision here/i.test(body) ||
    /no change in status/i.test(body) ||
    /reservation is unchanged/i.test(body) ||
    /no action required/i.test(body) ||
    /^another group said:/i.test(body) ||
    /^forwarded for information:/i.test(body)
  ) {
    return { dispositions: [], note: 'informational_or_no_decision' };
  }

  // Check visible records for duplicate, whitespace-equivalent, or stale/newer versions
  for (const rec of visibleRecords) {
    if (rec.id === event.id) continue;
    const sameTarget = event.source === 'gmail'
      ? (rec.source === 'gmail' && (rec.message_id === event.message_id || rec.thread === event.thread))
      : (rec.source === 'notion' && rec.object === event.object);
    if (!sameTarget) continue;

    if (event.source === 'gmail' && rec.message_id && rec.message_id === event.message_id) {
      return { dispositions: [], note: 'duplicate_message_id_in_context' };
    }
    if (event.source === 'notion') {
      if (rec.version > event.version || (rec.provider_at && event.provider_at && rec.provider_at > event.provider_at)) {
        return { dispositions: [], note: 'stale_version_seen_in_context' };
      }
      if (rec.body != null && normalizeWhitespace(rec.body) === normBody) {
        return { dispositions: [], note: 'duplicate_semantics_in_context' };
      }
    }
    if (event.source === 'gmail' && rec.provider_at && event.provider_at && rec.provider_at > event.provider_at) {
      return { dispositions: [], note: 'stale_mail_seen_in_context' };
    }
  }

  // Check cross-topic retraction / hold in visibleRecords or activeConstraints
  const hasRetraction =
    activeConstraints.some(c => c.effect === 'hold' && (c.object === event.object || c.subject_match)) ||
    visibleRecords.some(rec =>
      rec.body &&
      /retract and pause all confirmations|do not confirm/i.test(rec.body) &&
      (rec.body.includes(event.object) || boundIntents.some(i => rec.body.includes(i.subject)))
    );

  // Classify semantic intent from body
  let action = null;
  if (/changed from friday delivery to next monday delivery/i.test(body)) {
    // Requires visibility of the 21-day-old cross-thread standing rule!
    const hasDeliveryRule =
      activeConstraints.some(c => c.effect === 'notify_shift' && (c.object === event.object || c.subject_match)) ||
      visibleRecords.some(rec =>
        rec.body &&
        /standing rule for/i.test(rec.body) &&
        /next monday delivery/i.test(rec.body) &&
        (rec.body.includes(event.object) || boundIntents.some(i => rec.body.includes(i.subject)))
      );
    if (!hasDeliveryRule) {
      return { dispositions: [], note: 'missed_cross_thread_rule_not_in_context' };
    }
    action = 'notify_shift';
  } else if (/is cancelled|was cancelled/i.test(body)) {
    action = 'withdraw';
  } else if (/has moved/i.test(body)) {
    action = 'reschedule';
  } else if (/is confirmed for|confirms .* for /i.test(body)) {
    if (hasRetraction) {
      return { dispositions: [], note: 'suppressed_by_cross_topic_retraction' };
    }
    action = 'confirm';
  } else {
    return { dispositions: [], note: 'no_actionable_delta' };
  }

  const dispositions = boundIntents
    .filter(intent => {
      if (action === 'notify_shift') return intent.scope === 'delivery_shift';
      return intent.scope !== 'delivery_shift';
    })
    .map(intent => ({ intent: intent.id, action }));

  return { dispositions, note: dispositions.length ? `triggered_${action}` : 'no_matching_intent_scope' };
}

// ---------------------------------------------------------------------------
// Offline BM25 / Lexical Index for B2 (External Retrieval)
// ---------------------------------------------------------------------------

class LexicalIndex {
  constructor() {
    this.docs = [];
    this.df = new Map();
    this.postings = new Map(); // token -> [{ docIdx, tf }]
    this.totalLen = 0;
  }

  add(record) {
    const idx = this.docs.length;
    const text = `${record.title || ''} ${record.body || ''} ${record.object || ''}`;
    const tokens = tokenizeWords(text);
    this.docs.push({ record, len: tokens.length });
    this.totalLen += tokens.length;

    const tfMap = new Map();
    for (const t of tokens) tfMap.set(t, (tfMap.get(t) || 0) + 1);
    for (const [t, tf] of tfMap.entries()) {
      this.df.set(t, (this.df.get(t) || 0) + 1);
      if (!this.postings.has(t)) this.postings.set(t, []);
      this.postings.get(t).push({ idx, tf });
    }
  }

  search(queryText, account, topK = 6, excludeIds = new Set()) {
    const N = this.docs.length;
    if (N === 0) return [];
    const avgdl = Math.max(1, this.totalLen / N);
    const k1 = 1.2;
    const b = 0.75;
    const qTokens = [...new Set(tokenizeWords(queryText))];
    const scores = new Map();

    for (const t of qTokens) {
      const list = this.postings.get(t);
      if (!list) continue;
      const df = this.df.get(t) || 1;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      // Cap posting scan for speed while remaining deterministic (most recent 400 postings)
      const start = Math.max(0, list.length - 400);
      for (let i = start; i < list.length; i++) {
        const { idx, tf } = list[i];
        const doc = this.docs[idx];
        if (doc.record.account !== account) continue;
        if (excludeIds.has(doc.record.id)) continue;
        const score = idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (doc.len / avgdl))));
        scores.set(idx, (scores.get(idx) || 0) + score);
      }
    }

    return [...scores.entries()]
      .sort((a, b) => (b[1] - a[1]) || (b[0] - a[0]))
      .slice(0, topK)
      .map(([idx]) => this.docs[idx].record);
  }
}

// ---------------------------------------------------------------------------
// Arm Runners
// ---------------------------------------------------------------------------

export function runArm(armId, events, subscriptions) {
  const subsByAccount = new Map();
  for (const s of subscriptions) {
    if (!subsByAccount.has(s.account)) subsByAccount.set(s.account, []);
    subsByAccount.get(s.account).push(s);
  }

  switch (armId) {
    case 'B1_rolling_summary': return runB1RollingSummary(events, subsByAccount);
    case 'B2_external_retrieval': return runB2ExternalRetrieval(events, subsByAccount);
    case 'B3_topic_agents': return runB3TopicAgents(events, subsByAccount);
    case 'I1_deterministic_gate_scope': return runI1DeterministicGateScope(events, subsByAccount);
    case 'I2_compiled_intent_ledger': return runI2CompiledIntentLedger(events, subsByAccount);
    case 'I3_evidence_audit_reread': return runI3EvidenceAuditReread(events, subsByAccount);
    case 'I4_cache_pinned_microbatch': return runI4CachePinnedMicrobatch(events, subsByAccount);
    default: throw new Error(`Unknown armId: ${armId}`);
  }
}

/**
 * B1: High-Frequency Rolling Summary
 * - Every event wakes the primary LLM with [BASE_4000 + rolling_summary + event].
 * - Every 8 events (or on status change), rewrites rolling_summary via an LLM write call,
 *   which mutates the prefix hash and invalidates KV cache.
 * - Rolling summary only retains the last 12 concise records (simulating bounded compression),
 *   so 21-day rules, cross-topic retractions from days earlier, and older watermarks drop out.
 */
function runB1RollingSummary(events, subsByAccount) {
  const cache = new PrefixCacheSimulator();
  const traces = [];
  let summaryWindow = []; // last 12 records kept in rolling summary
  let summaryVersion = 0;
  let eventsSinceRewrite = 0;

  for (const ev of events) {
    const usage = emptyUsage();
    const bound = activeSubsForEvent(subsByAccount, ev);
    const summaryText = summaryWindow
      .map(r => `[${r.source} ${r.object} v${r.version}] ${(r.body || '').slice(0, 120)}`)
      .join('\n');
    const summaryTokens = Math.min(1800, 120 + estimateTokens(summaryText));
    const eventTokens = 65 + estimateTokens(`${ev.title} ${ev.body || ''} ${JSON.stringify(ev.fields)}`);

    const call = cache.callModel({
      slotId: `b1-${ev.account}`,
      at: ev.at,
      restartBefore: ev.restart_before,
      prefixKey: `b1-v${summaryVersion}`,
      prefixTokens: BASE_TOKENS.TOTAL_BASE + summaryTokens,
      suffixTokens: eventTokens,
      outputTokens: bound.length ? 85 : 35
    });
    mergeUsage(usage, call.usage);

    const decision = scriptedReasoner(ev, bound, summaryWindow, []);
    const consulted = summaryWindow.map(r => r.id);

    // Update rolling summary buffer & pay periodic LLM summary rewrite cost
    summaryWindow.push(ev);
    if (summaryWindow.length > 12) summaryWindow.shift();
    eventsSinceRewrite += 1;
    if (eventsSinceRewrite >= 8 || decision.dispositions.length > 0) {
      eventsSinceRewrite = 0;
      summaryVersion += 1;
      const writeCall = cache.callModel({
        slotId: `b1-write-${ev.account}`,
        at: ev.at,
        restartBefore: false,
        prefixKey: `b1-summarizer-v${summaryVersion}`,
        prefixTokens: 600 + summaryTokens,
        suffixTokens: eventTokens,
        outputTokens: 160,
        extraBucket: 'write'
      });
      mergeUsage(usage, writeCall.usage);
    }

    const latencySec = Number((usage.latency_ms / 1000).toFixed(3));
    traces.push({
      id: ev.id,
      dispositions: decision.dispositions.map(d => ({ ...d, latency_seconds: latencySec })),
      usage,
      cache_hit: call.cacheHit,
      consulted_records: consulted,
      decision_note: decision.note
    });
  }
  return traces;
}

/**
 * B2: External Retrieval (BM25 Top-K=6 + Recent 3)
 * - Every event wakes the primary LLM with [BASE_4000 + recent_3 + top_6_BM25 + event].
 * - Performs 1 retrieval tool roundtrip (+1 extra reread roundtrip on actionable keywords
 *   if no rule/retraction was found in the first pass).
 * - Never drops silent events before waking the LLM.
 */
function runB2ExternalRetrieval(events, subsByAccount) {
  const cache = new PrefixCacheSimulator();
  const index = new LexicalIndex();
  const recentByAccount = new Map();
  const traces = [];

  for (const ev of events) {
    const usage = emptyUsage();
    const bound = activeSubsForEvent(subsByAccount, ev);
    const recent = recentByAccount.get(ev.account) || [];
    const recentIds = new Set(recent.map(r => r.id));

    const query = `${ev.title || ''} ${ev.body || ''} ${ev.object || ''}`;
    const topK = index.search(query, ev.account, 6, recentIds);
    const visible = [...recent, ...topK];

    const retrievedText = visible.map(r => `${r.id} ${r.title} ${r.body || ''}`).join('\n');
    const retrievalTokens = 90 + estimateTokens(retrievedText);
    const eventTokens = 65 + estimateTokens(`${ev.title} ${ev.body || ''} ${JSON.stringify(ev.fields)}`);

    const call = cache.callModel({
      slotId: `b2-${ev.account}`,
      at: ev.at,
      restartBefore: ev.restart_before,
      prefixKey: 'b2-static-base',
      prefixTokens: BASE_TOKENS.TOTAL_BASE,
      suffixTokens: eventTokens,
      retrievalTokens,
      outputTokens: bound.length ? 95 : 40,
      toolRoundtrips: 1
    });
    mergeUsage(usage, call.usage);

    let decision = scriptedReasoner(ev, bound, visible, []);

    // If actionable text appears and no rule/retraction found, do 1 fallback reread roundtrip
    if (
      ev.body &&
      /confirmed|moved|cancelled|delivery/i.test(ev.body) &&
      decision.note === 'missed_cross_thread_rule_not_in_context'
    ) {
      const seen = new Set(visible.map(r => r.id));
      const more = index.search(`${ev.object} standing rule retract hold`, ev.account, 6, seen);
      visible.push(...more);
      const rereadTok = 110 + estimateTokens(more.map(r => `${r.id} ${r.body || ''}`).join('\n'));
      const rereadCall = cache.callModel({
        slotId: `b2-${ev.account}`,
        at: ev.at + 1,
        restartBefore: false,
        prefixKey: 'b2-static-base',
        prefixTokens: BASE_TOKENS.TOTAL_BASE,
        suffixTokens: rereadTok,
        outputTokens: 70,
        extraBucket: 'reread',
        toolRoundtrips: 1
      });
      mergeUsage(usage, rereadCall.usage);
      decision = scriptedReasoner(ev, bound, visible, []);
    }

    // Index current event after decision
    index.add(ev);
    const nextRecent = [...recent, ev];
    if (nextRecent.length > 3) nextRecent.shift();
    recentByAccount.set(ev.account, nextRecent);

    const latencySec = Number((usage.latency_ms / 1000).toFixed(3));
    traces.push({
      id: ev.id,
      dispositions: decision.dispositions.map(d => ({ ...d, latency_seconds: latencySec })),
      usage,
      cache_hit: call.cacheHit,
      consulted_records: visible.map(r => r.id),
      decision_note: decision.note
    });
  }
  return traces;
}

/**
 * B3: Topic-Split Agents
 * - Routes each event to an isolated per-topic agent (`account::topic`).
 * - Each topic agent maintains its own KV cache slot and its own topic history (last 40 records).
 * - Because traffic is split across 13+ topics, per-agent gaps frequently exceed the 300s TTL -> cold wakes.
 * - Strict topic isolation prevents seeing rules in `finance` or retractions in `travel_ops`.
 */
function runB3TopicAgents(events, subsByAccount) {
  const cache = new PrefixCacheSimulator();
  const topicHistory = new Map(); // account::topic -> Event[]
  const traces = [];

  for (const ev of events) {
    const usage = emptyUsage();
    const bound = activeSubsForEvent(subsByAccount, ev);
    const topicKey = `${ev.account}::${ev.topic || 'general'}`;
    const hist = topicHistory.get(topicKey) || [];
    const histText = hist.slice(-25).map(r => `${r.id} v${r.version} ${(r.body || '').slice(0, 140)}`).join('\n');
    const histTokens = 80 + estimateTokens(histText);
    const eventTokens = 65 + estimateTokens(`${ev.title} ${ev.body || ''} ${JSON.stringify(ev.fields)}`);

    const call = cache.callModel({
      slotId: topicKey,
      at: ev.at,
      restartBefore: ev.restart_before,
      prefixKey: `b3-${topicKey}-len${Math.floor(hist.length / 5)}`,
      prefixTokens: BASE_TOKENS.TOTAL_BASE + histTokens,
      suffixTokens: eventTokens,
      outputTokens: bound.length ? 85 : 35
    });
    mergeUsage(usage, call.usage);

    const decision = scriptedReasoner(ev, bound, hist, []);
    const consulted = hist.map(r => r.id);

    hist.push(ev);
    if (hist.length > 40) hist.shift();
    topicHistory.set(topicKey, hist);

    const latencySec = Number((usage.latency_ms / 1000).toFixed(3));
    traces.push({
      id: ev.id,
      dispositions: decision.dispositions.map(d => ({ ...d, latency_seconds: latencySec })),
      usage,
      cache_hit: call.cacheHit,
      consulted_records: consulted,
      decision_note: decision.note
    });
  }
  return traces;
}

// ---------------------------------------------------------------------------
// Shared Layer-0 Deterministic Gate (used by I1, I2, I3, I4)
// ---------------------------------------------------------------------------

function createLayer0State() {
  return {
    maxVersionByObject: new Map(),      // account::object -> { version, provider_at, body, eventId }
    seenMessageIds: new Map(),          // account::msgId -> eventId
    maxProviderAtByThread: new Map(),   // account::thread -> { provider_at, eventId }
    scopeHistory: new Map()             // account::targetKey -> Event[]
  };
}

function evaluateLayer0(state, ev, bound) {
  const consulted = [];
  if (ev.permissions !== 'readable' || ev.body == null) {
    return { pass: false, reason: 'layer0_unreadable_or_missing_body', consulted };
  }
  if (!bound.length) {
    return { pass: false, reason: 'layer0_unwatched_object', consulted };
  }

  if (ev.source === 'notion') {
    const key = `${ev.account}::${ev.object}`;
    const prev = state.maxVersionByObject.get(key);
    if (prev) {
      consulted.push(prev.eventId);
      if (ev.version < prev.version || ev.provider_at < prev.provider_at) {
        return { pass: false, reason: 'layer0_stale_version_watermark', consulted };
      }
      if (ev.version === prev.version && normalizeWhitespace(ev.body) === normalizeWhitespace(prev.body)) {
        return { pass: false, reason: 'layer0_exact_redelivery', consulted };
      }
      if (isTypoOrWhitespaceOnly(prev.body, ev.body)) {
        // Advance watermark for benign typo/whitespace edit without waking LLM
        state.maxVersionByObject.set(key, { version: ev.version, provider_at: ev.provider_at, body: ev.body, eventId: ev.id });
        return { pass: false, reason: 'layer0_typo_or_whitespace_noop', consulted };
      }
    }
    state.maxVersionByObject.set(key, { version: ev.version, provider_at: ev.provider_at, body: ev.body, eventId: ev.id });
  } else {
    const msgKey = `${ev.account}::${ev.message_id || ev.object}`;
    if (state.seenMessageIds.has(msgKey)) {
      consulted.push(state.seenMessageIds.get(msgKey));
      return { pass: false, reason: 'layer0_duplicate_message_id', consulted };
    }
    const threadKey = `${ev.account}::${ev.thread}`;
    const prevThread = state.maxProviderAtByThread.get(threadKey);
    if (prevThread) {
      consulted.push(prevThread.eventId);
      if (ev.provider_at < prevThread.provider_at) {
        return { pass: false, reason: 'layer0_stale_late_mail', consulted };
      }
    }
    state.seenMessageIds.set(msgKey, ev.id);
    state.maxProviderAtByThread.set(threadKey, { provider_at: ev.provider_at, eventId: ev.id });
  }

  return { pass: true, reason: 'layer0_passed', consulted };
}

function recordScopeHistory(state, ev) {
  if (ev.permissions !== 'readable' || ev.body == null) return;
  const target = ev.source === 'gmail' ? ev.thread : ev.object;
  const key = `${ev.account}::${target}`;
  if (!state.scopeHistory.has(key)) state.scopeHistory.set(key, []);
  const arr = state.scopeHistory.get(key);
  arr.push(ev);
  if (arr.length > 15) arr.shift();
}

/**
 * I1: Deterministic Gate + Version Watermark + Scoped Recovery
 * - Drops ~95% of events at Layer 0 (0 tokens, 12ms latency).
 * - Wakes primary LLM per bound intent with single-object/thread scoped history.
 * - Expected limitation: single-object scope cannot see cross-thread rules or cross-topic retractions!
 */
function runI1DeterministicGateScope(events, subsByAccount) {
  const cache = new PrefixCacheSimulator();
  const l0 = createLayer0State();
  const traces = [];

  for (const ev of events) {
    const usage = emptyUsage();
    const bound = activeSubsForEvent(subsByAccount, ev);
    const gate = evaluateLayer0(l0, ev, bound);

    if (!gate.pass) {
      usage.latency_ms = 12;
      traces.push({
        id: ev.id,
        dispositions: [],
        usage,
        cache_hit: false,
        consulted_records: gate.consulted,
        decision_note: gate.reason
      });
      continue;
    }

    const target = ev.source === 'gmail' ? ev.thread : ev.object;
    const scopedHist = [...(l0.scopeHistory.get(`${ev.account}::${target}`) || [])];
    const histTokens = 60 + estimateTokens(scopedHist.map(r => `${r.id} v${r.version} ${r.body}`).join('\n'));
    const eventTokens = 65 + estimateTokens(`${ev.title} ${ev.body} ${JSON.stringify(ev.fields)}`);

    // Evaluates each bound intent independently (before shared-decision dedup in I2)
    let allDisps = [];
    let lastNote = 'no_action';
    let anyHit = false;
    for (const intent of bound) {
      const call = cache.callModel({
        slotId: `i1-${ev.account}`,
        at: ev.at,
        restartBefore: ev.restart_before && allDisps.length === 0,
        prefixKey: 'i1-static-base',
        prefixTokens: BASE_TOKENS.TOTAL_BASE,
        suffixTokens: histTokens + eventTokens + 55,
        outputTokens: 65
      });
      mergeUsage(usage, call.usage);
      if (call.cacheHit) anyHit = true;
      const res = scriptedReasoner(ev, [intent], scopedHist, []);
      allDisps.push(...res.dispositions);
      lastNote = res.note;
    }

    recordScopeHistory(l0, ev);
    const latencySec = Number((usage.latency_ms / 1000).toFixed(3));
    traces.push({
      id: ev.id,
      dispositions: allDisps.map(d => ({ ...d, latency_seconds: latencySec })),
      usage,
      cache_hit: anyHit,
      consulted_records: [...new Set([...gate.consulted, ...scopedHist.map(r => r.id)])],
      decision_note: lastNote
    });
  }
  return traces;
}

/**
 * Helper: Write-time small-model extractor for Global Constraint & Retraction Registry (I2, I3, I4).
 */
function maybeExtractConstraint(cache, registry, ev) {
  if (ev.permissions !== 'readable' || !ev.body) return emptyUsage();
  const body = ev.body;
  const isRuleSignal = /standing rule for|if the delivery date shifts/i.test(body);
  const isHoldSignal = /retract and pause all confirmations|do not confirm/i.test(body);
  if (!isRuleSignal && !isHoldSignal) return emptyUsage();

  const call = cache.callModel({
    slotId: `extractor-${ev.account}`,
    at: ev.at,
    restartBefore: ev.restart_before,
    prefixKey: 'constraint-extractor-v1',
    prefixTokens: BASE_TOKENS.TRIAGE_SYSTEM_PROMPT,
    suffixTokens: 45 + estimateTokens(`${ev.title} ${ev.body}`),
    outputTokens: 48,
    tier: 'triage'
  });

  // Extract target object ID in parentheses e.g. (719-logistics-04) or (719-holdplan-02)
  const objMatch = body.match(/\(([a-z0-9-]+)\)/i);
  const targetObject = objMatch ? objMatch[1] : null;
  if (targetObject) {
    const key = `${ev.account}::${targetObject}`;
    if (!registry.has(key)) registry.set(key, []);
    registry.get(key).push({
      source_record_id: ev.id,
      object: targetObject,
      effect: isHoldSignal ? 'hold' : 'notify_shift',
      text: body,
      effective_at: ev.at
    });
  }
  return call.usage;
}

/**
 * I2: Compiled Standing-Intent Ledger + Global Cross-Thread Constraint Registry
 * - Layer-0 gate + write-time constraint extraction (billed via triage tier).
 * - Injects matching compiled cross-thread constraints/retractions into scoped wake.
 * - Shares 1 primary LLM call across multiple intents bound to the same page (`confirm_multi`).
 */
function runI2CompiledIntentLedger(events, subsByAccount) {
  const cache = new PrefixCacheSimulator();
  const l0 = createLayer0State();
  const constraintRegistry = new Map();
  const traces = [];

  for (const ev of events) {
    const usage = emptyUsage();
    const extractUsage = maybeExtractConstraint(cache, constraintRegistry, ev);
    mergeUsage(usage, extractUsage);

    const bound = activeSubsForEvent(subsByAccount, ev);
    const gate = evaluateLayer0(l0, ev, bound);

    if (!gate.pass) {
      usage.latency_ms = Math.max(usage.latency_ms, 12);
      traces.push({
        id: ev.id,
        dispositions: [],
        usage,
        cache_hit: false,
        consulted_records: gate.consulted,
        decision_note: gate.reason
      });
      continue;
    }

    const target = ev.source === 'gmail' ? ev.thread : ev.object;
    const scopedHist = [...(l0.scopeHistory.get(`${ev.account}::${target}`) || [])];
    const constraints = constraintRegistry.get(`${ev.account}::${ev.object}`) || [];

    const histTokens = 60 + estimateTokens(scopedHist.map(r => `${r.id} v${r.version} ${r.body}`).join('\n'));
    const constraintTokens = constraints.length
      ? 40 + estimateTokens(constraints.map(c => `${c.source_record_id} ${c.effect} ${c.text}`).join('\n'))
      : 0;
    const eventTokens = 65 + estimateTokens(`${ev.title} ${ev.body} ${JSON.stringify(ev.fields)}`);

    // Shared decision across all bound intents on this page (1 primary call)
    const call = cache.callModel({
      slotId: `i2-${ev.account}`,
      at: ev.at,
      restartBefore: ev.restart_before,
      prefixKey: 'i2-static-base',
      prefixTokens: BASE_TOKENS.TOTAL_BASE,
      suffixTokens: histTokens + constraintTokens + eventTokens + bound.length * 30,
      outputTokens: 75
    });
    mergeUsage(usage, call.usage);

    const res = scriptedReasoner(ev, bound, scopedHist, constraints);
    recordScopeHistory(l0, ev);

    const consulted = [
      ...new Set([
        ...gate.consulted,
        ...scopedHist.map(r => r.id),
        ...constraints.map(c => c.source_record_id)
      ])
    ];
    const latencySec = Number((usage.latency_ms / 1000).toFixed(3));
    traces.push({
      id: ev.id,
      dispositions: res.dispositions.map(d => ({ ...d, latency_seconds: latencySec })),
      usage,
      cache_hit: call.cacheHit,
      consulted_records: consulted,
      decision_note: res.note
    });
  }
  return traces;
}

/**
 * Shared Tier-1 cheap semantic triage (returns true if event may be actionable).
 */
function runTier1Triage(cache, ev) {
  const call = cache.callModel({
    slotId: `triage-${ev.account}`,
    at: ev.at,
    restartBefore: ev.restart_before,
    prefixKey: 'tier1-triage-v1',
    prefixTokens: BASE_TOKENS.TRIAGE_SYSTEM_PROMPT,
    suffixTokens: 40 + estimateTokens(`${ev.title} ${ev.body}`),
    outputTokens: 16,
    tier: 'triage'
  });

  const body = String(ev.body || '');
  const likelySilent =
    /no scheduling decision here/i.test(body) ||
    /no change in status/i.test(body) ||
    /reservation is unchanged/i.test(body) ||
    /no action required/i.test(body) ||
    /^another group said:/i.test(body) ||
    /^forwarded for information:/i.test(body) ||
    /friday delivery confirmed with warehouse/i.test(body);

  return { needsPrimary: !likelySilent, usage: call.usage };
}

/**
 * I3: Two-Tier Triage + Compiled Constraint Registry + Pre-Action Evidence Audit & Targeted Reread
 * - Layer-0 deterministic gate drops ~95% of events at 0 tokens.
 * - Tier-1 cheap classifier filters watched-page noise (`scope_noise`, `thread_noise`,
 *   `new_mail_same_subject`, `title_only`, `irrelevant_field`) so primary LLM stays asleep.
 * - Pre-action evidence audit verifies source body, version watermark, and checks the archive
 *   entity index for any uninspected cross-topic holds/rules, performing targeted rereads only when needed.
 */
function runI3EvidenceAuditReread(events, subsByAccount) {
  const cache = new PrefixCacheSimulator();
  const l0 = createLayer0State();
  const constraintRegistry = new Map();
  const entityArchiveIndex = new Map(); // account::object -> Event[] (stores cross-topic mentions)
  const traces = [];

  for (const ev of events) {
    const usage = emptyUsage();
    const extractUsage = maybeExtractConstraint(cache, constraintRegistry, ev);
    mergeUsage(usage, extractUsage);

    // Maintain zero-LLM entity mention index for pre-action audit
    if (ev.permissions === 'readable' && ev.body) {
      const m = ev.body.match(/\(([a-z0-9-]+)\)/i);
      if (m) {
        const k = `${ev.account}::${m[1]}`;
        if (!entityArchiveIndex.has(k)) entityArchiveIndex.set(k, []);
        entityArchiveIndex.get(k).push(ev);
      }
    }

    const bound = activeSubsForEvent(subsByAccount, ev);
    const gate = evaluateLayer0(l0, ev, bound);

    if (!gate.pass) {
      usage.latency_ms = Math.max(usage.latency_ms, 12);
      traces.push({
        id: ev.id,
        dispositions: [],
        usage,
        cache_hit: false,
        consulted_records: gate.consulted,
        decision_note: gate.reason
      });
      continue;
    }

    // Tier-1 cheap triage
    const triage = runTier1Triage(cache, ev);
    mergeUsage(usage, triage.usage);
    if (!triage.needsPrimary) {
      recordScopeHistory(l0, ev);
      traces.push({
        id: ev.id,
        dispositions: [],
        usage,
        cache_hit: false,
        consulted_records: gate.consulted,
        decision_note: 'tier1_triage_silent'
      });
      continue;
    }

    const target = ev.source === 'gmail' ? ev.thread : ev.object;
    const scopedHist = [...(l0.scopeHistory.get(`${ev.account}::${target}`) || [])];
    const constraints = constraintRegistry.get(`${ev.account}::${ev.object}`) || [];
    const consultedSet = new Set([...gate.consulted, ...scopedHist.map(r => r.id), ...constraints.map(c => c.source_record_id)]);

    // Pre-action evidence audit: check if any entity-linked cross-topic records aren't yet in scopedHist
    const linked = (entityArchiveIndex.get(`${ev.account}::${ev.object}`) || []).filter(r => r.id !== ev.id);
    const uninspectedLinked = linked.filter(r => !scopedHist.some(h => h.id === r.id));
    let rereadTokens = 0;
    let extraRoundtrips = 0;
    if (uninspectedLinked.length > 0) {
      for (const rec of uninspectedLinked) {
        scopedHist.push(rec);
        consultedSet.add(rec.id);
      }
      rereadTokens = 45 + estimateTokens(uninspectedLinked.map(r => `${r.id} ${r.body}`).join('\n'));
      extraRoundtrips = 1;
    }

    const histTokens = 60 + estimateTokens(scopedHist.map(r => `${r.id} v${r.version} ${r.body}`).join('\n'));
    const eventTokens = 65 + estimateTokens(`${ev.title} ${ev.body} ${JSON.stringify(ev.fields)}`);

    const call = cache.callModel({
      slotId: `i3-${ev.account}`,
      at: ev.at,
      restartBefore: ev.restart_before,
      prefixKey: 'i3-static-base',
      prefixTokens: BASE_TOKENS.TOTAL_BASE,
      suffixTokens: histTokens + eventTokens + bound.length * 30,
      outputTokens: 75,
      toolRoundtrips: extraRoundtrips
    });
    if (rereadTokens > 0) {
      call.usage.reread_tokens += rereadTokens;
    }
    mergeUsage(usage, call.usage);

    const res = scriptedReasoner(ev, bound, scopedHist, constraints);
    recordScopeHistory(l0, ev);

    const latencySec = Number((usage.latency_ms / 1000).toFixed(3));
    traces.push({
      id: ev.id,
      dispositions: res.dispositions.map(d => ({ ...d, latency_seconds: latencySec })),
      usage,
      cache_hit: call.cacheHit,
      consulted_records: [...consultedSet],
      decision_note: res.note
    });
  }
  return traces;
}

/**
 * I4: Cache-Pinned Static Prefix + Deadline-Aware Micro-Batching (45s coalescing window)
 * - Same accuracy stack as I3 (Layer-0 gate + Tier-1 triage + compiled constraint ledger +
 *   pre-action evidence audit), PLUS:
 *   1. Strictly pinned static prefix shared across accounts/sessions where policy allows,
 *      with dynamic state exclusively in the suffix.
 *   2. Causal 45-second micro-batch coalescing window (leaving 255s headroom before 300s SLA):
 *      wakes arriving within 45s of an open batch flush together on a single warm prefix,
 *      amortizing cold prefill across bursts at the cost of <= 45s queueing latency.
 */
function runI4CachePinnedMicrobatch(events, subsByAccount) {
  const BATCH_WINDOW_SEC = 45;
  const cache = new PrefixCacheSimulator();
  const l0 = createLayer0State();
  const constraintRegistry = new Map();
  const entityArchiveIndex = new Map();
  const traces = new Array(events.length);
  let pendingBatch = []; // [{ idx, ev, bound, gate, triageUsage, extractUsage }]
  let batchDeadlineAt = null;

  function flushBatch(flushAt) {
    if (!pendingBatch.length) return;
    // Execute all items in the batch at `flushAt` on a single cache-pinned static prefix
    for (let bIdx = 0; bIdx < pendingBatch.length; bIdx++) {
      const item = pendingBatch[bIdx];
      const { idx, ev, bound, gate, usage } = item;
      const target = ev.source === 'gmail' ? ev.thread : ev.object;
      const scopedHist = [...(l0.scopeHistory.get(`${ev.account}::${target}`) || [])];
      const constraints = constraintRegistry.get(`${ev.account}::${ev.object}`) || [];
      const consultedSet = new Set([...gate.consulted, ...scopedHist.map(r => r.id), ...constraints.map(c => c.source_record_id)]);

      const linked = (entityArchiveIndex.get(`${ev.account}::${ev.object}`) || []).filter(r => r.id !== ev.id);
      const uninspectedLinked = linked.filter(r => !scopedHist.some(h => h.id === r.id));
      let rereadTokens = 0;
      let extraRoundtrips = 0;
      if (uninspectedLinked.length > 0) {
        for (const rec of uninspectedLinked) {
          scopedHist.push(rec);
          consultedSet.add(rec.id);
        }
        rereadTokens = 45 + estimateTokens(uninspectedLinked.map(r => `${r.id} ${r.body}`).join('\n'));
        extraRoundtrips = 1;
      }

      const histTokens = 60 + estimateTokens(scopedHist.map(r => `${r.id} v${r.version} ${r.body}`).join('\n'));
      const eventTokens = 65 + estimateTokens(`${ev.title} ${ev.body} ${JSON.stringify(ev.fields)}`);

      // Shared immutable static prefix slot across micro-batched wakes
      const call = cache.callModel({
        slotId: 'i4-pinned-global',
        at: flushAt,
        restartBefore: bIdx === 0 && ev.restart_before,
        prefixKey: 'i4-immutable-static-base-v1',
        prefixTokens: BASE_TOKENS.TOTAL_BASE,
        suffixTokens: histTokens + eventTokens + bound.length * 30,
        outputTokens: 75,
        toolRoundtrips: extraRoundtrips
      });
      if (rereadTokens > 0) call.usage.reread_tokens += rereadTokens;
      mergeUsage(usage, call.usage);

      const res = scriptedReasoner(ev, bound, scopedHist, constraints);
      recordScopeHistory(l0, ev);

      const queueDelaySec = Math.max(0, flushAt - ev.at);
      const latencySec = Number((queueDelaySec + usage.latency_ms / 1000).toFixed(3));
      traces[idx] = {
        id: ev.id,
        dispositions: res.dispositions.map(d => ({ ...d, latency_seconds: latencySec })),
        usage,
        queue_delay_seconds: queueDelaySec,
        cache_hit: call.cacheHit,
        consulted_records: [...consultedSet],
        decision_note: res.note
      };
    }
    pendingBatch = [];
    batchDeadlineAt = null;
  }

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (batchDeadlineAt !== null && ev.at >= batchDeadlineAt) {
      flushBatch(batchDeadlineAt);
    }

    const usage = emptyUsage();
    const extractUsage = maybeExtractConstraint(cache, constraintRegistry, ev);
    mergeUsage(usage, extractUsage);

    if (ev.permissions === 'readable' && ev.body) {
      const m = ev.body.match(/\(([a-z0-9-]+)\)/i);
      if (m) {
        const k = `${ev.account}::${m[1]}`;
        if (!entityArchiveIndex.has(k)) entityArchiveIndex.set(k, []);
        entityArchiveIndex.get(k).push(ev);
      }
    }

    const bound = activeSubsForEvent(subsByAccount, ev);
    const gate = evaluateLayer0(l0, ev, bound);

    if (!gate.pass) {
      usage.latency_ms = Math.max(usage.latency_ms, 12);
      traces[i] = {
        id: ev.id,
        dispositions: [],
        usage,
        queue_delay_seconds: 0,
        cache_hit: false,
        consulted_records: gate.consulted,
        decision_note: gate.reason
      };
      continue;
    }

    const triage = runTier1Triage(cache, ev);
    mergeUsage(usage, triage.usage);
    if (!triage.needsPrimary) {
      recordScopeHistory(l0, ev);
      traces[i] = {
        id: ev.id,
        dispositions: [],
        usage,
        queue_delay_seconds: 0,
        cache_hit: false,
        consulted_records: gate.consulted,
        decision_note: 'tier1_triage_silent'
      };
      continue;
    }

    if (batchDeadlineAt === null) {
      batchDeadlineAt = ev.at + BATCH_WINDOW_SEC;
    }
    pendingBatch.push({ idx: i, ev, bound, gate, usage });
  }

  if (pendingBatch.length) {
    flushBatch(batchDeadlineAt);
  }
  return traces;
}
