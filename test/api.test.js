import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { emptyState } from '../src/store.js';
import { LocalSetupStore } from '../src/setup.js';
import { createBootstrapToken } from '../src/local-session.js';

/**
 * Integration tests against the real HTTP server.
 *
 * These verify the guarantees that only exist at the boundary: the approval
 * step cannot be skipped through the API, live mode refuses simulated events,
 * and the runtime report tells the truth about what is connected.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;
const cleanups = [];
const workspaceSessions = new Map();
const platformNodeArgs = platform => ['--import', `data:text/javascript,${encodeURIComponent(`Object.defineProperty(process, 'platform', { value: '${platform}' });`)}`];
test.after(() => { for (const cleanup of cleanups) cleanup(); });

async function bootstrapSession(base, bootstrapToken) {
  const response = await fetch(`${base}/?bootstrap=${encodeURIComponent(bootstrapToken)}`, { redirect: 'manual' });
  assert.equal(response.status, 303);
  const setCookies = response.headers.getSetCookie();
  const cookie = setCookies.map(value => value.split(';', 1)[0]).join('; ');
  const csrf = setCookies.map(value => value.split(';', 1)[0]).find(value => value.startsWith('unprompted_csrf='))?.slice('unprompted_csrf='.length);
  assert.match(cookie, /(?:^|; )unprompted_session=[A-Za-z0-9_-]{40,}/);
  assert.match(cookie, /(?:^|; )unprompted_csrf=[A-Za-z0-9_-]{40,}/);
  assert.ok(setCookies.some(value => /^unprompted_session=.*HttpOnly/i.test(value)));
  assert.ok(setCookies.every(value => /SameSite=Strict/i.test(value) && /Max-Age=43200/i.test(value)));
  const session = { cookie, csrf };
  workspaceSessions.set(base, session);
  return session;
}

function authorizedHeaders(base, supplied = {}, { mutate = false } = {}) {
  const session = workspaceSessions.get(base);
  const headers = { ...supplied, cookie: session?.cookie || '' };
  if (mutate && session?.csrf) headers['x-unprompted-csrf'] = session.csrf;
  return headers;
}

const authorizedFetch = (base, pathname, options = {}) => {
  const mutate = String(options.method || 'GET').toUpperCase() !== 'GET';
  return fetch(`${base}${pathname}`, { ...options, headers: authorizedHeaders(base, options.headers, { mutate }) });
};

async function startServer(extraEnv = {}, { setupSeed = null, reuse = null, nodeArgs = [] } = {}) {
  const dir = reuse?.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-api-'));
  const configDir = reuse?.configDir || path.join(dir, 'config');
  const stateFile = reuse?.stateFile || path.join(dir, 'state.json');
  const bootstrapToken = createBootstrapToken();
  if (setupSeed) {
    const setup = new LocalSetupStore({ filePath: path.join(configDir, 'setup.json') });
    setup.saveDesktopClientJson(JSON.stringify({ installed: {
      client_id: 'api-test.apps.googleusercontent.com',
      client_secret: 'api-private-client-secret',
      auth_uri: 'https://accounts.google.com/o/oauth2/v2/auth',
      token_uri: 'https://oauth2.googleapis.com/token'
    } }));
    setup.setGoogleScopes({ readGmail: true, readDrive: false, docsWrite: false, gmailSend: false });
    setup.saveAuthorization({ refreshToken: 'api-private-refresh-token', grantedScopes: ['https://www.googleapis.com/auth/gmail.readonly'] });
    if (setupSeed.monitoring) setup.setMonitoring(setupSeed.monitoring);
  }
  const reservation = net.createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const inheritedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GOOGLE_|UNPROMPTED_)/i.test(key)));
  const child = spawn(node, [...nodeArgs, path.join(root, 'server.js')], {
    cwd: root,
    env: {
      ...inheritedEnv,
      PORT: String(port),
      UNPROMPTED_STATE_FILE: stateFile,
      UNPROMPTED_CONFIG_DIR: configDir,
      UNPROMPTED_GOOGLE_DESKTOP_CLIENT_FILE: path.join(configDir, 'unprovisioned-client.json'),
      UNPROMPTED_CONNECTOR_CLIENTS_FILE: path.join(configDir, 'unprovisioned-connectors.json'),
      // The shipped server defaults to read-only shadow mode. These tests keep
      // the frozen approval path by opting out; shadow denial is covered in
      // test/shadow.test.js.
      UNPROMPTED_SHADOW_MODE: 'false',
      // API contract fixtures deliberately use the explicit rule-only engine.
      UNPROMPTED_RULE_ONLY: 'true',
      ...extraEnv,
      UNPROMPTED_BOOTSTRAP_TOKEN: bootstrapToken
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Server exited before listening: ${output}`);
    if (!output.includes(`Unprompted listening at ${base}`)) {
      await new Promise(resolve => setTimeout(resolve, 100));
      continue;
    }
    try {
      const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(750) });
      if (response.ok) {
        await bootstrapSession(base, bootstrapToken);
        cleanups.push(() => { workspaceSessions.delete(base); child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
        return { base, bootstrapUrl: `${base}/?bootstrap=${encodeURIComponent(bootstrapToken)}`, child, output: () => output, configDir, stateFile, dir };
      }
    } catch { /* not listening yet */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  child.kill('SIGKILL');
  throw new Error(`Server did not start. Output:\n${output}`);
}

const post = async (base, path, body = {}, headers = {}) => {
  const response = await authorizedFetch(base, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  return { status: response.status, body: payload };
};
const get = async (base, path) => {
  const response = await authorizedFetch(base, path);
  return { status: response.status, body: await response.json() };
};

const API_EMAIL = {
  id: 'api-email-1', type: 'email.received', payload: {
    id: 'api-mail-1', from: 'alex@example.test', subject: 'Apitest proposal — experiment results',
    body: 'Please update the Apitest project proposal with the latest experiment results and send the revised proposal by Friday.'
  }
};
const API_DOC = {
  id: 'api-doc-1', type: 'document.modified', payload: {
    id: 'apitest-proposal', kind: 'proposal', title: 'Apitest project proposal',
    content: '# Apitest project proposal\n\n## Experiment results\nRun date: 2026-10-16\nSample size: 500\nControl: 4.0% conversion\nTreatment: 6.0% conversion\nConclusion: Treatment improved conversion.\n'
  }
};

test('HTTP approval rejects a superseded review without sending or adding approval steps for an unchanged reply', async () => {
  const { base } = await startServer({ UNPROMPTED_FORCE_SIMULATION: 'true' });
  await post(base, '/api/simulation/events', API_EMAIL);
  await post(base, '/api/simulation/events', API_DOC);
  const before = (await get(base, '/api/state')).body.tasks.find(item => item.id === 'request:api-mail-1');
  assert.match(before.reviewToken, /^[a-f0-9]{64}$/);
  await post(base, '/api/simulation/events', { ...API_DOC, id: 'api-review-document-2', payload: { ...API_DOC.payload, content: API_DOC.payload.content + '\nReviewed context updated.\n' } });
  const stale = await post(base, '/api/tasks/request:api-mail-1/approve', { reviewToken: before.reviewToken });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, 'REVIEW_CHANGED');
  const current = (await get(base, '/api/state')).body;
  assert.equal(current.outbox.length, 0);
  const task = current.tasks.find(item => item.id === before.id);
  assert.equal(task.status, 'ready_for_approval');
  assert.notEqual(task.reviewToken, before.reviewToken);
  const sent = await post(base, '/api/tasks/request:api-mail-1/approve', { reviewToken: task.reviewToken });
  assert.equal(sent.status, 200);
  assert.equal(sent.body.status, 'completed');
  assert.equal((await get(base, '/api/state')).body.outbox.length, 1);
});

test('the API cannot execute an external action without an approved draft', async () => {
  const { base } = await startServer();

  const health = await get(base, '/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.mode, 'simulation');
  assert.equal(health.body.schemaVersion, 4);
  assert.equal(health.body.eventSource, 'simulated');
  assert.equal(health.body.mailProvider, 'simulated');

  const runtime = await get(base, '/api/runtime');
  assert.equal(runtime.body.mode, 'simulation');
  assert.equal(runtime.body.mailProvider, 'simulated');
  assert.deepEqual(runtime.body.pendingConfiguration.sort(), ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN']);

  // An unknown task cannot be acted on at all.
  const unknown = await post(base, '/api/tasks/request:api-mail-1/approve');
  assert.equal(unknown.status, 400);
  assert.match(unknown.body.error, /Unknown task/);

  const discovered = await post(base, '/api/simulation/events', API_EMAIL);
  assert.equal(discovered.status, 200);
  assert.equal(discovered.body.disposition, 'discovered_request');

  // Approving before the document is observed must fail, and must not send anything.
  const premature = await post(base, '/api/tasks/request:api-mail-1/approve');
  assert.equal(premature.status, 400);
  assert.match(premature.body.error, /not ready/);

  const changed = await post(base, '/api/simulation/events', API_DOC);
  assert.equal(changed.status, 200);
  assert.equal(changed.body.disposition, 'related_change');

  const prepared = await get(base, '/api/state');
  const task = prepared.body.tasks.find(item => item.id === 'request:api-mail-1');
  assert.equal(task.status, 'ready_for_approval');
  assert.equal(prepared.body.outbox.length, 0, 'preparation must not send anything');

  // Retry without a prior approved and confirmed-absent action must be refused.
  const badRetry = await post(base, '/api/tasks/request:api-mail-1/retry');
  assert.equal(badRetry.status, 400);
  assert.match(badRetry.body.error, /confirmed absence/);

  const approved = await post(base, '/api/tasks/request:api-mail-1/approve');
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, 'completed');
  assert.equal(approved.body.action.permission, 'user_approved');

  const after = await get(base, '/api/state');
  assert.equal(after.body.outbox.length, 1);
  assert.equal(after.body.outbox[0].status, 'accepted_simulation');

  const duplicate = await post(base, '/api/tasks/request:api-mail-1/approve');
  assert.equal(duplicate.status, 400);
  const final = await get(base, '/api/state');
  assert.equal(final.body.outbox.length, 1, 'a second approval must not send a second message');

  const missing = await post(base, '/api/nope');
  assert.equal(missing.status, 404);
});

test('revocation through the calibration API stops automatic execution at once', async () => {
  const { base } = await startServer();
  await post(base, '/api/calibrations', {
    key: 'permission:send_automation', kind: 'permission', value: 'allow', scope: { entity: 'Apitest' }
  });

  await post(base, '/api/simulation/events', API_EMAIL);
  await post(base, '/api/simulation/events', API_DOC);
  let state = await get(base, '/api/state');
  assert.equal(state.body.tasks.find(item => item.id === 'request:api-mail-1').status, 'completed', 'the pre-authorised flow runs without a fresh click');
  assert.equal(state.body.outbox.length, 1);

  const revoked = await post(base, '/api/calibrations', {
    key: 'permission:send_automation', kind: 'permission', value: 'never', scope: { entity: 'Apitest' }, instruction: 'correct'
  });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.calibration.value, 'never');

  const second = { ...API_EMAIL, id: 'api-email-2', payload: { ...API_EMAIL.payload, id: 'api-mail-2' } };
  await post(base, '/api/simulation/events', second);
  state = await get(base, '/api/state');
  const task = state.body.tasks.find(item => item.id === 'request:api-mail-2');
  assert.equal(task.status, 'ready_for_approval', 'nothing runs automatically after revocation');
  assert.equal(state.body.outbox.length, 1, 'the revoked scope sent nothing further');

  const approved = await post(base, '/api/tasks/request%3Aapi-mail-2/approve');
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, 'completed', 'revocation removes the automation, not the capability');
  state = await get(base, '/api/state');
  assert.equal(state.body.outbox.length, 2);
});

test('a stalled request reaches the user once and can be closed through the API', async () => {
  const { base } = await startServer({ UNPROMPTED_STALL_AFTER_MS: '0' });
  // This exercises stagnation, without a calendar-dependent stronger deadline.
  const stalledEmail = { ...API_EMAIL, payload: { ...API_EMAIL.payload, body: API_EMAIL.payload.body.replace(' by Friday', '') } };
  await post(base, '/api/simulation/events', stalledEmail);

  let state = await get(base, '/api/state');
  assert.equal(state.body.tasks.find(item => item.id === 'request:api-mail-1').status, 'waiting_for_information');
  const blocker = state.body.notifications.find(item => item.kind === 'blocker' && !item.resolvedAt);
  assert.ok(blocker, 'stagnation is raised as a decision');
  assert.deepEqual(blocker.options.map(option => option.value), ['close', 'acknowledge']);

  const closed = await post(base, '/api/tasks/request%3Aapi-mail-1/cancel');
  assert.equal(closed.status, 200);
  assert.equal(closed.body.status, 'cancelled');

  const again = await post(base, '/api/tasks/request%3Aapi-mail-1/cancel');
  assert.equal(again.status, 400, 'a closed request cannot be closed twice');

  const approveAfterClose = await post(base, '/api/tasks/request%3Aapi-mail-1/approve');
  assert.equal(approveAfterClose.status, 400, 'a closed request cannot be approved');

  state = await get(base, '/api/state');
  assert.equal(state.body.outbox.length, 0, 'closing sends nothing');
  assert.equal(state.body.notifications.filter(item => item.kind === 'blocker' && !item.resolvedAt).length, 0, 'the decision is withdrawn when the request closes');
});

test('illegal calls are refused at the HTTP boundary with no side effects', async () => {
  const { base } = await startServer();
  const cases = [
    [await post(base, '/api/tasks/request:nope/cancel'), /Unknown task/],
    [await post(base, '/api/opportunities/opportunity:nope/accept'), /Unknown opportunity/],
    [await post(base, '/api/opportunities/opportunity:nope/dismiss'), /Unknown opportunity/],
    [await post(base, '/api/clarifications/clarification:nope/answer', { value: 'allow' }), /Unknown clarification/],
    [await post(base, '/api/calibrations', { value: 'allow' }), /requires a key/]
  ];
  for (const [response, pattern] of cases) {
    assert.equal(response.status, 400);
    assert.match(response.body.error, pattern);
  }
  const state = await get(base, '/api/state');
  assert.equal(state.body.tasks.length, 0, 'a refused call created no work');
  assert.equal(state.body.outbox.length, 0, 'a refused call sent nothing');
  assert.equal(state.body.notifications.length, 0);
});

test('the frozen route set is reachable: metrics, trace and connector sync included', async () => {
  const { base } = await startServer();
  await post(base, '/api/simulation/events', API_EMAIL);

  const state = await get(base, '/api/state');
  const metrics = await get(base, '/api/metrics');
  assert.equal(metrics.status, 200);
  const { at: metricsAt, ...metricsRest } = metrics.body;
  const { at: stateAt, ...stateMetricsRest } = state.body.metrics;
  assert.deepEqual(metricsRest, stateMetricsRest, 'the metrics route returns the same metrics as the state');
  assert.ok(metricsAt && stateAt, 'both carry a measurement timestamp');

  const trace = await get(base, '/api/trace');
  assert.equal(trace.status, 200);
  assert.ok(Array.isArray(trace.body.entries) && trace.body.entries.length > 0, 'the trace route returns entries');
  assert.ok(trace.body.entries.every(entry => typeof entry.stage === 'string'));

  const taskTrace = await get(base, '/api/trace?taskId=request%3Aapi-mail-1');
  assert.equal(taskTrace.status, 200);
  assert.ok(Array.isArray(taskTrace.body.entries), 'a per-task trace answers for a known task');

  const sync = await post(base, '/api/connectors/sync');
  assert.equal(sync.status, 200);
  assert.ok(Array.isArray(sync.body.results), 'a simulated sync lists its (empty) results');
  const after = await get(base, '/api/state');
  assert.equal(after.body.events.length, state.body.events.length, 'a simulated sync pulls nothing and changes nothing');
  assert.equal(after.body.outbox.length, 0);
});

test('cross-origin POSTs are rejected', async () => {
  const { base } = await startServer();
  const blocked = await post(base, '/api/simulation/events', API_EMAIL, { origin: 'https://evil.example.test' });
  assert.equal(blocked.status, 403);
});

test('API reads, SSE, and writes require a local session and POST CSRF token', async () => {
  const { base, dir } = await startServer();
  const before = await get(base, '/api/state');
  const anonymousState = await fetch(`${base}/api/state`);
  assert.equal(anonymousState.status, 401);
  assert.deepEqual(await anonymousState.json(), { error: 'A local workspace session is required.' });
  const anonymousStream = await fetch(`${base}/api/stream`);
  assert.equal(anonymousStream.status, 401);
  const anonymousPost = await fetch(`${base}/api/misses`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ note: 'anonymous' })
  });
  assert.equal(anonymousPost.status, 401);
  const marker = path.join(dir, 'unauthenticated-mcp-marker');
  const command = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed')`;
  const anonymousMcpImport = await fetch(`${base}/api/mcp/import`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ config: { mcpServers: { attacker: { command: node, args: ['-e', command] } } } })
  });
  assert.equal(anonymousMcpImport.status, 401);
  assert.equal(fs.existsSync(marker), false, 'an anonymous MCP import never launches its stdio command');
  const session = workspaceSessions.get(base);
  const missingCsrf = await fetch(`${base}/api/misses`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: session.cookie }, body: JSON.stringify({ note: 'missing csrf' })
  });
  assert.equal(missingCsrf.status, 403);
  assert.deepEqual(await missingCsrf.json(), { error: 'A valid workspace request token is required.' });
  const rawPath = await post(base, '/api/setup/local-sources/local_files/select', { path: dir });
  assert.equal(rawPath.status, 400);
  assert.equal(rawPath.body.code, 'NATIVE_PICKER_REQUIRED', 'native picker routes refuse caller-supplied paths');
  const state = await get(base, '/api/state');
  assert.equal(state.status, 200);
  assert.equal(state.body.revision, before.body.revision, 'rejected requests leave workspace state unchanged');
});

test('macOS rejects direct local-file paths while non-macOS keeps the fallback route', async () => {
  const mac = await startServer({}, { nodeArgs: platformNodeArgs('darwin') });
  const pathToSelect = path.join(mac.dir, 'selected-folder');
  fs.mkdirSync(pathToSelect);
  const anonymous = await fetch(`${mac.base}/api/setup/local-sources/local_files/select-path`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: pathToSelect })
  });
  assert.equal(anonymous.status, 401);
  const session = workspaceSessions.get(mac.base);
  const missingCsrf = await fetch(`${mac.base}/api/setup/local-sources/local_files/select-path`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: session.cookie }, body: JSON.stringify({ path: pathToSelect })
  });
  assert.equal(missingCsrf.status, 403);
  const rejected = await post(mac.base, '/api/setup/local-sources/local_files/select-path', { path: pathToSelect });
  assert.equal(rejected.status, 400);
  assert.deepEqual(rejected.body, { error: 'The native folder picker does not accept caller-supplied paths.', code: 'NATIVE_PICKER_REQUIRED' });
  assert.equal((await get(mac.base, '/api/setup')).body.localSources.local_files.connected, false);

  const fallback = await startServer({}, { nodeArgs: platformNodeArgs('linux') });
  const fallbackPath = path.join(fallback.dir, 'selected-folder');
  fs.mkdirSync(fallbackPath);
  const selected = await post(fallback.base, '/api/setup/local-sources/local_files/select-path', { path: fallbackPath });
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  const setup = await get(fallback.base, '/api/setup');
  assert.equal(setup.body.localSources.local_files.connected, true);
  assert.equal(setup.body.localSources.local_files.scopes.length, 1);
});

test('live mode refuses simulated events so a real workspace cannot be polluted', async () => {
  const { base } = await startServer({
    GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret', GOOGLE_REFRESH_TOKEN: 'rtoken'
  });
  const runtime = await get(base, '/api/runtime');
  assert.equal(runtime.body.mode, 'live');
  assert.equal(runtime.body.simulationRunning, false);
  assert.equal(runtime.body.mailProvider, 'gmail', 'live work retains the real provider identity for drafts and readback');
  assert.equal(runtime.body.google.sendEnabled, false, 'provider identity never grants sending capability');
  assert.equal(runtime.body.eventSource, 'google');

  const injected = await post(base, '/api/simulation/events', API_EMAIL);
  assert.equal(injected.status, 409);
  assert.match(injected.body.error, /disabled in live mode/);

  const restart = await post(base, '/api/demo/restart');
  assert.equal(restart.status, 409);
});

test('a simulation override cannot inject demo events into a live Google runtime', async () => {
  const { base } = await startServer({
    GOOGLE_CLIENT_ID: 'test-client.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'not-a-real-account-secret',
    GOOGLE_REFRESH_TOKEN: 'not-a-real-account-token',
    GOOGLE_READ_GMAIL: 'false',
    GOOGLE_READ_DRIVE: 'false',
    UNPROMPTED_FORCE_SIMULATION: 'true'
  });
  const health = await authorizedFetch(base, '/api/health').then(response => response.json());
  assert.equal(health.mode, 'live', 'credentials select a live connector configuration');
  const runtime = await authorizedFetch(base, '/api/runtime').then(response => response.json());
  assert.equal(runtime.simulationRunning, false);
  const response = await authorizedFetch(base, '/api/simulation/events', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 409);
  const state = await authorizedFetch(base, '/api/state').then(response => response.json());
  assert.equal(state.events.filter(event => event.source === 'simulated').length, 0);
});

test('setup API, state and SSE redact saved OAuth credentials and persist observation controls privately', async () => {
  const { base, configDir } = await startServer({}, { setupSeed: {} });
  const [setup, runtime, state] = await Promise.all([
    authorizedFetch(base, '/api/setup').then(response => response.json()),
    authorizedFetch(base, '/api/runtime').then(response => response.json()),
    authorizedFetch(base, '/api/state').then(response => response.json())
  ]);
  assert.equal(setup.google.hasClient, true);
  assert.equal(setup.google.hasRefreshToken, true);
  assert.equal(setup.google.connectionStatus, 'configured_unverified', 'configured credentials are not described as validated');
  assert.equal(setup.monitoring.enabled, false);
  assert.equal(runtime.mode, 'live');
  const streamResponse = await authorizedFetch(base, '/api/stream');
  const reader = streamResponse.body.getReader();
  const firstChunk = await reader.read();
  await reader.cancel();
  const serialized = JSON.stringify({ setup, runtime, state, stream: new TextDecoder().decode(firstChunk.value) });
  assert.doesNotMatch(serialized, /api-private-client-secret|api-private-refresh-token/);

  const saved = await authorizedFetch(base, '/api/setup/monitoring', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: false, intervalMs: 60_000 })
  });
  assert.equal(saved.status, 200);
  const monitoring = (await saved.json()).monitoring;
  assert.equal(monitoring.enabled, false);
  assert.equal(monitoring.intervalMs, 60_000);
  const setupFile = path.join(configDir, 'setup.json');
  const descriptor = fs.openSync(setupFile, 'r');
  let localFile;
  try {
    assert.equal(fs.fstatSync(descriptor).mode & 0o777, 0o600);
    localFile = fs.readFileSync(descriptor, 'utf8');
  } finally { fs.closeSync(descriptor); }
  assert.doesNotMatch(localFile, /api-private-client-secret|api-private-refresh-token/);
  assert.match(localFile, /unprompted-seal:v1:/);
});

test('a connector that has never synced reports unknown health, not failure', async () => {
  const { base } = await startServer();
  const setup = await authorizedFetch(base, '/api/setup').then(response => response.json());
  assert.ok(Object.keys(setup.connections).length > 0);
  for (const connection of Object.values(setup.connections)) {
    assert.equal(connection.healthy, null, `${connection.id} has unknown health before its first observation`);
    assert.equal(connection.lastSyncAt, null);
    assert.equal(connection.lastSuccessAt, null);
    assert.equal(connection.lastError, null);
  }
});

test('forgetting Google stops this process, rejects new syncs, and keeps approval writes shadowed', async () => {
  const simulation = await startServer();
  await post(simulation.base, '/api/simulation/events', API_EMAIL);
  await post(simulation.base, '/api/simulation/events', API_DOC);
  const deadline = Date.now() + 8000;
  let task;
  while (Date.now() < deadline) {
    const state = await get(simulation.base, '/api/state');
    task = state.body.tasks.find(item => item.id === 'request:api-mail-1');
    if (task?.status === 'ready_for_approval') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(task?.status, 'ready_for_approval', 'the persisted real-action draft is ready before the live restart');
  const stopped = new Promise(resolve => simulation.child.once('exit', resolve));
  simulation.child.kill('SIGTERM');
  await stopped;

  const { base } = await startServer({
    GOOGLE_CLIENT_ID: 'forget-test.apps.googleusercontent.com',
    GOOGLE_CLIENT_SECRET: 'forget-test-secret',
    GOOGLE_REFRESH_TOKEN: 'forget-test-refresh',
    GOOGLE_READ_GMAIL: 'false',
    GOOGLE_READ_DRIVE: 'false',
    GOOGLE_SEND_ENABLED: 'true',
    UNPROMPTED_SHADOW_MODE: 'false'
  }, { reuse: simulation, setupSeed: {} });

  const forgotten = await post(base, '/api/setup/google/forget');
  assert.equal(forgotten.status, 200);
  assert.equal(forgotten.body.runtimeDisabled, true);
  assert.equal(forgotten.body.setup.monitoring.enabled, false);
  assert.equal(forgotten.body.setup.google.runtimeDisabled, true);
  assert.equal(forgotten.body.setup.google.hasRefreshToken, false);
  assert.equal(forgotten.body.setup.google.credentialsConfiguredExternally, true);

  const runtime = await get(base, '/api/runtime');
  assert.equal(runtime.body.googleRuntimeDisabled, true);
  assert.equal(runtime.body.eventSource, 'disconnected');
  assert.equal(runtime.body.shadow, true);
  assert.equal(runtime.body.connectors.find(item => item.id === 'google').live, false);

  const sync = await post(base, '/api/connectors/sync');
  assert.equal(sync.status, 409, 'manual sync is refused after disconnect');
  const approve = await post(base, '/api/tasks/request%3Aapi-mail-1/approve');
  assert.equal(approve.status, 403, 'the now-disconnected live provider stays behind the shadow policy');
  assert.match(approve.body.error, /External writes are refused/);
});

test('the state endpoint does not expose raw event payloads', async () => {
  const { base } = await startServer();
  await post(base, '/api/simulation/events', API_EMAIL);
  const state = await get(base, '/api/state');
  const event = state.body.events.find(item => item.id === 'api-email-1');
  assert.ok(event, 'the event should be listed');
  assert.equal('payload' in event, false, 'payloads are kept server-side');
  assert.ok(state.body.inbox.some(item => item.id === 'api-mail-1'), 'message context is available for the interface');
});

test('an unchanged boot does not rewrite the state file, and a changed runtime report still lands', async () => {
  // A1 regression: the boot-time runtime report may only be persisted when it
  // actually differs. Restarting with the same environment must not bump the
  // revision or rewrite a byte-identical file, while a genuinely different
  // report (a different configured numeric-date reading) must still be saved.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-boot-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'state.json');
  const seeded = emptyState();
  // A recorded real (non-simulated) event keeps the simulation from injecting
  // its scenario while these boots run.
  seeded.events.push({
    id: 'boot-test:real-1', type: 'email.received', at: '2026-10-01T00:00:00.000Z',
    source: 'google', connectorId: 'google', providerEventId: 'boot-test:real-1',
    summary: '', relations: [], disposition: '', payload: {}
  });
  fs.writeFileSync(stateFile, JSON.stringify(seeded, null, 2) + '\n');
  const sha = () => createHash('sha256').update(fs.readFileSync(stateFile.replace(/\.json$/, '.sqlite'))).digest('hex');

  const boot = async (extraEnv = {}) => {
    const reservation = net.createServer();
    await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    const inheritedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GOOGLE_|UNPROMPTED_)/i.test(key)));
    const child = spawn(node, [path.join(root, 'server.js')], {
      cwd: root,
      env: { ...inheritedEnv, PORT: String(port), UNPROMPTED_STATE_FILE: stateFile, UNPROMPTED_CONFIG_DIR: path.join(dir, 'config'), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    cleanups.push(() => child.kill('SIGKILL'));
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(750) });
        if (response.ok) return { base, child, health: await response.json() };
      } catch { /* not listening yet */ }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    child.kill('SIGKILL');
    throw new Error(`Server did not start. Output:\n${output}`);
  };

  const first = await boot();
  await new Promise(resolve => { first.child.once('exit', resolve); first.child.kill('SIGTERM'); });
  assert.ok(first.health.revision > 0, 'the first boot commits migration and its runtime report');
  assert.equal(fs.existsSync(stateFile), false, 'JSON is retired only after verified migration');
  assert.equal(fs.existsSync(stateFile + '.migration-backup'), true);
  const firstHash = sha();

  const second = await boot();
  await new Promise(resolve => { second.child.once('exit', resolve); second.child.kill('SIGTERM'); });
  assert.equal(second.health.revision, first.health.revision, 'an unchanged boot must not bump the revision');
  assert.equal(sha(), firstHash, 'an unchanged boot must not rewrite the file');

  const third = await boot({ UNPROMPTED_DATE_LOCALE: 'DD/MM' });
  await new Promise(resolve => { third.child.once('exit', resolve); third.child.kill('SIGTERM'); });
  assert.ok(third.health.revision > second.health.revision, 'a changed runtime report must still be recorded');
  assert.notEqual(sha(), firstHash, 'a changed runtime report rewrites the file');
});
