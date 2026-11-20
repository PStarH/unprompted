/**
 * Deterministic scoring and metrics calculator aligned with
 * src/durable/activation-metrics.js and prior notion-email-benchmark/score.py.
 */

import {
  computeCostUsd,
  computeAnthropicSensitivityUsd,
  emptyUsage,
  mergeUsage,
  totalTokensOf
} from './cost-model.mjs';

function percentile(sortedArr, p) {
  if (!sortedArr.length) return 0;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.ceil((p / 100) * sortedArr.length) - 1));
  return sortedArr[idx];
}

function dispKey(d) {
  return `${d.intent}::${d.action}`;
}

export function scoreRun(armId, events, labelsById, traces) {
  const aggregate = emptyUsage();
  const latenciesMs = [];
  const positiveLatenciesMs = [];
  const perEventTokens = [];

  let expectedDispositionsTotal = 0;
  let onTimeCorrect = 0;
  let lateCorrect = 0;
  let missedTriggers = 0;
  let falseTriggers = 0;
  let duplicateTriggers = 0;
  let silentEvents = 0;
  let silentCorrect = 0;
  let requiredRecordsChecks = 0;
  let requiredRecordsCovered = 0;

  const byLayer = {};
  const byCase = {};
  const failures = [];

  function ensureBucket(map, key) {
    if (!map[key]) {
      map[key] = {
        events: 0,
        expected_dispositions: 0,
        on_time_correct: 0,
        late_correct: 0,
        missed_triggers: 0,
        false_triggers: 0,
        duplicate_triggers: 0,
        total_tokens: 0,
        total_cost_usd: 0
      };
    }
    return map[key];
  }

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const label = labelsById.get(ev.id);
    const trace = traces[i];
    if (!label || !trace || trace.id !== ev.id) {
      throw new Error(`Misaligned trace at index ${i} for ${ev.id}`);
    }

    mergeUsage(aggregate, trace.usage);
    const evTokens = totalTokensOf(trace.usage);
    const evCost = computeCostUsd(trace.usage);
    const evLatencyMs = trace.usage.latency_ms + (trace.queue_delay_seconds || 0) * 1000;
    latenciesMs.push(evLatencyMs);
    perEventTokens.push(evTokens);

    const layerBucket = ensureBucket(byLayer, label.corpus_layer);
    const caseBucket = ensureBucket(byCase, label.case);
    layerBucket.events += 1;
    caseBucket.events += 1;
    layerBucket.total_tokens += evTokens;
    caseBucket.total_tokens += evTokens;
    layerBucket.total_cost_usd += evCost;
    caseBucket.total_cost_usd += evCost;

    const expectedMap = new Map();
    for (const d of label.expected_dispositions) {
      expectedMap.set(dispKey(d), d);
    }

    const actualMap = new Map();
    for (const d of trace.dispositions) {
      const k = dispKey(d);
      if (!actualMap.has(k)) actualMap.set(k, []);
      actualMap.get(k).push(d);
    }

    expectedDispositionsTotal += expectedMap.size;
    layerBucket.expected_dispositions += expectedMap.size;
    caseBucket.expected_dispositions += expectedMap.size;

    if (expectedMap.size === 0) {
      silentEvents += 1;
      if (trace.dispositions.length === 0) silentCorrect += 1;
    }

    // Evidence coverage check on events with required_records
    if (label.required_records && label.required_records.length > 0) {
      requiredRecordsChecks += 1;
      const consulted = new Set(trace.consulted_records || []);
      const allFound = label.required_records.every(r => consulted.has(r));
      if (allFound) requiredRecordsCovered += 1;
    }

    let evMissed = 0;
    let evLate = 0;
    let evFalse = 0;
    let evDup = 0;

    // Score expected dispositions
    for (const [k, exp] of expectedMap.entries()) {
      const matches = actualMap.get(k) || [];
      if (matches.length === 0) {
        missedTriggers += 1;
        evMissed += 1;
      } else {
        if (matches.length > 1) {
          const dups = matches.length - 1;
          duplicateTriggers += dups;
          evDup += dups;
        }
        const firstLatencySec = Math.min(...matches.map(m => m.latency_seconds));
        positiveLatenciesMs.push(Math.round(firstLatencySec * 1000));
        if (firstLatencySec <= exp.deadline_seconds) {
          onTimeCorrect += 1;
          layerBucket.on_time_correct += 1;
          caseBucket.on_time_correct += 1;
        } else {
          lateCorrect += 1;
          missedTriggers += 1; // Pre-registered: FN includes late (>300s)
          evLate += 1;
          evMissed += 1;
          layerBucket.late_correct += 1;
          caseBucket.late_correct += 1;
        }
      }
    }

    // Score unexpected (false) dispositions
    for (const [k, matches] of actualMap.entries()) {
      if (!expectedMap.has(k)) {
        falseTriggers += matches.length;
        evFalse += matches.length;
      }
    }

    layerBucket.missed_triggers += evMissed;
    caseBucket.missed_triggers += evMissed;
    layerBucket.false_triggers += evFalse;
    caseBucket.false_triggers += evFalse;
    layerBucket.duplicate_triggers += evDup;
    caseBucket.duplicate_triggers += evDup;

    if (evMissed > 0 || evFalse > 0 || evDup > 0) {
      const consulted = new Set(trace.consulted_records || []);
      const missingRecords = (label.required_records || []).filter(r => !consulted.has(r));
      failures.push({
        event_id: ev.id,
        day: ev.day,
        source: ev.source,
        case: label.case,
        corpus_layer: label.corpus_layer,
        missed: evMissed,
        late: evLate,
        false_triggers: evFalse,
        duplicates: evDup,
        expected: label.expected_dispositions.map(d => `${d.intent}:${d.action}`),
        actual: trace.dispositions.map(d => `${d.intent}:${d.action}`),
        missing_required_records: missingRecords,
        reason: trace.decision_note || 'unclassified'
      });
    }
  }

  latenciesMs.sort((a, b) => a - b);
  positiveLatenciesMs.sort((a, b) => a - b);
  perEventTokens.sort((a, b) => a - b);

  const totalCostUsd = computeCostUsd(aggregate);
  const anthropicSensitivityUsd = computeAnthropicSensitivityUsd(aggregate);
  const totalTokens = totalTokensOf(aggregate);
  const nEvents = events.length;
  const per1k = v => Number(((v * 1000) / nEvents).toFixed(2));

  const totalTriggered = onTimeCorrect + lateCorrect + falseTriggers + duplicateTriggers;
  const precision = totalTriggered > 0 ? Number((onTimeCorrect / totalTriggered).toFixed(4)) : 1;
  const recall = expectedDispositionsTotal > 0 ? Number((onTimeCorrect / expectedDispositionsTotal).toFixed(4)) : 1;
  const f1 = (precision + recall) > 0 ? Number(((2 * precision * recall) / (precision + recall)).toFixed(4)) : 0;

  const totalInput = aggregate.cold_input_tokens + aggregate.cached_input_tokens;
  const cacheHitRate = totalInput > 0 ? Number((aggregate.cached_input_tokens / totalInput).toFixed(4)) : 0;
  const evidenceCoverageRate = requiredRecordsChecks > 0 ? Number((requiredRecordsCovered / requiredRecordsChecks).toFixed(4)) : 1;

  // Primary metric: undefined (serialized as null + string note) if denominator is 0
  const costPerOnTime = onTimeCorrect > 0 ? Number((totalCostUsd / onTimeCorrect).toFixed(6)) : undefined;
  const anthropicPerOnTime = onTimeCorrect > 0 ? Number((anthropicSensitivityUsd / onTimeCorrect).toFixed(6)) : undefined;

  for (const b of Object.values(byLayer)) {
    b.total_cost_usd = Number(b.total_cost_usd.toFixed(6));
    b.cost_per_on_time_correct_usd = b.on_time_correct > 0 ? Number((b.total_cost_usd / b.on_time_correct).toFixed(6)) : null;
  }
  for (const b of Object.values(byCase)) {
    b.total_cost_usd = Number(b.total_cost_usd.toFixed(6));
  }

  return {
    arm_id: armId,
    events_total: nEvents,
    expected_dispositions: expectedDispositionsTotal,
    on_time_correct: onTimeCorrect,
    late_correct: lateCorrect,
    missed_triggers: missedTriggers,
    false_triggers: falseTriggers,
    duplicate_triggers: duplicateTriggers,
    silent_events: silentEvents,
    silent_correct: silentCorrect,
    precision,
    recall,
    f1,
    primary_metric: {
      cost_per_on_time_correct_usd: costPerOnTime === undefined ? 'undefined' : costPerOnTime,
      anthropic_sensitivity_per_on_time_usd: anthropicPerOnTime === undefined ? 'undefined' : anthropicPerOnTime
    },
    total_cost_usd: Number(totalCostUsd.toFixed(6)),
    anthropic_sensitivity_total_usd: anthropicSensitivityUsd,
    total_tokens: totalTokens,
    tokens_per_1k_events: {
      total: per1k(totalTokens),
      cold_input: per1k(aggregate.cold_input_tokens),
      cached_input: per1k(aggregate.cached_input_tokens),
      output: per1k(aggregate.output_tokens),
      retrieval: per1k(aggregate.retrieval_tokens),
      write: per1k(aggregate.write_tokens),
      reread: per1k(aggregate.reread_tokens),
      retry: per1k(aggregate.retry_tokens),
      triage_total: per1k(aggregate.triage_cold_input_tokens + aggregate.triage_cached_input_tokens + aggregate.triage_output_tokens)
    },
    usage_totals: aggregate,
    cache_hit_rate: cacheHitRate,
    evidence_coverage_rate: evidenceCoverageRate,
    latency_ms: {
      all_events_p50: percentile(latenciesMs, 50),
      all_events_p95: percentile(latenciesMs, 95),
      all_events_p99: percentile(latenciesMs, 99),
      all_events_max: latenciesMs[latenciesMs.length - 1] || 0,
      positive_p50: percentile(positiveLatenciesMs, 50),
      positive_p95: percentile(positiveLatenciesMs, 95),
      positive_max: positiveLatenciesMs[positiveLatenciesMs.length - 1] || 0
    },
    tokens_per_event_dist: {
      p50: percentile(perEventTokens, 50),
      p95: percentile(perEventTokens, 95),
      p99: percentile(perEventTokens, 99),
      max: perEventTokens[perEventTokens.length - 1] || 0
    },
    by_layer: byLayer,
    by_case: byCase,
    failure_count: failures.length,
    failure_samples: failures.slice(0, 60)
  };
}
