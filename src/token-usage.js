/** Fail-closed provider usage normalization, independent of durable ledgers. */
export function plainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}


const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

function optionalToken(usage, field) {
  if (!Object.hasOwn(usage, field) || usage[field] === undefined) return 0;
  return tokenCount(usage[field]);
}

function optionalCached(usage, detailsField) {
  const details = Object.hasOwn(usage, detailsField) ? usage[detailsField] : undefined;
  // Some OpenAI-compatible servers send null for empty details.
  if (details !== undefined && details !== null) {
    if (!plainObject(details)) return null;
    if (Object.hasOwn(details, 'cached_tokens') && details.cached_tokens !== undefined) {
      // Explicit nested attribution, including zero (or invalid input), is
      // authoritative. Only absent details may use a provider-specific alias.
      return tokenCount(details.cached_tokens);
    }
  }
  if (Object.hasOwn(usage, 'prompt_cache_hit_tokens') && usage.prompt_cache_hit_tokens !== undefined && usage.prompt_cache_hit_tokens !== null) {
    return tokenCount(usage.prompt_cache_hit_tokens);
  }
  return 0;
}

function extractUsage(protocol, body) {
  if (!plainObject(body) || !Object.hasOwn(body, 'usage')) return null;
  const usage = body.usage;
  if (!plainObject(usage)) return null;
  if (protocol === 'messages') {
    if (!Object.hasOwn(usage, 'input_tokens') || !Object.hasOwn(usage, 'output_tokens')) return null;
    const input = tokenCount(usage.input_tokens);
    const output = tokenCount(usage.output_tokens);
    const cacheRead = optionalToken(usage, 'cache_read_input_tokens');
    const cacheWrite = optionalToken(usage, 'cache_creation_input_tokens');
    if (input === null || output === null || cacheRead === null || cacheWrite === null) return null;
    return { input, output, cacheRead, cacheWrite };
  }
  const inputField = protocol === 'responses' ? 'input_tokens' : 'prompt_tokens';
  const outputField = protocol === 'responses' ? 'output_tokens' : 'completion_tokens';
  const detailsField = protocol === 'responses' ? 'input_tokens_details' : 'prompt_tokens_details';
  if (!Object.hasOwn(usage, inputField) || !Object.hasOwn(usage, outputField)) return null;
  const rawInput = tokenCount(usage[inputField]);
  const output = tokenCount(usage[outputField]);
  const cacheRead = optionalCached(usage, detailsField);
  if (rawInput === null || output === null || cacheRead === null) return null;
  if (cacheRead > rawInput) return null;
  return { input: rawInput - cacheRead, output, cacheRead, cacheWrite: 0 };
}

export function normalizeUsage(protocol, body) {
  try {
    return extractUsage(protocol, body);
  } catch {
    return null;
  }
}

