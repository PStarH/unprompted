import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { createRelayServer } from '../src/realtime/relay-server.js';
import { relayFetch } from '../src/realtime/relay-fetch.js';
import { verifyWebhook } from '../src/realtime/webhooks.js';
import { accountBinding, watchRelay } from '../src/realtime/relay-client.js';
import { RealtimeObservation } from '../src/connectors/realtime.js';

const token = 'test-hardening-token-with-at-least-thirty-two-characters';
const secret = 'test-hardening-signature-secret';
const id = 'test_hardening_route';
const binding = accountBinding('github', 'account');
async function fixture(t, route = { provider: 'github', match: { repository: 'test/repo' } }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'realtime-hardening-'));
  const statePath = path.join(directory, 'state.json');
  const config = { token, routes: { [id]: { binding, secret, ...route } } };
  const servers = [];
  t.after(async () => { for (const server of servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } fs.rmSync(directory, { recursive: true, force: true }); });
  async function start() {
    const server = createRelayServer({ config, statePath }); servers.push(server);
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}`;
    return { server, url,
      read: query => fetch(url + '/v1/events' + (query || ''), { headers: { authorization: `Bearer ${token}` } }).then(r => r.json()),
      post: (body, headers) => fetch(url + '/hooks/' + id, { method: 'POST', body, headers }) };
  }
  return { start, config, statePath };
}
const signed = body => ({ 'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') });

test('restart replays saved markers even with an old higher revision and suppresses retries', async t => {
  const f = await fixture(t), first = await f.start();
  const body = JSON.stringify({ repository: { full_name: 'test/repo' } });
  assert.equal((await first.post(body, signed(body))).status, 200);
  first.server.closeAllConnections(); await new Promise(resolve => first.server.close(resolve));
  const second = await f.start();
  const data = await second.read('?epoch=old&after=999');
  assert.equal(data.revision, 1); assert.equal(data.changes.length, 1);
  assert.ok(data.changes[0].observedAt); assert.equal(data.changes[0].routeKey, undefined);
  assert.equal((await second.post(body, signed(body))).status, 200);
  assert.equal((await second.read()).revision, 1);
  f.config.routes[id].binding = accountBinding('github', 'replacement');
  const third = await f.start();
  assert.deepEqual((await third.read()).changes, []);
});

test('failed persistence does not cache a delivery; repaired storage accepts its retry', async t => {
  const f = await fixture(t), relay = await f.start();
  fs.mkdirSync(f.statePath + '.tmp');
  const body = JSON.stringify({ repository: { full_name: 'test/repo' } });
  assert.equal((await relay.post(body, signed(body))).status, 503);
  fs.rmdirSync(f.statePath + '.tmp');
  assert.equal((await relay.post(body, signed(body))).status, 200);
  assert.equal((await relay.read()).revision, 1);
});

test('corrupt saved relay state fails closed', async t => {
  const f = await fixture(t); fs.writeFileSync(f.statePath, '{');
  assert.throws(() => createRelayServer({ config: f.config, statePath: f.statePath }), /Relay state is invalid/);
});

test('channel resource binding, monotonic delivery numbers, and handshake status survive restart', async t => {
  const f = await fixture(t, { provider: 'google', match: { channelId: 'channel', resourceId: 'resource' } });
  const relay = await f.start();
  const headers = { 'x-goog-channel-token': secret, 'x-goog-channel-id': 'channel', 'x-goog-resource-id': 'resource', 'x-goog-message-number': '1', 'x-goog-resource-state': 'sync' };
  assert.equal((await relay.post('', headers)).status, 200); assert.equal((await relay.read()).revision, 0);
  headers['x-goog-resource-state'] = 'exists'; headers['x-goog-message-number'] = '4';
  assert.equal((await relay.post('', { ...headers, 'x-goog-resource-id': 'other' })).status, 401);
  assert.equal((await relay.post('', headers)).status, 200);
  const restarted = await f.start();
  assert.equal((await restarted.post('', { ...headers, 'x-goog-message-number': '3' })).status, 200);
  assert.equal((await restarted.read()).revision, 1);
  assert.equal((await restarted.post('', { ...headers, 'x-goog-message-number': '5' })).status, 200);
  assert.equal((await restarted.read()).revision, 2);
});

test('Graph checks configured tenant and resource as well as secret and subscription', async () => {
  const route = { provider: 'microsoft', secret, match: { subscriptionId: 'subscription', tenantId: 'tenant', resource: 'users/user/messages/message' } };
  const item = { clientState: secret, subscriptionId: 'subscription', tenantId: 'tenant', resource: route.match.resource };
  const check = value => verifyWebhook(route, {}, Buffer.from(JSON.stringify({ value: [value] })));
  assert.equal((await check(item)).accepted, true);
  assert.equal((await check({ ...item, resource: item.resource + '/child' })).accepted, true);
  assert.equal((await check({ ...item, resource: undefined, lifecycleEvent: 'missed' })).accepted, true);
  await assert.rejects(check({ ...item, tenantId: 'other' }));
  await assert.rejects(check({ ...item, resource: 'other' }));
});

test('relay network requests reject private, mapped, mixed and rebound DNS answers', async () => {
  for (const address of ['10.0.0.1', '169.254.169.254', '172.16.0.1', '192.168.0.1', '100.64.0.1', '::ffff:127.0.0.1', 'fc00::1', '2001:db8::1', '2002:7f00:1::']) {
    await assert.rejects(relayFetch('https://relay.example.test/v1/events', { lookupImpl: async () => [{ address, family: address.includes(':') ? 6 : 4 }] }), /Private relay/);
  }
  await assert.rejects(relayFetch('https://relay.example.test', { lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }] }), /Private relay/);
  await assert.rejects(relayFetch('http://localhost', { lookupImpl: async () => [{ address: '8.8.8.8', family: 4 }] }), /Private relay/);
  await assert.rejects(relayFetch('https://192.168.0.1'));
});

test('pinned loopback transport works and rejects redirects without forwarding bearer tokens', async t => {
  let requests = 0;
  const server = createServer((req, res) => { requests++; assert.equal(req.headers.authorization, 'Bearer private-key');
    if (req.url === '/redirect') { res.writeHead(302, { location: 'http://169.254.169.254/' }); res.end(); }
    else res.end('{}'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  let resolutions = 0;
  const options = { headers: { authorization: 'Bearer private-key' }, lookupImpl: async () => { resolutions++; return [{ address: '127.0.0.1', family: 4 }]; } };
  const url = `http://localhost:${server.address().port}`;
  assert.deepEqual(await (await relayFetch(url, options)).json(), {});
  await assert.rejects(relayFetch(url + '/redirect', options), /redirect/); assert.equal(requests, 2); assert.equal(resolutions, 2, 'socket uses pinned answer without a second DNS resolution');
});

test('subscription expiry and last delivery are separate from relay readiness and polling fallback', async t => {
  const f = await fixture(t), relay = await f.start();
  f.config.routes[id].subscription = { expiresAt: '2020-01-01T00:00:00.000Z' };
  const body = JSON.stringify({ repository: { full_name: 'test/repo' } });
  await relay.post(body, signed(body));
  const observer = new RealtimeObservation({ connectors: [{ id: 'github', live: true, account: { id: 'account' } }],
    options: { relayConfig: { url: relay.url, token, sources: [{ connector: 'github', route: id, binding }] } },
    sync: { async runConnector() { return {}; } } });
  t.after(() => observer.stop()); observer.start();
  for (let i = 0; i < 100 && !observer.describe()[0].deliveryObserved; i++) await new Promise(resolve => setTimeout(resolve, 5));
  const status = observer.describe()[0];
  assert.equal(status.subscriptionManagement, 'operator'); assert.equal(status.subscriptionState, 'expired');
  assert.equal(status.deliveryObserved, true); assert.ok(status.lastDeliveryAt); assert.equal(status.pollingFallback, true);
  assert.equal(status.mode, 'event_assisted');
});

test('DNS lookup obeys the relay request abort deadline', async () => {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10);
  try { await assert.rejects(relayFetch('https://relay.example.test', {
    signal: controller.signal, lookupImpl: () => new Promise(() => {})
  }), { name: 'AbortError' }); } finally { clearTimeout(timer); }
});

test('CLI removal revokes the hook after restart and removes its client route', async t => {
  const f = await fixture(t);
  const directory = path.dirname(f.statePath);
  fs.writeFileSync(path.join(directory, 'server.json'), JSON.stringify(f.config));
  fs.writeFileSync(path.join(directory, 'client.json'), JSON.stringify({ url: 'https://events.example.test', token, sources: [{ route: id, binding }] }));
  const result = spawnSync(process.execPath, ['scripts/realtime-relay.mjs', 'remove', directory, id], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(fs.readFileSync(path.join(directory, 'server.json')));
  assert.deepEqual(config.routes, {});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(directory, 'client.json'))).sources, []);
  const server = createRelayServer({ config, statePath: f.statePath });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/hooks/${id}`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 404);
});
