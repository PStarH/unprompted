import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { RealtimeSettings, readRealtimeOptions } from '../src/realtime/settings.js';
import { accountBinding } from '../src/realtime/relay-client.js';
import { RealtimeObservation } from '../src/connectors/realtime.js';

const token = 'test-relay-key-with-more-than-thirty-two-characters';
const route = 'test_route_identifier_12345';
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-realtime-settings-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const connectors = [{ id: 'github', live: true, account: { id: 'account-a' } }];
  const bindings = [{ id: route, binding: accountBinding('github', 'account-a') }];
  let fetchImpl = async () => new Response(JSON.stringify({ epoch: 'test', routes: bindings }));
  const settings = new RealtimeSettings({ directory, connectors: () => connectors, fetchImpl: (...args) => fetchImpl(...args) });
  return { directory, connectors, settings, bindings, fetch: value => { fetchImpl = value; } };
}

test('address and key discover accounts automatically, save privately and survive reconstruction', async t => {
  const f = fixture(t);
  const result = await f.settings.connectRelay({ url: 'https://events.example.test', token });
  assert.deepEqual(result.relay.sources, ['github']);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(token));
  const saved = readRealtimeOptions(f.directory).relayConfig;
  assert.equal(saved.sources[0].route, route);
  assert.equal(saved.token, token);
  assert.equal(fs.statSync(path.join(f.directory, 'realtime-client.json')).mode & 0o777, 0o600);
  assert.equal(new RealtimeSettings({ directory: f.directory, connectors: () => f.connectors }).describe().relay.configured, true);
});

test('a failed connection preserves prior configuration; saved keys never go to a changed host', async t => {
  const f = fixture(t);
  await f.settings.connectRelay({ url: 'https://events.example.test', token });
  let requests = 0;
  f.fetch(async () => { requests++; return new Response('{}', { status: 401 }); });
  await assert.rejects(f.settings.connectRelay({ url: 'https://events.example.test', token: 'incorrect-key-with-more-than-thirty-two-characters' }), { code: 'REALTIME_UNAUTHORIZED' });
  assert.equal(readRealtimeOptions(f.directory).relayConfig.token, token);
  await assert.rejects(f.settings.connectRelay({ url: 'https://different.example.test', token: '' }), { code: 'REALTIME_TOKEN_REQUIRED' });
  assert.equal(requests, 1);
});

test('mismatched accounts and concurrent account replacement cannot save credentials', async t => {
  const f = fixture(t);
  f.bindings[0].binding = accountBinding('github', 'other');
  await assert.rejects(f.settings.connectRelay({ url: 'https://events.example.test', token }), { code: 'REALTIME_NO_MATCH' });
  assert.equal(readRealtimeOptions(f.directory).relayConfig, null);
  f.bindings[0].binding = accountBinding('github', 'account-a');
  f.fetch(async () => { f.connectors[0].account.id = 'replacement'; return new Response(JSON.stringify({ epoch: 'test', routes: f.bindings })); });
  await assert.rejects(f.settings.connectRelay({ url: 'https://events.example.test', token }), { code: 'REALTIME_ACCOUNT_CHANGED' });
});

test('disconnect wins over an in-flight configuration check', async t => {
  const f = fixture(t); let release;
  f.fetch(() => new Promise(resolve => { release = resolve; }));
  const checking = f.settings.connectRelay({ url: 'https://events.example.test', token });
  f.settings.disconnect('relay');
  release(new Response(JSON.stringify({ epoch: 'test', routes: f.bindings })));
  await assert.rejects(checking, { code: 'REALTIME_ACCOUNT_CHANGED' });
  assert.equal(f.settings.describe().relay.configured, false);
});

test('Slack token is checked, private, and cannot attach to a replacement account', async t => {
  const f = fixture(t);
  f.connectors.splice(0, 1, { id: 'slack', live: true, account: { id: 'T123:U123' } });
  f.fetch(async () => new Response(JSON.stringify({ ok: true, url: 'wss://wss-primary.slack.com/test' })));
  const token = 'xapp-test-app-token-with-enough-characters';
  const result = await f.settings.connectSlack({ token });
  assert.equal(result.slack.configured, true); assert.doesNotMatch(JSON.stringify(result), /xapp-/);
  const options = readRealtimeOptions(f.directory);
  assert.equal(options.slackToken, token);
  f.connectors[0].account.id = 'T999:U999';
  const observer = new RealtimeObservation({ connectors: f.connectors, sync: {}, options });
  observer.start();
  assert.equal(observer.sessions.size, 0);
  f.settings.disconnect('slack'); assert.equal(readRealtimeOptions(f.directory).slackToken, '');
});
