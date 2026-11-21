import crypto from 'node:crypto';

const CJK_SCRIPT_RE = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;
const SEMANTIC_SIGNAL_PATTERNS = Object.freeze([
  ['schedule_or_date', /\b(\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\s+week|deadline|due|deliver(?:y|ed)?|shift(?:ed)?|reschedul(?:e|ed)|delay(?:ed)?)\b|明天|下周|周五|周一|截止|交货|延期|改期/iu],
  ['retract_or_cancel', /\b(cancel(?:led|ed|ing)?|retract(?:ed|ing)?|withdraw(?:n|ing)?|revoke(?:d)?|hold|pause(?:d)?|abort(?:ed|ing)?|do\s+not\s+(?:confirm|book|send|prepare|ship|pay|merge)|don't\s+(?:confirm|book|send|prepare|ship|pay|merge))\b|取消|撤回|撤销|暂停|停止|不要(?:确认|发送|预订|付款)/iu],
  ['confirm_or_approve', /\b(confirm(?:ed)?|approv(?:e|ed)|ready|finalize(?:d)?|ship(?:ped)?|send|notify)\b|确认|批准|通知|发送/iu],
  ['standing_rule', /\b(standing\s+rule|always|never|whenever|if\s+the\s+delivery|policy\s+hold|must\s+notify)\b|规则|每当|必须通知|一律/iu],
  ['numeric_or_money', /([$€£¥]\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:usd|eur|gbp|cny|rmb|%|days?|hours?|minutes?)\b|\d+\s*(?:元|万|天|小时|分钟))/iu]
]);

function normalizeForHash(text) {
  return String(text || '').trim().replace(/\s+/g, ' ');
}

function hashText(text) {
  return crypto.createHash('sha256').update(normalizeForHash(text)).digest('hex').slice(0, 16);
}

function tokenizeWords(text) {
  return String(text || '').toLowerCase().match(/[\p{L}\p{N}$€£¥:._-]+/gu) || [];
}

function levenshteinBounded(a, b, maxDist = 2) {
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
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

export function parseVersion(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseEpochMs(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 0 && value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const num = Number(value.trim());
    return num > 0 && num < 1e12 ? num * 1000 : num;
  }
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : null;
}

const NEGATED_CANCEL_RE = /(?:\b(?:not|don't|never)\s+(?:cancel(?:led|ed|ing)?|abort(?:ed|ing)?)\b|不要(?:取消|中止)|别(?:取消|中止)|勿(?:取消|中止))/iu;

export function extractSemanticSignals(text) {
  const input = String(text || '');
  const scrubbed = input.replace(new RegExp(NEGATED_CANCEL_RE.source, 'giu'), ' ');
  const signals = [];
  for (const [name, re] of SEMANTIC_SIGNAL_PATTERNS) {
    if (re.test(name === 'retract_or_cancel' ? scrubbed : input)) signals.push(name);
  }
  return signals;
}

export function isCosmeticOrTypoEdit(previousText, nextText) {
  const prevNorm = normalizeForHash(previousText);
  const nextNorm = normalizeForHash(nextText);
  if (prevNorm === nextNorm) return true;
  if (CJK_SCRIPT_RE.test(prevNorm) || CJK_SCRIPT_RE.test(nextNorm)) return false;

  const prevTokens = tokenizeWords(prevNorm);
  const nextTokens = tokenizeWords(nextNorm);
  if (prevTokens.length === 0 || prevTokens.length !== nextTokens.length) return false;

  const changedPairs = [];
  for (let i = 0; i < prevTokens.length; i++) {
    if (prevTokens[i] !== nextTokens[i]) changedPairs.push([prevTokens[i], nextTokens[i]]);
  }
  if (changedPairs.length === 0) return true;
  if (changedPairs.length > 2) return false;

  for (const [a, b] of changedPairs) {
    if (a.length < 4 || b.length < 4) return false;
    if (/\d/.test(a) || /\d/.test(b)) return false;
    if (extractSemanticSignals(a).length > 0 || extractSemanticSignals(b).length > 0) return false;
    const allowed = Math.min(a.length, b.length) >= 7 ? 2 : 1;
    if (levenshteinBounded(a, b, allowed) > allowed) return false;
  }
  return true;
}

export class ActivationGate {
  constructor({ coalesceWindowMs = 0, maxTrackedObjects = 5000 } = {}) {
    this.coalesceWindowMs = Math.max(0, Number(coalesceWindowMs) || 0);
    this.maxTrackedObjects = Math.max(100, Number(maxTrackedObjects) || 5000);
    this.watermarks = new Map();
    this.seenEventIds = new Set();
    this.pendingByObject = new Map();
    this.stats = { evaluated: 0, droppedDuplicate: 0, droppedStale: 0, droppedCosmetic: 0, coalesced: 0, flushed: 0, wakes: 0 };
  }

  evaluate(event, { commit = true } = {}) {
    this.stats.evaluated++;
    const eventId = event?.id !== undefined && event?.id !== null ? String(event.id) : '';
    if (eventId && this.seenEventIds.has(eventId)) {
      this.stats.droppedDuplicate++;
      return { decision: 'silent', reason: 'duplicate_event_id', wakeModel: false, signals: [], commit: () => {} };
    }

    const rawObjectId = event?.objectId ?? event?.object ?? eventId;
    const objectKey = rawObjectId !== '' ? `${event?.source || 'unknown'}:${rawObjectId}` : null;
    const version = parseVersion(event?.version);
    const providerMs = parseEpochMs(event?.providerAt ?? event?.provider_at ?? event?.at);
    const text = String(event?.text ?? event?.body ?? event?.content ?? '');
    const textHash = hashText(text);
    const prev = objectKey ? this.watermarks.get(objectKey) : undefined;

    if (prev) {
      const versionStale = version !== null && prev.version !== null && version < prev.version;
      const timestampStale = providerMs !== null && prev.providerMs !== null && providerMs < prev.providerMs;
      if (versionStale || (version === null && timestampStale)) {
        const commitSilent = () => { if (eventId) this.#rememberEventId(eventId); };
        if (commit) commitSilent();
        this.stats.droppedStale++;
        return { decision: 'silent', reason: 'stale_reordered_version', wakeModel: false, signals: [], commit: commitSilent };
      }
      if (version === prev.version && textHash === prev.textHash) {
        const commitSilent = () => { if (eventId) this.#rememberEventId(eventId); };
        if (commit) commitSilent();
        this.stats.droppedDuplicate++;
        return { decision: 'silent', reason: 'identical_content_hash', wakeModel: false, signals: [], commit: commitSilent };
      }
      if (isCosmeticOrTypoEdit(prev.text, text)) {
        const commitCosmetic = () => {
          this.#setWatermark(objectKey, { version: version ?? prev.version, providerMs: providerMs ?? prev.providerMs, textHash, text });
          if (eventId) this.#rememberEventId(eventId);
        };
        if (commit) commitCosmetic();
        this.stats.droppedCosmetic++;
        return { decision: 'silent', reason: 'typo_or_cosmetic_edit', wakeModel: false, signals: [], commit: commitCosmetic };
      }
    }

    const signals = extractSemanticSignals(text);
    const mergedWatermark = {
      version: version ?? prev?.version ?? null,
      providerMs: providerMs ?? prev?.providerMs ?? null,
      textHash,
      text
    };
    const commitFn = () => {
      if (objectKey) this.#setWatermark(objectKey, mergedWatermark);
      if (eventId) this.#rememberEventId(eventId);
    };

    if (signals.length === 0 && event?.forceWake !== true) {
      if (commit) commitFn();
      this.stats.droppedCosmetic++;
      return { decision: 'silent', reason: 'no_semantic_signal', wakeModel: false, signals: [], commit: commitFn };
    }

    const urgent = signals.includes('retract_or_cancel') || Boolean(event?.urgent);

    if (this.coalesceWindowMs > 0 && !urgent && objectKey && providerMs !== null) {
      const pending = this.pendingByObject.get(objectKey);
      if (pending && providerMs >= pending.firstMs && providerMs - pending.firstMs <= this.coalesceWindowMs) {
        const commitCoalesced = () => {
          commitFn();
          pending.latestEvent = event;
          pending.latestSignals = signals;
          pending.count += 1;
        };
        if (commit) commitCoalesced();
        this.stats.coalesced++;
        return { decision: 'coalesced', reason: 'microbatch_window', wakeModel: false, urgent: false, signals, commit: commitCoalesced };
      }
      const commitWakeWithWindow = () => {
        commitFn();
        if (pending && pending.count > 1 && providerMs - pending.firstMs > this.coalesceWindowMs) {
          this.pendingByObject.delete(objectKey);
        }
        this.#setPending(objectKey, { firstMs: providerMs, latestEvent: event, latestSignals: signals, count: 1 });
      };
      if (commit) commitWakeWithWindow();
      this.stats.wakes++;
      return { decision: 'wake', reason: 'semantic_change', wakeModel: true, urgent: false, signals, commit: commitWakeWithWindow };
    }

    const commitWake = () => {
      if (urgent && objectKey) this.pendingByObject.delete(objectKey);
      commitFn();
    };
    if (commit) commitWake();
    this.stats.wakes++;
    return { decision: 'wake', reason: urgent ? 'urgent_semantic_signal' : 'semantic_change', wakeModel: true, urgent, signals, commit: commitWake };
  }

  flush(nowMs) {
    const now = parseEpochMs(nowMs);
    if (now === null) return [];
    const ready = [];
    for (const [key, pending] of this.pendingByObject.entries()) {
      if (now - pending.firstMs > this.coalesceWindowMs) {
        this.pendingByObject.delete(key);
        if (pending.count > 1) {
          this.stats.flushed++;
          ready.push({ objectKey: key, event: pending.latestEvent, signals: pending.latestSignals, coalescedCount: pending.count - 1 });
        }
      }
    }
    return ready;
  }

  exportState() {
    return {
      version: 1,
      watermarks: [...this.watermarks.entries()],
      seenEventIds: [...this.seenEventIds],
      pendingByObject: [...this.pendingByObject.entries()],
      stats: { ...this.stats }
    };
  }

  importState(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    this.watermarks = new Map(Array.isArray(snapshot.watermarks) ? snapshot.watermarks : []);
    this.seenEventIds = new Set(Array.isArray(snapshot.seenEventIds) ? snapshot.seenEventIds : []);
    this.pendingByObject = new Map(Array.isArray(snapshot.pendingByObject) ? snapshot.pendingByObject : []);
    if (snapshot.stats && typeof snapshot.stats === 'object') Object.assign(this.stats, snapshot.stats);
  }

  #setWatermark(key, record) {
    if (this.watermarks.size >= this.maxTrackedObjects && !this.watermarks.has(key)) {
      const oldest = this.watermarks.keys().next().value;
      if (oldest !== undefined) this.watermarks.delete(oldest);
    }
    this.watermarks.set(key, record);
  }

  #setPending(key, record) {
    if (this.pendingByObject.size >= this.maxTrackedObjects && !this.pendingByObject.has(key)) {
      const oldest = this.pendingByObject.keys().next().value;
      if (oldest !== undefined) this.pendingByObject.delete(oldest);
    }
    this.pendingByObject.set(key, record);
  }

  #rememberEventId(id) {
    const cap = this.maxTrackedObjects * 2;
    if (this.seenEventIds.size >= cap && !this.seenEventIds.has(id)) {
      const oldest = this.seenEventIds.values().next().value;
      if (oldest !== undefined) this.seenEventIds.delete(oldest);
    }
    this.seenEventIds.add(id);
  }
}
