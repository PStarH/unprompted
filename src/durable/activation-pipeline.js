import { ActivationGate } from './activation-gate.js';
import { ConstraintLedger, extractConstraintFromEvent } from './constraint-ledger.js';

export class ActivationPipeline {
  constructor({ coalesceWindowMs = 0, quietHours = null, maxInterruptionsPerWindow = Infinity } = {}) {
    this.gate = new ActivationGate({ coalesceWindowMs });
    this.ledger = new ConstraintLedger();
    this.quietHours = quietHours;
    this.maxInterruptionsPerWindow = maxInterruptionsPerWindow;
    this.interruptionsSent = 0;
    this.metrics = {
      eventsProcessed: 0,
      silentDrops: 0,
      staleDrops: 0,
      constraintsRecorded: 0,
      suppressedByConstraint: 0,
      suppressedByAttention: 0,
      rereadsPerformed: 0,
      modelWakes: 0,
      triggersEmitted: 0,
      slaBreaches: 0
    };
  }

  process(event, { archiveLookup = null, decide = null } = {}) {
    this.metrics.eventsProcessed++;
    const gateResult = this.gate.evaluate(event);
    if (gateResult.reason === 'stale_reordered_version') this.metrics.staleDrops++;

    if (!gateResult.wakeModel) {
      this.metrics.silentDrops++;
      return {
        eventId: event?.id || null,
        action: 'silent',
        reason: gateResult.reason,
        wokeModel: false,
        rereadRecords: [],
        blockingConstraintId: null
      };
    }

    const extracted = extractConstraintFromEvent(event);
    if (extracted) {
      this.ledger.record(extracted);
      this.metrics.constraintsRecorded++;
      if (['hold', 'retract', 'cancel', 'notify_on_shift'].includes(extracted.effect) && event.isRuleDefinition === true) {
        return {
          eventId: event.id || null,
          action: 'indexed_constraint',
          reason: extracted.effect,
          wokeModel: false,
          rereadRecords: [],
          blockingConstraintId: extracted.id
        };
      }
    }

    const scope = {
      entityKey: event?.entityKey || event?.subjectEntity || event?.objectId || '',
      objectId: event?.targetObjectId || event?.objectId || '',
      at: event?.at || event?.providerAt || null
    };

    const blocker = this.ledger.blockingConstraint(scope);
    if (blocker && blocker.sourceEventId !== String(event?.id || '')) {
      this.metrics.suppressedByConstraint++;
      return {
        eventId: event?.id || null,
        action: 'suppressed',
        reason: `blocked_by_${blocker.effect}`,
        wokeModel: false,
        rereadRecords: [],
        blockingConstraintId: blocker.id,
        blockingSourceEventId: blocker.sourceEventId
      };
    }

    const activeConstraints = this.ledger.query(scope);
    const rereadRecords = [];
    const loadedIds = new Set(Array.isArray(event?.loadedRecordIds) ? event.loadedRecordIds : []);
    if (typeof archiveLookup === 'function') {
      const missingIds = [];
      for (const c of activeConstraints) {
        for (const recId of c.requiredRecords) {
          if (recId && !loadedIds.has(recId)) missingIds.push(recId);
        }
      }
      if (missingIds.length > 0) {
        const fetched = archiveLookup([...new Set(missingIds)]) || [];
        rereadRecords.push(...fetched);
        this.metrics.rereadsPerformed++;
      }
    }

    this.metrics.modelWakes++;
    const decision = typeof decide === 'function'
      ? decide({ event, signals: gateResult.signals, constraints: activeConstraints, rereadRecords })
      : { trigger: activeConstraints.some(c => c.effect === 'notify_on_shift') || gateResult.signals.includes('confirm_or_approve'), urgent: gateResult.urgent };

    if (!decision?.trigger) {
      return {
        eventId: event?.id || null,
        action: 'silent',
        reason: 'model_declined',
        wokeModel: true,
        rereadRecords,
        blockingConstraintId: null
      };
    }

    if (!decision.urgent && this.#isAttentionSuppressed(event?.at || event?.providerAt)) {
      this.metrics.suppressedByAttention++;
      return {
        eventId: event?.id || null,
        action: 'deferred',
        reason: 'attention_budget_or_quiet_hours',
        wokeModel: true,
        rereadRecords,
        blockingConstraintId: null
      };
    }

    const slaBreached = Boolean(event?.deadlineAt && event?.deliveredAt && Date.parse(event.deliveredAt) > Date.parse(event.deadlineAt));
    if (slaBreached) this.metrics.slaBreaches++;

    this.interruptionsSent++;
    this.metrics.triggersEmitted++;
    return {
      eventId: event?.id || null,
      action: 'trigger',
      reason: decision.reason || 'verified_trigger',
      wokeModel: true,
      rereadRecords,
      blockingConstraintId: null,
      slaBreached,
      constraintsCited: activeConstraints.map(c => c.sourceEventId).filter(Boolean)
    };
  }

  #isAttentionSuppressed(isoTimestamp) {
    if (this.interruptionsSent >= this.maxInterruptionsPerWindow) return true;
    if (!this.quietHours || !isoTimestamp) return false;
    const date = new Date(isoTimestamp);
    if (Number.isNaN(date.getTime())) return false;
    const hour = date.getUTCHours();
    const { startHour, endHour } = this.quietHours;
    if (startHour < endHour) return hour >= startHour && hour < endHour;
    return hour >= startHour || hour < endHour;
  }
}
