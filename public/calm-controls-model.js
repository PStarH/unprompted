/** Quiet hours are one continuous interval; equal endpoints mean disabled. */
export function quietHourActive(start, end, hour) {
  if (start === '' || end === '' || start == null || end == null) return false;
  const s = Number(start), e = Number(end);
  if (![s, e, hour].every(value => Number.isInteger(value) && value >= 0 && value < 24) || s === e) return false;
  return s < e ? hour >= s && hour < e : hour >= s || hour < e;
}

export function quietSpan(anchor, last) {
  if (![anchor, last].every(value => Number.isInteger(value) && value >= 0 && value < 24)) throw new RangeError('Choose an hour from 0 to 23.');
  return { start: anchor, end: (last + 1) % 24 };
}

export function scrubberBounds(input) {
  const min = Number(input.min), max = Number(input.max), step = Number(input.step || 1);
  if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min || !Number.isFinite(step) || step <= 0) throw new RangeError('Scrubber needs the native input bounds.');
  return { min, max, step };
}
