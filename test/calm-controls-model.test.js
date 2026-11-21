import test from 'node:test';
import assert from 'node:assert/strict';
import { quietHourActive, quietSpan, scrubberBounds } from '../public/calm-controls-model.js';

test('quiet bands preserve disabled, normal and overnight endpoint semantics', () => {
  for (let h = 0; h < 24; h++) {
    assert.equal(quietHourActive(8, 8, h), false);
    assert.equal(quietHourActive('', '', h), false);
    assert.equal(quietHourActive(22, 8, h), h >= 22 || h < 8);
    assert.equal(quietHourActive(9, 17, h), h >= 9 && h < 17);
  }
});
test('selection always serializes exactly one contiguous interval, including midnight', () => {
  assert.deepEqual(quietSpan(21, 2), { start: 21, end: 3 });
  for (let start = 0; start < 24; start++) for (let last = 0; last < 24; last++) {
    const span = quietSpan(start, last), selected = Array.from({ length: 24 }, (_, h) => quietHourActive(span.start, span.end, h)).filter(Boolean).length;
    assert.equal(selected, (last + 1 - start + 24) % 24);
  }
  assert.throws(() => quietSpan(-1, 24), RangeError);
});
test('scrubbers derive the full existing policy bounds without writing or truncating values', () => {
  const hourly = Object.freeze({ min: '0', max: '100', step: '1', value: '100' });
  const interval = Object.freeze({ min: '0', max: '1440', step: '1', value: '1440' });
  assert.deepEqual(scrubberBounds(hourly), { min: 0, max: 100, step: 1 });
  assert.deepEqual(scrubberBounds(interval), { min: 0, max: 1440, step: 1 });
  assert.equal(hourly.value, '100'); assert.equal(interval.value, '1440');
});
