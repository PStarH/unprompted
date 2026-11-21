import test from 'node:test';
import assert from 'node:assert/strict';
import { DeadlineQueue } from '../src/deadline-queue.js';

function fixture() {
  let now = 0, peak = 0;
  const timers = new Map(), errors = [];
  const queue = new DeadlineQueue({ clock: () => now,
    setTimer(callback, delay) { const timer = { callback, due: now + delay, unref() {} }; timers.set(timer, timer); peak = Math.max(peak, timers.size); return timer; },
    clearTimer(timer) { timers.delete(timer); }, onError: error => errors.push(error) });
  const advance = value => {
    now = value;
    for (let steps = 0; steps < 100; steps++) {
      const timer = [...timers.values()].find(timer => timer.due <= now);
      if (!timer) return;
      timers.delete(timer); timer.callback();
    }
    assert.fail('deadline loop did not settle');
  };
  return { queue, timers, errors, advance, peak: () => peak };
}

test('many keyed deadlines own exactly one physical timer; a burst does not postpone existing work', () => {
  const f = fixture(), calls = [];
  for (let i = 1; i <= 100; i++) f.queue.schedule(i, i, () => calls.push(i));
  assert.equal(f.timers.size, 1);
  f.advance(50); assert.equal(calls.length, 50); assert.equal(f.timers.size, 1);
  f.queue.schedule('later', 100, () => calls.push('later'));
  f.advance(100); assert.equal(calls.length, 100);
  f.advance(150); assert.equal(calls.at(-1), 'later');
  assert.equal(f.timers.size, 0); assert.equal(f.peak(), 1);
});

test('replacement, abort and owner cleanup cancel callbacks and release the last timer', () => {
  const f = fixture(), controller = new AbortController(), calls = [];
  f.queue.schedule('a', 1, () => calls.push('old'));
  f.queue.schedule('a', 2, () => calls.push('new'));
  f.queue.schedule('b', 1, () => calls.push('aborted'), { signal: controller.signal });
  controller.abort(); f.advance(1); assert.deepEqual(calls, []);
  f.advance(2); assert.deepEqual(calls, ['new']);
  f.queue.schedule('c', 10, () => calls.push('stopped'));
  f.queue.clear(); assert.equal(f.timers.size, 0); assert.equal(f.queue.entries.size, 0);
  f.advance(100); assert.deepEqual(calls, ['new']);
  f.queue.schedule('d', 0, () => calls.push('already aborted'), { signal: controller.signal });
  assert.equal(f.timers.size, 0);
});

test('due callbacks cannot resurrect a superseded peer or bypass its abort', () => {
  const f = fixture(), calls = [], controller = new AbortController();
  f.queue.schedule('first', 1, () => {
    f.queue.schedule('peer', 2, () => calls.push('replacement'));
    controller.abort();
  });
  f.queue.schedule('peer', 1, () => calls.push('stale'));
  f.queue.schedule('aborted', 1, () => calls.push('aborted'), { signal: controller.signal });
  f.advance(1); assert.deepEqual(calls, []);
  f.advance(3); assert.deepEqual(calls, ['replacement']); assert.equal(f.peak(), 1);
});

test('callback failures do not strand remaining deadlines or owner cleanup', async () => {
  const f = fixture(), calls = [];
  f.queue.schedule('throw', 1, () => { throw new Error('sync'); });
  f.queue.schedule('reject', 1, async () => { throw new Error('async'); });
  f.queue.schedule('ok', 1, () => calls.push('ok'));
  f.advance(1); await Promise.resolve();
  assert.deepEqual(calls, ['ok']); assert.equal(f.errors.length, 2); assert.equal(f.timers.size, 0);
});
