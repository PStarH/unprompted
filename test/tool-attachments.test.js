import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpManager, McpConfigStore } from '../src/mcp.js';
import { OpenAiCompatibleReasoner } from '../src/reasoning.js';
import { WorkEngine } from '../src/engine.js';
import { JsonStore } from '../src/store.js';
import { SCENARIOS } from '../eval/scenarios.js';
import { mcpCallCard } from '../public/workspace.js';
import { formatAttachmentBytes } from '../public/workspace-model.js';
import { ATTACHMENT_PDF_BASE64, ATTACHMENT_PNG_BASE64 } from './fixtures/mcp-server.mjs';

const fixturePath = fileURLToPath(new URL('./fixtures/mcp-server.mjs', import.meta.url));
const env = { MCP_FIXTURE_SECRET: 'fixture-private-value', MCP_ATTACHMENT_FIXTURE: '1' };
const config = { command: process.execPath, args: [fixturePath, '--stdio'], env };
const pngBytes = Buffer.from(ATTACHMENT_PNG_BASE64, 'base64').length;
const pdfBytes = Buffer.from(ATTACHMENT_PDF_BASE64, 'base64').length;

function managerFor(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-attachments-'));
  const configStore = new McpConfigStore(directory), manager = new McpManager({ configStore, timeoutMs: 3000 });
  t.after(async () => { await manager.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { manager, directory };
}

async function connected(t, serverConfig = config) {
  const context = managerFor(t);
  await context.manager.import({ mcpServers: { local: serverConfig } }, { allowDeclaredRead: true });
  assert.equal(context.manager.describe().servers[0].status, 'connected');
  return context;
}

const toolNamed = (manager, name, calls) => manager.tools({ isCurrent: () => true, onCall: call => calls.push(call) })
  .find(tool => tool.label.endsWith(name));

test('an image-only tool result is preserved as attachment metadata instead of an empty text result', async t => {
  const { manager } = await connected(t);
  const calls = [];
  const result = await toolNamed(manager, 'image_only', calls).execute('image-call', {});

  assert.deepEqual(calls[0].attachments, [{ kind: 'image', mimeType: 'image/png', bytes: pngBytes }]);
  assert.equal(calls[0].text, '', 'the call record carries no invented text');
  assert.doesNotMatch(result.content[0].text, /^\(No text content returned\)$/, 'the model is told an attachment exists');
  assert.match(result.content[0].text, /1 image/);
  assert.ok(!JSON.stringify(calls).includes(ATTACHMENT_PNG_BASE64), 'raw image bytes never enter the task record');
});

test('a text result keeps its text and reports the attached image alongside it', async t => {
  const { manager } = await connected(t);
  const calls = [];
  const result = await toolNamed(manager, 'screenshot', calls).execute('screenshot-call', {});

  assert.match(calls[0].text, /Captured the dashboard\./);
  assert.deepEqual(calls[0].attachments, [{ kind: 'image', mimeType: 'image/png', bytes: pngBytes }]);
  assert.match(result.content[0].text, /Captured the dashboard\./);
  assert.match(result.content[0].text, /1 image/);
});

test('a tool-returned file resource is reported as an attachment with its type and size', async t => {
  const { manager } = await connected(t);
  const calls = [];
  const result = await toolNamed(manager, 'file_report', calls).execute('file-call', {});

  assert.match(calls[0].text, /Report ready\./);
  assert.deepEqual(calls[0].attachments, [{ kind: 'file', mimeType: 'application/pdf', bytes: pdfBytes }]);
  assert.match(result.content[0].text, /1 file/);
  assert.ok(!JSON.stringify(calls).includes(ATTACHMENT_PDF_BASE64));
});

test('a binary MCP resource read is preserved as an attachment instead of an empty result', async t => {
  const { manager } = await connected(t, { ...config, env: { ...env, MCP_RESOURCES_ONLY: 'yes' } });
  const server = manager.describe().servers[0];
  const report = server.resources.find(resource => resource.name === 'Binary report');
  await manager.update('local', { readResources: [report.id] });
  const calls = [];
  const tool = manager.tools({ isCurrent: () => true, onCall: call => calls.push(call) })[0];
  const result = await tool.execute('resource-call', {});

  assert.deepEqual(calls[0].attachments, [{ kind: 'file', mimeType: 'application/pdf', bytes: pdfBytes }]);
  assert.match(result.content[0].text, /1 file/);
  assert.ok(!JSON.stringify(calls).includes(ATTACHMENT_PDF_BASE64));
});

test('the task sources card shows returned attachments and never raw bytes or provider URLs', () => {
  const card = mcpCallCard({
    serverId: 'local', tool: 'image_only', status: 'completed', finishedAt: '2026-12-01T10:00:00.000Z',
    text: '', attachments: [{ kind: 'image', mimeType: 'image/png', bytes: pngBytes }]
  });

  assert.match(card, /Image/);
  assert.match(card, /image\/png/);
  assert.match(card, new RegExp(formatAttachmentBytes(pngBytes)));
  assert.match(card, /Attachment content is not saved locally\./);
  assert.ok(!card.includes(ATTACHMENT_PNG_BASE64));
  assert.ok(!card.includes('fixture://'), 'provider URLs are not rendered as links');
});

test('the task sources card still renders an empty result honestly when no attachment exists', () => {
  const card = mcpCallCard({ serverId: 'local', tool: 'lookup', status: 'completed', finishedAt: '2026-12-01T10:00:00.000Z', text: '' });
  assert.doesNotMatch(card, /Image|File/);
  assert.match(card, /<p class="muted"><\/p>/);
});

test('attachment metadata survives the engine into the public task state the consumer renders', async t => {
  const { manager, directory } = await connected(t);
  const tools = manager.tools({ isCurrent: () => true });
  const imageTool = tools.find(tool => tool.label.endsWith('image_only'));
  const reasoner = new OpenAiCompatibleReasoner({
    baseUrl: 'https://model.test/v1', model: 'fixture',
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      const answered = payload.messages.some(message => message.role === 'tool');
      return { ok: true, json: async () => ({ choices: [{ message: answered
        ? { content: '{"probes":[]}' }
        : { content: null, tool_calls: [{ type: 'function', id: 'image-call', function: { name: imageTool.name, arguments: '{}' } }] } }] }) };
    }
  });
  const store = new JsonStore(path.join(directory, 'state.json'));
  t.after(() => store.close());
  const engine = new WorkEngine(store, { reasoner, externalTools: scope => manager.tools(scope) });
  const scenario = SCENARIOS.find(item => item.id === 'model-proposes-valid-probe');
  for (const event of scenario.events) engine.ingest(structuredClone(event));
  await engine.whenSettled();

  const task = engine.publicState().tasks[0];
  assert.deepEqual(task.mcpCalls[0].attachments, [{ kind: 'image', mimeType: 'image/png', bytes: pngBytes }]);
  assert.equal(task.mcpCalls[0].text, '');
  assert.match(mcpCallCard(task.mcpCalls[0]), /Image/);
});

test('attachment sizes render as bounded human units', () => {
  assert.equal(formatAttachmentBytes(0), '');
  assert.equal(formatAttachmentBytes(512), '512 B');
  assert.equal(formatAttachmentBytes(2048), '2 KB');
  assert.equal(formatAttachmentBytes(5 * 1024 * 1024), '5.0 MB');
});
