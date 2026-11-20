#!/usr/bin/env node
/**
 * Runs the complete real RSI progression (v1 -> v2 -> v3) on all 530 real
 * executable worlds twice to verify byte-for-byte determinism, and writes
 * `rsi_progression.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { evaluateEngine } from './harness.mjs';
import * as v1 from './engine-v1.mjs';
import * as v2 from './engine-v2.mjs';
import * as v3 from './engine-v3.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const worlds = JSON.parse(fs.readFileSync(path.join(__dirname, 'worlds-500.json'), 'utf8'));

function runAll() {
  return {
    schema_version: '1.0.0',
    worlds_total: worlds.length,
    iterations: [
      evaluateEngine(v1.ENGINE_NAME, v1.runWorld, worlds),
      evaluateEngine(v2.ENGINE_NAME, v2.runWorld, worlds),
      evaluateEngine(v3.ENGINE_NAME, v3.runWorld, worlds)
    ]
  };
}

const r1 = JSON.stringify(runAll(), null, 2) + '\n';
const r2 = JSON.stringify(runAll(), null, 2) + '\n';
const h1 = crypto.createHash('sha256').update(r1).digest('hex');
const h2 = crypto.createHash('sha256').update(r2).digest('hex');
if (h1 !== h2) throw new Error('Real RSI determinism check failed!');

fs.writeFileSync(path.join(__dirname, 'rsi_progression.json'), r1, 'utf8');
const parsed = JSON.parse(r1);
console.log(JSON.stringify({ determinism_verified: true, sha256: h1 }, null, 2));
console.log('\n=== REAL EXECUTABLE RSI PROGRESSION (530 REAL WORLDS) ===');
for (const it of parsed.iterations) {
  console.log(
    `${it.engine.padEnd(26)} | pass=${String(it.passed).padStart(3)}/530 (${(it.pass_rate * 100).toFixed(2)}%) | tokens=${String(it.total_tokens).padStart(7)} | cost=$${it.total_cost_usd.toFixed(6)} | $/pass=$${it.cost_per_passed_usd} | primary=${String(it.primary_calls).padStart(3)} | triage=${String(it.triage_calls).padStart(3)}`
  );
}
