import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createHmac, createHash } from 'node:crypto';
import { createRelayServer } from '../src/realtime/relay-server.js';
import { SubscriptionManager } from '../src/realtime/subscriptions.js';
import { RealtimeState } from '../src/realtime/local-state.js';
import { SqliteStore } from '../src/durable/store.js';
import { accountBinding, watchRelay } from '../src/realtime/relay-client.js';
import { RealtimeSettings, readRealtimeOptions } from '../src/realtime/settings.js';
import { watchSlackSocket } from '../src/connectors/slack-socket.js';
import { watchReminders } from '../src/realtime/reminders-events.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
const token = 'lifecycle-test-reader-key-with-at-least-32-characters';
const managementToken = 'lifecycle-test-management-key-with-at-least-32-characters';
const tick = () => new Promise(resolve => setImmediate(resolve));
async function fixture(t, id, options = {}, api = async () => ({})) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-lifecycle-'));
  const config = { token, managementToken, routes: {} }, statePath = path.join(directory, 'relay.json');
  const servers = [];
  async function start() {
    const server = createRelayServer({ config: structuredClone(config), statePath }); servers.push(server);
    server.listen(0, '127.0.0.1'); await once(server, 'listening'); return { server, url: `http://127.0.0.1:${server.address().port}` };
  }
  const relay = await start();
  const connector = { id, live: true, account: { id: 'account', teamId: 'T123', workspaceId: 'workspace' },
    config: { accountEmail: 'mail@example.test', readGmail: false, readDrive: true, readCalendar: false },
    async requestApi(input) { return { body: await api(input) }; } };
  const binding = accountBinding(id, connector.account.id);
  const store = new SqliteStore(path.join(directory, 'workspace.sqlite'));
  const state = new RealtimeState(store);
  const manager = new SubscriptionManager({ state, connectors: [connector], relayConfig: { url: relay.url, token, managementToken }, providers: { [id]: { enabled: true, binding, ...options } } });
  t.after(async () => { for (const { server } of [relay]) server.closeAllConnections(); for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const read = () => fetch(relay.url + '/v1/events', { headers: { authorization: `Bearer ${token}` } }).then(r => r.json());
  return { directory, relay, start, config, statePath, connector, manager, store, state, read };
}
const failure = status => Object.assign(new Error('injected provider failure'), { status });

test('management key is required for route mutation; managed routes survive restart without OAuth credentials', async t => {
  const f = await fixture(t, 'notion');
  const record = (await f.manager.ensure(f.connector)).records[0];
  assert.equal(record.state, 'unverified');
  assert.equal((await f.read()).routes.length, 1);
  assert.equal((await fetch(f.relay.url + '/v1/manage/' + record.route, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } })).status, 401);
  const restarted = await f.start();
  const data = await (await fetch(restarted.url + '/v1/events', { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(data.routes[0].id, record.route);
  assert.doesNotMatch(JSON.stringify(data), /secret|management-key|reader-key/);
  assert.doesNotMatch(fs.readFileSync(f.statePath, 'utf8'), /accessToken|refreshToken/);
});

test('Drive channels renew with overlap and retain the old channel for catch-up cleanup', async t => {
  let watches = 0, stopped = 0;
  const f = await fixture(t, 'google', {}, async input => {
    if (input.path.endsWith('startPageToken')) return { startPageToken: 'independent-watch-token' };
    if (input.path.includes('changes/watch')) { watches++; return { id: input.body.id, resourceId: 'resource-' + watches, expiration: String(Date.now() + 86400000) }; }
    if (input.path.endsWith('channels/stop')) { stopped++; return {}; }
    throw new Error('Unexpected endpoint ' + input.path);
  });
  f.state.write('checkpoint-proof', { drive: 'existing-ingestion-token' });
  const first = (await f.manager.ensure(f.connector)).records[0];
  assert.equal(first.state, 'active'); assert.equal(watches, 1);
  assert.equal((await f.manager.ensure(f.connector)).records[0].route, first.route); assert.equal(watches, 1);
  f.manager.now = () => Date.now() + 25 * 3600000;
  const second = (await f.manager.ensure(f.connector)).records[0];
  assert.notEqual(second.route, first.route); assert.equal(second.retired[0].route, first.route);
  assert.equal((await f.read()).routes.length, 2); assert.equal(stopped, 0);
  await f.manager.remove(f.connector, first);
  assert.equal(stopped, 1); assert.equal((await f.read()).routes.length, 1);
  assert.deepEqual(f.state.read('checkpoint-proof'), { drive: 'existing-ingestion-token' });
});

test('Calendar requests the primary resource and uses the provider expiration', async t => {
  const calls = [];
  const f = await fixture(t, 'google', {}, async input => { calls.push(input); return { id: input.body.id, resourceId: 'calendar-resource', expiration: String(Date.now() + 3600000) }; });
  f.connector.config.readDrive = false; f.connector.config.readCalendar = true;
  const result = await f.manager.ensure(f.connector);
  assert.equal(result.errors.length, 0); assert.equal(result.records[0].kind, 'calendar');
  assert.equal(calls[0].path, '/calendar/v3/calendars/primary/events/watch');
  assert.equal(calls[0].body.params.ttl, '86400'); assert.equal(result.records[0].resourceId, 'calendar-resource');
});

test('Gmail provisions Pub/Sub with preserved IAM policy and renews watch without changing checkpoints', async t => {
  const calls = []; let exists = false;
  const f = await fixture(t, 'google', { gmailPush: true, projectId: 'test-project', serviceAccount: 'push@test-project.iam.gserviceaccount.com' }, async input => {
    calls.push(input);
    if (input.path.endsWith(':getIamPolicy')) return { etag: 'keep-etag', bindings: [{ role: 'roles/viewer', members: ['user:owner@example.test'] }] };
    if (input.path.includes('/topics/') && input.method === 'GET') { if (!exists) throw failure(404); return { labels: { unprompted_owner: createHash('sha256').update(f.state.identity()).digest('hex').slice(0, 32) } }; }
    if (input.path.includes('/subscriptions/') && input.method === 'GET') { if (!exists) throw failure(404); return { labels: { unprompted_owner: createHash('sha256').update(f.state.identity()).digest('hex').slice(0, 32) }, topic: f.manager.records()[0].topic }; }
    if (input.path.endsWith('/watch')) { exists = true; return { historyId: 'never-commit-watch-history', expiration: String(Date.now() + 7 * 86400000) }; }
    return {};
  });
  f.connector.config.readDrive = false; f.connector.config.readGmail = true;
  const first = (await f.manager.ensure(f.connector)).records[0];
  assert.equal(first.state, 'active'); assert.equal(first.topicOwned, true); assert.equal(first.subscriptionOwned, true);
  const policy = calls.find(c => c.path.endsWith(':setIamPolicy')).body.policy;
  assert.equal(policy.etag, 'keep-etag'); assert.equal(policy.bindings[0].role, 'roles/viewer');
  assert.ok(policy.bindings.some(b => b.members.includes('serviceAccount:gmail-api-push@system.gserviceaccount.com')));
  const put = calls.find(c => c.path.includes('/subscriptions/') && c.method === 'PUT');
  assert.equal(put.body.pushConfig.oidcToken.serviceAccountEmail, 'push@test-project.iam.gserviceaccount.com');
  assert.equal(put.body.messageRetentionDuration, '604800s');
  f.manager.now = () => Date.now() + 25 * 3600000;
  const renewed = (await f.manager.ensure(f.connector)).records[0];
  assert.equal(renewed.route, first.route); assert.equal(calls.filter(c => c.path.endsWith('/watch')).length, 2);
  assert.equal(f.store.state.cursors.google, undefined);
  await f.manager.disconnect(f.connector);
  assert.ok(calls.some(c => c.path.endsWith('/stop'))); assert.ok(calls.some(c => c.method === 'DELETE' && c.path.includes('/subscriptions/')));
});

test('Graph adopts an accepted creation after a lost response, renews, and recreates missing subscriptions', async t => {
  let created = 0, patched = 0, missing = false, remote;
  const f = await fixture(t, 'microsoft', { tenantId: 'a'.repeat(32) }, async input => {
    if (input.method === 'GET') return { value: remote ? [remote] : [] };
    if (input.method === 'PATCH') { patched++; if (missing) throw failure(404); return { ...remote, expirationDateTime: input.body.expirationDateTime }; }
    if (input.method === 'POST') { created++; remote = { id: 'graph-' + created, resource: input.body.resource, notificationUrl: input.body.notificationUrl, expirationDateTime: input.body.expirationDateTime }; return remote; }
    return {};
  });
  const first = (await f.manager.ensure(f.connector)).records[0];
  assert.equal(first.providerId, 'graph-1');
  f.manager.save({ ...first, renewAt: new Date(0).toISOString() });
  await f.manager.ensure(f.connector); assert.equal(patched, 1);
  missing = true; remote = null;
  const current = f.manager.records()[0]; f.manager.save({ ...current, renewAt: new Date(0).toISOString() });
  const recreated = (await f.manager.ensure(f.connector)).records[0]; assert.equal(recreated.providerId, 'graph-2');
  await f.manager.disconnect(f.connector); assert.equal((await f.read()).routes.length, 0);
});

test('GitHub checks permissions honestly and backs off instead of retrying creates in a hot loop', async t => {
  let calls = 0;
  const f = await fixture(t, 'github', { repositories: ['owner/repository'] }, async () => { calls++; throw failure(403); });
  const failed = await f.manager.ensure(f.connector); assert.equal(failed.errors[0].status, 403);
  assert.equal(f.manager.records()[0].state, 'failed');
  await f.manager.ensure(f.connector); assert.equal(calls, 1);
});

test('GitHub creates and repairs exactly the configured callback, then removes it on disconnect', async t => {
  let remote, created = 0, repaired = 0;
  const f = await fixture(t, 'github', { repositories: ['owner/repository'] }, async input => {
    if (input.method === 'GET') return remote ? [remote] : [];
    if (input.method === 'POST') { created++; remote = { id: 42, active: true, config: input.body.config }; return remote; }
    if (input.method === 'PATCH') { repaired++; return { ...remote, active: true }; }
    return {};
  });
  const first = (await f.manager.ensure(f.connector)).records[0];
  assert.equal(first.state, 'active'); assert.equal(created, 1);
  f.manager.save({ ...first, renewAt: new Date(0).toISOString() });
  await f.manager.ensure(f.connector); assert.equal(created, 1); assert.equal(repaired, 1);
  const removed = await f.manager.disconnect(f.connector); assert.equal(removed.cleanupPending, 0); assert.equal((await f.read()).routes.length, 0);
});

for (const id of ['notion', 'todoist', 'slack']) test(`${id} manual subscriptions never become active merely because the relay is reachable`, async t => {
  const f = await fixture(t, id, { signingSecret: 'local-console-provider-signing-secret' });
  const result = await f.manager.ensure(f.connector);
  assert.equal(result.records[0].state, 'unverified'); assert.equal((await f.read()).routes[0].subscription.state, 'unverified');
});

test('replaced accounts cannot inherit subscription settings; stale relay routes are revoked', async t => {
  const f = await fixture(t, 'notion');
  await f.manager.ensure(f.connector);
  f.connector.account.id = 'replacement';
  assert.equal(f.manager.available(f.connector), false);
  await f.manager.recover(); assert.equal((await f.read()).routes.length, 0);
  assert.equal(f.manager.records()[0].state, 'orphaned'); assert.equal(f.manager.records()[0].secret, undefined);
});

test('relay ACK waits for the local incremental sync and persists on both sides', async t => {
  const f = await fixture(t, 'github', { repositories: ['owner/repository'] }, async input => input.method === 'GET' ? [] : { id: 1, active: true });
  const record = (await f.manager.ensure(f.connector)).records[0];
  const body = JSON.stringify({ repository: { full_name: 'owner/repository' }, action: 'updated' });
  await fetch(f.relay.url + '/hooks/' + record.route, { method: 'POST', body,
    headers: { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', record.secret).update(body).digest('hex') } });
  let release, changed;
  const change = new Promise(resolve => { changed = resolve; });
  const controller = new AbortController(); t.after(() => controller.abort());
  const running = watchRelay({ config: { url: f.relay.url, token }, sources: [{ route: record.route, binding: record.binding }], state: f.state,
    signal: controller.signal, onReady() {}, onChange() { changed(); return new Promise(resolve => { release = resolve; }); } }).catch(e => { if (!controller.signal.aborted) throw e; });
  await change;
  assert.equal(JSON.parse(fs.readFileSync(f.statePath)).acknowledgements.length, 0);
  release(true);
  for (let i = 0; i < 100; i++) { const saved = JSON.parse(fs.readFileSync(f.statePath)); if (saved.acknowledgements.length) break; await new Promise(r => setTimeout(r, 5)); }
  const saved = JSON.parse(fs.readFileSync(f.statePath)); assert.equal(saved.acknowledgements.length, 1); assert.equal(saved.acknowledgements[0][1].revision, 1);
  for (let i = 0; i < 100; i++) {
    const value = f.store.db.prepare("SELECT value FROM metadata WHERE key LIKE 'realtime:relay:%'").get();
    if (value && JSON.parse(value.value).revision === 1) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  controller.abort(); await running;
  const persisted = f.store.db.prepare("SELECT value FROM metadata WHERE key LIKE 'realtime:relay:%'").all();
  assert.equal(JSON.parse(persisted[0].value).revision, 1);
});

test('failed local catch-up leaves the durable invalidation pending and never ACKs', async t => {
  const f = await fixture(t, 'notion');
  const record = (await f.manager.ensure(f.connector)).records[0];
  await assert.rejects(watchRelay({ config: { url: f.relay.url, token }, sources: [{ route: record.route, binding: record.binding }], state: f.state,
    signal: new AbortController().signal, onReady: () => false, onChange() {} }), /catch-up failed/);
  assert.equal(JSON.parse(fs.readFileSync(f.statePath)).acknowledgements.length, 0);
  const persisted = f.store.db.prepare("SELECT value FROM metadata WHERE key LIKE 'realtime:relay:%'").all();
  assert.ok(JSON.parse(persisted[0].value).pending);
});

test('provider configuration is account-bound and descriptions never export secrets', async t => {
  const f = await fixture(t, 'notion');
  const settings = new RealtimeSettings({ directory: f.directory, connectors: () => [f.connector] });
  settings.configureProvider({ connector: 'notion', enabled: true, signingSecret: 'sensitive-local-provider-signing-secret' });
  assert.equal(readRealtimeOptions(f.directory).providers.notion.binding, accountBinding('notion', 'account'));
  assert.doesNotMatch(JSON.stringify(settings.describe()), /sensitive-local-provider-signing-secret/);
  f.connector.account.id = 'replacement'; assert.deepEqual(settings.describe().providers, []);
});

test('Slack durably records an invalidation before transport ACK and deduplicates completed events', async () => {
  const state = new RealtimeState(); let socket, changes = 0, release;
  class Socket extends EventTarget {
    constructor() { super(); socket = this; }
    send() { assert.equal(state.read('slack:T123')[0].pending, true); }
    close() {}
    message(value) { const e = new Event('message'); e.data = JSON.stringify(value); this.dispatchEvent(e); }
  }
  const controller = new AbortController();
  await watchSlackSocket({ token: 'local-token', teamId: 'T123', signal: controller.signal, state, WebSocketImpl: Socket,
    fetchImpl: async () => ({ ok: true, json: async () => ({ ok: true, url: 'wss://test.slack.com/' }) }),
    onReady() {}, onError() {}, onChange() { changes++; return new Promise(resolve => { release = resolve; }); } });
  socket.message({ type: 'hello' }); await tick();
  const envelope = { type: 'events_api', envelope_id: 'envelope', payload: { team_id: 'T123', event_id: 'event' } };
  socket.message(envelope); assert.equal(changes, 1); release(true); await tick();
  // The second delivery must be ACKed without another provider read.
  socket.send = () => {};
  socket.message(envelope); assert.equal(changes, 1); controller.abort();
});

test('EventKit helper signals trigger coalesced reads and abort terminates the native process', async () => {
  const child = new EventEmitter(); child.stdout = new PassThrough(); let killed = false, ready = 0, changed = 0;
  child.kill = () => { killed = true; };
  const controller = new AbortController();
  await watchReminders({ signal: controller.signal, platform: 'darwin', helper: '/test/helper', spawnImpl: () => child,
    onReady: () => { ready++; }, onChange: () => { changed++; }, onError() { assert.fail('unexpected native failure'); } });
  child.stdout.write('{"type":"ready"}\n{"type":"change"}\n{"type":"change"}\n');
  await new Promise(resolve => setTimeout(resolve, 120)); assert.equal(ready, 1); assert.equal(changed, 1);
  child.stdout.write('{"type":"recovery"}\n'); assert.equal(changed, 2);
  controller.abort(); assert.equal(killed, true);
});

test('Gmail Pub/Sub is opt-in and does not provision billing resources for ordinary Google setup', async t => {
  let pubsub = 0;
  const f = await fixture(t, 'google', {}, async input => {
    if (input.origin === 'https://pubsub.googleapis.com') pubsub++;
    if (input.path.endsWith('startPageToken')) return { startPageToken: 'start' };
    return { id: input.body.id, resourceId: 'resource', expiration: String(Date.now() + 86400000) };
  });
  f.connector.config.readGmail = true;
  const result = await f.manager.ensure(f.connector);
  assert.equal(result.records.length, 1); assert.equal(result.records[0].kind, 'drive'); assert.equal(pubsub, 0);
});

test('manual signing-secret updates repair the existing route immediately', async t => {
  const f = await fixture(t, 'notion');
  const original = (await f.manager.ensure(f.connector)).records[0];
  f.manager.providers.notion.signingSecret = 'new-verified-notion-signing-secret';
  const updated = (await f.manager.ensure(f.connector)).records[0];
  assert.equal(updated.route, original.route); assert.equal(updated.secret, 'new-verified-notion-signing-secret');
  const payload = JSON.stringify({ workspace_id: 'workspace' });
  const response = await fetch(f.relay.url + '/hooks/' + updated.route, { method: 'POST', body: payload,
    headers: { 'x-notion-signature': 'sha256=' + createHmac('sha256', updated.secret).update(payload).digest('hex') } });
  assert.equal(response.status, 200); assert.equal((await f.read()).changes.length, 1);
});

test('managed route deletion does not accumulate tombstones across channel replacements', async t => {
  const f = await fixture(t, 'notion');
  const record = (await f.manager.ensure(f.connector)).records[0];
  for (let index = 0; index < 105; index++) {
    const id = 'temporary_channel_' + String(index).padStart(16, '0');
    await f.manager.relay('PUT', id, f.manager.route(f.connector, record));
    await f.manager.relay('DELETE', id);
  }
  const saved = JSON.parse(fs.readFileSync(f.statePath));
  assert.equal(Object.keys(saved.managedRoutes).length, 1);
  const restarted = await f.start();
  const response = await fetch(restarted.url + '/v1/events', { headers: { authorization: `Bearer ${token}` } });
  assert.equal(response.status, 200);
});

test('Notion verification survives relay restart and requires the management key', async t => {
  const f = await fixture(t, 'notion');
  const record = (await f.manager.ensure(f.connector)).records[0];
  const response = await fetch(f.relay.url + '/hooks/' + record.route, { method: 'POST', body: JSON.stringify({ verification_token: 'pending-platform-verification-token' }) });
  assert.equal(response.status, 200);
  const restarted = await f.start();
  const target = restarted.url + '/v1/verification/' + record.route;
  assert.equal((await fetch(target, { headers: { authorization: `Bearer ${token}` } })).status, 401);
  const value = await (await fetch(target, { headers: { authorization: `Bearer ${managementToken}` } })).json();
  assert.equal(value.verificationToken, 'pending-platform-verification-token');
});

test('fresh relay management connects before any provider route exists and never exports management keys', async t => {
  const f = await fixture(t, 'notion');
  const settings = new RealtimeSettings({ directory: f.directory, connectors: () => [f.connector] });
  const result = await settings.connectRelay({ url: f.relay.url, token, managementToken });
  assert.equal(result.relay.managementConfigured, true); assert.deepEqual(result.relay.sources, []);
  assert.doesNotMatch(JSON.stringify(result), /lifecycle-test-management-key/);
  assert.equal(readRealtimeOptions(f.directory).relayConfig.managementToken, managementToken);
});

test('bounded settle reads recover content that is not visible during the first reconnect read', async () => {
  const { RealtimeObservation } = await import('../src/connectors/realtime.js');
  let visible = false, observed = false, calls = 0;
  const connector = { id: 'test', live: true, watch({ onReady }) { onReady(); } };
  const observer = new RealtimeObservation({ connectors: [connector], settleDelaysMs: [10, 40], options: {}, sync: { async runConnector() { calls++; if (visible) observed = true; return {}; } } });
  observer.start(); await tick(); assert.equal(calls, 1);
  visible = true;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(observed, true); assert.equal(calls, 3);
  observer.stop();
});

test('disconnection invalidates relay routes even when provider cleanup rejects the revoked credential', async t => {
  let revoking = false;
  const f = await fixture(t, 'github', { repositories: ['owner/repository'] }, async input => {
    if (input.method === 'GET') return [];
    if (input.method === 'DELETE' && revoking) throw failure(401);
    return { id: 1, active: true };
  });
  await f.manager.ensure(f.connector); revoking = true;
  const result = await f.manager.disconnect(f.connector);
  assert.equal(result.cleanupPending, 1); assert.equal((await f.read()).routes.length, 0);
  assert.equal(f.manager.records()[0].state, 'cleanup_pending');
});

test('Slack manifest APIs rotate local configuration tokens, preserve unrelated fields, and restore owned changes', async t => {
  const f = await fixture(t, 'slack', { appId: 'A12345678', configAccessToken: 'old-local-app-configuration-token', configRefreshToken: 'local-app-refresh-token' });
  let manifest = { display_information: { name: 'Existing app' }, settings: { socket_mode_enabled: false, event_subscriptions: { user_events: ['reaction_added'] }, interactivity: { is_enabled: true } } };
  const calls = [];
  f.connector.fetchImpl = async (url, options) => {
    const method = new URL(url).pathname.split('/').at(-1), params = new URLSearchParams(options.body); calls.push(method);
    if (method === 'tooling.tokens.rotate') return { ok: true, json: async () => ({ ok: true, token: 'rotated-local-config-token', refresh_token: 'rotated-local-refresh-token', exp: Math.floor(Date.now() / 1000) + 43200 }) };
    assert.equal(options.headers.authorization, 'Bearer rotated-local-config-token');
    if (method === 'apps.manifest.export') return { ok: true, json: async () => ({ ok: true, manifest: structuredClone(manifest) }) };
    manifest = JSON.parse(params.get('manifest'));
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const result = await f.manager.configureSlack(f.connector);
  assert.equal(result.automated, true); assert.equal(manifest.settings.socket_mode_enabled, true);
  assert.deepEqual(manifest.settings.event_subscriptions.user_events, ['reaction_added', 'message.im', 'message.mpim']);
  assert.equal(manifest.settings.interactivity.is_enabled, true);
  assert.equal(f.state.read('slack-config:' + accountBinding('slack', 'account')).refreshToken, 'rotated-local-refresh-token');
  await f.manager.configureSlack(f.connector, { restore: true });
  assert.equal(manifest.settings.socket_mode_enabled, false); assert.deepEqual(manifest.settings.event_subscriptions.user_events, ['reaction_added']);
  assert.equal(calls.filter(c => c === 'tooling.tokens.rotate').length, 1);
});

test('Graph reauthorization lifecycle notifications renew locally and are recovery signals, not content verification', async t => {
  let reauthorized = 0, renewed = 0;
  const f = await fixture(t, 'microsoft', {}, async input => {
    if (input.path.endsWith('/reauthorize')) { reauthorized++; return {}; }
    if (input.method === 'GET') return { value: [] };
    if (input.method === 'PATCH') renewed++;
    return { id: 'graph-subscription', expirationDateTime: new Date(Date.now() + 86400000).toISOString() };
  });
  let ready, delivered;
  const waiting = new Promise(resolve => { ready = resolve; });
  const recovered = new Promise(resolve => { delivered = resolve; });
  const controller = new AbortController(); t.after(() => controller.abort());
  const running = f.manager.watch(f.connector, { signal: controller.signal, onReady: () => { ready(); }, onError() {}, onChange(details) { assert.equal(details.recovery, true); delivered(); controller.abort(); return true; } }).catch(error => { if (!controller.signal.aborted) throw error; });
  await waiting;
  const record = f.manager.records()[0];
  await fetch(f.relay.url + '/hooks/' + record.route, { method: 'POST', body: JSON.stringify({ value: [{ subscriptionId: record.providerId, clientState: record.secret, lifecycleEvent: 'reauthorizationRequired' }] }) });
  await recovered; await running; assert.equal(reauthorized, 1); assert.equal(renewed, 1);
});

test('a sleep-sized timer gap aborts the stale transport, reconnects and rereads the source', async () => {
  const { RealtimeObservation } = await import('../src/connectors/realtime.js');
  let now = 0, reads = 0; const callbacks = [];
  const observer = new RealtimeObservation({ clock: () => now, wakeCheckMs: 5, settleDelaysMs: [], options: {},
    connectors: [{ id: 'source', live: true, watch(options) { callbacks.push(options); options.onReady(); } }],
    sync: { async runConnector() { reads++; return {}; } } });
  try {
    observer.start(); await tick(); await observer.whenIdle(); assert.equal(callbacks.length, 1);
    now = 60000;
    for (let index = 0; index < 100 && callbacks.length < 2; index++) await new Promise(resolve => setTimeout(resolve, 5));
    await observer.whenIdle(); assert.equal(callbacks.length, 2); assert.equal(callbacks[0].signal.aborted, true); assert.ok(reads >= 2);
    const previous = reads; callbacks[0].onChange(); await tick(); assert.equal(reads, previous);
  } finally { observer.stop(); }
});

test('a changed Gmail relay hostname repairs the existing push subscription without stopping the new watch', async t => {
  let exists = false, stops = 0; const callbacks = [];
  const f = await fixture(t, 'google', { gmailPush: true, projectId: 'test-project', serviceAccount: 'push@test-project.iam.gserviceaccount.com' }, async input => {
    if (input.path.endsWith(':getIamPolicy')) return { bindings: [] };
    if (input.method === 'GET' && input.path.includes('/topics/')) { if (!exists) throw failure(404); return { labels: { unprompted_owner: createHash('sha256').update(f.state.identity()).digest('hex').slice(0, 32) } }; }
    if (input.method === 'GET' && input.path.includes('/subscriptions/')) { if (!exists) throw failure(404); return { labels: { unprompted_owner: createHash('sha256').update(f.state.identity()).digest('hex').slice(0, 32) }, topic: f.manager.records()[0].topic }; }
    if (input.path.endsWith(':modifyPushConfig')) callbacks.push(input.body.pushConfig.pushEndpoint);
    if (input.path.endsWith('/stop')) stops++;
    if (input.path.endsWith('/watch')) { exists = true; return { expiration: String(Date.now() + 7 * 86400000) }; }
    return {};
  });
  f.connector.config.readGmail = true; f.connector.config.readDrive = false;
  const first = (await f.manager.ensure(f.connector)).records[0];
  const restarted = await f.start(); f.manager.relayConfig.url = restarted.url;
  const second = (await f.manager.ensure(f.connector)).records[0];
  assert.equal(second.route, first.route); assert.equal(second.retired.length, 0);
  assert.equal(callbacks.at(-1), restarted.url + '/hooks/' + first.route); assert.equal(stops, 0);
});

test('a Google delivery arriving before watch creation returns survives final resource binding', async t => {
  const f = await fixture(t, 'google');
  const id = 'pending_google_channel_route';
  const route = { provider: 'google', binding: accountBinding('google', 'account'), secret: 'channel-signing-secret-long-enough', match: { channelId: 'known-channel-id' } };
  await f.manager.relay('PUT', id, route);
  const response = await fetch(f.relay.url + '/hooks/' + id, { method: 'POST', headers: {
    'x-goog-channel-token': route.secret, 'x-goog-channel-id': route.match.channelId,
    'x-goog-resource-id': 'returned-resource', 'x-goog-resource-state': 'change', 'x-goog-message-number': '2'
  } });
  assert.equal(response.status, 200);
  await f.manager.relay('PUT', id, { ...route, match: { ...route.match, resourceId: 'returned-resource' } });
  assert.equal((await f.read()).changes.length, 1);
  const restarted = await f.start();
  const restored = await (await fetch(restarted.url + '/v1/events', { headers: { authorization: `Bearer ${token}` } })).json();
  assert.equal(restored.changes.length, 1);
  await f.manager.relay('DELETE', id); assert.equal((await f.read()).changes.length, 0);
});
