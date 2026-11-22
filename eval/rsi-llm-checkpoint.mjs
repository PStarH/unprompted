// Secret-free LLM request checkpoint + channel backoff helpers for the RSI harness.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LLM_CHANNEL_POLICY_FAIL_CLOSED = 'fail-closed';
export const LLM_CHANNEL_POLICY_RETRY_BACKOFF = 'retry-backoff';

export function resolveChannelPolicy(raw = process.env.LLM_CHANNEL_POLICY) {
  const value = String(raw || LLM_CHANNEL_POLICY_FAIL_CLOSED).trim().toLowerCase();
  if (value === LLM_CHANNEL_POLICY_RETRY_BACKOFF || value === 'retry' || value === 'backoff') {
    return LLM_CHANNEL_POLICY_RETRY_BACKOFF;
  }
  return LLM_CHANNEL_POLICY_FAIL_CLOSED;
}

export function stableStringify(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((item) => stableStringify(item)).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}';
}

export function sha256Canonical(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

export function buildLlmConfigFingerprint({
  model,
  provider,
  routing,
  rsiMode,
  systemPrompt,
  maxTokens,
  timeoutMs,
  corpusId = 'unprompted-pressure-v5.1-rsi'
} = {}) {
  return sha256Canonical({
    v: 1,
    model: model || null,
    provider: provider || null,
    routing: routing || null,
    rsiMode: rsiMode || null,
    systemPrompt: systemPrompt || '',
    maxTokens: Number(maxTokens || 0),
    timeoutMs: Number(timeoutMs || 0),
    corpusId
  });
}

export function buildLlmRequestHash({ configHash, systemPrompt, userPrompt, model, maxTokens, jsonMode }) {
  return sha256Canonical({
    configHash: configHash || '',
    systemPrompt: systemPrompt || '',
    userPrompt: userPrompt || '',
    model: model || null,
    maxTokens: Number(maxTokens || 0),
    jsonMode: Boolean(jsonMode)
  });
}

export function parseRetryAfterMs(header, nowMs = Date.now()) {
  if (header == null || header === '') return 0;
  const raw = String(header).trim();
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.max(0, Math.round(Number(raw) * 1000));
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return 0;
  return Math.max(0, at - nowMs);
}

const DEFAULT_BACKOFF_MS = Object.freeze([
  2000, 4000, 8000, 16000, 32000, 60000, 120000, 240000, 480000, 600000
]);

export function channelRetryDelayMs(attempt, { retryAfterMs = 0, random = Math.random, schedule = null } = {}) {
  const seq = Array.isArray(schedule) && schedule.length ? schedule : DEFAULT_BACKOFF_MS;
  const idx = Math.max(0, Math.min(Number(attempt) || 0, seq.length - 1));
  const base = Number(seq[idx]) || 2000;
  const jitter = Math.floor((Number(random()) || 0) * Math.min(1000, Math.max(250, base * 0.2)));
  return Math.max(base + jitter, Number(retryAfterMs) || 0);
}

export function defaultNoProgressMs() {
  const raw = Number(process.env.LLM_NO_PROGRESS_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 30 * 60 * 1000;
}

function secretFreeDecision(decision) {
  if (!decision || typeof decision !== 'object') return { action: 'silent', urgent: false, targetEntity: null, aliases: [], scopeTag: null, channelScope: null, expiresAtIso: null, reason: 'llm_routed' };
  return {
    action: decision.action || 'silent',
    urgent: Boolean(decision.urgent),
    targetEntity: decision.targetEntity || null,
    aliases: Array.isArray(decision.aliases) ? decision.aliases.map((a) => String(a)) : [],
    scopeTag: decision.scopeTag || null,
    channelScope: decision.channelScope || null,
    expiresAtIso: decision.expiresAtIso || null,
    reason: String(decision.reason || 'llm_routed').slice(0, 500)
  };
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function createCheckpointStore(filePath, config, { now = () => Date.now() } = {}) {
  if (!filePath) throw new Error('createCheckpointStore requires a path');
  const configHash = config.configHash || buildLlmConfigFingerprint(config);
  const publicConfig = {
    configHash,
    model: config.model || null,
    provider: config.provider || null,
    routing: config.routing || null,
    rsiMode: config.rsiMode || null,
    maxTokens: Number(config.maxTokens || 0),
    timeoutMs: Number(config.timeoutMs || 0),
    corpusId: config.corpusId || 'unprompted-pressure-v5.1-rsi'
  };

  let compatible = true;
  let created = true;
  let entries = {};
  let startedAt = new Date(now()).toISOString();
  let stats = { liveStores: 0, cacheHits: 0, rejectedIncompatible: 0 };

  if (fs.existsSync(filePath)) {
    created = false;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw?.configHash && raw.configHash !== configHash) {
      compatible = false;
      stats.rejectedIncompatible = 1;
    } else if (raw?.configHash === configHash && raw.entries && typeof raw.entries === 'object') {
      entries = { ...raw.entries };
      startedAt = raw.startedAt || startedAt;
      stats = { ...stats, ...(raw.stats || {}) };
    } else {
      compatible = false;
      stats.rejectedIncompatible = 1;
    }
  }

  function snapshot() {
    return {
      version: 1,
      configHash,
      config: publicConfig,
      startedAt,
      updatedAt: new Date(now()).toISOString(),
      compatible,
      stats,
      entries
    };
  }

  function persist() {
    if (!compatible && !created) {
      // Never clobber an incompatible checkpoint (e.g. a prior run's evidence).
      return;
    }
    writeJsonAtomic(filePath, snapshot());
  }

  if (compatible) persist();

  return {
    path: filePath,
    configHash,
    compatible,
    created,
    get(requestHash) {
      if (!compatible) return null;
      const hit = entries[requestHash];
      if (!hit?.decision) return null;
      stats.cacheHits = (stats.cacheHits || 0) + 1;
      return { ...hit, decision: secretFreeDecision(hit.decision), source: 'cache' };
    },
    put(requestHash, record) {
      if (!compatible) return false;
      entries[requestHash] = {
        requestHash,
        scenarioId: record.scenarioId || null,
        eventId: record.eventId || null,
        eventIndex: Number.isInteger(record.eventIndex) ? record.eventIndex : null,
        decision: secretFreeDecision(record.decision),
        usage: record.usage || null,
        at: record.at || new Date(now()).toISOString(),
        source: 'live'
      };
      stats.liveStores = (stats.liveStores || 0) + 1;
      persist();
      return true;
    },
    has(requestHash) {
      return Boolean(compatible && entries[requestHash]?.decision);
    },
    size() {
      return Object.keys(entries).length;
    },
    snapshot,
    persist
  };
}

export function isProviderThrottleText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  if (/已被临时限制访问|当前网络的请求存在异常|请稍后再试/.test(s)) return true;
  return /temporarily (restricted|limited|throttled)|access has been (temporarily )?restricted|please try again later/i.test(s);
}
