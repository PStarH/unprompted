import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { ConnectorSync } from '../src/connectors/sync.js';
import { watchRelay, accountBinding } from '../src/realtime/relay-client.js';

const token = 'failure-injection-token-with-more-than-32-characters';
const secret = 'failure-injection-signing-secret';
const route = 'failure_injection_route';
const binding = accountBinding('github', 'account');

for (const beforeAck of [false, true]) test(`SIGKILL ${beforeAck ? 'before' : 'after'} webhook ACK forces offline client catch-up on the new epoch`, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'realtime-crash-'));
  const children = [];
  t.after(() => { for (const child of children) child.kill('SIGKILL'); fs.rmSync(directory, { recursive: true, force: true }); });
  const config = { token, routes: { [route]: { provider: 'github', binding, secret, match: { repository: 'test/repo' } } } };
  async function start(crashOnPersist = false) {
    const crash = crashOnPersist ? `import fs from 'node:fs'; const rename = fs.renameSync; fs.renameSync = (...args) => { rename(...args); process.kill(process.pid, 'SIGKILL'); };` : '';
    const code = `${crash} import { createRelayServer } from './src/realtime/relay-server.js'; const server = createRelayServer({config: ${JSON.stringify(config)}, statePath: ${JSON.stringify(path.join(directory, 'state.json'))}}); server.listen(0, '127.0.0.1', () => console.log(server.address().port));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] }); children.push(child);
    const [chunk] = await once(child.stdout, 'data');
    return { child, url: `http://127.0.0.1:${Number(String(chunk).trim())}` };
  }
  const first = await start(beforeAck);
  const read = url => fetch(url + '/v1/events', { headers: { authorization: `Bearer ${token}` } }).then(r => r.json());
  const initial = await read(first.url);
  const body = JSON.stringify({ repository: { full_name: 'test/repo' }, action: 'opened' });
  const headers = { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') };
  const exited = once(first.child, 'exit');
  const delivery = fetch(first.url + '/hooks/' + route, { method: 'POST', body, headers });
  if (beforeAck) { await assert.rejects(delivery); await exited; }
  else assert.equal((await delivery).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'state.json'))).revision, 1);
  if (!beforeAck) { first.child.kill('SIGKILL'); await exited; }
  const second = await start();
  const restarted = await read(second.url);
  assert.notEqual(restarted.epoch, initial.epoch);
  assert.equal(restarted.revision, 1);
  assert.equal(restarted.changes.length, 1, 'persisted invalidation replays after SIGKILL');
  let reads = 0;
  const controller = new AbortController();
  await watchRelay({ config: { url: second.url, token }, sources: [{ route, binding }], signal: controller.signal,
    onReady() { reads++; controller.abort(); }, onChange() {} });
  assert.equal(reads, 1, 'startup readiness schedules checkpoint catch-up even without replayed markers');
  // A delivery whose ACK was lost can safely retry after the process crash.
  assert.equal((await fetch(second.url + '/hooks/' + route, { method: 'POST', body, headers })).status, 200);
  const retried = await read(second.url);
  assert.equal(retried.changes.length, 1);
  assert.equal(retried.revision, 1, 'durable replay hash suppresses retry after restart');
});

function syncFixture(pull, ingest, privacy) {
  let cursor = null;
  const connector = { id: 'source', live: true, pull };
  const sync = new ConnectorSync({ connectors: [connector],
    cursors: { get: () => cursor, set: (_, next) => { cursor = next; }, status() {}, describe: () => ({}) },
    engine: { ingest, durableRuntime: privacy ? { privacy } : undefined } });
  return { sync, cursor: () => cursor };
}

test('mid-batch ingestion failure replays the old checkpoint and preserves idempotency', async () => {
  const seen = new Set(); let fail = true;
  const f = syncFixture(async () => ({ events: [{ id: 'one' }, { id: 'two' }], cursor: { page: 1 } }), event => {
    if (event.id === 'two' && fail) throw new Error('injected disk failure');
    const duplicate = seen.has(event.id); seen.add(event.id); return { duplicate };
  });
  assert.equal((await f.sync.runConnector('source')).failed, true);
  assert.equal(f.cursor(), null);
  fail = false;
  const retried = await f.sync.runConnector('source');
  assert.equal(retried.duplicates, 1); assert.equal(retried.ingested, 1);
  assert.deepEqual(f.cursor(), { page: 1 }); assert.equal(seen.size, 2);
});

test('revocation during a provider pull prevents ingestion and checkpoint advancement', async () => {
  let release, revoked = false, ingested = 0;
  const f = syncFixture(() => new Promise(resolve => { release = resolve; }), () => { ingested++; }, { permissionRevoked: () => revoked });
  const pending = f.sync.runConnector('source');
  await new Promise(resolve => setImmediate(resolve)); revoked = true;
  release({ events: [{ id: 'one' }], cursor: { page: 1 } });
  assert.equal((await pending).failed, true); assert.equal(ingested, 0); assert.equal(f.cursor(), null);
  assert.ok((await f.sync.runConnector('source')).skipped);
});
