import { parseEpochMs } from './activation-gate.js';
import { analyzeActivationText } from './activation-text.js';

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
  return String(value ?? '').trim().toLowerCase();
}

export function extractConstraintFromEvent(event) {
  const analyzed = analyzeActivationText(event?.text ?? event?.body ?? event?.content ?? '');
  if(analyzed.ambiguous) return null;
  const text = analyzed.fresh;
  if (!text) return null;
  const targetObjectId = String(event?.targetObjectId ?? event?.objectId ?? event?.object ?? '').trim();
  const entityKey = normalizeKey(event?.entityKey ?? event?.subjectEntity ?? targetObjectId);
  if (!entityKey && !targetObjectId) return null;

  let effect = null;
  if (/(?:\b(?:cancel(?:led|ed|ing)?|abort(?:ed|ing)?)\b|取消|中止)/iu.test(text) && !/(?:\b(?:not|don't|never)\s+(?:cancel(?:led|ed|ing)?|abort(?:ed|ing)?)\b|不要(?:取消|中止)|别(?:取消|中止)|勿(?:取消|中止))/iu.test(text)) {
    effect = 'cancel';
  } else if (/(?:\b(?:retract(?:ed|ing)?|withdraw(?:n|ing)?|revoke(?:d)?)\b|撤回|撤销)/iu.test(text)) {
    effect = 'retract';
  } else if (/(?:\b(?:policy\s+hold|pause\s+(?:all|the|rollout|confirmation)|hold\s+(?:the|all)|(?:do\s+not|don't)\s+(?:confirm|book|send|prepare|ship|pay|merge|publish))\b|暂停|停止|不要(?:确认|发送|预订|付款))/iu.test(text)) {
    effect = 'hold';
  } else if (
    /(?:\b(?:standing\s+rule|if\s+the\s+delivery\s+date\s+shifts|whenever\b[^.\n。！？!?]{0,160}\bnotify)\b|规则|每当[^.\n。！？!?]{0,160}通知)/iu.test(text) &&
    !/\b(?:per\s+standing\s+rule|shifted\s+to|changed\s+from|confirmed)\b/i.test(text)
  ) {
    effect = 'notify_on_shift';
  }
  if (!effect) return null;

  return {
    id: `constraint:${event.id || `${entityKey}:${effect}`}`,
    entityKey,
    objectId: normalizeKey(targetObjectId),
    effect,
    ruleText: text.slice(0, 500),
    sourceEventId: event.id !== undefined && event.id !== null ? String(event.id) : '',
    sourceChannel: String(event.source || 'unknown'),
    sourceTopic: normalizeKey(event.topic || ''),
    requiredRecords: Array.isArray(event.requiredRecords) ? [...event.requiredRecords] : (event.id ? [String(event.id)] : []),
    effectiveAt: event.effectiveAt ?? event.providerAt ?? event.provider_at ?? event.at ?? null,
    expiresAt: event.expiresAt ?? null
  };
}

export class ConstraintLedger {
  constructor({maxConstraints=5000}={}) {
    this.maxConstraints=Math.max(100,Math.min(50000,Number(maxConstraints)||5000));
    this.retiredIds=new Set();this.capacityHold=false;this.retentionNow=0;
    this.byId = new Map();
    this.byEntity = new Map();
    this.byObject = new Map();
  }

  record(entry, authority = {}) {
    if (!entry || typeof entry !== 'object') throw new TypeError('Constraint entry must be an object');
    const effect = String(entry.effect || '');
    if (!Object.hasOwn(EFFECT_PRECEDENCE, effect)) {
      throw new RangeError(`Unsupported constraint effect: ${effect}`);
    }
    const id = String(entry.id || `constraint:${this.byId.size + 1}`);
    if(this.retiredIds.has(id))return null;
    if(this.byId.has(id))return this.byId.get(id);
    if(this.byId.size>=this.maxConstraints){this.capacityHold=true;return null;}
    if(entry.expiresAt!=null && parseEpochMs(entry.expiresAt)<this.retentionNow){this.#retire(id);return null;}
    const existing = this.byId.get(id);
    if (existing) {
      if (existing.entityKey) this.byEntity.get(existing.entityKey)?.delete(id);
      if (existing.objectId) this.byObject.get(existing.objectId)?.delete(id);
    }

    const entityKey = normalizeKey(entry.entityKey);
    const objectId = normalizeKey(entry.objectId);
    const normalized = {
      id,
      entityKey,
      objectId,
      effect,
      ruleText: String(entry.ruleText || ''),
      sourceEventId: entry.sourceEventId !== undefined && entry.sourceEventId !== null ? String(entry.sourceEventId) : '',
      sourceChannel: String(entry.sourceChannel || 'unknown'),
      sourceTopic: normalizeKey(entry.sourceTopic || ''),
      requiredRecords: Array.isArray(entry.requiredRecords) ? [...entry.requiredRecords] : [],
      effectiveAt: entry.effectiveAt ?? null,
      expiresAt: entry.expiresAt ?? null,
      principal: typeof authority.principal==='string' ? authority.principal.slice(0,160) : null,
      supersededBy: null
    };
    this.byId.set(id, normalized);
    if (entityKey) this.#index(this.byEntity, entityKey, id);
    if (objectId) this.#index(this.byObject, objectId, id);
    return normalized;
  }

  supersede(id, byEventId, authority = {}) {
    const existing = this.byId.get(String(id));
    if (!existing || !existing.principal || authority.principal!==existing.principal) return false;
    existing.supersededBy = String(byEventId || 'superseded');
    return true;
  }

  query({ entityKey = '', objectId = '', at = null } = {}) {
    const ids = new Set();
    const ek = normalizeKey(entityKey);
    const ok = normalizeKey(objectId);
    if (ek && this.byEntity.has(ek)) for (const id of this.byEntity.get(ek)) ids.add(id);
    if (ok && this.byObject.has(ok)) for (const id of this.byObject.get(ok)) ids.add(id);

    const nowMs = at !== null && at !== undefined ? parseEpochMs(at) : null;
    const active = this.capacityHold ? [{id:'ledger-capacity',effect:'hold',requiredRecords:[],sourceEventId:'',reason:'ledger_capacity_requires_review'}] : [];
    for (const id of ids) {
      const rec = this.byId.get(id);
      if (!rec || rec.supersededBy) continue;
      if (nowMs !== null) {
        if (rec.effectiveAt !== null && rec.effectiveAt !== undefined) {
          const effMs = parseEpochMs(rec.effectiveAt);
          if (effMs !== null && nowMs < effMs) continue;
        }
        if (rec.expiresAt !== null && rec.expiresAt !== undefined) {
          const expMs = parseEpochMs(rec.expiresAt);
          if (expMs !== null && nowMs > expMs) continue;
        }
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

  exportState() {
    return { version: 2, entries: [...this.byId.values()], retiredIds:[...this.retiredIds],capacityHold:this.capacityHold,retentionNow:this.retentionNow };
  }

  importState(snapshot, {authorityForRecord=null, trusted=false}={}) {
    this.byId.clear();this.byEntity.clear();this.byObject.clear();this.retiredIds.clear();
    this.capacityHold=!trusted || Boolean(snapshot?.capacityHold);this.retentionNow=Number(snapshot?.retentionNow)||0;
    for(const id of (snapshot?.retiredIds||[]))this.#retire(String(id));
    if(!Array.isArray(snapshot?.entries))return;
    for(const entry of snapshot.entries) {
      const authority=typeof authorityForRecord==='function' ? authorityForRecord(entry.sourceEventId,entry.id) : {};
      const rec=this.record(entry,authority||{});
      if(rec && entry.supersededBy) {
        // Snapshot alone cannot remove a restriction. Only a trusted binder may
        // confirm the persisted principal and its supersession on restore.
        if(rec.principal && rec.principal===entry.principal)rec.supersededBy=String(entry.supersededBy);
      }
    }
  }
  prune(nowMs) {
    const now=parseEpochMs(nowMs);if(now===null)return 0;
    this.retentionNow=Math.max(this.retentionNow,now);let removed=0;
    for(const [id,rec] of this.byId)if(rec.supersededBy || rec.expiresAt!=null && parseEpochMs(rec.expiresAt)<this.retentionNow) {
      this.byId.delete(id);this.#retire(id);removed++;
      for(const [map,key] of [[this.byEntity,rec.entityKey],[this.byObject,rec.objectId]]) {
        const set=map.get(key);set?.delete(id);if(set?.size===0)map.delete(key);
      }
    }
    return removed;
  }
  #retire(id) {
    if(this.retiredIds.has(id))return;
    if(this.retiredIds.size>=this.maxConstraints){this.capacityHold=true;return;}
    this.retiredIds.add(id);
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
