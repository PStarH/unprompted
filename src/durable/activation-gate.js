import crypto from 'node:crypto';

const SEMANTIC_SIGNAL_PATTERNS = Object.freeze([
  ['schedule_or_date', /\b(\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\s+week|deadline|due|deliver(?:y|ed)?|shift(?:ed)?|reschedul(?:e|ed)|delay(?:ed)?)\b/i],
  ['retract_or_cancel', /\b(cancel(?:led|ed)?|retract(?:ed)?|withdraw(?:n)?|revoke(?:d)?|hold|pause(?:d)?|abort(?:ed)?|do\s+not\s+(?:confirm|book|send|prepare))\b/i],
  ['confirm_or_approve', /\b(confirm(?:ed)?|approv(?:e|ed)|ready|finalize(?:d)?|ship(?:ped)?|send|notify)\b/i],
  ['standing_rule', /\b(standing\s+rule|always|never|whenever|if\s+the\s+delivery|policy\s+hold|must\s+notify)\b/i],
  ['numeric_or_money', /([$€£¥]\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:usd|eur|gbp|%|days?|hours?|minutes?)\b)/i]
]);

function normalizeForHash(text) {
  return String(text || '').trim().replace(/\s+/g, ' ');
}

function hashText(text) {
  return crypto.createHash('sha256').update(normalizeForHash(text)).digest('hex').slice(0, 16);
}

function tokenizeWords(text) {
  return String(text || '').toLowerCase().match(/[a-z0-9$€£¥:._-]+/g) || [];
}

function levenshteinBounded(a, b, maxDist = 2) {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr.push(val);
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    for (let j = 0; j < prev.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

export function extractSemanticSignals(text) {
  const input = String(text || '');
  const signals = [];
  for (const [name, re] of SEMANTIC_SIGNAL_PATTERNS) {
    if (re.test(input)) signals.push(name);
  }
  return signals;
}

export function isCosmeticOrTypoEdit(previousText, nextText) {
  const prevNorm = normalizeForHash(previousText);
  const nextNorm = normalizeForHash(nextText);
  if (prevNorm === nextNorm) return true;

  const prevTokens = tokenizeWords(prevNorm);
  const nextTokens = tokenizeWords(nextNorm);
  if (prevTokens.length !== nextTokens.length) return false;

  const changedPairs = [];
  for (let i = 0; i < prevTokens.length; i++) {
    if (prevTokens[i] !== nextTokens[i]) changedPairs.push([prevTokens[i], nextTokens[i]]);
  }
  if (changedPairs.length === 0) return true;
  if (changedPairs.length > 2) return false;

  for (const [a, b] of changedPairs) {
    if (/\d/.test(a) || /\d/.test(b)) return false;
    if (extractSemanticSignals(a).length > 0 || extractSemanticSignals(b).length > 0) return false;
    if (levenshteinBounded(a, b, 2) > 2) return false;
  }
  return true;
}

function parseEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : null;
}

export class ActivationGate {
  constructor({ coalesceWindowMs = 0, maxTrackedObjects = 5000 } = {}) {
    this.coalesceWindowMs = Math.max(0, Number(coalesceWindowMs) || 0);
    this.maxTrackedObjects = Math.max(100, Number(maxTrackedObjects) || 5000);
    this.watermarks = new Map();
    this.seenEventIds = new Set();
    this.pendingByObject = new Map();
    this.stats = { evaluated: 0, droppedDuplicate: 0, droppedStale: 0, droppedCosmetic: 0, coalesced: 0, wakes: 0 };
  }

  evaluate(event) {
    this.stats.evaluated++;
    const eventId = String(event?.id || '');
    if (eventId && this.seenEventIds.has(eventId)) {
      this.stats.droppedDuplicate++;
      return { decision: 'silent', reason: 'duplicate_event_id', wakeModel: false, signals: [] };
    }

    const objectKey = `${event?.source || 'unknown'}:${event?.objectId || eventId}`;
    const version = Number.isFinite(Number(event?.version)) ? Number(event.version) : null;
    const providerMs = parseEpochMs(event?.providerAt ?? event?.at);
    const text = String(event?.text ?? event?.body ?? event?.content ?? '');
    const textHash = hashText(text);
    const prev = this.watermarks.get(objectKey);

    if (prev) {
      const versionStale = version !== null && prev.version !== null && version < prev.version;
      const timestampStale = providerMs !== null && prev.providerMs !== null && providerMs < prev.providerMs;
      if (versionStale || (version === null && timestampStale)) {
        if (eventId) this.#rememberEventId(eventId);
        this.stats.droppedStale++;
        return { decision: 'silent', reason: 'stale_reordered_version', wakeModel: false, signals: [] };
      }
      if (version === prev.version && textHash === prev.textHash) {
        if (eventId) this.#rememberEventId(eventId);
        this.stats.droppedDuplicate++;
        return { decision: 'silent', reason: 'identical_content_hash', wakeModel: false, signals: [] };
      }
      if (isCosmeticOrTypoEdit(prev.text, text)) {
        this.#setWatermark(objectKey, { version: version ?? prev.version, providerMs: providerMs ?? prev.providerMs, textHash, text });
        if (eventId) this.#rememberEventId(eventId);
        this.stats.droppedCosmetic++;
        return { decision: 'silent', reason: 'typo_or_cosmetic_edit', wakeModel: false, signals: [] };
      }
    }

    const signals = extractSemanticSignals(text);
    this.#setWatermark(objectKey, { version, providerMs, textHash, text });
    if (eventId) this.#rememberEventId(eventId);

    if (signals.length === 0 && event?.forceWake !== true) {
      this.stats.droppedCosmetic++;
      return { decision: 'silent', reason: 'no_semantic_signal', wakeModel: false, signals: [] };
    }

    const urgent = signals.includes('retract_or_cancel') || Boolean(event?.urgent);
    if (this.coalesceWindowMs > 0 && !urgent && providerMs !== null) {
      const pending = this.pendingByObject.get(objectKey);
      if (pending && providerMs - pending.firstMs <= this.coalesceWindowMs) {
        pending.latestEvent = event;
        pending.count += 1;
        this.stats.coalesced++;
        return { decision: 'coalesced', reason: 'microbatch_window', wakeModel: false, signals };
      }
      this.pendingByObject.set(objectKey, { firstMs: providerMs, latestEvent: event, count: 1 });
    }

    this.stats.wakes++;
    return { decision: 'wake', reason: urgent ? 'urgent_semantic_signal' : 'semantic_change', wakeModel: true, urgent, signals };
  }

  #setWatermark(key, record) {
    if (this.watermarks.size >= this.maxTrackedObjects && !this.watermarks.has(key)) {
      const oldest = this.watermarks.keys().next().value;
      if (oldest !== undefined) this.watermarks.delete(oldest);
    }
    this.watermarks.set(key, record);
  }

  #rememberEventId(id) {
    if (this.seenEventIds.size >= this.maxTrackedObjects * 2) this.seenEventIds.clear();
    this.seenEventIds.add(id);
  }
}
