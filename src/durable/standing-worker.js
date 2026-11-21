import { durableError, iso, parse } from './database.js';
import { nativeClassicReasoner } from '../reasoner-scope.js';
import { guardModelContext } from '../model-request.js';
import { stableDigest } from './reasoning-sessions.js';
import { normalizeAddress, unquotedMessageFields } from '../commitments.js';
import { eventContext } from '../event-context.js';
function deferStandingIntent(job, intent, eventId, { intentBudgetOpen, globalBudgetOpen }) {
    // Wait for both ceilings: the intent's own window and the shared window.
    const availableAt = [intentBudgetOpen ? null : this.intents.nextBudgetAt(intent), globalBudgetOpen ? null : this.intents.nextGlobalBudgetAt()].filter(Boolean).sort().pop();
    this.database.atomic(() => {
      this.jobs.assert(job);
      this.intents.record(intent.id, eventId, 'DEFERRED', !intentBudgetOpen ? 'budget_exhausted' : !globalBudgetOpen ? 'global_budget_exhausted' : 'budget_recheck');
      const generation = Number(job.payload.deferralGeneration || 0) + 1;
      const deferred = this.jobs.enqueue({ type: 'standing_intent_match', key: `intent-budget:${intent.id}:${eventId}:v${intent.version}:a${generation}`, availableAt, payload: { ...job.payload, deferralGeneration: generation } });
      this.database.lineage('event', eventId, 'job', deferred.id);
      this.database.lineage('standing_intent', intent.id, 'job', deferred.id);
    });
  }
export async function runStandingIntent(job) {
    const { intentId, eventId, intentVersion, privacyEpoch } = job.payload;
    const activationCurrent = () => this.flags().standingIntents && Number(job.payload.activationVersion || 0) === Number(this.database.get('activation_generation:standingIntents', '0'))
      && Number(job.payload.semanticVersion || 0) === Number(this.database.get('activation_generation:semanticGate', '0'))
      && this.semanticActivation.allows(eventId,{evaluation:true,intentId,intentVersion});
    if (!activationCurrent()) return;
    if (privacyEpoch !== Number(this.database.get('privacy_epoch')) || this.privacy.forgotten('event', eventId)) return;
    const intent = this.intents.get(intentId);
    const row = this.db.prepare('SELECT event_json FROM durable_inbox WHERE id=?').get(eventId);
    if (!intent || !row || intent.version !== intentVersion || intent.status !== 'active') return;
    const event = this.store.state.events.find(item => item.id === eventId) || parse(row.event_json);
    if (!this.intents.matchesPrefilter(intent, event) || !this.activationForEvent(event).activate) return;
    const intentBudgetOpen = this.intents.budgetOpen(intent), globalBudgetOpen = this.intents.globalBudgetOpen();
    const routing = this.semanticActivation.routing.enabled() && this.semanticActivation.routing.supports(event);
    const predicate = intent.predicate || (routing ? intent.description + ': ' + intent.desiredOutcome : null);
    const nativePredicate = Boolean(predicate && nativeClassicReasoner(this.engine.reasoner));
    if (!nativePredicate && (!intentBudgetOpen || !globalBudgetOpen)) {
      deferStandingIntent.call(this, job, intent, eventId, { intentBudgetOpen, globalBudgetOpen });
      return;
    }
    const senderIdentityRequired = intent.predicate && /\b(?:sender|from|sent by)\b|发件|寄件|发送者|發送者|来自|來自/iu.test(intent.predicate);
    const senderIdentity = event.type === 'email.received' ? normalizeAddress(event.payload?.from) : null;
    if (senderIdentityRequired && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(senderIdentity || '')) {
      this.database.atomic(() => this.intents.record(intent.id, eventId, 'UNKNOWN', 'sender_identity_unavailable'));
      return;
    }
    let matched = !predicate, quote = null, privateContext = null;
    const memoryContext = predicate ? await this.activationMemoryContext([event], { intent, job }) : { contextVersion: this.memory.version(), memories: [] };
    if (predicate) {
      if (typeof this.engine.reasoner?.assessStandingIntent !== 'function' || !this.engine.reasoner.available?.()) {
        this.database.atomic(() => this.intents.record(intent.id, eventId, 'UNKNOWN', 'semantic_unavailable'));
        return;
      }
      const fields = routing ? this.semanticActivation.routing.fields(event) : event.type === 'email.received' ? unquotedMessageFields(event.payload) : eventContext(event);
      const history = routing ? this.semanticActivation.routingContext(event, fields) : null;
      if(routing && (!fields.complete || !history.complete)){this.intents.record(intent.id,eventId,'UNKNOWN','semantic_complete_context_required');return;}
      const input = { predicate, ...(routing ? {semanticRouting:true} : {}), event: { id: event.id, subject: fields.subject.slice(0, 200), body: fields.body.slice(0, 600), ...(routing ? { priorSources: history.priorSources } : {}), ...(senderIdentity ? { senderIdentity } : {}) } };
      const sourceVersion = stableDigest(event.payload);
      const intentCurrent = () => {
        const current = this.intents.get(intentId), source = this.store.state.events.find(item => item.id === eventId);
        return activationCurrent() && current?.status === 'active' && current.version === intentVersion
          && this.intents.matchesPrefilter(current, source || event) && this.activationForEvent(source || event).activate
          && !this.privacy.permissionRevoked(event.connectorId) && stableDigest((source || event).payload) === sourceVersion;
      };
      privateContext = this.activationModelContext(job, { key: `standing:${intentId}:v${intentVersion}:${eventId}`,
        input: { ...input, intentVersion, activationVersion: job.payload.activationVersion || 0, semanticVersion: job.payload.semanticVersion || 0 }, memoryContext, eventIds: [eventId, ...(history?.priorSources.map(source => source.id) || [])], extraCurrent: intentCurrent });
      if (privateContext) {
        // Keep semantic ownership separate from RPC admission: a cached final
        // or completed session can be recovered without spending another slot.
        const current = privateContext.session.isCurrent;
        guardModelContext(privateContext, () => {
          if (!current()) return false;
          const latest = this.intents.get(intentId);
          if (!this.intents.budgetOpen(latest) || !this.intents.globalBudgetOpen()) {
            throw durableError('STANDING_BUDGET_WAIT', 'Standing evaluation is waiting for its admission budget.', 409);
          }
          return true;
        });
      }
      let proposal;
      try { proposal = await this.engine.reasoner.assessStandingIntent({ ...input, memoryContext }, `intent:${job.id}:${job.attempts}`, privateContext || this.modelAccountingContext({ taskId: job.task_id || null, job })); }
      catch (error) {
        if (privateContext && error?.code === 'SESSION_ACKED' && !this.modelCommits.hasInvocation(privateContext)) return;
        if (privateContext && error?.code === 'STANDING_BUDGET_WAIT') {
          const current = this.intents.get(intentId);
          if (intentCurrent()) deferStandingIntent.call(this, job, current, eventId, { intentBudgetOpen: this.intents.budgetOpen(current), globalBudgetOpen: this.intents.globalBudgetOpen() });
          return;
        }
        if (privateContext && error?.code === 'SESSION_NOT_CURRENT' && this.jobs.owns(job) && intentCurrent()
          && privacyEpoch === Number(this.database.get('privacy_epoch'))
          && (!this.activationMemoryCurrent(memoryContext) || memoryContext.contextVersion !== this.memory.version())) {
          throw durableError('CONTEXT_CHANGED', 'Activation memory expired; rebuild before retrying.', 503);
        }
        throw error;
      } finally { this.engine.pruneReasoningBudget({ finishedJobId: job.id }); }
      if (!activationCurrent()) return;
      if(routing && (!privateContext || !this.modelCommits.hasInvocation(privateContext))){this.intents.record(intent.id,eventId,'UNKNOWN','semantic_native_accounting_required');return;}
      quote = proposal?.quote;
      matched = proposal?.matched === true && typeof quote === 'string' && quote.length > 0 && (`${fields.subject}\n${fields.body}`).includes(quote) && proposal.confidence >= 0.8;
      const routingValid = !routing || this.semanticActivation.routing.valid(proposal,fields);
      matched = matched && (!routing || proposal?.disposition === 'CHANGE');
      const validNative = routingValid && proposal && typeof proposal.matched === 'boolean' && Number.isFinite(proposal.confidence)
        && proposal.confidence >= 0 && proposal.confidence <= 1 && (proposal.quote === null || typeof proposal.quote === 'string')
        && (!proposal.matched || matched);
      if (privateContext && !validNative) {
        if (this.modelCommits.hasInvocation(privateContext)) this.modelCommits.reject(privateContext, 'invalid_standing_final');
        throw durableError('INVALID_STANDING_RESULT', 'The standing predicate did not return a grounded valid assessment.', 400);
      }
      if (!matched) {
        const negative = () => {
          if(routing)this.semanticActivation.routing.record(event,intent,proposal.disposition==='IRRELEVANT'?'DECLINED':'REVIEW');
          this.intents.record(intent.id,eventId,routing && proposal.disposition!=='IRRELEVANT'?'UNKNOWN':proposal?'UNRELATED':'INVALID',routing?'semantic_'+proposal.disposition.toLowerCase():proposal?'semantic_unrelated':'ungrounded_or_invalid');
        };
        if (privateContext && this.modelCommits.hasInvocation(privateContext)) {
          const committed = this.modelCommits.commitSql(privateContext, negative, { canCommit: () => intentCurrent()
            && this.intents.budgetOpen(this.intents.get(intentId)) && this.intents.globalBudgetOpen() });
          if (!committed.committed && intentCurrent()) deferStandingIntent.call(this, job, this.intents.get(intentId), eventId,
            { intentBudgetOpen: this.intents.budgetOpen(this.intents.get(intentId)), globalBudgetOpen: this.intents.globalBudgetOpen() });
        } else this.database.atomic(negative);
        return;
      }
    }
    if (memoryContext.contextVersion !== this.memory.version()) throw durableError('CONTEXT_CHANGED', 'Memory changed during activation; retry with fresh context.', 503);
    if (!activationCurrent() || !this.activationForEvent(event).activate || privacyEpoch !== Number(this.database.get('privacy_epoch')) || this.privacy.permissionRevoked(event.connectorId) || this.privacy.forgotten('event', eventId)) return;
    // The model call may have consumed the last slot. Recheck before creating a
    // Situation so a match won the race is deferred, not silently dropped.
    const commitIntent = this.intents.get(intentId);
    if (!commitIntent || commitIntent.version !== intentVersion || commitIntent.status !== 'active') return;
    const commitIntentBudgetOpen = this.intents.budgetOpen(commitIntent), commitGlobalBudgetOpen = this.intents.globalBudgetOpen();
    if (!commitIntentBudgetOpen || !commitGlobalBudgetOpen) {
      deferStandingIntent.call(this, job, commitIntent, eventId, { intentBudgetOpen: commitIntentBudgetOpen, globalBudgetOpen: commitGlobalBudgetOpen });
      return;
    }
    const mutation = () => {
      this.jobs.assert(job);
      const current = this.intents.get(intentId);
      if (memoryContext.contextVersion !== this.memory.version()) throw durableError('CONTEXT_CHANGED', 'Memory changed before activation commit.', 503);
      if (typeof current?.desiredOutcome !== 'string' || !current.desiredOutcome.trim()) throw durableError('INVALID_INTENT_OUTCOME', 'The standing intent has no grounded outcome.', 400);
      if (!current || current.version !== intentVersion || current.status !== 'active' || !this.intents.matchesPrefilter(current, event) || !this.intents.budgetOpen(current) || !this.intents.globalBudgetOpen()) return;
      if (privacyEpoch !== Number(this.database.get('privacy_epoch')) || this.privacy.permissionRevoked(event.connectorId) || this.privacy.forgotten('event', eventId)) return;
      if (!privateContext && this.db.prepare("SELECT 1 FROM activation_decisions WHERE stage='standing_intent' AND event_a=? AND evaluator_version=? AND outcome='MATCHED'").get(eventId, intentId)) return;
      if(routing)this.semanticActivation.routing.record(event,current,'ADMITTED');
      const existing = this.db.prepare(`SELECT DISTINCT s.id FROM situations s JOIN event_situation_links l ON l.situation_id=s.id JOIN durable_inbox e ON e.id=l.event_id
        WHERE s.standing_intent_id=? AND s.lifecycle_state IN ('OPEN','OBSERVING') AND e.provider=? AND COALESCE(json_extract(e.event_json,'$.payload.accountId'),'')=?
        AND ((? IS NOT NULL AND json_extract(e.event_json,'$.payload.threadId')=?) OR (? IS NULL AND json_extract(e.event_json,'$.payload.id')=?)) ORDER BY s.id LIMIT 1`)
        .get(current.id, event.connectorId, event.payload.accountId || '', event.payload.threadId || null, event.payload.threadId || null, event.payload.threadId || null, event.payload.id);
      const situation = existing ? this.tasks.situations.get(existing.id) : this.tasks.situations.create({ kind: 'standing_intent', summary: quote || current.description, lifecycleState: 'OBSERVING',
        closureCondition: { kind: 'AWAIT_EVIDENCE', missingEvidence: [current.desiredOutcome], reevaluationCondition: current.predicate || 'When the prefilter matches again.' },
        scope: { ...current.scope, standingIntentId: current.id }, sourceEventIds: [eventId], associationMethod: 'standing_intent', standingIntentId: current.id });
      if (existing) this.tasks.situations.linkEvent(situation.id, eventId, 'standing_intent');
      if (current.autonomy?.maxAutonomy === 'prepare') {
        const source = { kind: event.type === 'email.received' ? 'email' : event.type === 'document.modified' ? 'document' : event.type, id: event.payload.id, connectorId: event.connectorId, eventId, from: event.payload.from || null, accountId: event.payload.accountId || null };
        const project = current.scope.projectId || (current.scope.type === 'project' ? current.scope.key : null);
        const subjectEntity = typeof project === 'string' ? project : null;
        const created = this.tasks.createOrLoad({ candidateKey: `intent:${current.id}:${eventId}`, situationId: situation.id, dedupTaskKey: `intent:${current.id}`, eventId, data: { kind: 'standing_intent', standingIntentId: current.id, intentVersion: current.version, status: 'waiting_for_information', subject: current.description, sender: event.payload.from || null, sourceConnectorId: event.connectorId, documentId: event.type === 'document.modified' ? event.payload.id : event.payload.documentId || null, guidanceReviewRequired: true, request: { text: current.desiredOutcome, subjectEntity, deliverable: 'draft', source } } });
        if (!created.createdNew) {
          const task = this.tasks.get(created.taskId);
          const fresh = task.preparedWork?.inputVersion === task.inputVersion && task.preparedWork.sourceEventIds.includes(eventId)
            && task.preparedWork.contextVersion === Number(this.database.get('context_version')) && task.preparedWork.modelVersion === this.database.get('model_version', '0')
            && task.intentVersion === current.version && task.request.text === current.desiredOutcome;
          this.tasks.update(task.id, task.stateVersion, entry => { entry.request = { ...entry.request, source, text: current.desiredOutcome, subjectEntity }; entry.sender = event.payload.from || null; entry.intentVersion = current.version; if (event.type === 'document.modified') entry.documentId = event.payload.id; if (!fresh) { delete entry.preparedWork; entry.status = 'waiting_for_information'; } });
          if (!task.control?.paused) this.jobs.enqueue({ type: 'task_continue', taskId: task.id, key: `standing-update:${task.id}:${this.tasks.get(task.id).inputVersion}:v${current.version}`, payload: { taskId: task.id } });
        }
      }
      this.intents.record(current.id, eventId, 'MATCHED', current.predicate ? 'semantic_prefilter' : 'prefilter', situation.id);
      this.database.lineage('standing_intent', current.id, 'situation', situation.id);
    };
    if (privateContext && this.modelCommits.hasInvocation(privateContext)) {
      const committed = this.modelCommits.commitSql(privateContext, mutation, { canCommit: () => {
        const current = this.intents.get(intentId);
        return current?.version === intentVersion && current.status === 'active' && this.intents.budgetOpen(current) && this.intents.globalBudgetOpen();
      } });
      if (!committed.committed) {
        const current = this.intents.get(intentId);
        if (current?.version === intentVersion && current.status === 'active') deferStandingIntent.call(this, job, current, eventId,
          { intentBudgetOpen: this.intents.budgetOpen(current), globalBudgetOpen: this.intents.globalBudgetOpen() });
        return;
      }
      this.store.refresh();
    } else this.database.atomic(mutation);
    this.engine.changed();
  }
