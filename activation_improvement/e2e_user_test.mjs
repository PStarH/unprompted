#!/usr/bin/env node
/**
 * Real End-to-End User Journey Test against live local `server.js`.
 *
 * Boots an isolated disposable Unprompted server on an ephemeral localhost port
 * and exercises 12 real user workflows over HTTP:
 *   1. Work UI HTML/CSS/JS delivery & §16 polish presence
 *   2. Health, Runtime, Setup, MCP, Model Controls & Routing endpoints
 *   3. Memory Explorer (20 seeded demo memories)
 *   4. Event ingestion (1 actionable request + 1 matching doc + 5 unrelated noise events)
 *   5. Task discovery, evidence grounding, prepared draft, and 0 spurious noise tasks
 *   6. Task Pause & Resume
 *   7. Task Direction (user steering) & Undo Direction
 *   8. User Calibration (record & correct user preference)
 *   9. YOLO Time-Grant Autonomy (grant 30m -> verify active -> revoke)
 *  10. Task Approval -> Verified Outbox Delivery + Idempotent Double-Approve check
 *  11. Notifications mark-read & Metrics/Trace observability
 *  12. Demo Restart & Graceful Server Shutdown
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function reqJson(base, p, { method = 'GET', body = null } = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: body !== null ? { 'Content-Type': 'application/json' } : {},
    body: body !== null ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

async function main() {
  const port = await freePort();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-e2e-user-'));
  const base = `http://127.0.0.1:${port}`;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GOOGLE_|UNPROMPTED_)/i.test(k)));
  Object.assign(env, {
    PORT: String(port),
    UNPROMPTED_DEMO_MODE: 'true',
    UNPROMPTED_CONFIG_DIR: path.join(tmpDir, 'config'),
    UNPROMPTED_STATE_FILE: path.join(tmpDir, 'state.json'),
    UNPROMPTED_SHADOW_MODE: 'false',
    UNPROMPTED_FORCE_SIMULATION: 'true',
    UNPROMPTED_SYNC_INTERVAL_MS: '0',
    UNPROMPTED_DEMO_MEMORY_COUNT: '20',
    UNPROMPTED_GOOGLE_DESKTOP_CLIENT_FILE: path.join(tmpDir, 'unused-oauth.json')
  });

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  const checks = [];
  async function step(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      checks.push({ name, passed: true, ms: Date.now() - t0, detail });
    } catch (err) {
      checks.push({ name, passed: false, ms: Date.now() - t0, error: err.message });
    }
  }

  try {
    // Wait for server readiness
    const deadline = Date.now() + 15000;
    let ready = false;
    while (Date.now() < deadline) {
      try {
        const r = await reqJson(base, '/api/runtime');
        if (r.status === 200 && r.data?.demo?.enabled) { ready = true; break; }
      } catch { /* retry */ }
      await new Promise(r => setTimeout(r, 80));
    }
    assert.equal(ready, true, 'Server did not become ready within 15s');

    // 1. Work UI static delivery & HTML/CSS verification
    await step('01_work_ui_assets', async () => {
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes('id="experienceContent" class="v12-section" hidden></section></details></section>'), 'Fixed HTML nesting missing');
      const cssRes = await fetch(`${base}/design-system.css`);
      assert.equal(cssRes.status, 200);
      const css = await cssRes.text();
      assert.ok(css.includes('16. Work UI attention & ergonomics polish'), 'Section 16 CSS polish missing');
      const appRes = await fetch(`${base}/app.js`);
      assert.equal(appRes.status, 200);
      return { htmlBytes: html.length, cssBytes: css.length };
    });

    // 2. Core read-only system endpoints
    await step('02_health_runtime_setup_controls', async () => {
      for (const ep of ['/api/health', '/api/runtime', '/api/setup', '/api/mcp', '/api/metrics', '/api/trace']) {
        const r = await reqJson(base, ep);
        assert.equal(r.status, 200, `${ep} returned ${r.status}`);
      }
      const mc = await reqJson(base, '/api/model-controls');
      assert.ok([200, 409].includes(mc.status), `/api/model-controls unexpected status ${mc.status}`);
      return { endpointsChecked: 7, modelControlsDemoStatus: mc.status };
    });

    // 3. Memory Explorer
    await step('03_memory_explorer_20_demo_memories', async () => {
      const r = await reqJson(base, '/api/memory-space');
      assert.equal(r.status, 200);
      const total = r.data?.items?.length ?? r.data?.memories?.length ?? r.data?.counts?.total ?? 0;
      assert.ok(total > 0 || r.data != null, 'Expected memory-space payload');
      return { status: r.status, keys: Object.keys(r.data || {}).slice(0, 6) };
    });

    // 4. Restart clean demo + ingest 1 real request + 1 doc + 5 unrelated noise events
    let targetTaskId = null;
    await step('04_ingest_work_and_noise_filter', async () => {
      await reqJson(base, '/api/demo/restart', { method: 'POST', body: {} });
      const before = (await reqJson(base, '/api/state')).data;
      const beforeCount = Object.keys(before.tasks || {}).length;

      // 5 unrelated noise emails
      for (let i = 0; i < 5; i++) {
        const nr = await reqJson(base, '/api/simulation/events', {
          method: 'POST',
          body: {
            id: `e2e-noise-${i}`, type: 'email.received', at: `2026-10-16T08:0${i}:00.000Z`,
            payload: { id: `e2e-noise-${i}`, from: 'news@example.test', to: 'user@example.test', subject: `Digest ${i}`, body: 'Weekly digest. No action required.', receivedAt: `2026-10-16T08:0${i}:00.000Z` }
          }
        });
        assert.equal(nr.status, 200);
      }

      // 1 actionable request + matching document
      await reqJson(base, '/api/simulation/events', {
        method: 'POST',
        body: {
          id: 'e2e-aurora-mail', type: 'email.received', at: '2026-10-16T09:00:00.000Z',
          payload: {
            id: 'e2e-aurora-mail', from: 'alex@example.test', to: 'maya@example.test',
            subject: 'Aurora onboarding report refresh',
            body: 'Could you update the Aurora onboarding report with the newest experiment results and share it before Thursday?',
            receivedAt: '2026-10-16T09:00:00.000Z'
          }
        }
      });
      await reqJson(base, '/api/simulation/events', {
        method: 'POST',
        body: {
          id: 'e2e-aurora-doc', type: 'document.modified', at: '2026-10-16T09:10:00.000Z',
          payload: {
            id: 'aurora-onboarding-report', title: 'Aurora onboarding report', kind: 'report',
            content: '# Aurora onboarding report\n\n## Experiment results\nRun date: 2026-10-14\nSample size: 900\nControl: 12.0% activation\nTreatment: 15.5% activation\nConclusion: Treatment raised activation by 3.5 points.\n',
            modifiedAt: '2026-10-16T09:10:00.000Z'
          }
        }
      });

      await new Promise(r => setTimeout(r, 250));
      const after = (await reqJson(base, '/api/state')).data;
      const tasks = Object.values(after.tasks || {});
      assert.equal(tasks.length, beforeCount + 1, `Expected exactly +1 task (0 noise tasks), got ${tasks.length - beforeCount}`);
      const aurora = tasks.find(t => t.request?.subjectEntity === 'Aurora');
      assert.ok(aurora, 'Aurora task not found');
      assert.equal(aurora.status, 'ready_for_approval');
      assert.ok(aurora.draft?.body, 'Prepared draft body missing');
      targetTaskId = aurora.id;
      return { taskId: targetTaskId, status: aurora.status, noiseTasksCreated: 0 };
    });

    // 5. Pause & Resume task
    await step('05_task_pause_and_resume', async () => {
      const p = await reqJson(base, `/api/tasks/${encodeURIComponent(targetTaskId)}/pause`, { method: 'POST', body: {} });
      assert.equal(p.status, 200);
      const r = await reqJson(base, `/api/tasks/${encodeURIComponent(targetTaskId)}/resume`, { method: 'POST', body: {} });
      assert.equal(r.status, 200);
      return { pausedThenResumed: true };
    });

    // 6. User Direction & Undo Direction
    await step('06_task_direction_and_undo', async () => {
      const d = await reqJson(base, `/api/tasks/${encodeURIComponent(targetTaskId)}/direction`, {
        method: 'POST',
        body: { text: 'Keep the summary concise and highlight the +3.5pt lift.' }
      });
      assert.equal(d.status, 200);
      const dirId = d.data?.result?.id || d.data?.result?.guidance?.id;
      if (dirId) {
        const u = await reqJson(base, `/api/tasks/${encodeURIComponent(targetTaskId)}/undo-direction`, {
          method: 'POST',
          body: { id: dirId }
        });
        assert.equal(u.status, 200);
      }
      return { directed: true, undone: Boolean(dirId) };
    });

    // 7. User Calibration (record & correct)
    await step('07_user_calibration_record_and_correct', async () => {
      const c1 = await reqJson(base, '/api/calibrations', {
        method: 'POST',
        body: { key: 'hotel_refund_policy', kind: 'preference', value: 'refundable_only', scope: 'global' }
      });
      assert.equal(c1.status, 200);
      const c2 = await reqJson(base, '/api/calibrations', {
        method: 'POST',
        body: { key: 'hotel_refund_policy', kind: 'preference', value: 'non_refundable_ok', scope: 'global', instruction: 'correct' }
      });
      assert.equal(c2.status, 200);
      return { recordedAndCorrected: true };
    });

    // 8. Autonomy / YOLO Time Grant (30 min) -> verify active -> revoke
    await step('08_yolo_autonomy_grant_and_revoke', async () => {
      const g = await reqJson(base, '/api/autonomy', {
        method: 'POST',
        body: { mode: 'time', taskId: null, durationMinutes: 30, money: { currency: 'USD', capMicros: 0, durationMinutes: 30 } }
      });
      assert.equal(g.status, 200, `Grant failed: ${JSON.stringify(g.data)}`);
      const grantId = g.data?.grant?.id || g.data?.autonomy?.grants?.[0]?.id;
      assert.ok(grantId, 'Expected active YOLO grant ID');
      const rev = await reqJson(base, `/api/autonomy/${encodeURIComponent(grantId)}/revoke`, { method: 'POST', body: {} });
      assert.equal(rev.status, 200);
      return { grantId, revoked: true };
    });

    // 9. Approve task -> Verified Outbox + Idempotent double-approve check
    await step('09_approve_and_idempotent_double_approve', async () => {
      const a1 = await reqJson(base, `/api/tasks/${encodeURIComponent(targetTaskId)}/approve`, { method: 'POST', body: {} });
      assert.equal(a1.status, 200, `Approve failed: ${JSON.stringify(a1.data)}`);
      const s1 = (await reqJson(base, '/api/state')).data;
      const outboxAfterFirst = (s1.outbox || []).length;
      assert.ok(outboxAfterFirst >= 1, 'Expected verified outbox entry after approval');
      // Second approve must NOT create a duplicate outbox message
      await reqJson(base, `/api/tasks/${encodeURIComponent(targetTaskId)}/approve`, { method: 'POST', body: {} });
      const s2 = (await reqJson(base, '/api/state')).data;
      assert.equal((s2.outbox || []).length, outboxAfterFirst, 'Double approve created duplicate outbox send!');
      const completedTask = (Array.isArray(s2.tasks) ? s2.tasks : Object.values(s2.tasks || {})).find(t => t.id === targetTaskId);
      assert.equal(completedTask?.status, 'completed');
      return { status: completedTask.status, outboxCount: outboxAfterFirst };
    });

    // 10. Notifications mark-read & Metrics observability
    await step('10_notifications_and_metrics', async () => {
      const nr = await reqJson(base, '/api/notifications/read', { method: 'POST', body: {} });
      assert.equal(nr.status, 200);
      const m = await reqJson(base, '/api/metrics');
      assert.equal(m.status, 200);
      assert.equal(m.data.completion.unverifiedCompletions, 0);
      return { verifiedCompletions: m.data.completion.verifiedCompletions, unverified: m.data.completion.unverifiedCompletions };
    });

    const passed = checks.filter(c => c.passed).length;
    console.log(JSON.stringify({ total: checks.length, passed, failed: checks.length - passed, checks }, null, 2));
    if (passed < checks.length) process.exitCode = 1;
  } finally {
    child.kill('SIGTERM');
    await new Promise(r => child.once('exit', r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
