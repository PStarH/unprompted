/** Bounded, Unicode-aware user-edit distance; owns no experience authority. */
export function normalizedEditRatio(before, after) {
  const tokenize = text => (String(text).normalize('NFKC').match(/[\p{Script=Han}]|[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) || []).slice(0, 2048);
  const left = tokenize(before), right = tokenize(after);
  if (!left.length && !right.length) return 0;
  let previous = Uint16Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i++) {
    const current = new Uint16Array(right.length + 1); current[0] = i;
    for (let j = 1; j <= right.length; j++) current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + Number(left[i - 1] !== right[j - 1]));
    previous = current;
  }
  return previous[right.length] / Math.max(left.length, right.length);
}
