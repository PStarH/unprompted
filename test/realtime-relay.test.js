import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHmac, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createRelayServer } from '../src/realtime/relay-server.js';
import { verifyWebhook } from '../src/realtime/webhooks.js';
import { accountBinding, relayWatchFor, watchRelay, loadRelayClient, relayURL } from '../src/realtime/relay-client.js';
import { RealtimeObservation } from '../src/connectors/realtime.js';

const secret = 'unit-test-signing-key-with-sufficient-length';
const token = 'unit-test-relay-token-with-sufficient-length';
const routeId = 'unit_test_route_123456789';
const binding = accountBinding('github', 'test-account');
const signature = (raw, encoding = 'hex') => createHmac('sha256', secret).update(raw).digest(encoding);
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-relay-'));
  const statePath = path.join(directory, 'state.json');
  const config = { token, routes: { [routeId]: { provider: 'github', binding, secret, match: { repository: 'test/repo' } } } };
  const server = createRelayServer({ config, statePath, waitMs: 500 });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(directory, { recursive: true, force: true }); });
  const request = (target, options = {}) => fetch(url + target, options);
  const events = (query = '') => request('/v1/events' + query, { headers: { authorization: `Bearer ${token}` } });
  const post = (data, headers = {}) => { const body = JSON.stringify(data); return request(`/hooks/${routeId}`, { method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${signature(body)}`, ...headers } }); };
  return { directory, config, url, events, post, request, statePath };
}

test('relay authenticates readers, verifies raw signatures and persists metadata only', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/events')).status, 401);
  const start = await (await f.events()).json();
  const data = { repository: { full_name: 'test/repo' }, private_body: 'private content never persisted' };
  assert.equal((await f.post(data, { 'x-hub-signature-256': 'sha256=wrong' })).status, 401);
  assert.equal((await f.post({ repository: { full_name: 'different/repo' } })).status, 401);
  assert.equal((await f.post(data)).status, 200);
  const changed = await (await f.events(`?epoch=${start.epoch}&after=0`)).json();
  assert.equal(changed.changes.length, 1);
  assert.equal(changed.changes[0].binding, binding);
  assert.doesNotMatch(fs.readFileSync(f.statePath, 'utf8'), /private content|private_body|signing-key/);
  assert.equal((await f.post(data)).status, 200);
  assert.equal((await (await f.events()).json()).revision, 1, 'duplicate delivery coalesces');
});

test('an open long poll wakes immediately when a valid provider event arrives', async t => {
  const f = await fixture(t);
  const initial = await (await f.events()).json();
  const pending = f.events(`?epoch=${initial.epoch}&after=${initial.revision}`);
  await tick();
  await f.post({ repository: { full_name: 'test/repo' }, action: 'opened' });
  const result = await (await pending).json();
  assert.equal(result.revision, 1); assert.equal(result.changes.length, 1);
});

test('local relay client validates binding, catches up, receives events and aborts', async t => {
  const f = await fixture(t), controller = new AbortController();
  t.after(() => controller.abort());
  let ready, changed;
  const readyPromise = new Promise(resolve => { ready = resolve; });
  const changePromise = new Promise(resolve => { changed = resolve; });
  const sources = [{ connector: 'github', route: routeId, binding }];
  const running = watchRelay({ config: { url: f.url, token }, sources, signal: controller.signal,
    onReady: ready, onChange: changed }).catch(error => { if (!controller.signal.aborted) throw error; });
  await readyPromise;
  await f.post({ repository: { full_name: 'test/repo' }, action: 'changed' });
  await changePromise;
  controller.abort(); await running;
  assert.equal(relayWatchFor({ id: 'github', account: { id: 'replacement-account' } }, { sources }), null);
});

test('misbound relay routes cannot announce readiness', async t => {
  const f = await fixture(t), controller = new AbortController();
  await assert.rejects(watchRelay({ config: { url: f.url, token }, sources: [{ route: routeId, binding: 'a'.repeat(64) }],
    signal: controller.signal, onReady() { assert.fail('must not become ready'); }, onChange() {} }), /binding/);
});

test('public plain HTTP and credentials in relay URLs are rejected', () => {
  for (const value of ['http://example.com', 'https://user:password@example.com', 'https://example.com/path', 'https://example.com/?token=secret']) assert.throws(() => relayURL(value));
  assert.equal(relayURL('https://example.com').protocol, 'https:');
  assert.equal(relayURL('http://127.0.0.1:8787').hostname, '127.0.0.1');
});

test('Slack requires fresh signature and matching team, including URL verification signatures', async () => {
  const now = 1_800_000_000_000, timestamp = String(now / 1000);
  const route = { provider: 'slack', secret, match: { teamId: 'T123' } };
  const raw = Buffer.from(JSON.stringify({ team_id: 'T123' }));
  const headers = { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': `v0=${signature(Buffer.concat([Buffer.from(`v0:${timestamp}:`), raw]))}` };
  assert.equal((await verifyWebhook(route, headers, raw, { now })).accepted, true);
  await assert.rejects(verifyWebhook(route, headers, raw, { now: now + 301_000 }));
  await assert.rejects(verifyWebhook({ ...route, match: { teamId: 'T999' } }, headers, raw, { now }));
});

for (const [provider, payload, match, header, prefix, encoding] of [
  ['notion', { workspace_id: 'workspace-one' }, { workspaceId: 'workspace-one' }, 'x-notion-signature', 'sha256=', 'hex'],
  ['todoist', { user_id: '123' }, { userId: '123' }, 'x-todoist-hmac-sha256', '', 'base64']
]) test(`${provider} verifies its provider signature and account scope`, async () => {
  const raw = Buffer.from(JSON.stringify(payload)), headers = { [header]: prefix + signature(raw, encoding) };
  assert.equal((await verifyWebhook({ provider, secret, match }, headers, raw)).accepted, true);
  await assert.rejects(verifyWebhook({ provider, secret, match: {} }, headers, raw));
  await assert.rejects(verifyWebhook({ provider, secret, match }, headers, Buffer.from('{}')));
});

test('Google channels and Graph notifications require matching identifiers and secrets', async () => {
  const google = { provider: 'google', secret, match: { channelId: 'channel-one' } };
  const headers = { 'x-goog-channel-token': secret, 'x-goog-channel-id': 'channel-one', 'x-goog-resource-id': 'resource-one' };
  assert.equal((await verifyWebhook(google, headers, Buffer.alloc(0))).accepted, true);
  await assert.rejects(verifyWebhook(google, { ...headers, 'x-goog-channel-token': 'wrong' }, Buffer.alloc(0)));
  const graph = { provider: 'microsoft', secret, match: { subscriptionId: 'subscription-one' } };
  const body = value => Buffer.from(JSON.stringify({ value }));
  assert.equal((await verifyWebhook(graph, {}, body([{ subscriptionId: 'subscription-one', clientState: secret }]))).accepted, true);
  await assert.rejects(verifyWebhook(graph, {}, body([{ subscriptionId: 'subscription-one', clientState: secret }, { subscriptionId: 'other', clientState: secret }])));
});

test('Gmail Pub/Sub checks signed Google identity, audience, subscription and mailbox', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256' };
  const now = Date.now(), audience = 'https://events.example.test/hooks/route', serviceAccount = 'test@project.iam.gserviceaccount.com';
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid: key.kid })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({ iss: 'https://accounts.google.com', aud: audience, email: serviceAccount, email_verified: true, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 3600 })).toString('base64url');
  const jwt = `${head}.${claims}.${sign('RSA-SHA256', Buffer.from(`${head}.${claims}`), privateKey).toString('base64url')}`;
  const route = { provider: 'gmail', audience, serviceAccount, match: { subscription: 'projects/test/subscriptions/mail', email: 'mail@example.test' } };
  const raw = Buffer.from(JSON.stringify({ subscription: route.match.subscription, message: { data: Buffer.from(JSON.stringify({ emailAddress: route.match.email, historyId: '123' })).toString('base64') } }));
  const options = { now, fetchImpl: async () => ({ ok: true, json: async () => ({ keys: [key] }) }) };
  assert.equal((await verifyWebhook(route, { authorization: `Bearer ${jwt}` }, raw, options)).accepted, true);
  await assert.rejects(verifyWebhook({ ...route, audience: 'other' }, { authorization: `Bearer ${jwt}` }, raw, options));
  await assert.rejects(verifyWebhook({ ...route, match: { ...route.match, email: 'other@example.test' } }, { authorization: `Bearer ${jwt}` }, raw, options));
});

test('Graph handshake does not enqueue content; Notion handshake never trusts an unsigned secret automatically', async t => {
  const f = await fixture(t);
  f.config.routes[routeId] = { provider: 'microsoft', binding, secret, match: {} };
  const response = await f.request(`/hooks/${routeId}?validationToken=hello%20world`, { method: 'POST', body: '' });
  assert.equal(await response.text(), 'hello world');
  assert.equal((await (await f.events()).json()).revision, 0);
  f.config.routes[routeId] = { provider: 'notion', binding, secret: '', match: { workspaceId: 'workspace' } };
  const response2 = await f.request(`/hooks/${routeId}`, { method: 'POST', body: JSON.stringify({ verification_token: secret }) });
  assert.equal(response2.status, 200);
  assert.equal(f.config.routes[routeId].secret, '');
  assert.equal((await f.request(`/v1/verification/${routeId}`)).status, 401);
  assert.equal((await (await f.events()).json()).revision, 0);
});

test('partial event coverage keeps periodic reads and never claims full realtime', async () => {
  const observer = new RealtimeObservation({ connectors: [{ id: 'slack', live: true, realtimeCoverage: 'partial', watch(options) { options.onReady(); } }],
    sync: { async runConnector() { return { failed: false }; } } });
  try {
    observer.start(); await tick(); await observer.whenIdle();
    assert.equal(observer.describe()[0].mode, 'event_assisted');
    assert.deepEqual(observer.activeIds, []);
  } finally { observer.stop(); }
});

test('relay restart forces recovery without pretending a provider event was delivered', async () => {
  const controller = new AbortController();
  let calls = 0, ready = 0, recovered = 0;
  const sources = [{ route: routeId, binding }];
  await watchRelay({ config: { url: 'https://events.example.test', token }, sources, signal: controller.signal,
    fetchImpl: async () => new Response(JSON.stringify({ epoch: ++calls === 1 ? 'first' : 'restarted', revision: 0,
      changes: [], routes: [{ id: routeId, binding }] })),
    onReady() { ready++; }, onChange(details) { assert.equal(details.recovery, true); recovered++; controller.abort(); } });
  assert.equal(ready, 1); assert.equal(recovered, 1);
});

test('relay state write failure does not acknowledge or publish a notification', async t => {
  const f = await fixture(t);
  fs.mkdirSync(f.statePath + '.tmp'); // prevent the atomic state file from being written
  assert.equal((await f.post({ repository: { full_name: 'test/repo' } })).status, 503);
  const data = await (await f.events()).json();
  assert.equal(data.revision, 0); assert.deepEqual(data.changes, []);
});

test('setup CLI generates private files, refuses overwrite, adds a bound route and flags missing fields', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-relay-cli-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, ['scripts/realtime-relay.mjs', ...args], { encoding: 'utf8' });
  assert.equal(run('init', directory, 'https://events.example.test').status, 0);
  assert.equal(run('init', directory, 'https://events.example.test').status, 1);
  assert.equal(run('add', directory, 'github', binding).status, 0);
  const config = loadRelayClient(path.join(directory, 'client.json'));
  assert.equal(config.sources[0].binding, binding);
  assert.equal(fs.statSync(path.join(directory, 'server.json')).mode & 0o777, 0o600);
  assert.equal(run('check', directory).status, 1);
  const server = JSON.parse(fs.readFileSync(path.join(directory, 'server.json')));
  Object.values(server.routes)[0].match.repository = 'test/repo';
  fs.writeFileSync(path.join(directory, 'server.json'), JSON.stringify(server));
  assert.equal(run('check', directory).status, 0);
});
