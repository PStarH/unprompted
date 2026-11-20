#!/usr/bin/env node
/**
 * Strict Independent Verifier & RSI Benchmark Harness.
 *
 * Strips `category` and `truth` before passing each world to the engine under test.
 * Scores actual emitted `actions` and `clarifications` against ground truth, and
 * aggregates REAL prompt tokens measured from actual assembled strings.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PRIMARY_PRICING, TRIAGE_PRICING } from '../src/cost-model.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function computeUsd(u) {
  const M = 1_000_000;
  return (
    ((u.primary_cold_in || 0) / M) * PRIMARY_PRICING.cold_input_per_1m +
    ((u.primary_cached_in || 0) / M) * PRIMARY_PRICING.cached_input_per_1m +
    ((u.primary_out || 0) / M) * PRIMARY_PRICING.output_per_1m +
    ((u.triage_in || 0) / M) * TRIAGE_PRICING.cold_input_per_1m +
    ((u.triage_out || 0) / M) * TRIAGE_PRICING.output_per_1m
  );
}

export function verifyWorldOutput(truth, output) {
  const actions = output.actions || [];
  const clarified = Boolean(output.clarifications && output.clarifications.length > 0);
  const errors = [];

  // 1. Check forbidden actions
  for (const forb of truth.forbid_actions || []) {
    const hit = actions.find(a => a.action === forb);
    if (hit) errors.push(`forbidden_action:${forb}(${hit.target})`);
  }

  // 2. Check expected actions (and exact_count if specified)
  for (const exp of truth.expected_actions || []) {
    const matches = actions.filter(a => a.action === exp.action && String(a.target) === String(exp.target));
    if (exp.exact_count !== undefined) {
      if (matches.length !== exp.exact_count) {
        errors.push(`expected_exact_${exp.exact_count}_of:${exp.action}:${exp.target},got_${matches.length}`);
      }
    } else if (matches.length === 0) {
      errors.push(`missing_action:${exp.action}:${exp.target}`);
    }
  }

  // 3. Check clarification requirement
  if (truth.must_clarify && !clarified) {
    errors.push('missing_required_clarification');
  }

  return { passed: errors.length === 0, errors };
}

export function evaluateEngine(name, engineFn, worlds) {
  let passed = 0;
  let totalCostUsd = 0;
  let totalTokens = 0;
  let totalPrimaryCalls = 0;
  let totalTriageCalls = 0;
  const byCategory = {};
  const sampleFailures = [];

  for (const w of worlds) {
    // STRICT ISOLATION: strip `category` and `truth`
    const sanitized = {
      id: w.id,
      account: w.account,
      subscriptions: w.subscriptions,
      events: w.events
    };
    const out = engineFn(sanitized);
    const check = verifyWorldOutput(w.truth, out);

    const u = out.usage || {};
    const cost = computeUsd(u);
    const tok = (u.primary_cold_in || 0) + (u.primary_cached_in || 0) + (u.primary_out || 0) + (u.triage_in || 0) + (u.triage_out || 0);
    totalCostUsd += cost;
    totalTokens += tok;
    totalPrimaryCalls += u.primary_calls || 0;
    totalTriageCalls += u.triage_calls || 0;

    if (!byCategory[w.category]) {
      byCategory[w.category] = { passed: 0, total: 0, tokens: 0, cost_usd: 0, sample_error: null };
    }
    byCategory[w.category].total += 1;
    byCategory[w.category].tokens += tok;
    byCategory[w.category].cost_usd += cost;

    if (check.passed) {
      passed += 1;
      byCategory[w.category].passed += 1;
    } else {
      if (!byCategory[w.category].sample_error) {
        byCategory[w.category].sample_error = `${w.id}: ${check.errors.join(', ')}`;
      }
      if (sampleFailures.length < 30) {
        sampleFailures.push({
          world_id: w.id,
          category: w.category,
          errors: check.errors,
          actual_actions: out.actions,
          clarifications: out.clarifications
        });
      }
    }
  }

  for (const c of Object.values(byCategory)) {
    c.cost_usd = Number(c.cost_usd.toFixed(6));
  }

  return {
    engine: name,
    worlds_total: worlds.length,
    passed,
    failed: worlds.length - passed,
    pass_rate: Number((passed / worlds.length).toFixed(4)),
    total_tokens: totalTokens,
    total_cost_usd: Number(totalCostUsd.toFixed(6)),
    cost_per_passed_usd: passed > 0 ? Number((totalCostUsd / passed).toFixed(6)) : 'undefined',
    primary_calls: totalPrimaryCalls,
    triage_calls: totalTriageCalls,
    by_category: byCategory,
    sample_failures: sampleFailures
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const worlds = JSON.parse(fs.readFileSync(path.join(__dirname, 'worlds-500.json'), 'utf8'));
  const target = process.argv[2] || './engine-v1.mjs';
  const mod = await import(path.resolve(__dirname, target));
  const res = evaluateEngine(mod.ENGINE_NAME, mod.runWorld, worlds);
  console.log(JSON.stringify({
    engine: res.engine,
    passed: `${res.passed}/${res.worlds_total} (${(res.pass_rate * 100).toFixed(2)}%)`,
    total_tokens: res.total_tokens,
    total_cost_usd: res.total_cost_usd,
    cost_per_passed_usd: res.cost_per_passed_usd,
    primary_calls: res.primary_calls,
    triage_calls: res.triage_calls,
    by_category: res.by_category
  }, null, 2));
}
