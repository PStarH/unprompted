import test from 'node:test';
import assert from 'node:assert/strict';
import { PreexecutionLedger, publicPreparation, recordPreparation } from '../src/preexecution-ledger.js';

const evidence = [{ id: 'doc:proposal', kind: 'document', freshness: 'verified', observedAt: '2026-11-26T00:00:00Z' }];

test('ready preparation requires verified evidence and preserves inspectable provenance', () => {
  const entry = recordPreparation({
    taskId: 'task:proposal',
    sourceIds: ['doc:proposal'],
    evidence,
    freshness: 'verified',
    confidence: 0.82,
    status: 'ready'
  }, { now: () => '2026-11-26T01:00:00Z' });
  assert.equal(entry.status, 'ready');
  assert.deepEqual(publicPreparation(entry), entry);
});

test('stale evidence cannot be presented as ready', () => {
  assert.throws(() => recordPreparation({ taskId: 'task:stale', sourceIds: ['doc:1'], evidence, freshness: 'stale', confidence: 0.8, status: 'ready' }), /verified freshness/);
  const entry = recordPreparation({ taskId: 'task:stale', sourceIds: ['doc:1'], evidence: [{ ...evidence[0], freshness: 'stale' }], freshness: 'stale', confidence: 0.2, status: 'stale' });
  assert.equal(entry.status, 'stale');
});

test('suppressed preparation requires a reason and never becomes an action surface', () => {
  assert.throws(() => recordPreparation({ taskId: 'task:suppressed', status: 'suppressed', confidence: 0 }), /suppressionReason/);
  const entry = recordPreparation({ taskId: 'task:suppressed', status: 'suppressed', suppressionReason: 'user_policy', confidence: 0.1 });
  assert.equal(publicPreparation(entry).suppressionReason, 'user_policy');
});

test('awaiting confirmation is explicit and can carry unverified evidence', () => {
  const entry = recordPreparation({ taskId: 'task:confirm', sourceIds: ['email:1'], evidence: [{ id: 'email:1', kind: 'email', freshness: 'unverified' }], freshness: 'unverified', confidence: 0.55, status: 'awaiting_confirmation' });
  assert.equal(entry.status, 'awaiting_confirmation');
  assert.equal(publicPreparation(entry).freshness, 'unverified');
});

test('public projection excludes arbitrary input fields and remains detached', () => {
  const ledger = new PreexecutionLedger();
  ledger.prepare({ taskId: 'task:private', sourceIds: ['file:1'], evidence: [{ id: 'file:1', kind: 'file', freshness: 'verified' }], freshness: 'verified', confidence: 1, status: 'ready', secret: 'must-not-escape' });
  const projected = ledger.public('task:private');
  assert.equal('secret' in projected, false);
  projected.sourceIds.push('attacker');
  assert.deepEqual(ledger.public('task:private').sourceIds, ['file:1']);
});

test('ledger replaces one preparation per task and returns sorted public entries', () => {
  const ledger = new PreexecutionLedger();
  ledger.prepare({ taskId: 'task:z', freshness: 'unverified', confidence: 0.2, status: 'awaiting_confirmation' });
  ledger.prepare({ taskId: 'task:a', freshness: 'unverified', confidence: 0.3, status: 'awaiting_confirmation' });
  ledger.prepare({ taskId: 'task:z', freshness: 'verified', confidence: 0.9, status: 'ready', sourceIds: ['doc:z'], evidence });
  assert.deepEqual(ledger.allPublic().map(item => item.taskId), ['task:a', 'task:z']);
  assert.equal(ledger.public('task:z').confidence, 0.9);
});
