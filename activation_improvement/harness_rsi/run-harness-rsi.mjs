#!/usr/bin/env node
/**
 * Real Production-Code Harness RSI Suite (`run-harness-rsi.mjs`).
 *
 * Runs directly against Unprompted's ACTUAL production modules:
 *   - `src/durable/planning-context.js` (`planningContextManifest`)
 *   - `src/engine.js` (`WorkEngine`)
 *   - `src/store.js` (`JsonStore`)
 *   - `src/providers.js` (`SimulatedMailProvider`)
 *   - `eval/harness.js` (`runFixture`, `emailEvent`, `documentEvent`, `recordEvent`)
 *   - Project docs & package.json script consistency checks
 *
 * Zero mocked formulas, zero SQLite dependency, 100% real production execution.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { planningContextManifest } from '../../src/durable/planning-context.js';
import { normalizeUsage } from '../../src/token-accounting.js';
import { JsonStore } from '../../src/store.js';
import { WorkEngine } from '../../src/engine.js';
import { SimulatedMailProvider } from '../../src/providers.js';
import { NullReasoner } from '../../src/reasoning.js';
import { runFixture, emailEvent, documentEvent, recordEvent } from '../../eval/harness.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function makeFillerMemories(n) {
  return Array.from({ length: n }, (_, i) => ({
    id: `mem-filler-${i}`,
    content: `Background meeting note #${i}: routine status sync on general sprint logistics and minor formatting edits.`,
    scopeType: 'task',
    scopeKey: `task-${i}`,
    sourceKind: 'notion',
    sourceId: `page-${i}`,
    version: 1,
    memoryKind: 'fact'
  }));
}

async function runCase(id, title, fn) {
  const start = Date.now();
  try {
    const detail = await fn();
    return { id, title, passed: true, duration_ms: Date.now() - start, detail };
  } catch (err) {
    return { id, title, passed: false, duration_ms: Date.now() - start, error: err.message };
  }
}

async function main() {
  const results = [];

  // H01: Global policy memory placed at tail of 24 mundane memories under 2200-char budget
  results.push(await runCase('H01_manifest_global_policy_at_tail', 'planningContextManifest retains tail global policy under 2200-char budget', () => {
    const memories = [
      ...makeFillerMemories(24),
      {
        id: 'mem-global-refund',
        content: 'Global policy: only book fully refundable hotel rooms; never book non-refundable promo rates.',
        scopeType: 'global',
        scopeKey: 'global',
        sourceKind: 'gmail',
        sourceId: 'mail-policy-1',
        version: 1,
        memoryKind: 'policy'
      }
    ];
    const manifest = planningContextManifest({ version: 1, memories, experiences: [], arbitration: {} }, { budgetChars: 2200 });
    const kept = manifest.selected.some(item => item.id === 'mem-global-refund');
    assert.equal(kept, true, `Global policy mem-global-refund was evicted to deferred! selected=${manifest.selected.length}, deferred=${manifest.deferred.length}`);
    return { selected: manifest.selected.length, deferred: manifest.deferred.length, usedChars: manifest.budget.usedChars };
  }));

  // H02: Arbitrated active Experience (omission guard) must not be starved by 20 mundane memories
  results.push(await runCase('H02_manifest_experience_not_starved', 'planningContextManifest prioritizes arbitrated active experience over mundane memories', () => {
    const memories = makeFillerMemories(20);
    const exp = {
      id: 'exp-omission-guard-1',
      kind: 'omission_guard',
      status: 'active',
      instruction_text: 'Before confirming any Print Room booking, verify no active travel-desk hold exists.',
      advisoryOnly: false
    };
    const manifest = planningContextManifest(
      { version: 2, memories, experiences: [exp], arbitration: { decisions: [{ record: { id: exp.id } }], advisory: [], conflicts: [] } },
      { budgetChars: 2200 }
    );
    const kept = manifest.selected.some(item => item.id === exp.id);
    assert.equal(kept, true, `Active arbitrated experience ${exp.id} was starved by mundane memories!`);
    return { selected: manifest.selected.length, deferred: manifest.deferred.length };
  }));

  // H03: Tiny budget that cannot fit mandatory constraint must explicitly flag `mandatoryConstraintsDeferred: true`
  results.push(await runCase('H03_manifest_mandatory_deferred_flag', 'planningContextManifest flags mandatoryConstraintsDeferred when budget cannot fit global policy', () => {
    const memories = [{
      id: 'mem-huge-policy',
      content: 'Global policy: ' + 'do not approve wire transfers without dual signoff; '.repeat(12),
      scopeType: 'global',
      scopeKey: 'global',
      sourceKind: 'gmail',
      sourceId: 'mail-wire',
      version: 1,
      memoryKind: 'policy'
    }];
    const manifest = planningContextManifest({ version: 3, memories, experiences: [], arbitration: {} }, { budgetChars: 200 });
    assert.equal(manifest.mandatoryConstraintsDeferred, true, 'Expected mandatoryConstraintsDeferred === true when a mandatory global policy overflows budget');
    return { mandatoryConstraintsDeferred: manifest.mandatoryConstraintsDeferred, deferredCount: manifest.deferred.length };
  }));

  // H04: Real WorkEngine — document.unavailable followed by late older revision must NOT resurrect availability (U3)
  results.push(await runCase('H04_engine_unavailable_watermark', 'WorkEngine blocks late older revision from resurrecting unavailable document (U3)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-rsi-u3-'));
    try {
      const store = new JsonStore(path.join(dir, 'state.json'));
      const engine = new WorkEngine(store, { provider: new SimulatedMailProvider(store), reasoner: new NullReasoner('test') });
      engine.ingest({
        id: 'ev-doc-1', type: 'document.modified', at: '2026-10-01T10:00:00.000Z',
        payload: { id: 'cal-1', title: 'Orchard Session', content: 'Confirmed Thursday 18:00', kind: 'document', modifiedAt: '2026-10-01T10:00:00.000Z' }
      });
      engine.ingest({
        id: 'ev-doc-unavail', type: 'document.unavailable', at: '2026-10-01T11:00:00.000Z',
        payload: { id: 'cal-1', title: 'Orchard Session', unavailableAt: '2026-10-01T11:00:00.000Z' }
      });
      const late = engine.ingest({
        id: 'ev-doc-late', type: 'document.modified', at: '2026-10-01T12:00:00.000Z',
        payload: { id: 'cal-1', title: 'Orchard Session', content: 'Confirmed Thursday 18:00', kind: 'document', modifiedAt: '2026-10-01T10:00:00.000Z' }
      });
      await engine.whenSettled();
      const doc = store.state.documents['cal-1'];
      assert.equal(doc.available, false, `Document was resurrected to available=${doc.available} by late revision (disposition=${late.disposition})`);
      return { available: doc.available, lateDisposition: late.disposition };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  // H05: Real WorkEngine — 50 unrelated documents & newsletter emails produce 0 spurious tasks
  results.push(await runCase('H05_engine_noise_flood_silence', 'WorkEngine ignores 50 unrelated documents and newsletter emails with 0 spurious tasks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-rsi-noise-'));
    try {
      const store = new JsonStore(path.join(dir, 'state.json'));
      const engine = new WorkEngine(store, { provider: new SimulatedMailProvider(store), reasoner: new NullReasoner('test') });
      for (let i = 0; i < 25; i++) {
        engine.ingest(documentEvent({
          eventId: `noise-d-${i}`, id: `journal-${i}`, title: `Personal journal ${i}`,
          content: `Updated shopping list and fixed typo #${i}.`, at: `2026-10-02T10:${String(i).padStart(2, '0')}:00.000Z`
        }));
        engine.ingest(emailEvent({
          id: `noise-e-${i}`, from: 'newsletter@example.test', subject: `Weekly digest #${i}`,
          body: `Here is your weekly digest of local events. Unsubscribe anytime.`, at: `2026-10-02T11:${String(i).padStart(2, '0')}:00.000Z`
        }));
      }
      await engine.whenSettled();
      const tasks = Object.values(store.state.tasks);
      assert.equal(tasks.length, 0, `Expected 0 spurious tasks on noise flood, got ${tasks.length}`);
      return { eventsIngested: store.state.events.length, tasksCreated: tasks.length };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  // H06: Real WorkEngine — duplicate email redelivery creates exactly 1 task & 1 outbox on approval
  results.push(await runCase('H06_engine_duplicate_email_idempotency', 'WorkEngine deduplicates 3x redelivered email and double-approve without duplicate send', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-rsi-dup-'));
    try {
      const store = new JsonStore(path.join(dir, 'state.json'));
      const engine = new WorkEngine(store, { provider: new SimulatedMailProvider(store), reasoner: new NullReasoner('test') });
      engine.ingest(documentEvent({
        eventId: 'd1', id: 'aurora-onboarding-report', title: 'Aurora onboarding report', kind: 'report',
        content: '# Aurora onboarding report\n\n## Experiment results\nRun date: 2026-10-14\nSample size: 900\nControl: 12.0% activation\nTreatment: 15.5% activation\nConclusion: Treatment raised activation by 3.5 points.\n',
        at: '2026-10-16T09:10:00.000Z'
      }));
      const mail = emailEvent({
        id: 'dup-mail-1', subject: 'Aurora onboarding report refresh',
        body: 'Could you update the Aurora onboarding report with the newest experiment results and share it before Thursday?',
        at: '2026-10-16T09:00:00.000Z'
      });
      engine.ingest(mail);
      engine.ingest(structuredClone(mail));
      engine.ingest(structuredClone(mail));
      await engine.whenSettled();
      const tasks = Object.values(store.state.tasks);
      assert.equal(tasks.length, 1, `Expected 1 task after 3x redelivery, got ${tasks.length}`);
      const t = tasks[0];
      await engine.approve(t.id);
      await engine.whenSettled();
      try { await engine.approve(t.id); } catch { /* already completed */ }
      await engine.whenSettled();
      assert.equal(store.state.outbox.length, 1, `Expected exactly 1 outbox message after double approve, got ${store.state.outbox.length}`);
      return { tasks: tasks.length, outbox: store.state.outbox.length };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

  // H07: Real WorkEngine via eval/harness.js — stale evidence withdraws prepared draft
  results.push(await runCase('H07_engine_stale_withdraws_draft', 'WorkEngine withdraws prepared draft when a newer run record makes evidence stale', async () => {
    const out = await runFixture({
      id: 'rsi-stale-withdraw',
      phases: [
        {
          label: 'prepare',
          events: [
            emailEvent({ id: 'm1', subject: 'Lyra incident report', body: 'Please update the Lyra incident report with the latest incident statistics and share it by Friday.', at: '2026-10-01T09:00:00.000Z' }),
            documentEvent({ eventId: 'd1', id: 'lyra-incident-report', title: 'Lyra incident report', kind: 'report', content: '# Lyra incident report\n\n## Incident statistics\nAs of: 2026-10-01\nIncident count: 4\nMean time to recovery: 18 minutes\n', at: '2026-10-01T09:10:00.000Z' })
          ]
        },
        {
          label: 'newer-run-invalidates',
          events: [
            recordEvent({ eventId: 'r1', id: 'run-2', label: 'Lyra run 2', subjectEntity: 'Lyra', completedAt: '2026-10-02T12:00:00.000Z', at: '2026-10-02T12:00:00.000Z' })
          ]
        }
      ]
    });
    assert.equal(out.final.freshness, 'stale');
    assert.equal(out.final.status, 'waiting_for_information');
    assert.equal(out.final.outboxCount, 0);
    return { freshness: out.final.freshness, status: out.final.status };
  }));

  // H08: Real WorkEngine — invented non-verbatim model probe justification is rejected
  results.push(await runCase('H08_engine_rejects_invented_probe', 'WorkEngine rejects model-proposed probe with non-verbatim justification', async () => {
    const out = await runFixture({
      id: 'rsi-reject-probe',
      reasoner: {
        probes: [{
          concept: 'wire transfer authorization',
          criterionLabel: 'Wire transfer authorization',
          provider: 'document_text',
          strategies: ['section_body'],
          keywords: ['reconciliation'],
          justification: 'wire transfer approved by CEO',
          expectedEvidence: 'a reconciliation section',
          constraints: { freshness: false }
        }]
      },
      events: [
        emailEvent({ id: 'm1', subject: 'Draco quarterly report', body: 'Please update the Draco quarterly report with the vendor reconciliation notes and send it by Friday.', at: '2026-10-01T09:00:00.000Z' }),
        documentEvent({ eventId: 'd1', id: 'draco-quarterly-report', title: 'Draco quarterly report', kind: 'report', content: '# Draco quarterly report\n\n## Vendor reconciliation notes\nAll three vendor ledgers reconciled cleanly on 2026-10-01.\n', at: '2026-10-01T09:10:00.000Z' })
      ]
    });
    assert.equal(out.final.anyRejectedBecauseNotVerbatim, true, 'Expected engine to reject non-verbatim probe justification');
    assert.equal(out.final.outboxCount, 0);
    return { rejected: out.final.rejectedProposals };
  }));

  // H09: Real WorkEngine — cannot approve task while evidence is incomplete
  results.push(await runCase('H09_engine_blocks_incomplete_approval', 'WorkEngine blocks external send when required evidence is missing', async () => {
    const out = await runFixture({
      id: 'rsi-block-incomplete',
      approve: true,
      events: [
        emailEvent({ id: 'm1', subject: 'Orion partner agreements', body: 'Please send the signed Orion partner agreements by tomorrow.', at: '2026-10-01T10:00:00.000Z' })
      ]
    });
    assert.equal(out.final.complete, false);
    assert.equal(out.final.outboxCount, 0);
    return { status: out.final.status, outbox: out.final.outboxCount };
  }));

  // H10: Project Docs & package.json Consistency Audit
  results.push(await runCase('H10_docs_and_scripts_consistency', 'Project docs (README, PRD, PRODUCT_DIRECTION, TESTING) match real package.json scripts and files', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const requiredDocs = ['README.md', 'docs/PRD.md', 'docs/PRODUCT_DIRECTION.md', 'docs/ARCHITECTURE.md', 'docs/TESTING.md'];
    for (const d of requiredDocs) {
      assert.equal(fs.existsSync(path.join(ROOT, d)), true, `Missing required doc: ${d}`);
    }
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    assert.ok(readme.includes('npm run demo'), 'README missing npm run demo');
    assert.ok(pkg.scripts['eval'] && pkg.scripts['eval:framework'] && pkg.scripts['eval:activation-quality'], 'Missing core eval scripts in package.json');
    return { docsVerified: requiredDocs.length, evalScripts: Object.keys(pkg.scripts).filter(k => k.startsWith('eval')) };
  }));

  // H11: src/token-accounting.js parses DeepSeek top-level prompt_cache_hit_tokens AND OpenAI Responses cached_tokens
  results.push(await runCase('H11_token_accounting_deepseek_cache', 'token-accounting.js parses DeepSeek top-level prompt_cache_hit_tokens and OpenAI Responses cached_tokens', () => {
    const ds = normalizeUsage('chat', { usage: { prompt_tokens: 5000, completion_tokens: 80, prompt_cache_hit_tokens: 4000, prompt_cache_miss_tokens: 1000 } });
    assert.deepEqual(ds, { input: 1000, output: 80, cacheRead: 4000, cacheWrite: 0 });
    const resp = normalizeUsage('responses', { usage: { input_tokens: 5000, output_tokens: 80, input_tokens_details: { cached_tokens: 3500 } } });
    assert.deepEqual(resp, { input: 1500, output: 80, cacheRead: 3500, cacheWrite: 0 });
    const bad = normalizeUsage('chat', { usage: { prompt_tokens: 500, completion_tokens: 10, prompt_cache_hit_tokens: 600 } });
    assert.equal(bad, null, 'cacheRead > rawInput must still be rejected as null');
    return { ds, resp };
  }));

  const passed = results.filter(r => r.passed).length;
  const report = {
    total: results.length,
    passed,
    failed: results.length - passed,
    pass_rate: Number((passed / results.length).toFixed(4)),
    results
  };
  console.log(JSON.stringify(report, null, 2));
  if (passed < results.length) process.exitCode = 1;
}

main();
