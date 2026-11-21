import { iso } from './database.js';
import { isAutomatedSender } from '../requests.js';

export function scheduleStandingIntents(runtime, event) {
    if (!runtime.flags().standingIntents || !event || event.type === 'timer.due' || ['AUTOMATION', 'AGENT_SELF'].includes(event.meta?.originClass)
      || event.type === 'email.received' && isAutomatedSender(event.payload?.from) || runtime.privacy.permissionRevoked(event.connectorId) || !runtime.activationForEvent(event).activate) return;
    if (!runtime.semanticActivation.allows(event,{evaluation:true})) return;
    const hits = runtime.intents.prefilterHits(event, { limit: Infinity });
    if (!runtime.intents.globalBudgetOpen()) {
      const availableAt = runtime.intents.nextGlobalBudgetAt();
      const recorded = runtime.db.prepare("SELECT 1 FROM activation_decisions WHERE stage='standing_intent' AND event_a=? AND evaluator_version=? AND outcome='DEFERRED' AND reason_code='global_budget_exhausted' LIMIT 1");
      for (const intent of hits) {
        const payload = { intentId: intent.id, eventId: event.id, intentVersion: intent.version, activationVersion: Number(runtime.database.get('activation_generation:standingIntents', '0')), semanticVersion: Number(runtime.database.get('activation_generation:semanticGate', '0')), privacyEpoch: Number(runtime.database.get('privacy_epoch')) };
        if (!recorded.get(event.id, intent.id)) runtime.intents.record(intent.id, event.id, 'DEFERRED', 'global_budget_exhausted');
        runtime.jobs.enqueue({ type: 'standing_intent_match', key: `intent-deferred:${intent.id}:${event.id}:v${intent.version}`, availableAt, payload });
      }
      return;
    }
    hits.forEach((intent, index) => {
      const payload = { intentId: intent.id, eventId: event.id, intentVersion: intent.version, activationVersion: Number(runtime.database.get('activation_generation:standingIntents', '0')), semanticVersion: Number(runtime.database.get('activation_generation:semanticGate', '0')), privacyEpoch: Number(runtime.database.get('privacy_epoch')) };
      if (index < 3) {
        const job = runtime.jobs.enqueue({ type: 'standing_intent_match', key: `intent:${intent.id}:${event.id}:v${intent.version}`, payload });
        runtime.database.lineage('event', event.id, 'job', job.id);
        runtime.database.lineage('standing_intent', intent.id, 'job', job.id);
        return;
      }
      runtime.intents.record(intent.id, event.id, 'DEFERRED', 'prefilter_cap');
      runtime.jobs.enqueue({ type: 'standing_intent_match', key: `intent-deferred:${intent.id}:${event.id}:v${intent.version}`, availableAt: iso(runtime.database.now() + Math.min(intent.budget.windowMs, 3600000)), payload });
    });
  }
