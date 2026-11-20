#!/usr/bin/env node
/**
 * Runs the full 7-arm 180-day activation benchmark deterministically,
 * writes per-arm JSON outputs into activation_improvement/runs/,
 * and optionally verifies byte-for-byte determinism across two independent runs.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ARM_IDS, runArm } from './strategies.mjs';
import { scoreRun } from './metrics.mjs';
import {
  PRICING_VERSION,
  PRIMARY_PRICING,
  TRIAGE_PRICING,
  ANTHROPIC_SENSITIVITY_PRICING,
  computeCostUsd,
  totalTokensOf
} from './cost-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CORPUS_DIR = path.join(ROOT, 'corpus');
const RUNS_DIR = path.join(ROOT, 'runs');

function readJsonl(filePath) {
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function sha256(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function executeMatrix(events, labelsById, subscriptions) {
  const outputs = {};
  for (const armId of ARM_IDS) {
    const traces = runArm(armId, events, subscriptions);
    const summary = scoreRun(armId, events, labelsById, traces);
    const compactEvents = traces.map(t => ({
      id: t.id,
      dispositions: t.dispositions,
      tokens: totalTokensOf(t.usage),
      cold_in: t.usage.cold_input_tokens,
      cached_in: t.usage.cached_input_tokens,
      out: t.usage.output_tokens,
      write: t.usage.write_tokens,
      retrieval: t.usage.retrieval_tokens,
      reread: t.usage.reread_tokens,
      triage: t.usage.triage_cold_input_tokens + t.usage.triage_cached_input_tokens + t.usage.triage_output_tokens,
      cost_usd: computeCostUsd(t.usage),
      latency_ms: t.usage.latency_ms + (t.queue_delay_seconds || 0) * 1000,
      cache_hit: t.cache_hit,
      note: t.decision_note
    }));
    const payload = {
      schema_version: '1.0.0',
      pricing_version: PRICING_VERSION,
      pricing: {
        primary: PRIMARY_PRICING,
        triage: TRIAGE_PRICING,
        anthropic_sensitivity: ANTHROPIC_SENSITIVITY_PRICING
      },
      summary,
      events: compactEvents
    };
    outputs[armId] = JSON.stringify(payload, null, 2) + '\n';
  }
  return outputs;
}

function main() {
  const verifyDeterminism = process.argv.includes('--verify-determinism');
  const events = readJsonl(path.join(CORPUS_DIR, 'events.jsonl'));
  const labels = readJsonl(path.join(CORPUS_DIR, 'labels.jsonl'));
  const subscriptions = readJsonl(path.join(CORPUS_DIR, 'subscriptions.jsonl'));
  const labelsById = new Map(labels.map(l => [l.id, l]));

  fs.mkdirSync(RUNS_DIR, { recursive: true });

  const run1 = executeMatrix(events, labelsById, subscriptions);
  const checksums = {};

  for (const armId of ARM_IDS) {
    const outPath = path.join(RUNS_DIR, `${armId}.json`);
    fs.writeFileSync(outPath, run1[armId], 'utf8');
    checksums[armId] = sha256(run1[armId]);
  }

  let determinismVerified = null;
  if (verifyDeterminism) {
    const run2 = executeMatrix(events, labelsById, subscriptions);
    for (const armId of ARM_IDS) {
      const h2 = sha256(run2[armId]);
      if (h2 !== checksums[armId]) {
        throw new Error(`Determinism check FAILED for ${armId}: ${checksums[armId]} !== ${h2}`);
      }
    }
    determinismVerified = true;
  }

  const summaryTable = ARM_IDS.map(armId => {
    const parsed = JSON.parse(run1[armId]).summary;
    return {
      arm_id: armId,
      cost_per_on_time_usd: parsed.primary_metric.cost_per_on_time_correct_usd,
      total_cost_usd: parsed.total_cost_usd,
      on_time_correct: parsed.on_time_correct,
      missed: parsed.missed_triggers,
      false_triggers: parsed.false_triggers,
      duplicates: parsed.duplicate_triggers,
      tokens_per_1k: parsed.tokens_per_1k_events.total,
      cache_hit_rate: parsed.cache_hit_rate,
      p95_latency_ms: parsed.latency_ms.all_events_p95,
      sha256: checksums[armId]
    };
  });

  const indexPayload = {
    pricing_version: PRICING_VERSION,
    determinism_verified: determinismVerified,
    arms: summaryTable
  };
  fs.writeFileSync(path.join(RUNS_DIR, 'summary.json'), JSON.stringify(indexPayload, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(indexPayload, null, 2));
}

main();
