import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JsonStore } from '../src/store.js';
import { WorkEngine } from '../src/engine.js';
import { NullReasoner } from '../src/reasoning.js';

const at = '2026-11-26T01:00:00.000Z';

function task(id, overrides = {}) {
  return {
    id,
    status: 'ready_for_approval',
    subject: 'Northstar proposal',
    sourceEmailId: `${id}:email`,
    documentId: `${id}:document`,
    createdAt: at,
    updatedAt: at,
    request: {
      subjectEntity: 'Northstar',
      deliverable: 'proposal',
      source: { kind: 'email', id: `${id}:email`, threadId: `${id}:thread` }
    },
    evidence: {
      freshness: { status: 'verified', evidence: [{ source: { kind: 'run_registry', id: `${id}:run`, timestamp: at } }] },
      documents: [{ documentId: `${id}:document`, modifiedAt: at }],
      criteria: [{
        id: 'sample_size', label: 'Sample size', required: true, status: 'satisfied',
        evidence: [{ source: { kind: 'document', id: `${id}:document`, version: 3, timestamp: at }, excerpt: 'private source quote' }]
      }]
    },
    draft: { body: 'private prepared body', preparedAt: at, documentVersion: 3 },
    ...overrides
  };
}

function readState(tasks) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-preexecution-integration-'));
  const store = new JsonStore(path.join(root, 'state.json'));
  const engine = new WorkEngine(store, { reasoner: new NullReasoner() });
  store.mutate(state => {
    for (const item of tasks) {
      state.tasks[item.id] = item;
      state.documents[item.documentId] = { id: item.documentId, title: item.subject, version: 3, modifiedAt: at, available: true };
    }
  });
  return { root, store, engine };
}

test('public task reads expose detached preparation provenance without evidence content', () => {
  const context = readState([task('task:prepared')]);
  try {
    const before = JSON.stringify(context.store.state);
    const view = context.engine.publicState();
    const prepared = view.tasks[0];
    assert.equal(prepared.preparation.taskId, 'task:prepared');
    assert.equal(prepared.preparation.status, 'awaiting_confirmation');
    assert.equal(prepared.preparation.freshness, 'verified');
    assert.equal(prepared.preparation.confidence, 1);
    assert.ok(prepared.preparation.sourceIds.includes('task:prepared:document'));
    assert.ok(prepared.preparation.evidence.some(item => item.id === 'task:prepared:document'));
    assert.equal('excerpt' in prepared.preparation.evidence[0], false);
    assert.doesNotMatch(JSON.stringify(prepared.preparation), /private source quote|private prepared body/);
    assert.deepEqual(view.preparations.map(item => item.taskId), ['task:prepared']);
    assert.equal(JSON.stringify(context.store.state), before, 'the read projection must not persist derived ledger data');
  } finally {
    context.store.close();
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('stale prepared work is downgraded in public state and loses its approval action surface', () => {
  const context = readState([task('task:stale', {
    evidence: {
      freshness: { status: 'stale', reason: 'A newer run exists.' },
      criteria: [{ id: 'sample_size', label: 'Sample size', required: true, status: 'satisfied', evidence: [] }]
    }
  })]);
  try {
    const prepared = context.engine.publicState().tasks[0];
    assert.equal(prepared.preparation.status, 'stale');
    assert.equal(prepared.preparation.freshness, 'stale');
    assert.equal(prepared.status, 'waiting_for_information');
    assert.notEqual(prepared.management.nextAction.kind, 'approve');
    assert.equal(context.store.state.tasks['task:stale'].status, 'ready_for_approval', 'public stale handling must not mutate the durable task');
  } finally {
    context.store.close();
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('suppressed and explicitly ready preparations retain only the ledger public shape', () => {
  const context = readState([
    task('task:suppressed', { status: 'waiting_for_information', activationHold: { policyIds: ['policy:quiet'] }, draft: null }),
    task('task:ready', {
      status: 'waiting_for_information',
      draft: null,
      preparation: {
        taskId: 'task:ready', sourceIds: ['local:source'],
        evidence: [{ id: 'local:source', kind: 'document', freshness: 'verified', observedAt: at }],
        freshness: 'verified', confidence: 0.9, status: 'ready', recordedAt: at,
        body: 'must not escape'
      }
    })
  ]);
  try {
    const view = context.engine.publicState();
    const suppressed = view.preparations.find(item => item.taskId === 'task:suppressed');
    const ready = view.preparations.find(item => item.taskId === 'task:ready');
    assert.equal(suppressed.status, 'suppressed');
    assert.equal(suppressed.suppressionReason, 'policy:quiet');
    assert.equal(ready.status, 'ready');
    assert.equal(ready.confidence, 0.9);
    assert.equal('body' in ready, false);
    assert.equal('body' in view.tasks.find(item => item.id === 'task:ready').preparation, false);
  } finally {
    context.store.close();
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});
