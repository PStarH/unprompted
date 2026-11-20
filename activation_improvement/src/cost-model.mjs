/**
 * Deterministic offline token estimator, prefix-cache simulator, and frozen pricing model.
 * Reference pricing date: 2026-11-19 (DeepSeek-V3.2 / deepseek-chat primary + flash triage tier),
 * plus Anthropic-style sensitivity pricing for cross-provider robustness checks.
 */

import crypto from 'node:crypto';

export const PRICING_VERSION = '2026-11-19-frozen-v1';

export const PRIMARY_PRICING = Object.freeze({
  model: 'deepseek-chat (ref 2026-11-19)',
  currency: 'USD',
  cold_input_per_1m: 0.28,
  cached_input_per_1m: 0.028,
  cache_write_per_1m: 0.0,
  output_per_1m: 0.42
});

export const TRIAGE_PRICING = Object.freeze({
  model: 'deepseek-flash-triage (ref 2026-11-19)',
  currency: 'USD',
  cold_input_per_1m: 0.07,
  cached_input_per_1m: 0.007,
  cache_write_per_1m: 0.0,
  output_per_1m: 0.14
});

export const ANTHROPIC_SENSITIVITY_PRICING = Object.freeze({
  model: 'anthropic-sonnet-ref (sensitivity)',
  currency: 'USD',
  cold_input_per_1m: 3.00,
  cached_input_per_1m: 0.30,
  cache_write_per_1m: 3.75,
  output_per_1m: 15.00
});

// Fixed prompt component token sizes (identical across all arms using the primary reasoner)
export const BASE_TOKENS = Object.freeze({
  SYSTEM_PROMPT: 1250,
  TOOL_SCHEMAS: 1850,
  USER_PROFILE: 900,
  TOTAL_BASE: 4000,
  TRIAGE_SYSTEM_PROMPT: 420
});

export const CACHE_TTL_SECONDS = 300; // 5-minute KV prefix cache window

/**
 * Deterministic offline token approximation (same ruler for every arm).
 */
export function estimateTokens(text) {
  if (!text) return 0;
  const bytes = Buffer.byteLength(typeof text === 'string' ? text : JSON.stringify(text), 'utf8');
  return Math.ceil(bytes / 3.6);
}

export function hashPrefix(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex').slice(0, 16);
}

export function emptyUsage() {
  return {
    llm_calls: 0,
    triage_calls: 0,
    tool_roundtrips: 0,
    cache_hits: 0,
    cache_misses: 0,
    cold_input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    retrieval_tokens: 0,
    write_tokens: 0,
    reread_tokens: 0,
    retry_tokens: 0,
    triage_cold_input_tokens: 0,
    triage_cached_input_tokens: 0,
    triage_output_tokens: 0,
    latency_ms: 0
  };
}

export function mergeUsage(target, delta) {
  for (const key of Object.keys(target)) {
    target[key] += delta[key] || 0;
  }
  return target;
}

export function totalTokensOf(u) {
  return (
    u.cold_input_tokens +
    u.cached_input_tokens +
    u.output_tokens +
    u.retrieval_tokens +
    u.write_tokens +
    u.reread_tokens +
    u.retry_tokens +
    u.triage_cold_input_tokens +
    u.triage_cached_input_tokens +
    u.triage_output_tokens
  );
}

export function computeCostUsd(u, primary = PRIMARY_PRICING, triage = TRIAGE_PRICING) {
  const M = 1_000_000;
  // Retrieval, reread, retry, and primary write tokens are billed at cold input + small output mix
  // (we explicitly account for their input/output components when calling PrefixCacheSimulator,
  // and keep retrieval/write/reread/retry as explicit itemized buckets billed at cold_input_per_1m
  // unless already split; to avoid double-counting, callers place tokens in disjoint buckets.)
  const primaryCold =
    u.cold_input_tokens +
    u.retrieval_tokens +
    u.reread_tokens +
    u.retry_tokens;
  const primaryWrite = u.write_tokens;
  const primaryCost =
    (primaryCold / M) * primary.cold_input_per_1m +
    (u.cached_input_tokens / M) * primary.cached_input_per_1m +
    (primaryWrite / M) * primary.cold_input_per_1m +
    (u.output_tokens / M) * primary.output_per_1m;

  const triageCost =
    (u.triage_cold_input_tokens / M) * triage.cold_input_per_1m +
    (u.triage_cached_input_tokens / M) * triage.cached_input_per_1m +
    (u.triage_output_tokens / M) * triage.output_per_1m;

  return Number((primaryCost + triageCost).toFixed(8));
}

export function computeAnthropicSensitivityUsd(u) {
  const M = 1_000_000;
  const p = ANTHROPIC_SENSITIVITY_PRICING;
  const coldIn =
    u.cold_input_tokens +
    u.retrieval_tokens +
    u.reread_tokens +
    u.retry_tokens +
    u.write_tokens +
    u.triage_cold_input_tokens;
  const cachedIn = u.cached_input_tokens + u.triage_cached_input_tokens;
  const outTok = u.output_tokens + u.triage_output_tokens;
  // Approximate cache-write surcharge on cold prefix fills (~50% of cold input when misses occur)
  const cacheWriteTok = u.cache_misses * BASE_TOKENS.TOTAL_BASE;
  const cost =
    (coldIn / M) * p.cold_input_per_1m +
    (cachedIn / M) * p.cached_input_per_1m +
    (cacheWriteTok / M) * (p.cache_write_per_1m - p.cold_input_per_1m) +
    (outTok / M) * p.output_per_1m;
  return Number(cost.toFixed(6));
}

/**
 * Deterministic KV prefix cache tracker per cache slot (e.g., global or per-topic).
 */
export class PrefixCacheSimulator {
  constructor({ ttlSeconds = CACHE_TTL_SECONDS } = {}) {
    this.ttlSeconds = ttlSeconds;
    this.slots = new Map(); // slotId -> { prefixHash, lastAt }
  }

  invalidateAll() {
    this.slots.clear();
  }

  invalidateSlot(slotId) {
    this.slots.delete(slotId);
  }

  /**
   * Simulate a primary or triage LLM call with explicit prefix/suffix split.
   */
  callModel({
    slotId = 'global',
    at,
    restartBefore = false,
    prefixKey,
    prefixTokens,
    suffixTokens,
    outputTokens,
    tier = 'primary',
    extraBucket = null, // 'write' | 'reread' | 'retry' | null
    toolRoundtrips = 0,
    retrievalTokens = 0
  }) {
    if (restartBefore) this.invalidateAll();

    const prev = this.slots.get(slotId);
    const pHash = hashPrefix(prefixKey);
    const isHit = Boolean(prev && prev.prefixHash === pHash && (at - prev.lastAt) <= this.ttlSeconds);

    this.slots.set(slotId, { prefixHash: pHash, lastAt: at });

    const cachedTok = isHit ? prefixTokens : 0;
    const coldPrefixTok = isHit ? 0 : prefixTokens;
    const u = emptyUsage();

    if (tier === 'triage') {
      u.triage_calls = 1;
      u.triage_cached_input_tokens = cachedTok;
      u.triage_cold_input_tokens = coldPrefixTok + suffixTokens;
      u.triage_output_tokens = outputTokens;
    } else {
      u.llm_calls = 1;
      if (isHit) u.cache_hits = 1;
      else u.cache_misses = 1;
      u.cached_input_tokens = cachedTok;
      if (extraBucket === 'write') {
        u.write_tokens = coldPrefixTok + suffixTokens;
      } else if (extraBucket === 'reread') {
        u.reread_tokens = coldPrefixTok + suffixTokens;
      } else if (extraBucket === 'retry') {
        u.retry_tokens = coldPrefixTok + suffixTokens;
      } else {
        u.cold_input_tokens = coldPrefixTok + suffixTokens;
      }
      u.retrieval_tokens = retrievalTokens;
      u.output_tokens = outputTokens;
      u.tool_roundtrips = toolRoundtrips;
    }

    const totalColdForLatency = coldPrefixTok + suffixTokens + retrievalTokens;
    u.latency_ms = Math.round(
      (tier === 'triage' ? 90 : 180) +
      totalColdForLatency * (tier === 'triage' ? 0.008 : 0.015) +
      cachedTok * 0.002 +
      outputTokens * (tier === 'triage' ? 5 : 12) +
      toolRoundtrips * 220
    );

    return { usage: u, cacheHit: isHit };
  }
}
