import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFixtureServer } from './browser/fixture-server.mjs';
import { fixtureFetch } from './browser/fixture-server.mjs';
import { LocalSetupStore } from '../src/setup.js';

test('web installation reads a selected folder, restores it after restart and disconnects without deleting originals', { timeout: 30000 }, async t => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-web-install-')));
  const selected = path.join(directory, 'Selected work');
  fs.mkdirSync(selected);
  const original = path.join(selected, 'work.md');
  fs.writeFileSync(original, 'Project context for the local web installation.');
  const setupStore = new LocalSetupStore({ filePath: path.join(directory, 'config', 'setup.json') });
  setupStore.saveNativeSource('local_files', { scopeId: 'web-install-fixture', roots: [{ id: 'selected-root', path: selected, label: 'Selected work' }] });
  let server;
  t.after(async () => {
    if (server) await server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const start = async () => {
    server = await startFixtureServer({ ruleDemo: false, directory });
    assert.equal((await fixtureFetch(server.base, '/api/health')).status, 200);
    const html = await (await fixtureFetch(server.base, '/')).text();
    assert.match(html, /id="taskContent"/);
    assert.match(html, /id="realtimePanel"/);
    assert.equal((await fetch(server.base + '/realtime-panel.js')).status, 200);
    assert.equal((await fetch(server.base + '/calm-ui.js')).status, 200);
    assert.match(html, /calm-ui\.js\?v=audit20261121/);
    assert.match(html, /design-system\.css\?v=audit20261121/);
  };
   const post = async (route, data) => {
    const response = await fixtureFetch(server.base, route, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: server.base }, body: JSON.stringify(data)
    });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    return result;
  };
  await start();
  assert.equal((await (await fixtureFetch(server.base, '/api/state')).json()).tasks.length, 0);
  await post('/api/connectors/sync', {});
  let setup = await (await fixtureFetch(server.base, '/api/setup')).json();
  assert.equal(setup.localSources.local_files.connected, true);
  assert.equal(setup.monitoring.enabled, false);
  const state = await (await fixtureFetch(server.base, '/api/state')).json();
  assert.ok(state.documents.some(document => document.content.includes('Project context')));
  await server.close(); server = null;
  await start();
  setup = await (await fixtureFetch(server.base, '/api/setup')).json();
  assert.equal(setup.localSources.local_files.connected, true);
  assert.equal(setup.monitoring.enabled, false);
  await post('/api/setup/local-sources/local_files/forget', { purgeLocal: true });
  assert.equal((await (await fixtureFetch(server.base, '/api/setup')).json()).localSources.local_files.connected, false);
  assert.equal(fs.readFileSync(original, 'utf8'), 'Project context for the local web installation.');
});
