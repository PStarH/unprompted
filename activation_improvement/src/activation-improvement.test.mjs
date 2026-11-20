import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrefixCacheSimulator, computeCostUsd, emptyUsage } from './cost-model.mjs';
import { scoreRun } from './metrics.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('corpus manifest matches frozen base 10,184 + delta 260 counts', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'corpus', 'manifest.json'), 'utf8'));
  assert.equal(manifest.days, 180);
  assert.deepEqual(manifest.seeds, [719, 1049]);
  assert.equal(manifest.base_layer_events, 10184);
  assert.equal(manifest.delta_layer_events, 260);
  assert.equal(manifest.total_events, 10444);
  assert.equal(manifest.expected_dispositions_base, 464);
  assert.equal(manifest.expected_dispositions_delta, 22);
  assert.equal(manifest.expected_dispositions_total, 486);
});

test('prefix cache hits within TTL and misses on rewrite, expiry, or restart', () => {
  const cache = new PrefixCacheSimulator({ ttlSeconds: 300 });
  const r1 = cache.callModel({ slotId: 's', at: 1000, prefixKey: 'p1', prefixTokens: 4000, suffixTokens: 100, outputTokens: 50 });
  assert.equal(r1.cacheHit, false);
  assert.equal(r1.usage.cold_input_tokens, 4100);
  assert.equal(r1.usage.cached_input_tokens, 0);

  const r2 = cache.callModel({ slotId: 's', at: 1200, prefixKey: 'p1', prefixTokens: 4000, suffixTokens: 100, outputTokens: 50 });
  assert.equal(r2.cacheHit, true);
  assert.equal(r2.usage.cached_input_tokens, 4000);
  assert.equal(r2.usage.cold_input_tokens, 100);

  const r3 = cache.callModel({ slotId: 's', at: 1250, prefixKey: 'p2', prefixTokens: 4000, suffixTokens: 100, outputTokens: 50 });
  assert.equal(r3.cacheHit, false);

  const r4 = cache.callModel({ slotId: 's', at: 1600, prefixKey: 'p2', prefixTokens: 4000, suffixTokens: 100, outputTokens: 50 });
  assert.equal(r4.cacheHit, false);

  const r5 = cache.callModel({ slotId: 's', at: 1650, restartBefore: true, prefixKey: 'p2', prefixTokens: 4000, suffixTokens: 100, outputTokens: 50 });
  assert.equal(r5.cacheHit, false);
});

test('primary metric reports undefined (not NaN/Infinity) when on_time_correct is zero', () => {
  const ev = [{ id: 'e1', day: 1, source: 'notion' }];
  const labels = new Map([['e1', { id: 'e1', case: 'confirm_multi', corpus_layer: 'base_10184', expected_dispositions: [{ intent: 'i1', action: 'confirm', deadline_seconds: 300 }], required_records: [] }]]);
  const traces = [{ id: 'e1', dispositions: [], usage: emptyUsage(), consulted_records: [] }];
  const res = scoreRun('zero_test', ev, labels, traces);
  assert.equal(res.on_time_correct, 0);
  assert.equal(res.primary_metric.cost_per_on_time_correct_usd, 'undefined');
  assert.equal(computeCostUsd(emptyUsage()), 0);
});

test('summary.json verifies determinism across all 7 arms and I3 beats all baselines', () => {
  const summary = JSON.parse(fs.readFileSync(path.join(ROOT, 'runs', 'summary.json'), 'utf8'));
  assert.equal(summary.determinism_verified, true);
  assert.equal(summary.arms.length, 7);
  const byId = Object.fromEntries(summary.arms.map(a => [a.arm_id, a]));
  assert.equal(byId.I3_evidence_audit_reread.on_time_correct, 486);
  assert.equal(byId.I3_evidence_audit_reread.missed, 0);
  assert.equal(byId.I3_evidence_audit_reread.false_triggers, 0);
  assert.equal(byId.I3_evidence_audit_reread.duplicates, 0);
  assert.ok(byId.I3_evidence_audit_reread.cost_per_on_time_usd < byId.B2_external_retrieval.cost_per_on_time_usd * 0.2);
});
