import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFixtureServer } from './browser/fixture-server.mjs';

async function bootstrap(fixture) {
  const response = await fetch(fixture.base);
  assert.equal(response.status, 200);
  const setCookies = response.headers.getSetCookie();
  const cookie = setCookies.map(value => value.split(';', 1)[0]).join('; ');
  const csrf = setCookies.map(value => value.split(';', 1)[0]).find(value => value.startsWith('unprompted_csrf='))?.slice('unprompted_csrf='.length);
  assert.ok(cookie.includes('unprompted_session='));
  assert.ok(csrf);
  return { cookie, csrf };
}

const get = (fixture, session, pathname) => fetch(fixture.base + pathname, { headers: { cookie: session.cookie } });
const post = (fixture, session, pathname, data, headers = {}) => fetch(fixture.base + pathname, {
  method: 'POST', headers: { 'content-type': 'application/json', cookie: session.cookie, 'x-unprompted-csrf': session.csrf, ...headers }, body: JSON.stringify(data)
});

test('MCP API configures, redacts, restores on process restart and removes real stdio connections', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-mcp-api-'));
  let fixture;
  t.after(async () => { await fixture?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  fixture = await startFixtureServer({ ruleDemo: false, directory });
  let session = await bootstrap(fixture);
  assert.deepEqual((await (await get(fixture, session, '/api/mcp')).json()).servers, []);
  const config = { mcpServers: { tools: { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url)), '--stdio'], env: { MCP_FIXTURE_SECRET: 'api-mcp-private-value' } } } };
  assert.equal((await post(fixture, session, '/api/mcp/import', { config }, { origin: 'https://outside.test' })).status, 403);
  const response = await post(fixture, session, '/api/mcp/import', { config, allowDeclaredRead: true });
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.mcp.servers[0].status, 'connected');
  assert.equal(status.mcp.servers[0].tools.filter(tool => tool.allowed).length, 3);
  assert.ok(!JSON.stringify(status).includes('api-mcp-private-value'));
  assert.equal((await post(fixture, session, '/api/mcp/import', { config: '{bad' })).status, 400);
  assert.equal((await post(fixture, session, '/api/mcp/servers/tools', { allowDeclaredRead: false, readTools: ['lookup'] })).status, 200);
  const file = path.join(directory, 'config', 'mcp.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  await fixture.close();
  fixture = await startFixtureServer({ ruleDemo: false, directory });
  session = await bootstrap(fixture);
  let restored;
  for (let attempt = 0; attempt < 50; attempt++) {
    restored = await (await get(fixture, session, '/api/mcp')).json();
    if (restored.servers[0]?.status === 'connected') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(restored.servers[0].status, 'connected');
  assert.deepEqual(restored.servers[0].tools.filter(tool => tool.allowed).map(tool => tool.name), ['lookup']);
  assert.ok(!JSON.stringify(await (await get(fixture, session, '/api/setup')).json()).includes('api-mcp-private-value'));
  assert.equal((await post(fixture, session, '/api/mcp/servers/tools', { remove: true })).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), {});
});

test('MCP sign-in route rejects an unknown preset and a caller-supplied server URL', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-mcp-oauth-api-'));
  let fixture;
  t.after(async () => { await fixture?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  fixture = await startFixtureServer({ ruleDemo: false, directory });
  const session = await bootstrap(fixture);
  const catalog = await (await get(fixture, session, '/api/mcp')).json();
  assert.deepEqual(catalog.presets.map(item => item.id), ['fetch', 'git', 'filesystem', 'time', 'deepwiki', 'notion', 'linear', 'atlassian', 'todoist', 'brave-search', 'firecrawl']);
  assert.equal(catalog.presets.find(item => item.id === 'deepwiki').connection.url, 'https://mcp.deepwiki.com/mcp');
  assert.equal(catalog.presets.find(item => item.id === 'deepwiki').auth, 'none');
  assert.equal(catalog.presets.find(item => item.id === 'atlassian').connection.url, 'https://mcp.atlassian.com/v1/mcp/authv2');
  const unknown = await post(fixture, session, '/api/mcp/oauth/nope', {});
  assert.equal(unknown.status, 404);
  assert.match((await unknown.json()).error, /Unknown MCP sign-in/);
  const overridden = await post(fixture, session, '/api/mcp/oauth/notion', { serverUrl: 'http://127.0.0.1:9/mcp' });
  assert.equal(overridden.status, 400);
  assert.match((await overridden.json()).error, /built-in service address/);
});
