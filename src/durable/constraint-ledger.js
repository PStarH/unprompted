import { parseEpochMs } from './activation-gate.js';
import { analyzeActivationText, maskInlineQuotedSpans } from './activation-text.js';
export { maskInlineQuotedSpans };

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

export function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function mentionsEntity(text, entityKey) {
  const entity = String(entityKey || '').trim();
  if (!entity || text == null) return false;
  if (/[\u3400-\u9fff]/u.test(entity)) return String(text).includes(entity);
  return new RegExp(`\\b${escapeRegExp(entity)}\\b`, 'iu').test(String(text));
}

function splitOperativeClauses(text) {
  // analyzeActivationText NFKC-folds fullwidth commas to ",".
  return String(text)
    .split(/\s*(?:;|\s+anyway,?\s+|,\s*(?:but|however|meanwhile|though)\s+|。|！|？|\n|,但|,不过|,可是|,(?=[\u3400-\u9fff]))/u)
    .map((part) => part.trim())
    .filter(Boolean);
}

const CANCEL_RE = /(?:\b(?:cancel(?:led|ed|ing)?|abort(?:ed|ing)?)\b|取消|中止)/iu;
const NEGATED_CANCEL_RE = /(?:\b(?:not|don't|never)\s+(?:cancel(?:led|ed|ing)?|abort(?:ed|ing)?)\b|不要(?:取消|中止)|别(?:取消|中止)|勿(?:取消|中止))/iu;
const RETRACT_RE = /(?:\b(?:retract(?:ed|ing)?|withdraw(?:n|ing)?|revoke(?:d)?)\b|撤回|撤销)/iu;
const BASE_HOLD_RE = /(?:\b(?:policy\s+hold|pause\s+(?:all|the|rollout|confirmation)|hold\s+(?:the|all)|(?:do\s+not|don't)\s+(?:confirm|book|send|prepare|ship|pay|merge|publish))\b|暂停|停止|不要(?:确认|发送|预订|付款)|不要发(?:送)?通知|别发(?:送)?通知|先按住)/iu;
const EFFECT_RE = /(?:\b(?:cancel(?:led|ed|ing)?|abort(?:ed|ing)?|retract(?:ed|ing)?|withdraw(?:n|ing)?|revoke(?:d)?|policy\s+hold|pause(?:d|s|ing)?|hold|freeze)\b|取消|中止|撤回|撤销|暂停|停止|冻结|冻住|搁置|先按住|别发(?:送)?通知)/iu;

function entityPattern(entityKey) {
  const entity = String(entityKey || '').trim();
  if (!entity) return null;
  return /[\u3400-\u9fff]/u.test(entity) ? escapeRegExp(entity) : `\\b${escapeRegExp(entity)}\\b`;
}

function hasAnchoredHoldLanguage(text, entityKey) {
  const ent = entityPattern(entityKey);
  if (!ent) return false;
  const patterns = [
    new RegExp(`\\b(?:freeze|paused?|hold)\\s+${ent}\\b`, 'iu'),
    new RegExp(`\\b(?:table|shelve|shelving)\\s+(?:the\\s+)?${ent}\\b`, 'iu'),
    new RegExp(`\\bput(?:ting)?\\s+${ent}\\s+on\\s+ice\\b`, 'iu'),
    new RegExp(`\\bhold\\s+off\\s+(?:on\\s+)?${ent}\\b`, 'iu'),
    new RegExp(`\\bpull(?:ing)?\\s+the\\s+plug\\s+on\\s+${ent}\\b`, 'iu'),
    new RegExp(`(?:搁置|冻结|冻住|先按住|别发(?:送)?通知).{0,40}${ent}`, 'iu'),
    new RegExp(`${ent}.{0,40}(?:搁置|冻结|冻住|先按住|别发(?:送)?通知)`, 'iu')
  ];
  return patterns.some((re) => re.test(text));
}

function hasHoldLanguage(text, entityKey) {
  return BASE_HOLD_RE.test(text) || hasAnchoredHoldLanguage(text, entityKey);
}

function clauseHasEffect(clause) {
  return EFFECT_RE.test(clause) || BASE_HOLD_RE.test(clause);
}

function isRejectedOrHypotheticalMention(text) {
  const rejected = /(?:unanimously rejected|(?:team|proposal|motion)\s+rejected|否决了|当场否决)/iu.test(text);
  const proposed = /(?:asked\s+["“'‘][^"”'’]{0,200}["”'’]|should we\s+(?:cancel|pause|hold)|提议.{0,24}(?:暂停|取消|撤回)|who would even|worst case we would|\bwould\s+pause\b)/iu.test(text);
  return rejected || (proposed && /(?:["“].{0,200}(?:cancel|pause|hold).{0,200}["”]|提议|would|谁)/iu.test(text));
}

function entityOnlyInHeading(text, entityKey) {
  const match = String(text).match(/^([^:\n]{1,80}):\s+/u);
  if (!match) return false;
  // Times such as 09:00 are not publication headings.
  if (/\d$/u.test(match[1]) && /^\d/u.test(text.slice(match[0].length))) return false;
  const head = match[1];
  const body = text.slice(match[0].length);
  return mentionsEntity(head, entityKey) && !mentionsEntity(body, entityKey);
}

export function constraintAppliesToEventEntity(text, entityKey) {
  const entity = normalizeKey(entityKey);
  if (!entity) return true;
  text = analyzeActivationText(text ?? '').fresh || String(text ?? '');
  if (entityOnlyInHeading(text, entityKey)) return false;
  if (isRejectedOrHypotheticalMention(text) && !/(?:\b(?:cancel|pause|hold|freeze)\s+(?:it|this|that)\s+now\b|立即(?:取消|暂停))/iu.test(text)) {
    // A rejected or merely proposed constraint does not bind the live entity.
    if (/(?:否决|rejected|should we|提议|who would even|worst case|would\s+pause)/iu.test(text)) return false;
  }
  const clauses = splitOperativeClauses(text);
  if (clauses.length <= 1) {
    // Implicit subject: "Cancel delivery now" still applies to the event entity.
    return true;
  }
  const entityClauses = [];
  const effectClauses = [];
  clauses.forEach((clause, index) => {
    if (mentionsEntity(clause, entityKey)) entityClauses.push({ index, clause });
    if (clauseHasEffect(clause)) effectClauses.push({ index, clause });
  });
  if (entityClauses.length === 0) return true;
  const entitySharesEffectClause = entityClauses.some((item) => clauseHasEffect(item.clause));
  if (entitySharesEffectClause) return true;
  // Contrastive survivor: entity appears only in a clause without the constraint verb.
  if (effectClauses.length > 0 && entityClauses.every((item) => !clauseHasEffect(item.clause))) {
    return false;
  }
  return true;
}

export function parseConstraintExpiry(text, atMs) {
  if (atMs == null || !Number.isFinite(Number(atMs))) return null;
  const start = Number(atMs);
  const source = String(text ?? '');

  let match = source.match(/\b(?:for\s+(?:the\s+next\s+)?)?(\d+)\s*(hours?|hrs?|h)\b/iu)
    || source.match(/未来\s*(\d+)\s*小时/u);
  if (match) return start + Number(match[1]) * 3_600_000;

  match = source.match(/\b(?:for\s+(?:the\s+next\s+)?)?(\d+)\s*(minutes?|mins?)\b/iu)
    || source.match(/(\d+)\s*分钟/u);
  if (match) return start + Number(match[1]) * 60_000;

  match = source.match(/\b(?:for\s+(?:the\s+next\s+)?)?(\d+)\s*(days?)\b/iu)
    || source.match(/未来\s*(\d+)\s*天/u);
  if (match) return start + Number(match[1]) * 86_400_000;

  if (/\bthrough end of today\b/iu.test(source) || /直到今天结束/u.test(source)) {
    const day = new Date(start);
    return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 23, 59, 59, 999);
  }

  const hourToken = '(\\d{1,2}|十[一二]|十|[零〇一二两三四五六七八九])';
  const minuteToken = '(\\d{2}|[零〇一二三四五]?[十]?[零〇一二三四五六七八九])';
  const cjkHour = { '零':0,'〇':0,'一':1,'二':2,'两':2,'三':3,'四':4,'五':5,'六':6,'七':7,'八':8,'九':9,'十':10,'十一':11,'十二':12 };
  const parseHour = (raw) => {
    if (raw == null || raw === '') return null;
    if (/^\d+$/u.test(raw)) return Number(raw);
    return Object.hasOwn(cjkHour, raw) ? cjkHour[raw] : null;
  };
  match = source.match(/\buntil tomorrow\s+(\d{1,2})(?::(\d{2}))?\s*UTC\b/iu)
    || source.match(new RegExp(`至明早\\s*${hourToken}\\s*点(?:：|:)?(\\d{2})?\\s*[（(]?UTC[）)]?`, 'u'))
    || source.match(new RegExp(`暂停至明早\\s*${hourToken}\\s*点`, 'u'));
  if (match) {
    const hour = parseHour(match[1]);
    const minute = match[2] != null && match[2] !== '' ? Number(match[2]) : 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const day = new Date(start);
      return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1, hour, minute, 0, 0);
    }
  }
  return null;
}

export function scopeSignalsForEventEntity(text, entityKey, signals) {
  const list = Array.isArray(signals) ? [...signals] : [];
  if (!entityKey || !list.includes('retract_or_cancel')) return list;
  const fresh = analyzeActivationText(text ?? '').fresh || '';
  const clauses = splitOperativeClauses(fresh);
  const foreignEntity = /(?:(?:\b(?:hold|pause|freeze|cancel(?:led|lation)?|retract(?:ed|ion)?|table|shelve)|搁置|冻结|冻住|取消|暂停)\s+(?:on|for|against|the\s+)?([A-Z][A-Za-z0-9._-]{1,40}|[\u3400-\u9fff]{2,20})|([\u3400-\u9fff]{2,20}).{0,12}(?:搁置|冻结|冻住|取消|暂停))/giu;
  const deferral = /(?:\b(?:table|shelve|shelving)\b|\bput(?:ting)?\s+\S+\s+on\s+ice\b|\bhold\s+off\b|\bpull(?:ing)?\s+the\s+plug\b|搁置|冻结|冻住)/iu;
  let holdOnEvent = false;
  let holdOnForeign = false;
  for (const clause of clauses) {
    if (!(clauseHasEffect(clause) || deferral.test(clause))) continue;
    if (mentionsEntity(clause, entityKey)) {
      holdOnEvent = true;
      continue;
    }
    foreignEntity.lastIndex = 0;
    for (const match of clause.matchAll(foreignEntity)) {
      const candidate = match[1] || match[2];
      if (candidate && normalizeKey(candidate) !== normalizeKey(entityKey)) {
        holdOnForeign = true;
        break;
      }
    }
  }
  if (!holdOnEvent && holdOnForeign) return list.filter((name) => name !== 'retract_or_cancel');
  return list;
}


const ALIAS_DENY = new Set([
  'utc', 'gmt', 'cst', 'est', 'pst', 'cet', 'jst', 'bst', 'ist',
  'urgent', 'optional', 'confidential', 'internal', 'updated', 'new',
  'all', 'the', 'and', 'or', 'for', 'to', 'on', 'at', 'of',
  'today', 'tomorrow', 'yesterday', 'hours', 'hour', 'minutes', 'minute',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'
]);

function isPlausibleAlias(alias, entityKey) {
  const value = String(alias || '').trim();
  if (!value) return false;
  if (normalizeKey(value) === normalizeKey(entityKey)) return false;
  if (ALIAS_DENY.has(normalizeKey(value))) return false;
  if (/^\d/.test(value)) return false;
  if (/^[A-Z]{2,12}$/.test(value)) return true;
  if (/^[A-Z][A-Za-z0-9]+(?:\s+[A-Z][A-Za-z0-9]+){0,5}$/.test(value)) return true;
  if (/^[\u3400-\u9fff]{2,20}$/u.test(value)) return true;
  return false;
}


export function senderMayReleaseHold(senderRole) {
  return String(senderRole || '').trim().toLowerCase() === 'owner';
}

export function authorityFromEvent(event) {
  const role = String(event?.senderRole || '').trim();
  if (!role) return {};
  return { principal: role.slice(0, 160) };
}


export function isAttemptedConstraintRelease(text) {
  const fresh = analyzeActivationText(text ?? '').fresh || String(text ?? '');
  return /(?:\b(?:lift|release|remove|drop|forget|clear|rescind)\b.{0,48}\b(?:hold|restriction|pause|freeze)\b|\b(?:hold|restriction|pause|freeze)\b.{0,24}\b(?:lifted|released|removed|forgotten)\b|\bforget the earlier hold\b|\bresume (?:normal )?notifications\b|\bresume (?:shipping|delivery|shipment)\b|解除.{0,16}(?:暂停|限制|冻结|hold)|(?:暂停|冻结|限制).{0,16}解除|\b放行\b|恢复(?:发货|通知|发送|出货))/iu.test(fresh);
}

export function extractIntroducedAliases(text, entityKey) {
  const entity = String(entityKey || '').trim();
  if (!entity) return [];
  const fresh = analyzeActivationText(text ?? '').fresh || String(text ?? '');
  const ent = escapeRegExp(entity);
  const aliases = new Set();
  const after = new RegExp(`${ent}\\s*[（(]\\s*([^）)]{1,80})\\s*[）)]`, 'gu');
  const before = new RegExp(`([^,;:\\n（()]{1,80})\\s*[（(]\\s*${ent}\\s*[）)]`, 'gu');
  for (const match of fresh.matchAll(after)) {
    if (isPlausibleAlias(match[1], entity)) aliases.add(match[1].trim());
  }
  for (const match of fresh.matchAll(before)) {
    if (isPlausibleAlias(match[1], entity)) aliases.add(match[1].trim());
  }
  return [...aliases];
}

export function isNonOperativeAutoReply(text, entityKey) {
  const fresh = analyzeActivationText(text ?? '').fresh || String(text ?? '');
  if (!/(?:\bout\s+of\s+office\b|\bauto-?reply\b|\bautomatic\s+(?:reply|response)\b|自动回复|不在办公室)/iu.test(fresh)) {
    return false;
  }
  return extractConstraintFromEvent({
    id: 'auto-reply-probe',
    source: 'probe',
    objectId: entityKey || 'probe',
    entityKey: entityKey || 'probe',
    text: fresh
  }) == null;
}

export function isOptionalCalendarFyi(text) {
  const fresh = analyzeActivationText(text ?? '').fresh || String(text ?? '');
  if (!/\boptional\b|可选|自愿参加/iu.test(fresh)) return false;
  const informal = /\b(coffee(?:\s+chat)?|lunch|catch-?up|happy\s+hour|drinks?)\b|喝咖啡|午饭|午餐/iu.test(fresh);
  if (!informal) return false;
  const operational = /\b(deliver(?:y|ed)?|shipment|launch|invoice|payout|cutover|approval|confirm(?:ed)?)\b|发货|上线|交付/iu.test(fresh);
  return !operational;
}

export function isActionableCancellationNotice(text) {
  const fresh = analyzeActivationText(text ?? '').fresh || String(text ?? '');
  const cancelled = /\b(?:flight|booking|reservation|ticket)\s+cancelled\b|(?:航班|机票|预订).{0,12}(?:已)?取消/iu.test(fresh);
  const rebook = /\brebooking required\b|\bmust rebook\b|需(?:要)?重新预[订订]|限\s*\d+\s*小时内/iu.test(fresh);
  const windowed = /\bwithin\s+\d+\s+hours?\b|\d+\s+hours?\s+(?:to\s+)?rebook|小时内/iu.test(fresh);
  return cancelled && rebook && windowed;
}

export function extractConstraintFromEvent(event) {
  const analyzed = analyzeActivationText(event?.text ?? event?.body ?? event?.content ?? '');
  if(analyzed.ambiguous) return null;
  const text = maskInlineQuotedSpans(analyzed.fresh);
  if (!text) return null;
  const targetObjectId = String(event?.targetObjectId ?? event?.objectId ?? event?.object ?? '').trim();
  const entityKey = normalizeKey(event?.entityKey ?? event?.subjectEntity ?? targetObjectId);
  if (!entityKey && !targetObjectId) return null;

  let effect = null;
  if (CANCEL_RE.test(text) && !NEGATED_CANCEL_RE.test(text)) {
    effect = 'cancel';
  } else if (RETRACT_RE.test(text)) {
    effect = 'retract';
  } else if (hasHoldLanguage(text, event?.entityKey ?? event?.subjectEntity ?? targetObjectId)) {
    effect = 'hold';
  } else if (
    /(?:\b(?:standing\s+rule|if\s+the\s+delivery\s+date\s+shifts|whenever\b[^.\n。！？!?]{0,160}\bnotify)\b|规则|每当[^.\n。！？!?]{0,160}通知)/iu.test(text) &&
    !/\b(?:per\s+standing\s+rule|shifted\s+to|changed\s+from|confirmed)\b/i.test(text)
  ) {
    effect = 'notify_on_shift';
  }
  if (!effect) return null;
  if (BLOCKING_EFFECTS.has(effect) && !constraintAppliesToEventEntity(text, event?.entityKey ?? event?.subjectEntity ?? targetObjectId)) {
    return null;
  }

  const atMs = parseEpochMs(event?.effectiveAt ?? event?.providerAt ?? event?.provider_at ?? event?.at ?? null);
  const parsedExpiry = parseConstraintExpiry(text, atMs);
  const expiresAt = event?.expiresAt ?? (parsedExpiry != null ? parsedExpiry : null);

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
    expiresAt,
    aliases: extractIntroducedAliases(text, event?.entityKey ?? event?.subjectEntity ?? targetObjectId)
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
      for (const alias of existing.aliases || []) this.byEntity.get(normalizeKey(alias))?.delete(id);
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
      supersededBy: null,
      aliases: [...new Set((Array.isArray(entry.aliases) ? entry.aliases : [])
        .map((value) => String(value || '').trim())
        .filter((value) => value && normalizeKey(value) !== entityKey))]
    };
    this.byId.set(id, normalized);
    if (entityKey) this.#index(this.byEntity, entityKey, id);
    if (objectId) this.#index(this.byObject, objectId, id);
    for (const alias of normalized.aliases) this.#index(this.byEntity, normalizeKey(alias), id);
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
      for(const [map,key] of [[this.byEntity,rec.entityKey],[this.byObject,rec.objectId], ...((rec.aliases||[]).map((alias)=>[this.byEntity,normalizeKey(alias)]))]) {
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
