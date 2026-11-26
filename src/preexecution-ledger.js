const PREPARATION_STATUSES = new Set(['suppressed', 'awaiting_confirmation', 'ready', 'stale']);
const FRESHNESS_STATUSES = new Set(['verified', 'unverified', 'stale']);
const MAX_SOURCE_IDS = 32;
const MAX_EVIDENCE = 32;

const text = (value, field, maximum) => {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) {
    throw new TypeError(`${field} must be non-empty text of at most ${maximum} characters`);
  }
  return value.trim();
};

const list = (value, field, maximum) => {
  if (!Array.isArray(value) || value.length > maximum) throw new TypeError(`${field} must be an array of at most ${maximum} items`);
  return value.map(item => text(item, `${field} item`, 160));
};

function normalizeEvidence(value) {
  if (!Array.isArray(value) || value.length > MAX_EVIDENCE) throw new TypeError('evidence must be an array of at most 32 items');
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError('evidence items must be objects');
    const freshness = item.freshness || 'unverified';
    if (!FRESHNESS_STATUSES.has(freshness)) throw new TypeError(`invalid evidence freshness: ${freshness}`);
    return {
      id: text(item.id, 'evidence.id', 160),
      kind: text(item.kind, 'evidence.kind', 80),
      freshness,
      observedAt: item.observedAt == null ? null : text(item.observedAt, 'evidence.observedAt', 80)
    };
  });
}

export function recordPreparation(input, { now = () => new Date().toISOString() } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('preparation must be an object');
  const taskId = text(input.taskId, 'taskId', 160);
  const sourceIds = list(input.sourceIds || [], 'sourceIds', MAX_SOURCE_IDS);
  const evidence = normalizeEvidence(input.evidence || []);
  const freshness = input.freshness || 'unverified';
  if (!FRESHNESS_STATUSES.has(freshness)) throw new TypeError(`invalid freshness: ${freshness}`);
  const confidence = Number(input.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw new TypeError('confidence must be between 0 and 1');
  const status = input.status || 'awaiting_confirmation';
  if (!PREPARATION_STATUSES.has(status)) throw new TypeError(`invalid preparation status: ${status}`);
  const suppressionReason = input.suppressionReason == null ? null : text(input.suppressionReason, 'suppressionReason', 240);
  if (status === 'suppressed' && !suppressionReason) throw new TypeError('suppressed preparations require suppressionReason');
  if (status === 'ready' && freshness !== 'verified') throw new TypeError('ready preparations require verified freshness');
  if (status === 'ready' && !sourceIds.length) throw new TypeError('ready preparations require sourceIds');
  if (status === 'stale' && freshness !== 'stale') throw new TypeError('stale preparations require stale freshness');
  const recordedAt = text(String(now()), 'recordedAt', 80);
  return Object.freeze({
    taskId,
    sourceIds: Object.freeze(sourceIds),
    evidence: Object.freeze(evidence.map(item => Object.freeze(item))),
    freshness,
    confidence,
    suppressionReason,
    status,
    recordedAt
  });
}

export function publicPreparation(preparation) {
  if (!preparation || typeof preparation !== 'object') throw new TypeError('preparation must be an object');
  return {
    taskId: preparation.taskId,
    sourceIds: [...(preparation.sourceIds || [])],
    evidence: (preparation.evidence || []).map(item => ({ id: item.id, kind: item.kind, freshness: item.freshness, observedAt: item.observedAt || null })),
    freshness: preparation.freshness,
    confidence: preparation.confidence,
    suppressionReason: preparation.suppressionReason || null,
    status: preparation.status,
    recordedAt: preparation.recordedAt
  };
}

export class PreexecutionLedger {
  #entries = new Map();

  prepare(input, options) {
    const entry = recordPreparation(input, options);
    this.#entries.set(entry.taskId, entry);
    return entry;
  }

  get(taskId) {
    return this.#entries.get(taskId) || null;
  }

  public(taskId) {
    const entry = this.get(taskId);
    return entry ? publicPreparation(entry) : null;
  }

  allPublic() {
    return [...this.#entries.keys()].sort().map(taskId => this.public(taskId));
  }
}

export const preexecutionLedger = { recordPreparation, publicPreparation, PreexecutionLedger };
