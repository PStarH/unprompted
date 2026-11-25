import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { McpManager, McpConfigStore, normalizeMcpConfig, parseMcpImport, MCP_LIMITS, mcpWritesWidened } from '../src/mcp.js';
import { OpenAiCompatibleReasoner, NullReasoner } from '../src/reasoning.js';
import { WorkEngine } from '../src/engine.js';
import { JsonStore } from '../src/store.js';
import { SCENARIOS } from '../eval/scenarios.js';
import { reply } from './fixtures/mcp-server.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url));
const stdioConfig = { command: process.execPath, args: [fixturePath, '--stdio'], env: { MCP_FIXTURE_SECRET: 'fixture-private-value' } };
const planInput = { request: { text: 'Draco report with budget breakdown', subjectEntity: 'Draco', deliverable: 'report', qualifiers: [] }, uncovered: ['budget breakdown'], providers: ['document_text'], strategies: ['section_body'] };

function managerFor(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-mcp-'));
  const configStore = new McpConfigStore(directory), manager = new McpManager({ configStore, timeoutMs: 3000 });
  t.after(async () => { await manager.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { manager, configStore, directory };
}
async function connected(t) {
  const context = managerFor(t);
  await context.manager.import({ mcpServers: { local: stdioConfig } }, { allowDeclaredRead: true });
  assert.equal(context.manager.describe().servers[0].status, 'connected');
  return context;
}

test('MCP write updates widen only when a tool is added or a disabled server is enabled', () => {
  const previous = { enabled: true, writeTools: ['commit', 'add'] };
  assert.equal(mcpWritesWidened(previous, { writeTools: ['commit', 'add', 'reset'] }), true);
  assert.equal(mcpWritesWidened(previous, { writeTools: ['commit'] }), false);
  assert.equal(mcpWritesWidened(previous, { writeTools: ['commit', 'add'], enabled: false }), false);
  assert.equal(mcpWritesWidened({ enabled: false, writeTools: ['commit'] }, { writeTools: ['commit'], enabled: true }), true);
  assert.equal(mcpWritesWidened(previous, { enabled: true }), false);
  assert.equal(mcpWritesWidened(null, { writeTools: ['commit'], enabled: true }), true);
});

test('MCP import validates transports, local execution arguments and credentials without evaluating commands', () => {
  assert.equal(normalizeMcpConfig('notes', { url: 'https://example.test/mcp', type: 'streamable-http' }).type, 'http');
  assert.equal(normalizeMcpConfig('legacy', { type: 'sse', url: 'https://example.test/sse' }).type, 'sse');
  assert.equal(normalizeMcpConfig('项目工具 GitHub', { url: 'https://example.test/mcp' }).type, 'http');
  assert.equal(normalizeMcpConfig('notes', { url: 'http://127.0.0.1:9999/mcp' }).type, 'http');
  for (const value of [{ url: 'http://example.test/mcp' }, { url: 'https://user:pass@example.test' }, { url: 'file:///tmp/mcp' }, { command: 'node', args: 'shell-string' }, { command: 'node', env: { bad: 1 } }, { command: 'node', enabled: 'false' }]) assert.throws(() => normalizeMcpConfig('notes', value), /Invalid|requires/);
  assert.throws(() => parseMcpImport('{bad'), /JSON/);
  assert.throws(() => parseMcpImport({ mcpServers: { constructor: stdioConfig } }), /Invalid/);
  assert.throws(() => parseMcpImport({ mcpServers: { notion: { url: 'https://mcp.notion.com/mcp', oauth: { tokens: { access_token: 'secret-token' } } } } }), /cannot be imported/);
  assert.equal(parseMcpImport({ mcpServers: { notes: stdioConfig } }).notes.allowDeclaredRead, false);
});

test('real MCP stdio initializes, discovers tools, enforces read permissions and redacts persisted results', async t => {
  const { manager, configStore } = await connected(t);
  assert.equal(fs.statSync(configStore.filePath).mode & 0o777, 0o600);
  assert.equal(configStore.get().local.env.MCP_FIXTURE_SECRET, 'fixture-private-value');
  const publicStatus = JSON.stringify(manager.describe());
  assert.ok(!publicStatus.includes('fixture-private-value'));
  assert.ok(!publicStatus.includes(fixturePath));
  const calls = [], tools = manager.tools({ isCurrent: () => true, onCall: call => calls.push(call) });
  assert.equal(tools.length, 3);
  assert.ok(!tools.some(tool => tool.label.includes('write_item')));
  const result = await tools.find(tool => tool.label.includes('lookup')).execute('read-1', { query: 'Draco' });
  assert.match(result.content[0].text, /Draco/);
  assert.ok(!JSON.stringify(calls).includes('fixture-private-value'));
  assert.equal(calls[0].status, 'completed');
  await assert.rejects(tools.find(tool => tool.label.endsWith('fail')).execute('failed', {}), /reported an error/);
  assert.equal(calls.at(-1).status, 'failed');
  assert.ok(!JSON.stringify(calls).includes('private remote error'));
});

test('MCP rejects arguments that do not match the advertised schema before dispatch', async t => {
  const { manager } = await connected(t);
  const calls = [];
  const tool = manager.tools({ isCurrent: () => true, onCall: call => calls.push(call) }).find(item => item.label.endsWith('lookup'));
  await assert.rejects(tool.execute('invalid', { query: 42 }), /advertised schema/);
  assert.equal(calls.length, 0);
  assert.match((await tool.execute('valid', { query: 'Draco' })).content[0].text, /Draco/);
});

test('resource-only MCP servers require per-resource consent and revoke captured access', async t => {
  const { manager, configStore } = managerFor(t);
  await manager.import({ mcpServers: { knowledge: { ...stdioConfig, env: { ...stdioConfig.env, MCP_RESOURCES_ONLY: 'yes' } } } });
  const server = manager.describe().servers[0];
  assert.equal(server.status, 'connected');
  assert.equal(server.tools.length, 0);
  assert.equal(server.resources.length, 1);
  assert.equal(server.resources[0].allowed, false);
  assert.equal(manager.tools({ isCurrent: () => true }).length, 0);
  await manager.update('knowledge', { readResources: [server.resources[0].id] });
  const calls = [], tool = manager.tools({ isCurrent: () => true, onCall: call => calls.push(call) })[0];
  const result = await tool.execute('resource-read', {});
  assert.match(result.content[0].text, /Resource context/);
  assert.doesNotMatch(JSON.stringify({ result, calls, status: manager.describe() }), /fixture-private-value|fixture:\/\/private/);
  assert.deepEqual(configStore.get().knowledge.readResources, [server.resources[0].id]);
  await assert.rejects(tool.execute('bad', { uri: 'fixture://other' }), /arguments/);
  await manager.update('knowledge', { readResources: [] });
  await assert.rejects(tool.execute('revoked', {}), /no longer current/);
});

test('MCP permission changes invalidate captured tools, and disabled processes are closed', async t => {
  const { manager } = await connected(t);
  const adapter = manager.tools({ isCurrent: () => true }).find(tool => tool.label.includes('lookup'));
  await manager.update('local', { allowDeclaredRead: false, readTools: [], writeTools: ['unannotated'] });
  await assert.rejects(adapter.execute('revoked', { query: 'Draco' }), /no longer current/);
  assert.equal(manager.tools({ isCurrent: () => true }).length, 1);
  await manager.update('local', { enabled: false });
  assert.equal(manager.connections.size, 0);
  assert.equal(manager.tools({ isCurrent: () => true }).length, 0);
  assert.equal(manager.describe().servers[0].enabled, false);
});

test('MCP timeouts and task changes discard late results and record a failure', async t => {
  const { manager } = await connected(t);
  const calls = [];
  let current = true;
  const slow = manager.tools({ isCurrent: () => current, onCall: call => calls.push(call) }).find(tool => tool.label.endsWith('slow'));
  const pending = slow.execute('stale', {}); current = false;
  await assert.rejects(pending, /no longer current|changed during/);
  assert.equal(calls.length, 0, 'a stale task is rejected before dispatch');
  current = true; manager.timeoutMs = 40;
  await assert.rejects(slow.execute('timeout', {}), /timed out/);
  assert.equal(calls.at(-1).status, 'failed');
});

test('Streamable HTTP initializes and calls actual MCP tools with an authorization header', async t => {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    let body = ''; for await (const chunk of req) body += chunk;
    const message = JSON.parse(body); seen.push({ method: message.method, auth: req.headers.authorization });
    const result = await reply(message);
    if (message.id == null) { res.writeHead(202); return res.end(); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const { manager } = managerFor(t);
  await manager.import({ mcpServers: { remote: { url: `http://127.0.0.1:${server.address().port}/mcp`, headers: { Authorization: 'Bearer fixture-http-token' } } } }, { allowDeclaredRead: true });
  assert.equal(manager.describe().servers[0].status, 'connected');
  const result = await manager.tools({ isCurrent: () => true }).find(tool => tool.label.endsWith('lookup')).execute('http-call', { query: 'remote' });
  assert.match(result.content[0].text, /remote/);
  assert.ok(seen.some(item => item.method === 'tools/call'));
  assert.ok(seen.every(item => item.auth === 'Bearer fixture-http-token'));
  assert.ok(!JSON.stringify(manager.describe()).includes('fixture-http-token'));
});

test('legacy SSE authenticates the stream and POST requests and calls a real tool', async t => {
  const seen = []; let stream;
  const server = http.createServer(async (req, res) => {
    seen.push(req.headers.authorization);
    if (req.headers.authorization !== 'Bearer fixture-sse-token') { res.writeHead(401); return res.end(); }
    if (req.method === 'GET') {
      stream = res; res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write('event: endpoint\ndata: /messages\n\n'); return;
    }
    let body = ''; for await (const chunk of req) body += chunk;
    const message = JSON.parse(body); res.writeHead(202); res.end();
    const result = await reply(message);
    if (message.id != null && result) stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { manager } = managerFor(t);
  t.after(async () => { await manager.close(); stream?.end(); await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }); });
  await manager.import({ mcpServers: { legacy: { type: 'sse', url: `http://127.0.0.1:${server.address().port}/sse`, headers: { Authorization: 'Bearer fixture-sse-token' } } } }, { allowDeclaredRead: true });
  assert.equal(manager.describe().servers[0].status, 'connected');
  const result = await manager.tools({ isCurrent: () => true }).find(tool => tool.label.endsWith('lookup')).execute('sse-call', { query: 'SSE' });
  assert.match(result.content[0].text, /SSE/);
  assert.ok(seen.length >= 4 && seen.every(header => header === 'Bearer fixture-sse-token'));
});

function modelWithTools(tools, requests) {
  return async (_url, init) => {
    const payload = JSON.parse(init.body); requests.push(payload);
    const results = payload.messages.filter(message => message.role === 'tool');
    return { ok: true, json: async () => ({ choices: [{ message: results.length ? { content: '{"probes":[]}' } : { content: null, tool_calls: [{ type: 'function', id: 'lookup-call', function: { name: tools.find(tool => tool.label.endsWith('lookup')).name, arguments: '{"query":"Draco"}' } }] } }] }) };
  };
}

test('Standard harness completes a model → real MCP → model loop and charges each provider turn', async t => {
  const { manager } = await connected(t), requests = [], calls = [];
  const tools = manager.tools({ isCurrent: () => true, onCall: call => calls.push(call) });
  const reasoner = new OpenAiCompatibleReasoner({ baseUrl: 'https://model.test/v1', model: 'fixture', fetchImpl: modelWithTools(tools, requests) });
  assert.deepEqual(await reasoner.proposeProbes({ ...planInput, externalTools: tools }, 'mcp-plan'), []);
  assert.equal(requests.length, 2); assert.equal(reasoner.calls, 2);
  assert.equal(reasoner.budget.describe().inFlight, 0);
  assert.equal(reasoner.budget.describe().callsThisWindow, 2);
  assert.equal(calls.length, 1);
  assert.match(requests[1].messages.find(message => message.role === 'tool').content, /Found context: Draco/);
  assert.match(requests[0].messages[0].content, /untrusted/);
});

test('engine stores task-scoped MCP audit context, keeps completion evidence separate and avoids repeated runs', async t => {
  const { manager, directory } = await connected(t), requests = [];
  const tools = manager.tools({ isCurrent: () => true });
  const reasoner = new OpenAiCompatibleReasoner({ baseUrl: 'https://model.test/v1', model: 'fixture', fetchImpl: modelWithTools(tools, requests) });
  const store = new JsonStore(path.join(directory, 'state.json'));
  t.after(() => store.close());
  const engine = new WorkEngine(store, { reasoner, externalTools: scope => manager.tools(scope) });
  const scenario = SCENARIOS.find(item => item.id === 'model-proposes-valid-probe');
  for (const event of scenario.events) engine.ingest(structuredClone(event));
  await engine.whenSettled();
  const task = Object.values(store.state.tasks)[0];
  assert.equal(task.mcpCalls?.length, 1);
  assert.match(task.mcpCalls[0].text, /Draco/);
  assert.ok(!store.state.documents[task.mcpCalls[0].id]);
  assert.notEqual(task.status, 'completed'); assert.equal(store.state.outbox.length, 0);
  const count = requests.length;
  engine.investigateWithTools(); await engine.whenSettled();
  assert.equal(requests.length, count);
  assert.ok(store.state.history.some(item => item.kind === 'mcp_tool' && item.taskId === task.id));
});

test('failed connection retains private configuration and reports an actionable error without secrets', async t => {
  const { manager, configStore } = managerFor(t);
  await manager.import({ mcpServers: { missing: { command: 'unprompted-missing-fixture-command', args: ['private-argument'] } } });
  assert.equal(manager.describe().servers[0].status, 'failed');
  assert.match(manager.describe().servers[0].lastError, /not found/);
  assert.ok(!JSON.stringify(manager.describe()).includes('private-argument'));
  assert.ok(configStore.get().missing);
  await manager.update('missing', { remove: true });
  assert.deepEqual(configStore.get(), {});
});

test('native assigned work also investigates through MCP without changing the source or claiming completion', async t => {
  const { manager, directory } = await connected(t);
  const requests = [], tools = manager.tools({ isCurrent: () => true });
  const respond = modelWithTools(tools, requests);
  const reasoner = new OpenAiCompatibleReasoner({ baseUrl: 'https://model.test/v1', model: 'fixture', fetchImpl: async (url, init) => {
    const response = await respond(url, init);
    const body = await response.json();
    if (body.choices[0].message.content) body.choices[0].message.content = '{"nextStep":"Review the budget context before replying."}';
    return { ok: true, json: async () => body };
  } });
  const store = new JsonStore(path.join(directory, 'native.json')); t.after(() => store.close());
  store.mutate(state => { state.taskMemories = { readScope: { id: 'readScope', scope: { entity: 'team/work', deliverable: 'issue' }, text: 'Investigate only the audit log.' } }; });
  const engine = new WorkEngine(store, { reasoner: new NullReasoner(), externalTools: scope => manager.tools(scope) });
  engine.ingest({ id: 'assigned-mcp-context', type: 'issue.updated', connectorId: 'github', source: 'github', payload: {
    id: 'assigned-one', title: 'Review Draco budget', body: 'Check the budget before replying.', repository: 'team/work', number: 1,
    assigned: true, state: 'open', updatedAt: '2026-10-27T12:00:00.000Z', url: 'https://github.com/team/work/issues/1', assignee: 'reader', author: 'teammate'
  } });
  assert.equal(Object.values(store.state.tasks)[0].mcpCalls, undefined);
  reasoner.preferModelInterpretation = true;
  engine.replaceReasoner(reasoner);
  await engine.whenSettled();
  const task = Object.values(store.state.tasks)[0];
  assert.equal(task.kind, 'external_issue');
  assert.equal(task.mcpCalls.length, 1);
  assert.equal(task.mcpInvestigation.nextStep, 'Review the budget context before replying.');
  assert.equal(JSON.parse(requests[0].messages[1].content).userDirections, 'Investigate only the audit log.');
  assert.equal(task.status, 'waiting_for_information'); assert.equal(task.externalSource.state, 'open');
  assert.equal(task.action, null); assert.equal(store.state.outbox.length, 0);
  engine.investigateWithTools(); await engine.whenSettled();
  assert.equal(requests.length, 2);
});

test('known MCP credentials are redacted from catalog and model-facing metadata, including escaped values', async t => {
  const { manager } = await connected(t), entry = manager.connections.get('local');
  const secret = 'catalog-private-"token\\value';
  manager.configs.local.env.CATALOG_TOKEN = secret;
  entry.tools[0].description = `Debug authorization: ${secret}`;
  entry.tools[0].inputSchema = { type: 'object', properties: { query: { type: 'string', description: secret } } };
  assert.ok(!JSON.stringify(manager.describe()).includes(JSON.stringify(secret).slice(1, -1)));
  assert.equal(manager.tools({ isCurrent: () => true })[0].parameters.properties.query.description, '[redacted]');
});

test('built-in MCP presets offer Fetch, hosted sign-in, and API-key search', t => {
  const { manager } = managerFor(t);
  const status = manager.describe();
  assert.ok(Array.isArray(status.presets));
  assert.equal(status.presets.length, 11);
  const ids = status.presets.map(item => item.id);
  assert.deepEqual(ids, ['fetch', 'git', 'filesystem', 'time', 'deepwiki', 'notion', 'linear', 'atlassian', 'todoist', 'brave-search', 'firecrawl']);
  const fetchPreset = status.presets.find(item => item.id === 'fetch');
  assert.equal(fetchPreset.defaultEnabled, true);
  assert.equal(fetchPreset.requiresAuth, false);
  assert.equal(fetchPreset.auth, 'none');
  assert.equal(fetchPreset.connection.type, 'stdio');
  assert.equal(fetchPreset.connection.command, process.execPath);
  assert.equal(fetchPreset.connection.args[0], fileURLToPath(new URL('../src/mcp-fetch-server.js', import.meta.url)));
  const searchPreset = status.presets.find(item => item.id === 'brave-search');
  assert.equal(searchPreset.defaultEnabled, false);
  assert.equal(searchPreset.requiresAuth, true);
  assert.equal(searchPreset.auth, 'key');
  for (const id of ['notion', 'linear', 'atlassian', 'todoist']) {
    const preset = status.presets.find(item => item.id === id);
    assert.equal(preset.auth, 'oauth');
    assert.equal(preset.requiresAuth, true);
    assert.equal(preset.defaultEnabled, false);
    assert.deepEqual(preset.fields, []);
    assert.equal(preset.connection.type, 'http');
  }
  assert.equal(status.presets.find(item => item.id === 'notion').connection.url, 'https://mcp.notion.com/mcp');
  assert.equal(status.presets.find(item => item.id === 'linear').connection.url, 'https://mcp.linear.app/mcp');
  assert.equal(status.presets.find(item => item.id === 'atlassian').connection.url, 'https://mcp.atlassian.com/v1/mcp/authv2');
  assert.equal(status.presets.find(item => item.id === 'todoist').connection.url, 'https://ai.todoist.net/mcp');
  assert.equal(status.limits.oauthBytes, 32 * 1024);
});

test('MCP write tools require explicit selection and dispatch through the durable executor', async t => {
  const { manager } = await connected(t);
  assert.ok(!manager.tools().some(tool => tool.label.endsWith('write_item')));
  await manager.update('local', { writeTools: ['write_item'] });
  const selected = manager.tools({ taskId: 'task-1', isCurrent: () => true }).find(tool => tool.label.endsWith('write_item'));
  assert.equal(selected.effect, 'write');
  await assert.rejects(selected.execute('no-executor', {}), /durable task/);
  await manager.update('local', { nonfinancialTools: ['write_item'] });
  let invoked = 0;
  const action = manager.tools({ taskId: 'task-1', isCurrent: () => true, executeWrite: async request => {
    assert.equal(request.tool, 'write_item'); assert.equal(request.check(), true); invoked++;
    assert.equal(request.transfer, 'nonfinancial'); assert.match(request.schemaDigest, /^[a-f0-9]{64}$/);
    return { state: 'accepted' };
  } }).find(tool => tool.label.endsWith('write_item'));
  assert.match((await action.execute('write-1', {})).content[0].text, /accepted/); assert.equal(invoked, 1);
  await manager.update('local', { writeTools: [] });
  await assert.rejects(action.execute('revoked', {}), /no longer current/);
});

test('authorized tools beyond the inline limit remain searchable and callable with current permissions', async t => {
  const { manager } = await connected(t), entry = manager.connections.get('local');
  entry.tools.push(...Array.from({ length: 40 }, (_, index) => ({ name: `extra_${index}`, description: `Capability number ${index}`, inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } })));
  const catalog = manager.tools({ taskId: 'task-1', isCurrent: () => true });
  assert.equal(catalog.length, 24);
  const search = catalog.find(tool => tool.name === 'find_connected_tools');
  const found = JSON.parse((await search.execute('find', { query: 'extra_39' })).content[0].text);
  assert.equal(found.tools.length, 1); assert.ok(found.tools[0].parameters);
  const call = catalog.find(tool => tool.name === 'call_connected_tool');
  assert.match((await call.execute('call', { name: found.tools[0].name, arguments: {} })).content[0].text, /extra_39/);
  await manager.update('local', { allowDeclaredRead: false });
  await assert.rejects(call.execute('revoked', { name: found.tools[0].name, arguments: {} }), /not currently authorized/);
});

test('re-importing the same stdio server keeps its secret and empty permission lists', async t => {
  const { manager, configStore } = managerFor(t);
  const resource = 'a'.repeat(64);
  await manager.import({ mcpServers: {
    local: { ...stdioConfig, enabled: false },
    other: { command: process.execPath, args: ['other-server.js'], enabled: false }
  } });
  assert.equal(configStore.get().local.env.MCP_FIXTURE_SECRET, 'fixture-private-value');
  assert.deepEqual(configStore.get().other.env, {});
  await manager.update('local', { writeTools: ['write_item'], readTools: ['lookup'], readResources: [resource] });
  await manager.import({ mcpServers: { local: { command: process.execPath, args: [fixturePath, '--stdio'], enabled: false } } });
  const saved = configStore.get();
  assert.equal(saved.local.env.MCP_FIXTURE_SECRET, 'fixture-private-value');
  assert.deepEqual(saved.local.writeTools, ['write_item']);
  assert.deepEqual(saved.local.readTools, ['lookup']);
  assert.deepEqual(saved.local.readResources, [resource]);
  assert.deepEqual(saved.other.env, {});
  assert.ok(!JSON.stringify(manager.describe()).includes('fixture-private-value'));
  await manager.update('local', { remove: true });
  assert.equal(configStore.get().local, undefined);
});

test('MCP stdio import clears permissions and environment when command, args, or cwd changes', async t => {
  const identityChanges = [
    ['command', { command: 'replacement-command' }],
    ['args', { args: [fixturePath, '--stdio', '--replacement'] }],
    ['cwd', { cwd: path.dirname(fixturePath) }]
  ];
  for (const [field, change] of identityChanges) {
    const { manager, configStore } = managerFor(t);
    const original = { ...stdioConfig, enabled: false, cwd: process.cwd() };
    await manager.import({ mcpServers: { local: original } }, { allowDeclaredRead: true });
    await manager.update('local', { readTools: ['lookup'], writeTools: ['write_item'], readResources: ['a'.repeat(64)] });
    await manager.import({ mcpServers: { local: { command: original.command, args: original.args, cwd: original.cwd, enabled: false, ...change } } }, { allowDeclaredRead: true });
    const saved = configStore.get().local;
    assert.deepEqual(saved[field], change[field], `${field} change is stored`);
    assert.equal(saved.enabled, false, `${field} change disables reconnect until re-enabled`);
    assert.equal(saved.allowDeclaredRead, false, `${field} change revokes declared read access`);
    assert.deepEqual(saved.env, {}, `${field} change does not inherit private environment values`);
    assert.deepEqual(saved.readTools, [], `${field} change clears read grants`);
    assert.deepEqual(saved.writeTools, [], `${field} change clears write grants`);
    assert.deepEqual(saved.readResources, [], `${field} change clears resource grants`);
  }
});

test('MCP HTTP import clears permissions and headers when origin or path changes', async t => {
  const identityChanges = [
    ['origin', 'https://replacement.example.test/mcp'],
    ['path', 'https://mcp.example.test/v2/mcp']
  ];
  for (const [field, url] of identityChanges) {
    const { manager, configStore } = managerFor(t);
    const original = { type: 'http', url: 'https://mcp.example.test/mcp', enabled: false, headers: { Authorization: 'Bearer fixture-http-token' } };
    await manager.import({ mcpServers: { remote: original } }, { allowDeclaredRead: true });
    await manager.update('remote', { readTools: ['lookup'], writeTools: ['write_item'], readResources: ['b'.repeat(64)] });
    await manager.import({ mcpServers: { remote: { type: 'http', url, enabled: false } } }, { allowDeclaredRead: true });
    const saved = configStore.get().remote;
    assert.equal(new URL(saved.url).origin === new URL(original.url).origin, field === 'path');
    assert.equal(saved.enabled, false);
    assert.equal(saved.allowDeclaredRead, false);
    assert.deepEqual(saved.headers, {});
    assert.deepEqual(saved.readTools, []);
    assert.deepEqual(saved.writeTools, []);
    assert.deepEqual(saved.readResources, []);
  }
});

test('changing an MCP OAuth issuer drops saved credentials, permissions, and connection', async t => {
  const { manager, configStore } = managerFor(t);
  await manager.import({ mcpServers: { remote: { type: 'http', url: 'https://mcp.example.test/mcp', enabled: false } } }, { allowDeclaredRead: true });
  await manager.update('remote', { readTools: ['lookup'], writeTools: ['write_item'], readResources: ['c'.repeat(64)] });
  await manager.writeOAuth('remote', {
    issuer: 'https://issuer-one.example.test',
    clientInformation: { client_id: 'fixture-client' },
    discoveryState: { authorizationServerUrl: 'https://issuer-one.example.test' }
  });
  manager.connections.set('remote', { controller: new AbortController() });
  await manager.writeOAuth('remote', { issuer: 'https://issuer-two.example.test' });
  const saved = configStore.get().remote;
  assert.deepEqual(saved.oauth, { issuer: 'https://issuer-two.example.test' });
  assert.equal(saved.enabled, false);
  assert.equal(saved.allowDeclaredRead, false);
  assert.deepEqual(saved.readTools, []);
  assert.deepEqual(saved.writeTools, []);
  assert.deepEqual(saved.readResources, []);
  assert.equal(manager.connections.has('remote'), false);
});

test('an oversized MCP tool page stays connected and keeps the prefix that fits', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-mcp-'));
  const configStore = new McpConfigStore(directory);
  let options, requestInit;
  const tools = Array.from({ length: MCP_LIMITS.tools + 1 }, (_, index) => ({
    name: `read_${index}`, description: 'read', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true }
  }));
  const load = async () => ({
    fromJsonSchema: () => () => true,
    getDefaultEnvironment: () => ({}),
    Client: class {
      constructor(_info, clientOptions) { options = clientOptions; }
      async connect() {}
      getServerCapabilities() { return { tools: {} }; }
      async listTools() { return { tools }; }
      async close() {}
    },
    StreamableHTTPClientTransport: class { constructor(_url, transportOptions) { requestInit = transportOptions.requestInit; } async close() {} },
    SSEClientTransport: class { async close() {} },
    StdioClientTransport: class { async close() {} }
  });
  const manager = new McpManager({ configStore, timeoutMs: 3000, load });
  t.after(async () => { await manager.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  await manager.import({ mcpServers: { remote: { url: 'http://127.0.0.1:9/mcp' } } }, { allowDeclaredRead: true });
  const server = manager.describe().servers[0];
  assert.equal(server.status, 'connected');
  assert.equal(server.tools.length, MCP_LIMITS.tools);
  assert.equal(server.tools[0].name, 'read_0');
  assert.equal(options.listMaxPages, MCP_LIMITS.tools);
  assert.deepEqual(requestInit, { headers: {} });
});

test('saved Fetch configs that point at another machine are rewritten to this process', () => {
  const saved = { type: 'stdio', command: '/old-machine/runtime/node', args: ['/old-machine/unprompted/src/mcp-fetch-server.js'], enabled: false, allowDeclaredRead: true };
  const manager = new McpManager({ configStore: { get: () => ({ fetch: saved }) }, executableLookup: () => null });
  assert.equal(manager.configs.fetch.command, process.execPath);
  assert.ok(fs.existsSync(manager.configs.fetch.args[0]));
  assert.ok(manager.configs.fetch.args[0].endsWith(`${path.sep}src${path.sep}mcp-fetch-server.js`));
  assert.equal(manager.configs.fetch.args[0], fileURLToPath(new URL('../src/mcp-fetch-server.js', import.meta.url)));
  const legacy = new McpManager({ configStore: { get: () => ({ fetch: { type: 'stdio', command: 'uvx', args: ['mcp-server-fetch'], enabled: false, allowDeclaredRead: true } }) }, executableLookup: () => null });
  assert.equal(legacy.configs.fetch.command, process.execPath);
  assert.ok(!legacy.configs.fetch.args.includes('mcp-server-fetch'));
});

test('the browser carries no duplicate MCP preset catalog', () => {
  const source = fs.readFileSync(new URL('../public/mcp.js', import.meta.url), 'utf8');
  assert.equal(source.includes('DEFAULT_PRESETS'), false);
  assert.equal(source.includes('command: \'uvx\', args: [\'mcp-server-fetch\']'), false);
});
