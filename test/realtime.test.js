import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RealtimeObservation } from '../src/connectors/realtime.js';
import { ConnectorSync } from '../src/connectors/sync.js';
import { LocalFilesConnector } from '../src/connectors/local-files.js';
import { watchSlackSocket } from '../src/connectors/slack-socket.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(predicate) {
  const end = Date.now() + 8000;
  while (!predicate()) { assert.ok(Date.now() < end, 'condition timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
}

test('events during a slow sync trigger another pass; stop ignores stale callbacks', async () => {
  let callbacks, release, calls = 0;
  const connector = { id: 'local', live: true, watch(options) { callbacks = options; options.onReady(); } };
  const sync = { async runConnector() { calls++; if (calls === 1) await new Promise(resolve => { release = resolve; }); return {}; } };
  const observer = new RealtimeObservation({ connectors: [connector], sync });
  try {
    observer.start(); await tick();
    assert.equal(calls, 1);
    callbacks.onChange(); callbacks.onChange(); callbacks.onChange();
    release(); await observer.whenIdle();
    assert.equal(calls, 2);
    assert.deepEqual(observer.activeIds, ['local']);
    observer.stop(); callbacks.onChange(); await tick();
    assert.equal(calls, 2);
    assert.equal(callbacks.signal.aborted, true);
    assert.deepEqual(observer.activeIds, []);
  } finally { observer.stop(); }
});

test('subscription failure falls back and reconnect catches up without an event', async () => {
  let callbacks, attempts = 0, calls = 0;
  const observer = new RealtimeObservation({ retryMs: 10, connectors: [{ id: 'local', live: true,
    watch(options) { attempts++; callbacks = options; options.onReady(); } }],
    sync: { async runConnector() { calls++; return {}; } } });
  try {
    observer.start(); await tick(); await observer.whenIdle();
    callbacks.onError(new Error('secret provider diagnostic'));
    assert.deepEqual(observer.activeIds, []);
    assert.doesNotMatch(JSON.stringify(observer.describe()), /secret/);
    await until(() => attempts === 2); await observer.whenIdle();
    assert.equal(calls, 2);
    assert.deepEqual(observer.activeIds, ['local']);
  } finally { observer.stop(); }
});

test('failed ingestion remains in fallback mode and unsupported sources are explicit', async () => {
  const observer = new RealtimeObservation({ connectors: [
    { id: 'local', live: true, watch(options) { options.onReady(); } }, { id: 'notion', live: true }
  ], sync: { async runConnector() { return { failed: true }; } } });
  try {
    observer.start(); await tick(); await observer.whenIdle();
    assert.deepEqual(observer.activeIds, []);
    assert.equal(observer.describe()[0].mode, 'poll');
    assert.match(observer.describe()[1].reason, /public HTTPS/);
  } finally { observer.stop(); }
});

test('source-specific sync runs independently and an event waits for an older pull then rereads', async () => {
  let release, calls = 0;
  const cursors = new Map();
  const sync = new ConnectorSync({ connectors: [
    { id: 'slow', live: true, async pull() { calls++; if (calls === 1) await new Promise(resolve => { release = resolve; }); return { events: [], cursor: { n: calls } }; } },
    { id: 'fast', live: true, async pull() { return { events: [], cursor: { n: 1 } }; } }
  ], cursors: { get: id => cursors.get(id), set: (id, cursor) => cursors.set(id, cursor), status() {}, describe: () => ({}) }, engine: { ingest() {} } });
  const first = sync.runConnector('slow'); await tick();
  const event = sync.runConnector('slow', { afterCurrent: true });
  const fast = await sync.runConnector('fast');
  assert.equal(fast.failed, false);
  assert.equal(calls, 1);
  release(); await Promise.all([first, event]);
  assert.equal(calls, 2);
  assert.equal(cursors.get('slow').n, 2);
  const excluded = await sync.run({ excludeIds: ['slow', 'fast'] });
  assert.deepEqual(excluded.results, []);
});

test('real filesystem events trigger a scoped snapshot and abort closes the watcher', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-realtime-')));
  const controller = new AbortController();
  t.after(() => { controller.abort(); fs.rmSync(root, { recursive: true, force: true }); });
  const connector = new LocalFilesConnector({ scopeId: 'scope', roots: [{ id: 'root', path: root }] });
  fs.writeFileSync(path.join(root, 'note.md'), 'Original text');
  let changed = 0, ready = false;
  connector.watch({ signal: controller.signal, onReady: () => { ready = true; }, onChange: () => { changed++; }, onError: error => { throw error; } });
  assert.equal(ready, true);
  // Let macOS attach its FSEvents stream to this newly created temporary folder.
  await new Promise(resolve => setTimeout(resolve, 100));
  fs.writeFileSync(path.join(root, 'note.md'), 'A new task');
  await until(() => changed > 0);
  const result = await connector.pull();
  assert.ok(result.events.length > 0);
  controller.abort();
  const previous = changed;
  fs.writeFileSync(path.join(root, 'note.md'), 'A changed task');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(changed, previous);
});

test('stopping while waiting for a prior pull prevents a new event-triggered pull', async () => {
  let release, calls = 0;
  const sync = new ConnectorSync({ connectors: [{ id: 'slow', live: true, async pull() {
    calls++; await new Promise(resolve => { release = resolve; }); return { events: [] };
  } }], cursors: { get() {}, status() {}, describe: () => ({}) }, engine: {} });
  const first = sync.runConnector('slow'); await tick();
  const controller = new AbortController();
  const second = sync.runConnector('slow', { afterCurrent: true, signal: controller.signal });
  controller.abort(); release(); await first;
  // 0.5.x reports an aborted source as failed+aborted rather than as a silent skip.
  assert.ok((await second).aborted);
  assert.equal(calls, 1);
});

test('Slack Socket Mode authenticates outbound, filters teams and handles disconnect', async () => {
  let socket, ready = 0, changes = 0, failures = 0;
  class Socket extends EventTarget {
    constructor(url) { super(); this.url = url; this.sent = []; socket = this; }
    send(data) { this.sent.push(JSON.parse(data)); }
    close() { this.closed = true; }
    message(data) { const event = new Event('message'); event.data = JSON.stringify(data); this.dispatchEvent(event); }
  }
  const controller = new AbortController();
  try {
    await watchSlackSocket({ token: 'test-token', teamId: 'T123', WebSocketImpl: Socket, signal: controller.signal,
      fetchImpl: async (url, options) => {
        assert.equal(url, 'https://slack.com/api/apps.connections.open');
        assert.equal(options.headers.authorization, 'Bearer test-token');
        assert.equal(options.redirect, 'error');
        return { ok: true, async json() { return { ok: true, url: 'wss://wss-primary.slack.com/link' }; } };
      }, onReady: () => { ready++; }, onChange: () => { changes++; }, onError: () => { failures++; } });
    socket.message({ type: 'hello' }); assert.equal(ready, 1);
    socket.message({ type: 'events_api', envelope_id: 'wrong', payload: { team_id: 'T999' } });
    socket.message({ type: 'events_api', envelope_id: 'right', payload: { team_id: 'T123' } });
    assert.equal(changes, 1);
    assert.deepEqual(socket.sent, [{ envelope_id: 'wrong' }, { envelope_id: 'right' }]);
    socket.message({ type: 'disconnect' }); assert.equal(failures, 1);
    controller.abort(); assert.equal(socket.closed, true);
    socket.message({ type: 'events_api', payload: { team_id: 'T123' } }); assert.equal(changes, 1);
  } finally { controller.abort(); }
});
