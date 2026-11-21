import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { readJsonBody, readRawBody } from '../src/http-transport.js';

for (const [name, read] of [['json', readJsonBody], ['raw', readRawBody]]) {
  function request() { const req = new PassThrough(); req.headers = { 'content-type': 'application/json' }; return req; }
  test(`${name} body idle expiry cleans all owned listeners and rejects late bytes`, async () => {
    const req = request();
    const body = read(req, { idleTimeoutMs: 5, timeoutMs: 100 });
    await assert.rejects(body, error => error.status === 408 && /waiting for data/.test(error.message));
    for (const event of ['data', 'end', 'aborted', 'error']) assert.equal(req.listenerCount(event), 0);
    req.end('{}');
  });
  test(`${name} body total deadline cannot be extended by incoming chunks`, async () => {
    const req = request();
    const body = read(req, { idleTimeoutMs: 200, timeoutMs: 10 });
    req.write('{'); req.write(' '); req.write(' ');
    await assert.rejects(body, error => error.status === 408 && /time limit/.test(error.message));
    assert.equal(req.listenerCount('data'), 0); req.end('}');
  });
  test(`${name} body abort and byte overflow clean listeners without decoding signed bytes`, async () => {
    const req = request(), body = read(req);
    req.emit('aborted'); await assert.rejects(body, /interrupted/);
    assert.equal(req.listenerCount('data'), 0);
    const large = request(), overflow = read(large, { maxBytes: 1 });
    large.write('{}'); await assert.rejects(overflow, error => error.status === 413);
    assert.equal(large.listenerCount('end'), 0);
  });
}

test('raw reader retains exact bytes; JSON parsing and empty-body behavior stay separate', async () => {
  const bytes = Buffer.from([0, 255, 123, 125]);
  const req = new PassThrough(); req.headers = {};
  const body = readRawBody(req); req.end(bytes); assert.deepEqual(await body, bytes);
  const json = new PassThrough(); json.headers = { 'content-type': 'application/json' };
  const parsed = readJsonBody(json); json.end(); assert.deepEqual(await parsed, {});
});
