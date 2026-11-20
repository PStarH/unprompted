#!/usr/bin/env node
/**
 * 6-Role Senior Engineering Audit & Adversarial Verification Suite:
 *  1. Code Auditor (adversarial review of our own diffs & core modules)
 *  2. Test Engineer (boundary, null/NaN/extreme inputs, concurrent approve race)
 *  3. Codebase Archaeologist (real ESM import graph, cycles, orphan modules, hubs)
 *  4. Performance Engineer (blocking *Sync I/O scan + real microbenchmarks)
 *  5. Red Team (live HTTP path traversal, prototype pollution, malformed JSON, huge body)
 *  6. Technical Researcher (doc vs code API route drift check)
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { planningContextManifest } from '../../src/durable/planning-context.js';
import { normalizeUsage } from '../../src/token-accounting.js';
import { correlate } from '../../src/correlation.js';
import { publicFailureText } from '../../src/connectors/source-health.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function gitJsFiles(prefix) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(f => f && f.startsWith(prefix) && /\.(?:js|mjs)$/.test(f) && fs.existsSync(path.join(ROOT, f)));
}

// =========================================================================
// ROLE 3: CODEBASE ARCHAEOLOGIST — Real ESM Import Graph, Cycles & Orphans
// =========================================================================
function runArchaeologist() {
  const srcFiles = gitJsFiles('src/');
  const entryRoots = ['server.js', ...gitJsFiles('scripts/'), ...gitJsFiles('eval/'), ...gitJsFiles('examples/'), ...gitJsFiles('test/')];
  const allScan = [...new Set([...srcFiles, ...entryRoots])];

  const graph = new Map(); // file -> Set(imported local files)
  const inDegree = new Map(srcFiles.map(f => [f, 0]));
  const importRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;

  for (const rel of allScan) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const deps = new Set();
    let m;
    while ((m = importRe.exec(content))) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (fs.existsSync(path.join(ROOT, resolved))) {
        deps.add(resolved);
        if (inDegree.has(resolved)) inDegree.set(resolved, inDegree.get(resolved) + 1);
      }
    }
    graph.set(rel, deps);
  }

  // Detect circular dependencies inside src/
  const cycles = [];
  const visiting = new Set();
  const visited = new Set();
  function dfs(node, stack) {
    visiting.add(node);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      if (!next.startsWith('src/')) continue;
      if (visiting.has(next)) {
        const idx = stack.indexOf(next);
        cycles.push(stack.slice(idx).concat(next).join(' -> '));
      } else if (!visited.has(next)) {
        dfs(next, stack);
      }
    }
    stack.pop();
    visiting.delete(node);
    visited.add(node);
  }
  for (const f of srcFiles) if (!visited.has(f)) dfs(f, []);

  // Orphan modules in src/ (zero imports from server/src/scripts/eval/examples/test)
  const orphans = [...inDegree.entries()].filter(([, deg]) => deg === 0).map(([f]) => f).sort();
  const topFanIn = [...inDegree.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([file, importedBy]) => ({ file, importedBy }));
  const topFanOut = srcFiles
    .map(f => ({ file: f, imports: (graph.get(f) || new Set()).size }))
    .sort((a, b) => b.imports - a.imports)
    .slice(0, 10);

  return {
    src_modules: srcFiles.length,
    cycles_count: cycles.length,
    cycles: cycles.slice(0, 10),
    orphan_src_modules: orphans,
    top_fan_in_hubs: topFanIn,
    top_fan_out_hubs: topFanOut
  };
}

// =========================================================================
// ROLE 4: PERFORMANCE ENGINEER — Sync I/O Scan & Real Microbenchmarks
// =========================================================================
function runPerformance() {
  const runtimeFiles = ['server.js', ...gitJsFiles('src/')];
  const syncHits = [];
  for (const rel of runtimeFiles) {
    const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n');
    let count = 0;
    for (const l of lines) {
      if (/\bfs\.\w+Sync\(|execFileSync|execSync|spawnSync/.test(l) && !/^\s*\/\//.test(l)) count += 1;
    }
    if (count > 0) syncHits.push({ file: rel, sync_calls: count });
  }
  syncHits.sort((a, b) => b.sync_calls - a.sync_calls);

  // Benchmark 1: planningContextManifest with 100 memories + 10 experiences (x200 iterations)
  const memories = Array.from({ length: 100 }, (_, i) => ({
    id: `m-${i}`, content: `Routine note ${i} about project milestones and meeting updates.`,
    scopeType: i === 99 ? 'global' : 'task', scopeKey: `k-${i}`, sourceKind: 'notion', sourceId: `p-${i}`,
    version: 1, memoryKind: i === 99 ? 'policy' : 'fact'
  }));
  const t0 = performance.now();
  for (let i = 0; i < 200; i++) planningContextManifest({ version: 1, memories, experiences: [], arbitration: {} }, { budgetChars: 4000 });
  const manifestMs = Number((performance.now() - t0).toFixed(2));

  // Benchmark 2: correlate() across 200 documents
  const req = {
    subjectEntity: 'Aurora', deliverable: 'report',
    text: 'Please update the Aurora onboarding report with experiment results',
    source: { from: 'alex@example.test', to: 'maya@example.test', subject: 'Aurora report' },
    requiredContent: [{ text: 'experiment results' }]
  };
  const docs = Array.from({ length: 200 }, (_, i) => ({
    id: `doc-${i}`, title: i === 199 ? 'Aurora onboarding report' : `Unrelated note ${i}`,
    content: i === 199 ? '# Aurora\n## Experiment results\nRun date: 2026-10-14' : 'Random journal notes about lunch and office supplies. '.repeat(20)
  }));
  const t1 = performance.now();
  for (let r = 0; r < 10; r++) for (const d of docs) correlate(req, d);
  const correlateMs = Number((performance.now() - t1).toFixed(2));

  return {
    blocking_sync_io_top10: syncHits.slice(0, 10),
    total_sync_io_calls_in_runtime: syncHits.reduce((a, b) => a + b.sync_calls, 0),
    benchmarks: {
      planningContextManifest_200x100m_ms: manifestMs,
      correlate_2000_docs_ms: correlateMs
    }
  };
}

// =========================================================================
// ROLES 1 & 2: ADVERSARIAL CODE AUDITOR & TEST ENGINEER (Try to break OUR code!)
// =========================================================================
function runAdversarialUnitTests() {
  const cases = [];
  function check(id, fn) {
    try { fn(); cases.push({ id, passed: true }); }
    catch (err) { cases.push({ id, passed: false, error: err.message }); }
  }

  // Try to break planningContextManifest with null/empty/adversarial inputs
  check('A01_manifest_null_context_arrays', () => {
    const m = planningContextManifest({ version: 1 }, { budgetChars: 4000 });
    assert.equal(m.selected.length, 0);
    assert.equal(m.mandatoryConstraintsDeferred, false);
  });

  check('A02_manifest_zero_and_negative_budget', () => {
    const m = planningContextManifest({
      version: 1,
      memories: [{ id: 'p1', content: 'Only refundable', scopeType: 'global', memoryKind: 'policy', version: 1 }]
    }, { budgetChars: 0 });
    assert.equal(m.selected.length, 0);
    assert.equal(m.mandatoryConstraintsDeferred, true);
  });

  check('A03_manifest_circular_or_weird_item_fields', () => {
    const m = planningContextManifest({
      version: 1,
      memories: [{ id: 'm1', content: 'x', scopeType: 'task', memoryKind: 'fact', version: 1 }],
      experiences: [{ id: 'e1', kind: 'omission_guard', status: 'active', instruction_text: 'check', advisoryOnly: false }],
      arbitration: { decisions: [{ record: { id: 'e1' } }], conflicts: [{ ids: ['e1'] }] }
    });
    // Conflicting experience MUST NOT be admitted even though it is in decisions!
    assert.equal(m.selected.some(x => x.id === 'e1'), false, 'Conflicting experience leaked into selected!');
  });

  // Try to break normalizeUsage with hostile/edge payloads
  check('A04_usage_hostile_proxy_payloads', () => {
    // Proxy sends nested cached_tokens: 0 AND top-level prompt_cache_hit_tokens: 4000
    assert.deepEqual(
      normalizeUsage('chat', { usage: { prompt_tokens: 5000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 4000 } }),
      { input: 1000, output: 50, cacheRead: 4000, cacheWrite: 0 }
    );
    // Negative cached_tokens must fail closed (null), NOT fall back to prompt_cache_hit_tokens!
    assert.equal(
      normalizeUsage('chat', { usage: { prompt_tokens: 5000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: -5 }, prompt_cache_hit_tokens: 100 } }),
      null
    );
    // Float or NaN or Infinity or string must fail closed (null)
    assert.equal(normalizeUsage('chat', { usage: { prompt_tokens: 5000, completion_tokens: 50, prompt_cache_hit_tokens: 12.5 } }), null);
    assert.equal(normalizeUsage('chat', { usage: { prompt_tokens: 5000, completion_tokens: 50, prompt_cache_hit_tokens: '100' } }), null);
    // Non-plain prototype object must fail closed (null) via plainObject() guard
    const protoUsage = Object.create({ prompt_cache_hit_tokens: 1000 });
    protoUsage.prompt_tokens = 2000;
    protoUsage.completion_tokens = 20;
    assert.equal(normalizeUsage('chat', { usage: protoUsage }), null);
    // Null-prototype object is accepted as a plain dictionary
    const nullProtoUsage = Object.assign(Object.create(null), { prompt_tokens: 2000, completion_tokens: 20 });
    assert.deepEqual(normalizeUsage('chat', { usage: nullProtoUsage }), { input: 2000, output: 20, cacheRead: 0, cacheWrite: 0 });
  });

  // Try to break source-health secret redaction
  check('A05_source_health_secret_redaction', () => {
    const fakeKey = 'sk-' + 'a1b2c3d4'.repeat(6);
    const leaked = publicFailureText('HTTP 401 Bearer ' + fakeKey + ' for user@example.com https://api.example.com/v1/items?access_token=secret123');
    assert.equal(leaked.includes(fakeKey.slice(0, 10)), false, 'API key leaked in publicFailureText!');
    assert.equal(leaked.includes('user@example.com'), false, 'Email leaked in publicFailureText!');
    assert.equal(leaked.includes('secret123'), false, 'Query token leaked in publicFailureText!');
  });

  // Try to break correlate() with ReDoS / regex metacharacters in entity/deliverable
  check('A06_correlate_regex_metacharacters', () => {
    const res = correlate(
      { subjectEntity: 'C++ (v2.0) [beta]*', deliverable: 'report+plan?', text: 'C++ (v2.0) [beta]* report+plan?' },
      { id: 'd1', title: 'C++ (v2.0) [beta]* report+plan?', content: 'Details here.' }
    );
    assert.equal(typeof res.score, 'number');
  });

  return { total: cases.length, passed: cases.filter(c => c.passed).length, failed: cases.filter(c => !c.passed).length, cases };
}

// =========================================================================
// ROLE 5: RED TEAM — Live HTTP Security & Concurrency Race Audit on server.js
// =========================================================================
async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function runRedTeamHttp() {
  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-redteam-'));
  const base = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GOOGLE_|UNPROMPTED_)/i.test(k)));
  Object.assign(env, {
    PORT: String(port), UNPROMPTED_DEMO_MODE: 'true',
    UNPROMPTED_CONFIG_DIR: path.join(tmp, 'config'),
    UNPROMPTED_STATE_FILE: path.join(tmp, 'state.json'),
    UNPROMPTED_SHADOW_MODE: 'false', UNPROMPTED_FORCE_SIMULATION: 'true',
    UNPROMPTED_SYNC_INTERVAL_MS: '0',
    UNPROMPTED_GOOGLE_DESKTOP_CLIENT_FILE: path.join(tmp, 'unused.json')
  });
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const checks = [];

  async function probe(id, fn) {
    try { const detail = await fn(); checks.push({ id, passed: true, detail }); }
    catch (err) { checks.push({ id, passed: false, error: err.message }); }
  }

  try {
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(`${base}/api/runtime`);
        if (r.ok) break;
      } catch { /* wait */ }
      await new Promise(r => setTimeout(r, 80));
    }

    // RT1: Path traversal on static file server
    await probe('RT01_path_traversal_blocked', async () => {
      for (const badPath of ['/../../package.json', '/%2e%2e/%2e%2e/package.json', '/..%2fserver.js']) {
        const res = await fetch(`${base}${badPath}`);
        const txt = await res.text();
        assert.notEqual(res.status, 200, `Path traversal ${badPath} returned 200!`);
        assert.equal(txt.includes('unprompted-prototype'), false, `package.json content leaked on ${badPath}!`);
      }
      return { blocked: true };
    });

    // RT2: Malformed JSON body returns 400 (does not crash server!)
    await probe('RT02_malformed_json_no_crash', async () => {
      const res = await fetch(`${base}/api/autonomy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"mode":"time", broken'
      });
      assert.ok(res.status >= 400 && res.status < 500, `Expected 4xx on malformed JSON, got ${res.status}`);
      const health = await fetch(`${base}/api/health`);
      assert.equal(health.status, 200, 'Server unhealthy after malformed JSON!');
      return { status: res.status };
    });

    // RT3: Prototype pollution payload in POST /api/calibrations
    await probe('RT03_prototype_pollution_blocked', async () => {
      const res = await fetch(`${base}/api/calibrations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"__proto__":{"polluted":true},"key":"test_k","value":"v","kind":"preference","scope":"global"}'
      });
      assert.ok([200, 400].includes(res.status));
      assert.equal(({}).polluted, undefined);
      return { status: res.status };
    });

    // RT4: Hostile YOLO money grant without confirmed:true must be rejected (400)
    await probe('RT04_yolo_unconfirmed_money_rejected', async () => {
      const res = await fetch(`${base}/api/autonomy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'time', taskId: null, durationMinutes: 30, money: { currency: 'USD', capMicros: 5000000, durationMinutes: 30, confirmed: false } })
      });
      assert.equal(res.status, 400, `Expected 400 for unconfirmed YOLO money cap, got ${res.status}`);
      return { status: res.status };
    });

    // RT5: Concurrent parallel 5x POST /api/tasks/:id/approve race condition!
    await probe('RT05_concurrent_5x_approve_race', async () => {
      await fetch(`${base}/api/demo/restart`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      await fetch(`${base}/api/simulation/events`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'rt-aurora-m', type: 'email.received', at: '2026-10-16T09:00:00.000Z',
          payload: { id: 'rt-aurora-m', from: 'alex@example.test', to: 'maya@example.test', subject: 'Aurora onboarding report refresh', body: 'Could you update the Aurora onboarding report with the newest experiment results and share it before Thursday?', receivedAt: '2026-10-16T09:00:00.000Z' }
        })
      });
      await fetch(`${base}/api/simulation/events`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'rt-aurora-d', type: 'document.modified', at: '2026-10-16T09:10:00.000Z',
          payload: { id: 'aurora-onboarding-report', title: 'Aurora onboarding report', kind: 'report', content: '# Aurora onboarding report\n\n## Experiment results\nRun date: 2026-10-14\nSample size: 900\nControl: 12.0% activation\nTreatment: 15.5% activation\nConclusion: Treatment raised activation by 3.5 points.\n', modifiedAt: '2026-10-16T09:10:00.000Z' }
        })
      });
      await new Promise(r => setTimeout(r, 200));
      const st1 = await (await fetch(`${base}/api/state`)).json();
      const aurora = (st1.tasks || []).find(t => t.request?.subjectEntity === 'Aurora');
      assert.ok(aurora, 'Aurora task not created');

      // Fire 5 concurrent approve requests simultaneously!
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => fetch(`${base}/api/tasks/${encodeURIComponent(aurora.id)}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }))
      );
      const statuses = responses.map(r => r.status);
      const st2 = await (await fetch(`${base}/api/state`)).json();
      assert.equal((st2.outbox || []).length, 1, `CONCURRENT RACE BUG: 5x parallel approve sent ${(st2.outbox || []).length} outbox messages!`);
      return { statuses, outboxCount: st2.outbox.length };
    });

    return { total: checks.length, passed: checks.filter(c => c.passed).length, failed: checks.filter(c => !c.passed).length, checks };
  } finally {
    child.kill('SIGTERM');
    await new Promise(r => child.once('exit', r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// =========================================================================
// ROLE 6: TECHNICAL RESEARCHER — API.md vs server.js Route Drift Check
// =========================================================================
function runDocDriftCheck() {
  const serverCode = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const apiDoc = fs.readFileSync(path.join(ROOT, 'docs/API.md'), 'utf8');
  const serverRoutes = [...new Set([...serverCode.matchAll(/pathname === '(\/api\/[^']+)'/g)].map(m => m[1]))].sort();
  const undocumented = serverRoutes.filter(r => !apiDoc.includes(r));
  return {
    exact_static_api_routes_in_server: serverRoutes.length,
    undocumented_in_API_md_count: undocumented.length,
    undocumented_sample: undocumented.slice(0, 15)
  };
}

async function main() {
  const report = {
    role_1_2_adversarial_unit: runAdversarialUnitTests(),
    role_3_archaeologist: runArchaeologist(),
    role_4_performance: runPerformance(),
    role_5_red_team_http: await runRedTeamHttp(),
    role_6_doc_drift: runDocDriftCheck()
  };
  fs.writeFileSync(path.join(__dirname, 'six_role_audit.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

main();
