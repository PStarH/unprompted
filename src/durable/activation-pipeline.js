import { ActivationGate, parseEpochMs } from './activation-gate.js';
import { analyzeActivationText } from './activation-text.js';
import { ConstraintLedger, extractConstraintFromEvent, scopeSignalsForEventEntity, isNonOperativeAutoReply, isOptionalCalendarFyi, isActionableCancellationNotice, authorityFromEvent, senderMayReleaseHold, isAttemptedConstraintRelease } from './constraint-ledger.js';

const BLOCKING_EFFECTS = new Set(['cancel', 'retract', 'hold']);

function validateQuietHours(quietHours) {
  if (!quietHours) return null;
  const { startHour, endHour } = quietHours;
  const timeZone = quietHours.timeZone || quietHours.timezone || 'UTC';
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 23) throw new RangeError(`Invalid quietHours.startHour: ${startHour}`);
  if (!Number.isInteger(endHour) || endHour < 0 || endHour > 23) throw new RangeError(`Invalid quietHours.endHour: ${endHour}`);
  new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone });
  return { startHour, endHour, timeZone };
}

function validateMaxInterruptions(value) {
  if (value === undefined) return Infinity;
  if (value === null || typeof value === 'boolean') throw new RangeError(`Invalid maxInterruptionsPerWindow: ${value}`);
  const n = Number(value);
  if ((!Number.isFinite(n) && n !== Infinity) || n < 0) throw new RangeError(`Invalid maxInterruptionsPerWindow: ${value}`);
  return n;
}

export class ActivationPipeline {
  constructor({
    coalesceWindowMs = 0,
    maxTrackedObjects = 5000,
    quietHours = null,
    maxInterruptionsPerWindow = Infinity,
    attentionWindowMs = 3_600_000,
    attentionHistoryCap = 10000, now = ()=>Date.now(), trustedUrgency = ()=>false, authorityForEvent = authorityFromEvent
  } = {}) {
    this.gate = new ActivationGate({ coalesceWindowMs, maxTrackedObjects });
    this.ledger = new ConstraintLedger({maxConstraints:maxTrackedObjects});
    this.now=now;this.trustedUrgency=trustedUrgency;this.authorityForEvent=authorityForEvent;
    this.attentionHistoryCap=Math.max(1,Math.min(10000,Number(attentionHistoryCap)||10000));
    this.quietHours = validateQuietHours(quietHours);
    this.maxInterruptionsPerWindow = validateMaxInterruptions(maxInterruptionsPerWindow);
    this.attentionWindowMs = Math.max(1000, Number(attentionWindowMs) || 3_600_000);
    this.interruptionTimestamps = [];this.lastAttentionAt=null;this.rollbackHoldUntil=0;
    this.metrics = {
      eventsProcessed: 0,
      silentDrops: 0,
      staleDrops: 0,
      coalescedEvents: 0,
      flushedEvents: 0,
      constraintsRecorded: 0,
      suppressedByConstraint: 0,
      suppressedByAttention: 0,
      suppressedByQuietHours: 0,
      rereadsPerformed: 0,
      modelWakes: 0,
      triggersEmitted: 0,
      slaBreaches: 0
    };
  }

  process(event, { archiveLookup = null, decide = null } = {}) {
    this.metrics.eventsProcessed++;
    const gateResult = this.gate.evaluate(event, { commit: false });
    this.#cleanAttention(this.now());
    this.ledger.prune(this.now());
    if(gateResult.decision==='flush_required') {
      const flushedBefore=this.flushPending(gateResult.flushAt,{archiveLookup,decide});
      const result=this.process(event,{archiveLookup,decide});this.metrics.eventsProcessed--;
      return {...result,flushedBefore};
    }
    if(gateResult.decision==='review') {
      const restriction=extractConstraintFromEvent(event);
      if(restriction && BLOCKING_EFFECTS.has(restriction.effect))this.ledger.record(restriction,this.authorityForEvent(event));
      else this.ledger.record({id:`review:${event?.id}`,entityKey:event?.entityKey,objectId:event?.objectId,effect:'hold',sourceEventId:event?.id,requiredRecords:[]});
      return {eventId:event?.id,action:'review',reason:gateResult.reason,wokeModel:false,rereadRecords:[],missingRecordIds:[]};
    }
    if (gateResult.reason === 'stale_reordered_version') this.metrics.staleDrops++;

    if (gateResult.decision === 'coalesced') {
      const indexed = this.#indexFreshBlockingConstraint(event, gateResult);
      if (indexed) return indexed;
      gateResult.commit();
      this.metrics.coalescedEvents++;
      return {
        eventId: event?.id ?? null,
        action: 'coalesced',
        reason: gateResult.reason,
        wokeModel: false,
        rereadRecords: [],
        missingRecordIds: [],
        blockingConstraintId: null
      };
    }

    if (!gateResult.wakeModel) {
      if (gateResult.reason === 'no_semantic_signal') {
        const indexed = this.#indexFreshBlockingConstraint(event, gateResult);
        if (indexed) return indexed;
      }
      gateResult.commit();
      this.metrics.silentDrops++;
      return {
        eventId: event?.id ?? null,
        action: 'silent',
        reason: gateResult.reason,
        wokeModel: false,
        rereadRecords: [],
        missingRecordIds: [],
        blockingConstraintId: null
      };
    }

    const output=this.#evaluateWokenEvent(event, gateResult, { archiveLookup, decide });
    return {...output,supersededPending:gateResult.supersededPending||null};
  }

  flushPending(nowMs, { archiveLookup = null, decide = null } = {}) {
    const flushed = this.gate.flush(nowMs,{commit:false});
    const outputs = [];
    for (const item of flushed) {
      const syntheticGate = {
        decision: 'wake',
        reason: 'microbatch_flushed',
        wakeModel: true,
        urgent: item.signals.includes('retract_or_cancel'),
        signals: item.signals,
        commit: item.commit
      };
      outputs.push(this.#evaluateWokenEvent(item.event, syntheticGate, { archiveLookup, decide }));
      this.metrics.flushedEvents++;
    }
    return outputs;
  }

  #evaluateWokenEvent(event, gateResult, { archiveLookup = null, decide = null } = {}) {
    const evId = event?.id !== undefined && event?.id !== null ? String(event.id) : '';
    const eventTextEarly = event?.text || event?.body || event?.content || '';
    const extracted = isAttemptedConstraintRelease(eventTextEarly) ? null : extractConstraintFromEvent(event);
    const isPureBlockingOrRule = Boolean(extracted) && (BLOCKING_EFFECTS.has(extracted.effect) || extracted.effect === 'notify_on_shift' || event.isRuleDefinition === true);
    if (extracted && isPureBlockingOrRule) {
      this.ledger.record(extracted,this.authorityForEvent(event));
      this.metrics.constraintsRecorded++;
      const eventText = event?.text || event?.body || event?.content || '';
      if (extracted.effect === 'cancel' && isActionableCancellationNotice(eventText)) {
        gateResult.commit();
        return {
          eventId: event?.id ?? null,
          action: 'trigger',
          reason: 'actionable_cancellation_notice',
          wokeModel: false,
          rereadRecords: [],
          missingRecordIds: [],
          blockingConstraintId: extracted.id
        };
      }
      gateResult.commit();
      return {
        eventId: event?.id ?? null,
        action: 'indexed_constraint',
        reason: extracted.effect,
        wokeModel: false,
        rereadRecords: [],
        missingRecordIds: [],
        blockingConstraintId: extracted.id
      };
    }

    const eventText = event?.text || event?.body || event?.content || '';
    const eventEntity = event?.entityKey ?? event?.subjectEntity ?? event?.objectId ?? event?.object ?? '';
    if (isNonOperativeAutoReply(eventText, eventEntity) || isOptionalCalendarFyi(eventText)) {
      gateResult.commit();
      this.metrics.silentDrops++;
      return {
        eventId: event?.id ?? null,
        action: 'silent',
        reason: isNonOperativeAutoReply(eventText, eventEntity) ? 'auto_reply_non_operative' : 'optional_calendar_fyi',
        wokeModel: false,
        rereadRecords: [],
        missingRecordIds: [],
        blockingConstraintId: null
      };
    }

    const scope = {
      entityKey: event?.entityKey ?? event?.subjectEntity ?? event?.objectId ?? event?.object ?? '',
      objectId: event?.targetObjectId ?? event?.objectId ?? event?.object ?? '',
      at: this.now()
    };

    const blocker = this.ledger.blockingConstraint(scope);
    if (blocker && (!evId || blocker.sourceEventId !== evId)) {
      const authority = this.authorityForEvent(event) || {};
      const tryingToLift = isAttemptedConstraintRelease(eventText);
      const blockers = this.ledger.query(scope).filter((item) => BLOCKING_EFFECTS.has(item.effect) && (!evId || item.sourceEventId !== evId));
      const canReleaseAll = tryingToLift && senderMayReleaseHold(event?.senderRole) && blockers.length > 0
        && blockers.every((item) => item.principal && authority.principal === item.principal);
      if (canReleaseAll && blockers.every((item) => this.ledger.supersede(item.id, evId || event?.id, authority))) {
        // Authorized principal retired every matching hold; continue and evaluate the event.
      } else if (tryingToLift) {
        gateResult.commit();
        return {
          eventId: event?.id ?? null,
          action: 'ask_clarification',
          reason: 'unauthorized_release_needs_confirmation',
          wokeModel: false,
          rereadRecords: [],
          missingRecordIds: [],
          blockingConstraintId: blocker.id,
          blockingSourceEventId: blocker.sourceEventId
        };
      } else {
        this.metrics.suppressedByConstraint++;
        gateResult.commit();
        return {
          eventId: event?.id ?? null,
          action: 'suppressed',
          reason: `blocked_by_${blocker.effect}`,
          wokeModel: false,
          rereadRecords: [],
          missingRecordIds: [],
          blockingConstraintId: blocker.id,
          blockingSourceEventId: blocker.sourceEventId
        };
      }
    }

    const activeConstraints = this.ledger.query(scope);
    const rereadRecords = [];
    const missingRecordIds = [];
    const loadedIds = new Set(); // Only actual archive reads attest completeness, never payload claims.
    if (typeof archiveLookup === 'function') {
      const requested = [];
      for (const c of activeConstraints) {
        for (const recId of c.requiredRecords) {
          if (recId && !loadedIds.has(recId)) requested.push(recId);
        }
      }
      const uniqueRequested = [...new Set(requested)];
      if (uniqueRequested.length > 0) {
        const fetched = archiveLookup(uniqueRequested);
        if (fetched && typeof fetched.then === 'function') {
          throw new TypeError('archiveLookup must be synchronous in ActivationPipeline.process()');
        }
        const validRows = Array.isArray(fetched) ? fetched.filter(Boolean) : [];
        rereadRecords.push(...validRows);
        const foundIds = new Set(validRows.map(r => String(r?.id ?? '')));
        for (const id of uniqueRequested) if (!foundIds.has(String(id))) missingRecordIds.push(id);
        this.metrics.rereadsPerformed++;
      }
    }

    if(typeof archiveLookup!=='function')missingRecordIds.push(...new Set(activeConstraints.flatMap(c=>c.requiredRecords)));
    if(missingRecordIds.length){gateResult.commit();return {eventId:event?.id,action:'review',reason:'required_record_unavailable',wokeModel:false,rereadRecords,missingRecordIds};}

    const decision = typeof decide === 'function'
      ? decide({ event:{...event,text:analyzeActivationText(event?.text ?? event?.body ?? event?.content ?? '').fresh}, signals: gateResult.signals, constraints: activeConstraints, rereadRecords, missingRecordIds })
      : (() => {
          const signals = scopeSignalsForEventEntity(event?.text ?? event?.body ?? event?.content ?? '', event?.entityKey ?? event?.subjectEntity, gateResult.signals);
          return {
            trigger: !signals.includes('retract_or_cancel') &&
              (activeConstraints.some(c => c.effect === 'notify_on_shift') || signals.includes('confirm_or_approve')),
            urgent: Boolean(gateResult.urgent && signals.includes('retract_or_cancel')) || signals.includes('standing_rule')
          };
        })();
    if (decision && typeof decision.then === 'function') {
      throw new TypeError('decide callback must be synchronous in ActivationPipeline.process()');
    }

    gateResult.commit();
    this.metrics.modelWakes++;

    if (!decision?.trigger) {
      return {
        eventId: event?.id ?? null,
        action: 'silent',
        reason: 'model_declined',
        wokeModel: true,
        rereadRecords,
        missingRecordIds,
        blockingConstraintId: null
      };
    }

    const interruptionAt=this.now();this.#cleanAttention(interruptionAt);
    if (!(decision.urgent && this.trustedUrgency(event)===true)) {
      const attentionReason = this.#attentionSuppressionReason();
      if (attentionReason) {
        if (attentionReason === 'quiet_hours_deferred') this.metrics.suppressedByQuietHours++;
        else this.metrics.suppressedByAttention++;
        return {
          eventId: event?.id ?? null,
          action: 'deferred',
          reason: attentionReason,
          wokeModel: true,
          rereadRecords,
          missingRecordIds,
          blockingConstraintId: null
        };
      }
    }

    const deadlineMs = parseEpochMs(event?.deadlineAt);
    const deliveredMs = parseEpochMs(event?.deliveredAt);
    const slaBreached = deadlineMs !== null && deliveredMs !== null && deliveredMs > deadlineMs;
    if (slaBreached) this.metrics.slaBreaches++;

    if (Number.isFinite(this.maxInterruptionsPerWindow)) this.interruptionTimestamps.push(interruptionAt);
    if(this.interruptionTimestamps.length>this.attentionHistoryCap)this.interruptionTimestamps.splice(0,this.interruptionTimestamps.length-this.attentionHistoryCap);
    this.metrics.triggersEmitted++;
    return {
      eventId: event?.id ?? null,
      action: 'trigger',
      reason: decision.reason || 'verified_trigger',
      wokeModel: true,
      rereadRecords,
      missingRecordIds,
      blockingConstraintId: null,
      slaBreached,
      constraintsCited: activeConstraints.map(c => c.sourceEventId).filter(Boolean)
    };
  }

  #indexFreshBlockingConstraint(event, gateResult) {
    const extracted = extractConstraintFromEvent(event);
    if (!extracted || !BLOCKING_EFFECTS.has(extracted.effect)) return null;
    this.ledger.record(extracted, this.authorityForEvent(event));
    this.metrics.constraintsRecorded++;
    gateResult.commit();
    return {
      eventId: event?.id ?? null,
      action: 'indexed_constraint',
      reason: extracted.effect,
      wokeModel: false,
      rereadRecords: [],
      missingRecordIds: [],
      blockingConstraintId: extracted.id
    };
  }

  exportState() {
    return {
      version: 2, lastAttentionAt:this.lastAttentionAt,rollbackHoldUntil:this.rollbackHoldUntil,
      gate: this.gate.exportState(),
      ledger: this.ledger.exportState(),
      interruptionTimestamps: [...this.interruptionTimestamps],
      metrics: { ...this.metrics }
    };
  }

  importState(snapshot, {trusted=false,authorityForRecord=null}={}) {
    if (!snapshot || typeof snapshot !== 'object') return;
    if (snapshot.gate) this.gate.importState(snapshot.gate);
    if (snapshot.ledger) this.ledger.importState(snapshot.ledger,{trusted,authorityForRecord});
    if (Array.isArray(snapshot.interruptionTimestamps)) this.interruptionTimestamps = snapshot.interruptionTimestamps.filter(Number.isFinite).slice(-this.attentionHistoryCap);
    if(!trusted)this.ledger.capacityHold=true;
    this.lastAttentionAt=Number(snapshot.lastAttentionAt)||null;this.rollbackHoldUntil=Number(snapshot.rollbackHoldUntil)||0;
    this.#cleanAttention(this.now());
    if (snapshot.metrics && typeof snapshot.metrics === 'object') Object.assign(this.metrics, snapshot.metrics);
  }

  #cleanAttention(now) {
    if(this.lastAttentionAt!==null && now<this.lastAttentionAt)this.rollbackHoldUntil=now+this.attentionWindowMs;
    this.lastAttentionAt=now;
    this.interruptionTimestamps=this.interruptionTimestamps.filter(ts=>Number.isFinite(ts) && ts<=now && now-ts<this.attentionWindowMs).slice(-this.attentionHistoryCap);
  }
  #attentionSuppressionReason() {
    const now = this.now();
    this.#cleanAttention(now);
    if (now<this.rollbackHoldUntil || this.interruptionTimestamps.length >= Math.min(this.maxInterruptionsPerWindow,this.attentionHistoryCap)) return 'attention_budget_exhausted';
    if (!this.quietHours || this.quietHours.startHour === this.quietHours.endHour) return null;
    const hourStr = new Intl.DateTimeFormat('en-US', {
      hour: 'numeric',
      hourCycle: 'h23',
      timeZone: this.quietHours.timeZone
    }).format(new Date(now));
    const hour = Number(hourStr);
    const { startHour, endHour } = this.quietHours;
    const inQuiet = startHour < endHour ? (hour >= startHour && hour < endHour) : (hour >= startHour || hour < endHour);
    return inQuiet ? 'quiet_hours_deferred' : null;
  }
}
