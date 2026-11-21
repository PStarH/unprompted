import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { shutdownWorkspace, installShutdownSignals } from '../src/server-shutdown.js';

test('workspace shutdown drains owned services and handlers before closing any state store', async () => {
  const calls = [], exitCode = process.exitCode;
  const resource = name => ({ stop: () => calls.push(name + ':stop'), close: () => calls.push(name + ':close'), cancel: () => calls.push(name + ':cancel') });
  const activeHttpHandlers = new Set();
  const pending = Promise.resolve().then(() => { calls.push('handler:done'); activeHttpHandlers.delete(pending); }); activeHttpHandlers.add(pending);
  try {
    await shutdownWorkspace({ simulation: resource('simulation'), monitoring: { ...resource('monitoring'), whenIdle: async () => calls.push('monitoring:idle') },
      githubWebhooks: resource('webhook'), sseHub: resource('sse'), googleOAuth: resource('google'), deviceOAuth: resource('device'), codeOAuth: resource('code'), microsoftOAuth: resource('microsoft'), mcpOAuth: resource('mcp-oauth'),
      mcp: resource('mcp'), durableRuntime: resource('runtime'), server: { listening: true, close(done) { calls.push('server:close'); done(); } },
      beginShutdown: () => calls.push('begin'), activeHttpHandlers, engine: { whenSettled: async () => calls.push('engine:idle') },
      closeRetiredWorkspaceStores: () => { calls.push('retired:close'); return []; }, store: resource('store') });
    assert.ok(calls.indexOf('handler:done') < calls.indexOf('store:close'));
    assert.ok(calls.indexOf('engine:idle') < calls.indexOf('retired:close'));
    assert.ok(calls.indexOf('runtime:close') < calls.indexOf('server:close'));
    assert.equal(calls.filter(call => call === 'store:close').length, 1);
  } finally { process.exitCode = exitCode; }
});

test('signal ownership is removable; only a repeated shutdown signal requests forced exit', t => {
  const target = new EventEmitter(), calls = []; target.exit = code => calls.push(['exit', code]);
  t.mock.method(console, 'error', () => {});
  const remove = installShutdownSignals(code => calls.push(['shutdown', code]), target);
  target.emit('SIGTERM'); assert.deepEqual(calls, [['shutdown', 0]]);
  target.emit('SIGINT'); assert.deepEqual(calls, [['shutdown', 0], ['exit', 1]]);
  remove(); assert.equal(target.listenerCount('SIGTERM'), 0); assert.equal(target.listenerCount('SIGINT'), 0);
});
