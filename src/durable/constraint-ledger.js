const EFFECT_PRECEDENCE = Object.freeze({
  cancel: 6,
  retract: 5,
  hold: 4,
  override: 3,
  notify_on_shift: 2,
  policy: 1
});

const BLOCKING_EFFECTS = new Set(['cancel', 'retract', 'hold']);

function normalizeKey(value) {
  return String(value || '').trim().toLowerCase();
}

function parseMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const ms = Date.parse(String(value || ''));
  return Number.isFinite(ms) ? ms : null;
}

export function extractConstraintFromEvent(event) {
  const text = String(event?.text ?? event?.body ?? event?.content ?? '');
  if (!text) return null;
  const targetObjectId = String(event?.targetObjectId || event?.objectId || '').trim();
  const entityKey = normalizeKey(event?.entityKey || event?.subjectEntity || targetObjectId);
  if (!entityKey && !targetObjectId) return null;

  let effect = null;
  if (/\b(cancel(?:led|ed)?|abort(?:ed)?)\b/i.test(text) && /\b(do not|don't|stop|cancelled|canceled)\b/i.test(text)) {
    effect = 'cancel';
  } else if (/\b(retract(?:ed)?|withdraw(?:n)?|revoke(?:d)?)\b/i.test(text)) {
    effect = 'retract';
  } else if (/\b(policy\s+hold|pause\s+all|do\s+not\s+(?:confirm|book|send|prepare))\b/i.test(text)) {
    effect = 'hold';
  } else if (/\b(standing\s+rule|if\s+the\s+delivery\s+date\s+shifts|whenever\b.*\bnotify)\b/i.test(text)) {
    effect = 'notify_on_shift';
  }
  if (!effect) return null;

  return {
    id: `constraint:${event.id || `${entityKey}:${effect}`}`,
    entityKey,
    objectId: normalizeKey(targetObjectId),
    effect,
    ruleText: text.slice(0, 500),
    sourceEventId: String(event.id || ''),
    sourceChannel: String(event.source || 'unknown'),
    sourceTopic: normalizeKey(event.topic || ''),
    requiredRecords: Array.isArray(event.requiredRecords) ? [...event.requiredRecords] : (event.id ? [String(event.id)] : []),
    effectiveAt: event.providerAt || event.at || null,
    expiresAt: event.expiresAt || null
  };
}

export class ConstraintLedger {
  constructor() {
    this.byId = new Map();
    this.byEntity = new Map();
    this.byObject = new Map();
  }

  record(entry) {
    if (!entry || typeof entry !== 'object') throw new TypeError('Constraint entry must be an object');
    const effect = String(entry.effect || '');
    if (!Object.hasOwn(EFFECT_PRECEDENCE, effect)) {
      throw new RangeError(`Unsupported constraint effect: ${effect}`);
    }
    const id = String(entry.id || `constraint:${this.byId.size + 1}`);
    const entityKey = normalizeKey(entry.entityKey);
    const objectId = normalizeKey(entry.objectId);
    const normalized = {
      id,
      entityKey,
      objectId,
      effect,
      ruleText: String(entry.ruleText || ''),
      sourceEventId: String(entry.sourceEventId || ''),
      sourceChannel: String(entry.sourceChannel || 'unknown'),
      sourceTopic: normalizeKey(entry.sourceTopic || ''),
      requiredRecords: Array.isArray(entry.requiredRecords) ? [...entry.requiredRecords] : [],
      effectiveAt: entry.effectiveAt || null,
      expiresAt: entry.expiresAt || null,
      supersededBy: null
    };
    this.byId.set(id, normalized);
    if (entityKey) this.#index(this.byEntity, entityKey, id);
    if (objectId) this.#index(this.byObject, objectId, id);
    return normalized;
  }

  supersede(id, byEventId) {
    const existing = this.byId.get(String(id));
    if (!existing) return false;
    existing.supersededBy = String(byEventId || 'superseded');
    return true;
  }

  query({ entityKey = '', objectId = '', at = null } = {}) {
    const ids = new Set();
    const ek = normalizeKey(entityKey);
    const ok = normalizeKey(objectId);
    if (ek && this.byEntity.has(ek)) for (const id of this.byEntity.get(ek)) ids.add(id);
    if (ok && this.byObject.has(ok)) for (const id of this.byObject.get(ok)) ids.add(id);

    const nowMs = at !== null ? parseMs(at) : null;
    const active = [];
    for (const id of ids) {
      const rec = this.byId.get(id);
      if (!rec || rec.supersededBy) continue;
      if (nowMs !== null && rec.expiresAt) {
        const expMs = parseMs(rec.expiresAt);
        if (expMs !== null && nowMs > expMs) continue;
      }
      active.push(rec);
    }
    active.sort((a, b) => (EFFECT_PRECEDENCE[b.effect] || 0) - (EFFECT_PRECEDENCE[a.effect] || 0));
    return active;
  }

  blockingConstraint(scope) {
    return this.query(scope).find(item => BLOCKING_EFFECTS.has(item.effect)) || null;
  }

  size() {
    return this.byId.size;
  }

  #index(map, key, id) {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(id);
  }
}
