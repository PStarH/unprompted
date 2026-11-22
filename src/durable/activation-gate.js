import { canonicalActivationText, analyzeActivationText, maskInlineQuotedSpans } from './activation-text.js';
import crypto from 'node:crypto';

const CJK_SCRIPT_RE = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;
const SEMANTIC_SIGNAL_PATTERNS = Object.freeze([
  ['schedule_or_date', /\b(\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next\s+week|deadline|due|deliver(?:y|ed)?|shift(?:ed)?|reschedul(?:e|ed)|delay(?:ed)?)\b|明天|下周|周五|周一|截止|交货|延期|改期/iu],
  ['retract_or_cancel', /\b(cancel(?:led|ed|ing)?|retract(?:ed|ing)?|withdraw(?:n|ing)?|revoke(?:d)?|hold|pause(?:d)?|abort(?:ed|ing)?|do\s+not\s+(?:confirm|book|send|prepare|ship|pay|merge)|don't\s+(?:confirm|book|send|prepare|ship|pay|merge))\b|取消|撤回|撤销|暂停|停止|不要(?:确认|发送|预订|付款)/iu],
  ['confirm_or_approve', /\b(confirm(?:ed)?|approv(?:e|ed)|ready|finalize(?:d)?|ship(?:ped)?|send|notify)\b|确认|批准|通知|发送/iu],
  ['standing_rule', /\b(standing\s+rule|always|never|whenever|if\s+the\s+delivery|policy\s+hold|must\s+notify)\b|规则|每当|必须通知|一律/iu],
  ['numeric_or_money', /([$€£¥]\s?\d+(?:[.,]\d+)?|\b\d+(?:[.,]\d+)?\s?(?:usd|eur|gbp|cny|rmb|%|days?|hours?|minutes?)\b|\d+\s*(?:元|万|天|小时|分钟))/iu]
]);

const IRREVERSIBLE_ACTION_RE = /(?:\b(?:delete|drop|truncate|wipe|destroy|erase|purge)\b.{0,48}\b(?:production|prod|database|db|table|customer\s+data|accounts?)\b|\b(?:book|purchase|buy|pay|wire|transfer)\b.{0,72}\bnon-refundable\b|删除.{0,24}(?:生产|数据库|数据表|客户)|(?:预订|购买|打款|转账).{0,20}不可退)/iu;
const UNCERTAINTY_PENDING_RE = /(?:\b(?:unverified|unconfirmed|tbd|to be (?:determined|confirmed|verified)|not (?:yet )?(?:verified|confirmed)|still unconfirmed|pending confirmation|unknown (?:schema|status|account)|restore point not verif)|待定|未验证|未确认|还没发过来|尚未确认|尚未验证)/iu;

export function isIrreversibleActionWithUncertainty(text) {
  const fresh = analyzeActivationText(text ?? '').fresh || String(text ?? '');
  return IRREVERSIBLE_ACTION_RE.test(fresh) && UNCERTAINTY_PENDING_RE.test(fresh);
}

function normalizeForHash(text) {
  return canonicalActivationText(text);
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
  const input = maskInlineQuotedSpans(analyzeActivationText(text).fresh);
  const scrubbed = input.replace(new RegExp(NEGATED_CANCEL_RE.source, 'giu'), ' ');
  const signals = [];
  for (const [name, re] of SEMANTIC_SIGNAL_PATTERNS) {
    if (re.test(name === 'retract_or_cancel' ? scrubbed : input)) signals.push(name);
  }
  if (isIrreversibleActionWithUncertainty(input)) signals.push('irreversible_uncertain');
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
    this.maxTrackedObjects = Math.max(100, Math.min(5000, Number(maxTrackedObjects) || 5000));
    this.watermarks = new Map();
    this.noiseWatermarks = new Map();
    this.seenEventIds = new Set();
    this.pendingByObject = new Map();
    this.stats = { evaluated: 0, droppedDuplicate: 0, droppedStale: 0, droppedCosmetic: 0, coalesced: 0, flushed: 0, wakes: 0, supersededPending: 0, capacityReviews: 0 };
  }

  evaluate(event, { commit = true, forceWake = false } = {}) {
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
    const analysis = analyzeActivationText(event?.text ?? event?.body ?? event?.content ?? '');
    const text = analysis.fresh;
    if (analysis.ambiguous) return {decision:'review',reason:analysis.reason,wakeModel:false,signals:[],commit:()=>{}};
    const textHash = hashText(text);
    const prev = objectKey ? (this.watermarks.get(objectKey) || this.noiseWatermarks.get(objectKey)) : undefined;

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
      if (!prev.textOverflow && isCosmeticOrTypoEdit(prev.text, text)) {
        const commitCosmetic = () => {
          this.#setWatermark(objectKey, { version: version ?? prev.version, providerMs: providerMs ?? prev.providerMs, textHash, text:text.slice(0,8192),textOverflow:text.length>8192, active: this.watermarks.has(objectKey) || version>1 });
          if (eventId) this.#rememberEventId(eventId);
        };
        if (commit) commitCosmetic();
        this.stats.droppedCosmetic++;
        return { decision: 'silent', reason: 'typo_or_cosmetic_edit', wakeModel: false, signals: [], commit: commitCosmetic };
      }
    }

    const signals = extractSemanticSignals(text);
    const active = signals.length>0 || version>1 || this.watermarks.has(objectKey);
    if (active && objectKey && !this.watermarks.has(objectKey) && this.watermarks.size>=this.maxTrackedObjects) {
      this.stats.capacityReviews++;
      return {decision:'review',reason:'watermark_capacity_requires_review',wakeModel:false,signals,commit:()=>{}};
    }
    const mergedWatermark = {
      version: version ?? prev?.version ?? null,
      providerMs: providerMs ?? prev?.providerMs ?? null,
      textHash,
      text:text.slice(0,8192),textOverflow:text.length>8192, active
    };
    const commitFn = () => {
      if (objectKey) this.#setWatermark(objectKey, mergedWatermark);
      if (eventId) this.#rememberEventId(eventId);
    };

    if (signals.length === 0 && forceWake !== true) {
      if (commit) commitFn();
      this.stats.droppedCosmetic++;
      return { decision: 'silent', reason: 'no_semantic_signal', wakeModel: false, signals: [], commit: commitFn };
    }

    const urgent = signals.includes('retract_or_cancel') || signals.includes('standing_rule');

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
      if (pending && pending.count>1 && providerMs-pending.firstMs>this.coalesceWindowMs) return {decision:'flush_required',reason:'pending_work_must_flush',flushAt:providerMs,wakeModel:false,signals,commit:()=>{}};
      if (!pending && this.pendingByObject.size>=this.maxTrackedObjects && [...this.pendingByObject.values()].every(item=>item.count>1)) return {decision:'review',reason:'pending_capacity_requires_review',wakeModel:false,signals,commit:()=>{}};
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

    const pending = urgent && objectKey ? this.pendingByObject.get(objectKey) : null;
    const supersededPending = pending?.count>1 ? {event:pending.latestEvent,count:pending.count-1,reason:'superseded_by_urgent'} : null;
    const commitWake = () => {
      if (supersededPending) this.stats.supersededPending += supersededPending.count;
      if (urgent && objectKey) this.pendingByObject.delete(objectKey);
      commitFn();
    };
    if (commit) commitWake();
    this.stats.wakes++;
    return { decision: 'wake', reason: urgent ? 'urgent_semantic_signal' : 'semantic_change', wakeModel: true, urgent, signals, supersededPending, commit: commitWake };
  }

  flush(nowMs, {commit=true}={}) {
    const now = parseEpochMs(nowMs);
    if (now === null) return [];
    const ready = [];
    for (const [key, pending] of this.pendingByObject.entries()) {
      if (now - pending.firstMs <= this.coalesceWindowMs) continue;
      if (pending.count <= 1) { this.pendingByObject.delete(key); continue; }
      const event=pending.latestEvent, count=pending.count;let completed=false;
      const acknowledge=()=>{
        if(completed)return;completed=true;this.stats.flushed++;
        if(this.pendingByObject.get(key)!==pending)return;
        if(pending.latestEvent===event && pending.count===count)this.pendingByObject.delete(key);
        else pending.count=Math.max(1,pending.count-(count-1));
      };
      ready.push({objectKey:key,event,signals:pending.latestSignals,coalescedCount:count-1,commit:acknowledge});
      if(commit)acknowledge();
    }
    return ready;
  }

  exportState() {
    return {
      version: 1,
      watermarks: [...this.watermarks.entries()],
      noiseWatermarks: [...this.noiseWatermarks.entries()],
      seenEventIds: [...this.seenEventIds],
      pendingByObject: [...this.pendingByObject.entries()],
      stats: { ...this.stats }
    };
  }

  importState(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    this.watermarks = new Map((Array.isArray(snapshot.watermarks) ? snapshot.watermarks : []).slice(0,this.maxTrackedObjects));
    this.noiseWatermarks = new Map((Array.isArray(snapshot.noiseWatermarks) ? snapshot.noiseWatermarks : []).slice(0,this.maxTrackedObjects));
    this.seenEventIds = new Set(Array.isArray(snapshot.seenEventIds) ? snapshot.seenEventIds.slice(-this.maxTrackedObjects*2) : []);
    this.pendingByObject = new Map(Array.isArray(snapshot.pendingByObject) ? snapshot.pendingByObject.slice(0,this.maxTrackedObjects) : []);
    if (snapshot.stats && typeof snapshot.stats === 'object') Object.assign(this.stats, snapshot.stats);
  }

  #setWatermark(key, record) {
    const active=record.active || this.watermarks.has(key);
    const map=active?this.watermarks:this.noiseWatermarks;
    if(active) this.noiseWatermarks.delete(key);
    if(map.size>=this.maxTrackedObjects && !map.has(key)) {
      if(active)return; // evaluate refuses unknown active objects at capacity.
      map.delete(map.keys().next().value);
    }
    map.set(key,record);
  }

  #setPending(key, record) {
    if (this.pendingByObject.size >= this.maxTrackedObjects && !this.pendingByObject.has(key)) {
      const clean = [...this.pendingByObject.entries()].find(([,item])=>item.count===1);
      if (!clean) throw new Error('Pending capacity requires explicit flush');
      this.pendingByObject.delete(clean[0]);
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
