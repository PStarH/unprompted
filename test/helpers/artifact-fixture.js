import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStore } from '../../src/durable/store.js';
import { WorkEngine } from '../../src/engine.js';
import { DurableRuntime } from '../../src/durable/runtime.js';
import { PermissionPolicy } from '../../src/permissions.js';
import { reminderListId } from '../../src/connectors/apple-reminders.js';
import { draftReviewToken } from '../../src/draft-review.js';
const parent='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const json=body=>new Response(JSON.stringify(body),{headers:{'content-type':'application/json'}});
const scopes={google:['https://www.googleapis.com/auth/gmail.compose'],microsoft:['Mail.ReadWrite']};
export function connectionFor(id) {
  const writes = [], records = new Map(), removals = [], deleted = new Set();
  const connector = { id, live: true, config: { gmailDraftsEnabled: true }, auth: { accessToken: async () => 'PRIVATE_TOKEN' },
    folders: [{ accountId: 'notes-account', folderId: 'notes-folder', label: 'Work' }],
    fetchImpl: async (url, options) => {
      const target = new URL(url);
      assert.equal(options.headers.authorization, 'Bearer PRIVATE_TOKEN');
      if (options.method === 'POST') {
        assert.equal(options.headers['content-type'], 'application/json');
        const body = JSON.parse(options.body), recordId = id === 'notion' ? 'bbbbbbbb-1111-2222-3333-cccccccccccc' : `remote-${writes.length + 1}`;
        writes.push({ url, body }); records.set(recordId, body);
        assert.doesNotMatch(target.pathname, /send|delete|archive/i);
        return json({ id: recordId });
      }
      const remoteId = target.pathname.split('/').at(-1), record = records.get(remoteId);
      if (options.method === 'DELETE') { removals.push(target.pathname); records.delete(remoteId); deleted.add(remoteId); return new Response(null, { status: 204 }); }
      if (options.method === 'PATCH') { removals.push(target.pathname); Object.assign(record, JSON.parse(options.body)); return json({ id: remoteId, ...record }); }
      if (deleted.has(remoteId)) return new Response('{}', { status: 404 });
      if (id === 'google') return json({ id: remoteId, message: { ...record.message, labelIds: ['DRAFT'] } });
      if (id === 'microsoft') return json({ id: remoteId, isDraft: true, ...record });
      if (target.pathname.endsWith('/children')) {
        const pageId = target.pathname.split('/').at(-2), page = records.get(pageId);
        return json({ results: page.children, has_more: false });
      }
      return json({ object: 'page', id: remoteId, archived: false, ...(record || {}) });
    },
    bridge: {
      async createNote(folder, content, { signal }) {
        signal?.throwIfAborted();
        const id = `native-${writes.length + 1}`; writes.push({ folder, content }); records.set(id, content); return { id };
      },
      async readNotes(folders) {
        return { records: [...records].map(([providerId, content]) => ({ providerId, accountId: folders[0].accountId, folderId: folders[0].folderId,
          title: content.title, content: `${content.title}\n${content.body}\n${content.marker}` })) };
      },
      async createReminder(folder, content, { signal }) {
        signal?.throwIfAborted();
        const id = `native-${writes.length + 1}`; writes.push({ folder, content }); records.set(id, content); return { id };
      },
      async readReminders(folders) {
        return { records: [...records].map(([id, content]) => ({ id, accountId: folders[0].accountId, folderId: folders[0].folderId,
          title: content.title, body: `${content.body}\n${content.marker}`, state: 'open' })), errors: [], complete: true };
      }
    }
  };
  return { connector, accountId: `${id}-account`, scopes: scopes[id] || [], writes, records, removals };
}
export async function fixture(t, id = 'notion', { shadow = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-artifacts-'));
  const store = new SqliteStore(path.join(directory, 'state.json'));
  const connection = connectionFor(id);
  const engine = new WorkEngine(store, { policy: new PermissionPolicy({ shadow }) });
  const runtime = new DurableRuntime(engine, { tickMs: 100000, artifactConnectionFor: connectorId => connectorId === id ? connection : null });
  t.after(async () => { await context.runtime.close(); await context.engine.whenSettled(); context.store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const source = id === 'microsoft' ? 'microsoft' : 'google';
  engine.ingest({ id: 'email:m1', source, connectorId: source, type: 'email.received', payload: { id: 'm1', threadId: 'thread:m1', from: 'alex@example.test', subject: 'Cedar proposal', body: 'Please update the Cedar project proposal with the latest experiment results and send the revised proposal by Friday.' } });
  engine.ingest({ id: 'doc:1', type: 'document.modified', payload: { id: 'cedar-proposal', kind: 'proposal', title: 'Cedar project proposal', content: '# Cedar project proposal\n## Experiment results\nRun date: 2026-10-16\nSample size: 1,200\nControl: 8.1% conversion\nTreatment: 10.4% conversion\nConclusion: Treatment improved conversion; recommend a monitored rollout.\n' } });
  await engine.whenSettled();
  const taskId = 'request:m1';
  assert.equal(store.state.tasks[taskId].status, 'ready_for_approval');
  const targetId = id === 'notion' ? parent : id === 'apple_reminders' ? reminderListId(connection.connector.folders[0]) : id === 'apple_notes' ? 'notes-folder' : 'drafts';
  const grant = await runtime.artifacts.createGrant({ connectorId: id, targetId }, { confirmed: true });
  const context = { directory, store, engine, runtime, connection, grant, taskId };
  return context;
}
export function request(context) {
  const task = context.runtime.tasks.get(context.taskId);
  return context.runtime.artifacts.request(context.taskId, { grantId: context.grant.id,
    ...(context.grant.family === 'email.draft' ? {} : { title: 'Cedar 工作进展', body: 'Project findings\nA source-backed summary.' }) }, { actor: 'user', reviewToken: draftReviewToken(task) });
}
