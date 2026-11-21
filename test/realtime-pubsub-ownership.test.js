import { createRealtimePanel } from '../public/realtime-panel.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { SubscriptionManager } from '../src/realtime/subscriptions.js';
import { accountBinding } from '../src/realtime/relay-client.js';

// In-memory provider only: there is no fetch, Google transport, or real config.
function setup({ foreign = null, race = null, missingLabel = false, wrongTopic = false, staleFlags = false, initiallyMissing = false } = {}) {
  const values = new Map(), identity = 'ownership-safety-workspace';
  const owner = createHash('sha256').update(identity).digest('hex').slice(0, 32);
  const state = { identity: () => identity, read: (key, fallback) => structuredClone(values.has(key) ? values.get(key) : fallback),
    write: (key, value) => values.set(key, structuredClone(value)) };
  const suffix = createHash('sha256').update(accountBinding('google', 'account')).update(identity).digest('hex').slice(0, 20);
  const topic = 'projects/test-project/topics/unprompted-' + suffix;
  const subscription = 'projects/test-project/subscriptions/unprompted-' + suffix;
  const resources = { topic: { labels: { unprompted_owner: owner } }, subscription: { labels: { unprompted_owner: owner }, topic } };
  if (foreign) resources[foreign].labels = missingLabel ? {} : { unprompted_owner: 'another-workspace' };
  if (wrongTopic) resources.subscription.topic = 'projects/unrelated/topics/do-not-touch';
  const exists = { topic: !initiallyMissing, subscription: !initiallyMissing };
  if (race) exists[race.kind] = false;
  const calls = [], mutations = [];
  let manager;
  const connector = { id: 'google', live: true, account: { id: 'account' }, config: { accountEmail: 'fixture@example.test', readGmail: true, readDrive: false, readCalendar: false },
    async requestApi(input) {
      calls.push(structuredClone(input));
      const { method, path, body } = input;
      const kind = path.includes('/topics/') ? 'topic' : path.includes('/subscriptions/') ? 'subscription' : null;
      if (path.endsWith(':getIamPolicy')) return { body: { etag: 'keep-etag', bindings: [{ role: 'roles/viewer', members: ['user:keep@example.test'] }] } };
      if (kind && method === 'GET') {
        if (!exists[kind]) throw Object.assign(new Error('missing'), { status: 404 });
        return { body: structuredClone(resources[kind]) };
      }
      if (kind && method === 'PUT') {
        if (race?.kind === kind) {
          exists[kind] = true;
          resources[kind].labels = race.owned ? { unprompted_owner: owner } : { unprompted_owner: 'another-workspace' };
          if (race.missingLabel) resources[kind].labels = {};
          throw Object.assign(new Error('created concurrently'), { status: 409 });
        }
        assert.equal(exists[kind], false, 'must never PUT-overwrite an existing resource');
        exists[kind] = true; resources[kind] = structuredClone(body); mutations.push(structuredClone(input));
        return { body: structuredClone(body) };
      }
      mutations.push(structuredClone(input));
      if (path.endsWith('/watch')) return { body: { expiration: String(manager.now() + 7 * 86400000) } };
      return { body: {} };
    } };
  manager = new SubscriptionManager({ state, connectors: [connector], relayConfig: { url: 'https://relay.example.test', managementToken: 'unused-mock-key' },
    providers: { google: { enabled: true, binding: accountBinding('google', 'account'), gmailPush: true, projectId: 'test-project', serviceAccount: 'push@test-project.iam.gserviceaccount.com' } } });
  manager.relay = async () => ({}); // Also no relay network.
  if (staleFlags) manager.save({ key: accountBinding('google', 'account') + ':gmail:me', connector: 'google', binding: accountBinding('google', 'account'), kind: 'gmail', resource: 'me',
    route: 'existing_fixture_route', callback: 'https://relay.example.test/hooks/existing_fixture_route', secret: 'fixture-secret',
    topic, pubsubSubscription: subscription, topicOwned: true, subscriptionOwned: true, renewAt: new Date(0).toISOString(), state: 'active' });
  return { manager, connector, calls, mutations, resources, owner };
}

for (const kind of ['topic', 'subscription']) {
  for (const missingLabel of [false, true]) {
    test(`unrelated existing ${kind} (${missingLabel ? 'missing' : 'foreign'} owner) is never mutated, even with stale ownership flags`, async () => {
      const f = setup({ foreign: kind, missingLabel, staleFlags: true });
      const before = structuredClone(f.resources[kind]);
      const result = await f.manager.ensure(f.connector);
      assert.equal(result.errors.length, 1);
      assert.equal(result.records.length, 0);
      assert.equal(f.mutations.length, 0, 'preflight both resources before IAM, push-config or watch');
      assert.deepEqual(f.resources[kind], before);
      assert.equal(f.manager.records()[0][kind === 'topic' ? 'topicOwned' : 'subscriptionOwned'], false);
      assert.match(f.manager.records()[0].error, /not owned.*workspace|ownership/i);
      assert.match(f.manager.records()[0].error, /left unchanged/i);
    });
  }
  for (const owned of [false, true]) {
    test(`409 create race for ${kind}: ${owned ? 'adopts only matching owner' : 'rejects unrelated winner without subsequent mutation'}`, async () => {
      const f = setup({ race: { kind, owned } });
      const result = await f.manager.ensure(f.connector);
      assert.equal(f.calls.filter(c => c.method === 'PUT').length, 1, 'only attempted missing-resource creation');
      if (owned) {
        assert.equal(result.errors.length, 0);
        assert.equal(result.records[0].state, 'active');
        assert.ok(f.mutations.some(c => c.path.endsWith('/watch')));
        assert.ok(f.calls.some(c => c.method === 'GET' && c.path.includes(kind === 'topic' ? '/topics/' : '/subscriptions/')));
      } else {
        assert.equal(result.errors.length, 1);
        assert.equal(f.mutations.length, 0, '409 is not proof of ownership: no IAM, push-config, or watch');
        assert.match(f.manager.records()[0].error, /left unchanged/i);
      }
    });
  }
}

test('same owner subscription with a different topic refuses before modifying existing resources', async () => {
  const f = setup({ wrongTopic: true });
  const result = await f.manager.ensure(f.connector);
  assert.equal(result.errors.length, 1);
  assert.equal(f.mutations.length, 0);
  assert.match(f.manager.records()[0].error, /different topic/i);
});

test('fresh owned-resource creation and matching-owner renewal preserve IAM and watch happy paths', async () => {
  const f = setup({ initiallyMissing: true });
  const first = await f.manager.ensure(f.connector);
  assert.equal(first.errors.length, 0);
  assert.equal(first.records[0].topicOwned, true);
  assert.equal(first.records[0].subscriptionOwned, true);
  for (const call of f.calls.filter(c => c.method === 'PUT')) assert.equal(call.body.labels.unprompted_owner, f.owner);
  const policy = f.calls.find(c => c.path.endsWith(':setIamPolicy')).body.policy;
  assert.equal(policy.etag, 'keep-etag');
  assert.deepEqual(policy.bindings[0], { role: 'roles/viewer', members: ['user:keep@example.test'] });
  f.manager.now = () => Date.now() + 25 * 3600000;
  const renewed = await f.manager.ensure(f.connector);
  assert.equal(renewed.errors.length, 0);
  assert.equal(renewed.records[0].route, first.records[0].route);
  assert.equal(f.calls.filter(c => c.method === 'PUT').length, 2);
  assert.equal(f.calls.filter(c => c.path.endsWith('/watch')).length, 2);
});

for (const kind of ['topic', 'subscription']) {
  test(`409 ${kind} winner without a trusted owner label is refused`, async () => {
    const f = setup({ race: { kind, missingLabel: true } });
    const result = await f.manager.ensure(f.connector);
    assert.equal(result.errors.length, 1);
    assert.equal(f.mutations.length, 0);
    assert.match(f.manager.records()[0].error, /left unchanged/i);
  });
}

test('ownership repair advice is visible in the realtime panel and HTML escaped', t => {
  const previous = globalThis.document;
  globalThis.document = { addEventListener() {} };
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  let html;
  const panel = createRealtimePanel({ state: () => ({ realtime: { guides: { google: { title: 'Google', steps: [] } } },
    monitoring: { sources: [{ connector: 'google', subscriptions: [{ kind: 'gmail', state: 'failed', callback: 'https://relay.example.test/hooks/test',
      error: 'Existing Pub/Sub topic is not owned by this workspace; left unchanged. Choose another project <do-not-execute>.' }] }] } }),
    update: (id, text) => { assert.equal(id, 'realtimeContent'); html = text; }, refresh() {}, text: (zh, en) => en });
  panel.render();
  assert.match(html, /Repair: .*not owned by this workspace; left unchanged/);
  assert.match(html, /&lt;do-not-execute&gt;/);
  assert.doesNotMatch(html, /<do-not-execute>/);
});
