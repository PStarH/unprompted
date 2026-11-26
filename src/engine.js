import {
  explainRequest, interpretRequestWithReasoner, recoverRequestCandidateWithReasoner,
  extractDeadline, extractRequiredContent, analyseRequest, hasRequestForm, isAutomatedSender, normaliseDateLocale
} from './requests.js';
import { createHash } from 'node:crypto';
import {
  commitmentScope, sameCommitment, openCommitmentTargets, requestRevisionSignature, isWithdrawalMessage,
  isRescheduleMessage, narrowCommitmentsByMessage, isTrustedThreadSender, unquotedMessageFields
} from './commitments.js';
import { rankCandidates } from './correlation.js';
import { criteriaToHumanStrings, missingLabels } from './criteria.js';
import { buildDeterministicPlan, applyModelProposals, checkpointPlan, restorePlan, PlanCache, planSignature } from './probes/plan.js';
import { assessPlan, completionFromCriteria } from './probes/assess.js';
import { PROVIDER_IDS, describeProviders } from './probes/providers.js';
import { STRATEGY_IDS } from './probes/strategies.js';
import { determineFreshness, runRecord, relevantRuns } from './freshness.js';
import { evidenceSignature, claim, unknownItem, sourceRef, evidenceItem } from './evidence.js';
import { PermissionPolicy, PermissionDeniedError } from './permissions.js';
import {
  autonomyCeiling, ceilingAllows, recordFollowThrough, ledgeredSendEcho, userFinishedTask, applyUserFinished
} from './follow-through.js';
import { Autonomy } from './autonomy.js';
import { ToolSafetyGateway, validReceipt } from './tool-gateway.js';
import { SimulatedMailProvider, UncertainDeliveryError } from './providers.js';
import { normalizeEvent, validateEventPayload, EVENT_TYPES, REGISTRY_EVENT_TYPES } from './connectors/events.js';
import { createReasoner } from './reasoning.js';
import {
  notification, emitNotification, resolveNotifications, markRead, openNotifications, summarise, deadlineRisk
} from './notifications.js';
import {
  recordCalibration as recordCalibrationEntry, correctCalibration as correctCalibrationEntry,
  grantFor, permissionAnswerFor, scopeCovers, describeCalibration, calibrationQuestion, findCalibration, PERMISSION_KEYS, PREFERENCE_KEYS
} from './calibration.js';
import { normaliseDeadlines } from './store.js';
import { evaluateOpportunities, mergeOpportunities, openOpportunities } from './opportunities.js';
import { computeProductMetrics, summariseSources } from './metrics.js';
import { chooseVerificationDepth, compareAcrossSources, applySourceConflicts, CROSS_CHECK_LIMIT } from './verification.js';
import { traceEntry, appendTrace, explainDecision, summariseDecision } from './trace.js';
import { TaskServices } from './task-services.js';
import { projectWorkspaceTaskManagement } from './task-management.js';
import { draftReviewToken, preparedWorkReviewToken } from './draft-review.js';
import { composeReplyBody, uniqueFindings } from './reply-composition.js';
import { REASONING_RECOVERY, reasoningFailure, reasoningMayResume, effectiveReasoningAttempts } from './reasoning-recovery.js';
import { isModelBudgetExhausted, modelFailureDetail } from './model-control.js';
import { rememberReasonerUsage } from './reasoner-scope.js';
import { ingestAssignedIssue, ingestGitHubWork, ingestObservedTask, isSourceFollowTask } from './external-work.js';
import { publicSourceCursors } from './connectors/connector.js';
import { effectiveTaskRequest, matchingTaskMemories, pauseTask, directTask, undoTaskDirection, updateTaskMemory } from './task-guidance.js';
import { publicPreparation, recordPreparation } from './preexecution-ledger.js';

/**
 * The work engine.
 *
 * Pipeline, in order:
 *   event received -> normalized -> deduplicated -> context retrieved ->
 *   candidate work identified -> evidence assessed -> next action selected ->
 *   permissions checked -> action prepared or executed -> result verified
 *
 * Deterministic logic owns identity, deduplication, state transitions,
 * completeness comparison and permissions. Primary model mode interprets
 * requests before readiness; the model can never assert verified completion.
 */

function sourceDocumentCompatible(task, document) {
  const source = task.request?.source || {};
  const connectorId = source.connectorId || task.sourceConnectorId;
  const accountId = source.accountId || task.externalSource?.accountId;
  // Different provider types may be intentionally correlated; connection-local
  // names and titles cannot bridge distinct accounts of the same provider.
  return !(connectorId && connectorId === document.connectorId &&
    (accountId || document.accountId) && accountId !== document.accountId);
}
function documentRevisionTime(document) {
  const values = [document?.modifiedAt, document?.unavailableRevisionAt || document?.unavailableAt].map(Date.parse).filter(Number.isFinite);
  return values.length ? Math.max(...values) : Date.parse(document?.observedAt || '');
}
const stamp = () => new Date().toISOString();
// A reasoner may be reused across replaceReasoner calls; bind its usage sink once.
const usageBoundReasoners = new WeakSet();
const withRecord = (records, id, value) => {
  const next = new Map(Object.entries(records));
  next.set(id, value);
  return Object.fromEntries(next);
};
const record = (state, kind, text, taskId = null, eventId = null) => {
  state.history.push({ id: `h-${state.history.length + 1}`, at: stamp(), kind, text, taskId, eventId });
};
const sourceTimestamp = (message, event) => {
  if (Number.isFinite(Date.parse(message.updatedAt))) return message.updatedAt;
  const raw = message?.receivedAt || event?.at || stamp();
  const time = Date.parse(raw);
  return Number.isFinite(time) ? new Date(time).toISOString() : stamp();
};
const requestSnapshot = request => ({
  intent: request?.intent || null,
  deliverable: request?.deliverable || null,
  subjectEntity: request?.subjectEntity || null,
  deadline: request?.deadline ? { ...request.deadline } : null,
  requiredContent: (request?.requiredContent || []).map(item => typeof item === 'string' ? item : ({ text: item.text, sourceQuote: item.sourceQuote || null })),
  deliveryRecipients: [...(request?.deliveryRecipients || [])],
  explicitDocumentUrl: request?.explicitDocumentUrl || null
});
const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));

const preparationFreshness = value => {
  if (value === 'stale' || value === 'contradictory') return 'stale';
  if (value === 'verified' || value === 'not_required') return 'verified';
  return 'unverified';
};

function preparationSource(state, id) {
  if (!id) return null;
  const event = (state.events || []).find(item => item.id === id);
  if (event) return { observedAt: event.at || event.payload?.receivedAt || null };
  const document = state.documents?.[id];
  if (document) return { observedAt: document.modifiedAt || null };
  const message = (state.inbox || []).find(item => item.id === id);
  return message ? { observedAt: message.receivedAt || message.updatedAt || null } : null;
}

function preparationProjection(task, state, now) {
  const declared = task.preparation || task.preexecution || null;
  const hasPreparation = Boolean(declared || task.preparedWork || task.draft || task.status === 'ready_for_approval' || task.activationHold);
  if (!hasPreparation) return null;

  const declaredFreshness = declared?.freshness || task.preparedWork?.freshness || task.preparedWork?.freshnessStatus
    || task.evidence?.freshness?.status || task.assessment?.freshness?.status || 'unverified';
  const defaultFreshness = preparationFreshness(declaredFreshness);

  const references = [];
  const sourceIds = [];
  const add = (reference, fallbackKind = 'source', fallbackFreshness = null) => {
    if (!reference) return;
    const id = typeof reference === 'string' ? reference : reference.id || reference.eventId || reference.documentId;
    if (typeof id !== 'string' || !id.trim()) return;
    const cleanId = id.trim();
    if (!sourceIds.includes(cleanId) && sourceIds.length >= 32) return;
    if (!sourceIds.includes(cleanId)) sourceIds.push(cleanId);
    const kind = typeof reference === 'object' && reference.kind
      ? reference.kind
      : fallbackKind;
    if (references.some(item => item.id === cleanId && item.kind === kind)) return;
    const observedAt = typeof reference === 'object'
      ? reference.observedAt || reference.timestamp || null
      : null;
    if (references.length >= 32) return;
    references.push({ id: cleanId, kind, freshness: preparationFreshness(reference.freshness || fallbackFreshness || defaultFreshness), observedAt });
  };

  const declaredEvidence = Array.isArray(declared?.evidence) ? declared.evidence : [];
  for (const reference of declaredEvidence) add(reference);
  for (const reference of task.preparedWork?.evidenceRefs || []) {
    const eventId = reference?.eventId || reference?.id;
    const event = preparationSource(state, eventId);
    add({ id: eventId, kind: reference?.kind || 'event', observedAt: reference?.observedAt || event?.observedAt || null, freshness: reference?.freshness });
  }
  for (const id of task.preparedWork?.sourceEventIds || []) {
    const event = preparationSource(state, id);
    add({ id, kind: 'event', observedAt: event?.observedAt || null });
  }
  for (const document of task.evidence?.documents || []) {
    add({ id: document.documentId, kind: 'document', observedAt: document.modifiedAt || null });
  }
  for (const criterion of task.evidence?.criteria || []) {
    for (const evidence of criterion.evidence || []) add(evidence.source || evidence);
  }
  for (const evidence of task.evidence?.freshness?.evidence || []) add(evidence.source || evidence, 'source');
  add(task.documentId, 'document');
  add(task.sourceEmailId, 'email');

  let freshness = defaultFreshness;
  if (references.some(item => item.freshness === 'stale')) freshness = 'stale';
  const required = (task.evidence?.criteria || []).filter(item => item.required !== false);
  const satisfied = required.filter(item => item.status === 'satisfied').length;
  const declaredConfidence = Number(declared?.confidence ?? task.preparedWork?.confidence ?? task.draft?.confidence);
  const confidence = Number.isFinite(declaredConfidence)
    ? declaredConfidence
    : required.length ? satisfied / required.length : sourceIds.length ? 1 : 0;
  const suppressionReason = declared?.suppressionReason || (task.activationHold
    ? task.reason || task.activationHold.policyIds?.join(', ') || 'suppressed_by_policy'
    : declared?.status === 'suppressed' ? 'suppressed' : null);
  let status = declared?.status || (suppressionReason ? 'suppressed' : task.status === 'ready_for_approval' ? 'awaiting_confirmation' : 'awaiting_confirmation');
  if (freshness === 'stale') status = 'stale';
  if (status === 'ready' && (freshness !== 'verified' || !sourceIds.length)) { status = 'stale'; freshness = 'stale'; }
  if (status === 'stale') freshness = 'stale';
  if (status === 'suppressed') freshness = freshness === 'stale' ? 'stale' : freshness;
  const recordedAt = declared?.recordedAt || task.preparedWork?.recordedAt || task.draft?.preparedAt
    || task.assessment?.checkedAt || task.updatedAt || task.createdAt || now;

  const entry = recordPreparation({
    taskId: task.id,
    sourceIds,
    evidence: references,
    freshness,
    confidence: Math.max(0, Math.min(1, confidence)),
    status,
    suppressionReason
  }, { now: () => recordedAt });
  return publicPreparation(entry);
}

function publicTaskProjection(task, state, now) {
  const preparation = preparationProjection(task, state, now);
  const staleReady = preparation?.status === 'stale' && task.status === 'ready_for_approval';
  const projected = staleReady
    ? { ...task, status: 'waiting_for_information', reason: task.reason || 'The prepared work is stale and needs a fresh evidence check.' }
    : { ...task };
  if (preparation) projected.preparation = preparation;
  return projected;
}

/**
 * How long a request may sit with no observable progress before the
 * system stops waiting silently and puts the decision to the user. A day is
 * long enough that a normal back-and-forth is never interrupted, and short
 * enough that nothing is left waiting forever.
 */
const DEFAULT_STALL_AFTER_MS = 24 * 60 * 60 * 1000;

const describeDuration = ms => {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return 'less than an hour';
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? '' : 's'}`;
};

const MONTH_LABELS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** A calendar day as plain language: 2026-10-11 → “October 11, 2026”. */
function describeDay(iso) {
  const [year, month, day] = String(iso).split('-').map(Number);
  if (!year || !month || !day) return iso;
  return `${MONTH_LABELS[month - 1]} ${day}, ${year}`;
}

/** A concrete source for attention evidence, without inventing an email citation. */
const notificationTaskSource = task => {
  const source = task?.request?.source;
  const kind = source?.kind || 'email';
  const id = source?.id || task?.sourceEmailId || null;
  return id ? sourceRef({ kind, id, timestamp: task.createdAt }) : null;
};

/** A task is finished — completed, or closed by the user — and inert to new evidence. */
const isSettled = task => task.status === 'completed' || task.status === 'cancelled' || task.userDismissed === true || task.control?.paused === true;

/**
 * A document whose source says it was removed, trashed, or is inaccessible is
 * not current evidence. Historical copies may remain for audit, but ranking,
 * assessment, approval and retry all treat them as absent.
 */
const documentAvailable = document => Boolean(document) && document.available !== false;
const nativeObservation = (event, doc) => ['local_files', 'apple_notes', 'apple_reminders', 'apple_calendar', 'apple_contacts', 'todoist'].includes(event.source) && event.connectorId === event.source
  && String(doc.id).startsWith(`${event.source}:`) && Number.isSafeInteger(doc.sourceObservationRevision) && doc.sourceObservationRevision > 0;

/** Delivery progress follows requirements and blockers, independently of source revision churn. */
function progressSignature(task) {
  const evidence = task.evidence || {};
  return evidenceSignature({
    request: planSignature(task.request),
    criteria: (evidence.criteria || []).map(item => [item.id, item.required !== false, item.status, item.strength || null])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    freshness: evidence.freshness?.status || null,
    blockers: (evidence.completion?.blockers || []).map(item => item.id).sort(),
    conflicts: (evidence.conflicts || []).map(item => [item.id, [...(item.contenders || [])].sort()])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    unverifiable: (evidence.plan?.unverifiable || []).map(item => item.text).sort()
  });
}

function samePreparedReply(previous, next) {
  if (!previous || previous.userEdited || !next) return false;
  const keys = ['to', 'subject', 'body', 'documentId', 'documentVersion', 'documentUrl', 'requestVersion', 'providerKind', 'live', 'canSend', 'simulationOnly'];
  return keys.every(key => previous[key] === next[key])
    && JSON.stringify(previous.claims || null) === JSON.stringify(next.claims || null)
    && JSON.stringify(previous.withheldClaims || null) === JSON.stringify(next.withheldClaims || null)
    && JSON.stringify(previous.satisfiedCriteria || null) === JSON.stringify(next.satisfiedCriteria || null);
}

export function resolveDocumentLink(document, baseUrl) {
  if (document?.url && /^https?:\/\//i.test(document.url)) return document.url;
  if (document?.externalId && /^https?:\/\//i.test(document.externalId)) return document.externalId;
  return `${baseUrl}${document?.url || `/documents/${document?.id}`}`;
}

export class WorkEngine {
  constructor(store, {
    baseUrl = 'http://127.0.0.1:4173',
    provider = null,
    policy = new PermissionPolicy(),
    reasoner = null,
    externalTools = null,
    documentProvider = null,
    mode = null,
    stallAfterMs = DEFAULT_STALL_AFTER_MS,
    dateLocale = null,
    onChange = () => {}
  } = {}) {
    this.store = store;
    this.baseUrl = baseUrl;
    this.provider = provider || new SimulatedMailProvider(store);
    this.documentProvider = documentProvider;
    this.policy = policy;
    this.reasoner = this.bindReasonerUsage(reasoner || createReasoner(process.env));
    this.externalTools = (scope = {}) => {
      const provided = externalTools?.(scope) || [];
      const shared = this.durableRuntime?.tools(scope) || [];
      // Workspace tools are owned by the current runtime. One adapter per name
      // prevents server-specific wiring from changing task source semantics.
      const tools = [...new Map([...provided, ...shared].map(tool => [tool.name, tool])).values()];
      return this.durableRuntime && scope.taskId ? this.durableRuntime.wrapReadTools(tools, scope.taskId) : tools;
    };
    this.mode = mode || store.state.mode || 'simulation';
    this.stallAfterMs = Number.isFinite(Number(stallAfterMs)) ? Math.max(0, Number(stallAfterMs)) : DEFAULT_STALL_AFTER_MS;
    // Numeric dates are read only from explicit configuration or a
    // stated user preference; never guessed from a machine or an IP address.
    this.dateLocale = normaliseDateLocale(dateLocale);
    // The last UTC day the periodic sweep refreshed time-driven conditions for.
    this.lastAttentionDay = null;
    this.onChange = onChange;
    this.pending = new Set();
    this.pendingReasoning = new Map();
    this.threadGenerations = new Map();
    this.pendingDiscovery = new Map();
    this.executingActions = new Set();
    this.planCache = new PlanCache();
    this.taskServices = new TaskServices(this, { documentProvider });
    this.toolGateway = new ToolSafetyGateway(this);
    this.autonomy = new Autonomy(this);
    this.policy.temporaryAuthorization = (approval, taskId) => this.autonomy.authorize(approval, taskId);
    if (!store.durable) this.recover();
  }

  /**
   * The date-reading format that governs new interpretation: the user's stated
   * preference first, then the process configuration.
   */
  #dateLocale(state = this.store.state) {
    const stated = findCalibration(state.calibrations || {}, PREFERENCE_KEYS.DATE_LOCALE);
    if (stated?.source === 'user_stated') {
      const fromUser = normaliseDateLocale(stated.value);
      if (fromUser) return fromUser;
    }
    return this.dateLocale;
  }

  changed() { this.autonomy?.schedule(); this.onChange(this.publicState()); }

  /**
   * Track in-flight asynchronous work.
   *
   * The promise is recorded for `whenSettled()` in a form that never rejects, so
   * shutdown waits quietly. The original promise is returned unchanged so a
   * caller awaiting an asynchronous provider still sees real failures.
   */
  #track(value) {
    const promise = Promise.resolve(value);
    const observed = promise.catch(error => { this.durableRuntime?.captureReasoningFailure(error); })
      .finally(() => this.pending.delete(observed));
    this.pending.add(observed);
    return promise;
  }

  async whenSettled() {
    await this.autonomy.whenIdle();
    // Finishing one job can start another, such as a scoped send after model refinement.
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    if (this.durableRuntime && !this.durableRuntime.inWorker()) await this.durableRuntime.whenIdle();
    await this.autonomy.whenIdle();
  }

  /** Settle a provider call synchronously when the provider is synchronous. */
  #resolve(value, handler) {
    if (value && typeof value.then === 'function') return this.#track(Promise.resolve(value).then(handler));
    return handler(value);
  }

  publicState() {
    const state = this.store.state;
    const now = stamp();
    const taskValues = Object.values(state.tasks)
      .filter(task => !task.privacyInvalidated)
      .map(task => publicTaskProjection(task, state, now));
    const managementByTaskId = projectWorkspaceTaskManagement(taskValues, state, now);
    const preparations = taskValues.map(task => task.preparation).filter(Boolean)
      .sort((left, right) => left.taskId.localeCompare(right.taskId));
    return {
      revision: state.revision,
      autonomy: this.autonomy.describe(),
      ...(this.durableRuntime ? { durable: this.durableRuntime.describe() } : {}),
      ...(this.durableRuntime ? { groundedMemories: this.store.db.prepare('SELECT id,scope_type,scope_key,content,version,source_kind,source_id FROM user_memories').all() } : {}),
      mode: this.mode,
      runtime: state.runtime,
      simulation: state.simulation,
      events: state.events.map(({ payload, ...event }) => event),
      tasks: taskValues.map(task => ({
        ...task,
        reviewToken: draftReviewToken(task),
        preparedWorkReviewToken: preparedWorkReviewToken(task),
        management: managementByTaskId.get(task.id)
      })),
      preparations,
      taskWaits: Object.values(state.taskWaits || {}),
      taskFeedbackRules: Object.values(state.taskFeedbackRules || {}),
      taskMemories: Object.values(state.taskMemories || {}),
      documentPatches: Object.values(state.documentPatches || {}),
      followUps: Object.values(state.followUps || {}),
      dependencyDecisions: Object.values(state.dependencyDecisions || {}),
      documents: Object.values(state.documents),
      runRecords: Object.values(state.runRecords || {}),
      inbox: state.inbox,
      outbox: state.outbox,
      history: [...state.history].reverse(),
      connectors: state.connectorStatus || {},
      cursors: publicSourceCursors(state.cursors),
      // What the system is allowed to read, and how it reasons. Exposed so the
      // interface can show the reasoning surface rather than hide it.
      providers: describeProviders(),
      reasoner: typeof this.reasoner.status === 'function' ? this.reasoner.status() : { id: 'none', available: false },
      planCache: this.planCache.describe(),
      // What the system learned about the user, what needs a decision, how often
      // the user was interrupted, what it noticed, and how it is performing.
      // Exposed so the interface can show the reasoning surface.
      calibrations: Object.values(state.calibrations || {}),
      clarifications: (state.clarifications || []).filter(item => item.status === 'open'),
      notifications: openNotifications(state.notifications || []),
      opportunities: Object.values(state.opportunities || {}),
      misses: state.misses || [],
      attention: summarise(state.notifications || []),
      metrics: computeProductMetrics(state, { now }),
      // Which sources have been observed, how often they ask for work and by
      // which check their messages are declined — the source-level view of the
      // discovery gate, so "why is this source silent?" has an answer.
      sources: summariseSources(state),
      // A window on the decision trace. The full trace is available per task from
      // GET /api/trace, so the stream stays small.
      trace: (state.trace || []).slice(-40)
    };
  }

  /** The whole decision chain for one task, oldest first. */
  decisionTrace(taskId) {
    return {
      entries: explainDecision(this.store.state.trace || [], taskId),
      summary: summariseDecision(this.store.state.trace || [], taskId)
    };
  }

  /** Append one trace entry inside its own durable write. */
  #addTrace(entry) {
    this.store.mutate(state => { appendTrace(state.trace || (state.trace = []), entry); });
  }

  // ---------------------------------------------------------------- ingestion

  ingest(input) {
    if (!input?.id && (input?.providerRevision != null || input?.providerEtag != null)) input = { ...input, ...normalizeEvent(input) };
    return this.durableRuntime ? this.durableRuntime.ingest(input, event => this.ingestLegacy(event)) : this.ingestLegacy(input);
  }

  ingestLegacy(input, { confirmedCancellation = false, situationTaskIds = [], interpretedSituationId = null } = {}) {
    if (!input?.type || !EVENT_TYPES.includes(input.type)) throw new Error('Invalid event type');
    const event = {
      id: input.id || `${input.connectorId || 'local'}:${input.providerEventId}`,
      type: input.type,
      at: input.at || stamp(),
      source: input.source || 'simulated',
      connectorId: input.connectorId || 'simulated',
      providerEventId: input.providerEventId || input.id || null,
      summary: '',
      relations: [],
      disposition: '',
      payload: input.payload,
      meta: input.meta || {},
      providerRevision: input.providerRevision ?? null,
      providerEtag: input.providerEtag ?? null,
      operation: input.operation || 'upsert'
    };
    if (this.durableRuntime && input.activation) event.activation = input.activation;
    if (input.suppressForwardActivation === true) event.suppressForwardActivation = true;
    if (situationTaskIds.length) event.situationTaskIds = situationTaskIds;
    if (interpretedSituationId) event.interpretedSituationId = interpretedSituationId;
    if (!event.id) throw new Error('Event requires an id');
    validateEventPayload(event);
    if (this.store.state.events.some(existing => existing.id === event.id)) return { duplicate: true, id: event.id };

    let result;
    if (event.type === 'email.received') result = this.#ingestEmail(event, { confirmedCancellation });
    else if (event.type === 'issue.updated') {
      result = ingestAssignedIssue(this.store, event);
      if (result.taskId) this.#maybeInvestigateNativeTask(result.taskId);
      this.changed();
    }
    else if (event.type === 'pull_request.updated' || event.type === 'content.changed' || event.type === 'workflow.updated') {
      result = ingestGitHubWork(this.store, event);
      if (result.taskId) this.#maybeInvestigateNativeTask(result.taskId);
      this.changed();
    }
    else if (event.type === 'task.observed') { result = ingestObservedTask(this.store, event); if (result.taskId) this.#maybeInvestigateNativeTask(result.taskId); this.changed(); }
    else if (event.type === 'document.modified') result = this.#ingestDocument(event);
    else if (event.type === 'document.unavailable') result = this.#ingestDocumentUnavailable(event);
    else if (event.type === 'email.unavailable') result = this.#ingestEmailUnavailable(event);
    else if (REGISTRY_EVENT_TYPES.includes(event.type)) result = this.#ingestRunRecord(event);
    else if (event.type === 'timer.due') {
      event.disposition = 'timer_due'; event.summary = 'Scheduled Situation reevaluation';
      this.store.mutate(state => state.events.push(event));
      result = { duplicate: false, id: event.id, disposition: event.disposition, relations: [] };
      this.#evaluateDueTimer(event);
      this.changed();
    }
    else throw new Error(`Unhandled event type: ${event.type}`);
    if (!event.suppressForwardActivation || event.disposition === 'request_withdrawn') this.taskServices.processObservedEvent(event);
    this.#resumePreparedWork(event);
    return result;
  }

  /** After a saved quote wait clears, keep preparing the same task. Never send from the reply itself. */
  #resumePreparedWork(event) {
    if (event?.type !== 'email.received') return;
    for (const wait of Object.values(this.store.state.taskWaits || {})) {
      if (wait.status !== 'resolved' || wait.kind !== 'reply' || wait.resolution?.eventId !== event.id) continue;
      const task = this.store.state.tasks[wait.taskId];
      if (!task || isSettled(task)) continue;
      this.assess(wait.taskId, event.id, { force: true, allowAutomation: false });
    }
  }

  /**
   * A pinned timer reevaluates one Situation. An empty check does not call the
   * model, notify, send, or open a draft. A promised quote check may prepare
   * one nudge and still does not send.
   */
  #evaluateDueTimer(event) {
    const situationId = event.payload?.situationId || null;
    const taskId = event.payload?.taskId || null;
    const named = Object.values(this.store.state.tasks).filter(task => {
      if (taskId) return task.id === taskId;
      if (situationId) return task.situationId === situationId;
      return false;
    });
    const open = named.filter(task => !isSettled(task));
    if (!open.length) return;
    const promised = open.filter(task => this.#promisedCheck(task));
    if (!promised.length) {
      this.store.mutate(state => {
        for (const task of open) {
          const current = state.tasks[task.id];
          if (!current || isSettled(current)) continue;
          current.lastEvaluatedAt = event.at || stamp();
        }
      });
      return;
    }
    for (const task of promised) this.#preparePromisedNudge(task.id, event);
  }

  #promisedCheck(task) {
    const wait = this.store.state.taskWaits?.[task.id];
    if (wait?.status !== 'active' || wait.kind !== 'reply' || !wait.condition?.quote) return false;
    return !(task.resumedEvidence || []).some(item => item.quote === wait.condition.quote);
  }

  #preparePromisedNudge(taskId, event) {
    const task = this.store.state.tasks[taskId];
    if (!task || isSettled(task) || !this.#promisedCheck(task)) return;
    const ceiling = autonomyCeiling({
      evidenceComplete: false,
      evidenceMissing: true,
      promisedNudge: true,
      nextStep: 'prepare',
      reversibleDraft: true,
      proposedLevel: task.reasoning?.proposedCeiling || null
    });
    if (!ceilingAllows(ceiling, 'L2')) return;
    const at = event.at || stamp();
    this.store.mutate(state => {
      const current = state.tasks[taskId];
      const wait = state.taskWaits?.[taskId];
      if (!current || isSettled(current) || wait?.status !== 'active') return;
      if (current.draft?.userEdited) return;
      const provider = this.#providerForTask(current);
      current.draft = {
        kind: 'nudge',
        to: current.sender,
        subject: `Re: ${current.subject || 'follow-up'}`,
        body: `Hi,\n\nChecking in on ${current.request?.subjectEntity || 'this request'}: ${wait.condition?.label || 'the promised check'} is still open. Nothing has been sent.\n`,
        requestVersion: Number(current.commitment?.revision || 1),
        providerKind: provider.kind,
        live: Boolean(provider.live),
        canSend: false,
        preparedAt: at,
        simulationOnly: provider.kind === 'simulated' || provider.live !== true
      };
      current.status = 'ready_for_approval';
      current.reason = 'A nudge is prepared for approval. It was not sent.';
      current.updatedAt = at;
      recordFollowThrough(current, {
        decision: 'ask',
        reason: current.reason,
        ceiling,
        at
      });
      record(state, 'preparation', 'Prepared a nudge for the promised check. Nothing was sent.', taskId, event.id);
    });
  }

  #assertCeiling(task, required, facts) {
    const ceiling = autonomyCeiling({ ...this.#ceilingFacts(task), ...facts });
    if (ceilingAllows(ceiling, required)) return ceiling;
    const error = new Error(ceiling.reason);
    error.ceiling = ceiling;
    error.status = 403;
    if (facts.requiresReview) {
      error.code = 'REVIEW_REQUIRED';
      error.message = 'An explicit user policy requires review before this task may act.';
    } else if (facts.forgedGrant || facts.grantExpired || facts.grantRevoked) {
      error.code = 'AUTHORIZATION_REQUIRED';
    } else if (this.policy.shadow && required === 'L4') {
      error.code = 'SHADOW_READ_ONLY';
    } else {
      error.code = 'CEILING';
    }
    throw error;
  }

  #ceilingFacts(task) {
    const contradictory = (task?.evidence?.conflicts || []).some(item => String(item?.id || '').startsWith('conflicting:'))
      || task?.evidence?.freshness?.status === 'contradictory';
    const unavailable = Boolean(task?.documentId && this.store.state.documents?.[task.documentId]?.available === false);
    const withdrawn = Boolean(task?.sourceUnavailable) || unavailable;
    const complete = task?.assessment?.complete === true && !contradictory && !withdrawn;
    return {
      evidenceComplete: complete,
      evidenceMissing: !complete,
      contradictory,
      sourceWithdrawn: withdrawn,
      proposedLevel: task?.reasoning?.proposedCeiling || null,
      paused: task?.control?.paused === true
    };
  }

  /** Record the decision and the ceiling this turn actually obeyed. */
  #stampFollowThrough(task, state, at = stamp(), hints = {}) {
    if (!task) return;
    const wait = state?.taskWaits?.[task.id];
    const contradictory = (task.evidence?.conflicts || []).some(item => String(item.id || '').startsWith('conflicting:'))
      || task.evidence?.freshness?.status === 'contradictory';
    const unavailable = hints.unavailableDocument === true || Boolean(task.documentId && state?.documents?.[task.documentId]?.available === false);
    const withdrawn = Boolean(task.sourceUnavailable) || unavailable;
    const cannot = contradictory || withdrawn;
    const asking = task.status === 'ready_for_approval' && !cannot;
    let decision = 'continue';
    let closeKind = null;
    let reason = task.reason || null;
    if (task.status === 'completed') {
      decision = 'close';
      closeKind = task.completion?.kind === 'user_finished' ? 'user_finished' : 'verified';
      reason = reason || (closeKind === 'user_finished'
        ? 'The user finished this work. Nothing was sent.'
        : 'The closure condition was verified.');
    } else if (task.status === 'cancelled') {
      decision = 'close';
      closeKind = 'cancelled';
      reason = reason || 'The user cancelled this work. Nothing was sent.';
    } else if (cannot) {
      decision = 'blocked';
      reason = reason || (task.sourceUnavailable
        ? 'The required source is unavailable. The work was not closed.'
        : unavailable
          ? 'The required document is unavailable. The work was not closed.'
          : 'Evidence is contradictory. The work was not closed.');
      task.reason = reason;
    } else if (asking) {
      decision = 'ask';
      reason = reason || 'A draft is ready and send is not authorized.';
    } else if (wait?.status === 'active') {
      decision = 'wait';
      reason = reason || 'Progress depends on an external event. The situation stays open.';
    } else {
      decision = 'continue';
      reason = reason || 'Evidence is still missing. The agent keeps responsibility and has not closed the work.';
    }
    const promised = wait?.status === 'active' && wait.kind === 'reply' && Boolean(wait.condition?.quote);
    const ceiling = autonomyCeiling({
      evidenceComplete: task.assessment?.complete === true && !cannot,
      evidenceMissing: task.assessment?.complete !== true || cannot,
      contradictory,
      sourceWithdrawn: withdrawn,
      nextStep: asking ? 'consequential' : promised || task.draft ? 'prepare' : 'investigate',
      promisedNudge: promised || task.draft?.kind === 'nudge',
      reversibleDraft: Boolean(task.draft) && !asking,
      approval: false,
      consequential: asking,
      proposedLevel: task.reasoning?.proposedCeiling || null,
      paused: task.control?.paused === true
    });
    recordFollowThrough(task, { decision, reason, ceiling, at, closeKind });
  }

  #requestHistoryEntry(request, message, event, kind, revision, at = sourceTimestamp(message, event)) {
    return {
      revision,
      kind,
      at,
      sourceMessageId: message.id,
      sourceEventId: event.id,
      source: { threadId: message.threadId || null, from: message.from, to: message.to || null, subject: message.subject || '' },
      signature: requestRevisionSignature(request),
      request: requestSnapshot(request)
    };
  }

  #appendCommitmentSource(task, request, message, event, kind = 'duplicate') {
    if (event.operation === 'update' && request) delete task.sourceUnavailable;
    const at = sourceTimestamp(message, event);
    const revision = Number(task.commitment?.revision || 1);
    task.commitment = task.commitment || commitmentScope(request || task.request, message);
    task.commitment.sourceMessageIds = [...new Set([...(task.commitment.sourceMessageIds || []), message.id])].slice(-100);
    const previousAt = Date.parse(task.commitment.lastSourceAt || '');
    if (!Number.isFinite(previousAt) || Date.parse(at) > previousAt) task.commitment.lastSourceAt = at;
    task.requestHistory = task.requestHistory || [];
    if (!task.requestHistory.some(item => item.sourceMessageId === message.id && item.kind === kind)) {
      task.requestHistory.push(this.#requestHistoryEntry(request || task.request, message, event, kind, revision, at));
      if (task.requestHistory.length > 100) task.requestHistory.splice(0, task.requestHistory.length - 100);
    }
  }

  /**
   * Attach a later source that names an already open subject and deliverable.
   * Returns 1 when linked, 0 when nothing matches, and more than 1 when the
   * match is ambiguous. The first task id is kept either way.
   */
  #attachLinkedCommitment(state, request, message, event) {
    const matches = openCommitmentTargets(state.tasks, request, event);
    if (matches.length !== 1) return matches.length;
    const task = state.tasks[matches[0].id];
    this.#appendCommitmentSource(task, request, message, event, 'linked_source');
    event.relations = [task.id];
    event.disposition = 'linked_commitment';
    record(state, 'linked_commitment',
      'A later message names the same subject and deliverable as an open commitment; it was attached to that task. No second task was created and nothing was sent.',
      task.id, event.id);
    return 1;
  }

  #matchingQuoteWait(state, message) {
    const text = `${message?.subject || ''}\n${message?.body || ''}`.toLowerCase();
    const matches = Object.values(state.taskWaits || {}).filter(wait => {
      if (wait?.status !== 'active' || wait.kind !== 'reply' || !wait.condition?.quote) return false;
      const task = state.tasks?.[wait.taskId];
      if (!task || ['uncertain', 'unknown'].includes(task.action?.status)) return false;
      if (message?.id && message.id === wait.base?.messageId) return false;
      if (!text.includes(String(wait.condition.quote).toLowerCase())) return false;
      const entity = String(wait.condition.subjectEntity || '').toLowerCase();
      return !entity || text.includes(entity);
    });
    return matches.length === 1 ? matches[0] : null;
  }

  #makeRequestTask(state, request, message, event) {
    const id = request.id || `request:${message.id}`;
    const canonicalRequest = { ...request, id };
    const at = sourceTimestamp(message, event);
    const commitment = commitmentScope(canonicalRequest, message);
    Object.assign(commitment, {
      sourceMessageIds: [message.id],
      revision: 1,
      signature: requestRevisionSignature(canonicalRequest),
      lastSourceAt: at,
      status: 'active'
    });
    state.tasks[id] = {
      id,
      status: 'newly_discovered',
      request: canonicalRequest,
      commitment,
      requestHistory: [this.#requestHistoryEntry(canonicalRequest, message, event, 'initial', 1, at)],
      sourceEmailId: message.id,
      sourceConnectorId: event.connectorId,
      sender: message.from,
      subject: message.subject,
      createdAt: stamp(),
      updatedAt: stamp(),
      actionVersion: 0,
      actionHistory: [],
      pendingCommitmentChange: null,
      reasoningWork: null,
      documentId: null,
      progress: null,
      evidence: null,
      assessment: null,
      draft: null,
      action: null,
      reason: null
    };
    record(state, 'discovery',
      `Discovered a request to ${canonicalRequest.intent.replaceAll('_', ' ')} the ${canonicalRequest.subjectEntity} ${canonicalRequest.deliverable} in an incoming email.`,
      id, event.id);
    appendTrace(state.trace, traceEntry({
      stage: 'discovery', taskId: id, eventId: event.id,
      input: { eventType: event.type, source: event.source, messageId: message.id, threadId: message.threadId || null },
      reasoning: {
        interpretedBy: canonicalRequest.interpretedBy,
        entity: canonicalRequest.subjectEntity,
        deliverable: canonicalRequest.deliverable,
        intent: canonicalRequest.intent,
        requiredContent: (canonicalRequest.requiredContent || []).map(item => item.text)
      },
      outcome: { taskId: id, status: 'newly_discovered', commitmentKey: commitment.key }
    }));
    return state.tasks[id];
  }

  #reviseCommitment(task, request, message, event, kind = 'revision') {
    const at = sourceTimestamp(message, event);
    const oldRevision = Number(task.commitment?.revision || 1);
    const nextRevision = oldRevision + 1;
    const latestRequest = { ...request, id: task.id };
    const oldSignature = requestRevisionSignature(task.request);
    const nextSignature = requestRevisionSignature(latestRequest);
    const activeAction = task.action && ['executing', 'uncertain', 'accepted_live'].includes(task.action.status);

    if (activeAction) {
      task.pendingCommitmentChange = {
        revision: nextRevision,
        withdrawn: false,
        at,
        sourceMessageId: message.id,
        previousSignature: oldSignature,
        nextSignature
      };
      task.action.pendingCommitmentRevision = nextRevision;
      task.actionVersion = Number(task.actionVersion || 0) + 1;
    } else if (task.action) {
      task.actionHistory = task.actionHistory || [];
      task.actionHistory.push({ ...task.action, archivedAt: stamp(), archiveReason: 'request revised' });
      if (task.actionHistory.length > 50) task.actionHistory.splice(0, task.actionHistory.length - 50);
      task.action = null;
      task.actionVersion = Number(task.actionVersion || 0) + 1;
      task.pendingCommitmentChange = null;
    }

    task.requestHistory = task.requestHistory || [];
    task.requestHistory.push(this.#requestHistoryEntry(task.request, message, event, 'superseded', oldRevision, at));
    task.request = latestRequest;
    if (event.operation === 'update') delete task.sourceUnavailable;
    task.commitment = task.commitment || commitmentScope(latestRequest, message);
    task.commitment.revision = nextRevision;
    task.commitment.signature = nextSignature;
    task.commitment.status = activeAction ? 'revision_pending_reconciliation' : 'active';
    task.commitment.lastSourceAt = at;
    task.commitment.sourceMessageIds = [...new Set([...(task.commitment.sourceMessageIds || []), message.id])].slice(-100);
    task.requestHistory.push(this.#requestHistoryEntry(latestRequest, message, event, kind, nextRevision, at));
    if (task.requestHistory.length > 100) task.requestHistory.splice(0, task.requestHistory.length - 100);
    task.actionVersion = Number(task.actionVersion || 0) + 1;
    task.updatedAt = stamp();
    if (!task.draft?.userEdited) task.draft = null;
    task.evidence = null;
    task.assessment = null;
    task.progress = null;
    task.reason = activeAction ? 'The request changed while an approved action may still be in progress; reconcile that action before continuing.' : null;
    task.userDismissed = false;
    task.reasoningPlan = null;
    task.reasoningAttemptedFor = null;
    task.reasoning = null;
    this.#supersedeReasoning(task, 'request_revised');
    if (!activeAction) task.status = 'newly_discovered';
    record(this.store.state, 'request_revision',
      `The same thread and delivery scope revised this request (${kind}); revision ${nextRevision} invalidated its action version${task.draft?.userEdited ? ' and preserved your edited draft for review' : ' and replaced the old draft'}.`, task.id, event.id);
    return !activeAction;
  }

  #withdrawCommitment(task, message, event) {
    const at = sourceTimestamp(message, event);
    const revision = Number(task.commitment?.revision || 1) + 1;
    const oldSignature = requestRevisionSignature(task.request);
    const pending = task.action && ['executing', 'uncertain', 'accepted_live'].includes(task.action.status);
    this.#appendCommitmentSource(task, task.request, message, event, 'withdrawal');
    task.commitment.revision = revision;
    task.commitment.signature = oldSignature;
    task.commitment.lastSourceAt = at;
    task.commitment.status = pending ? 'withdrawn_pending_reconciliation' : 'withdrawn';
    task.actionVersion = Number(task.actionVersion || 0) + 1;
    if (!task.draft?.userEdited) task.draft = null;
    task.reasoningPlan = null;
    task.reasoningAttemptedFor = null;
    this.#supersedeReasoning(task, 'request_withdrawn');
    if (pending) {
      task.pendingCommitmentChange = { revision, withdrawn: true, at, sourceMessageId: message.id, previousSignature: oldSignature };
      task.action.pendingCommitmentRevision = revision;
      task.reason = 'The trusted sender withdrew the request while an approved action may already be in progress. The outcome must be reconciled; the system will not claim that an in-flight send was undone.';
      task.status = task.action.status === 'uncertain' || task.action.status === 'accepted_live' ? 'blocked' : 'verifying';
    } else {
      if (task.action && task.action.status !== 'verified_live' && task.action.status !== 'verified_simulated') {
        task.actionHistory = task.actionHistory || [];
        task.actionHistory.push({ ...task.action, archivedAt: stamp(), archiveReason: 'request withdrawn before delivery was confirmed' });
        task.action = null;
      }
      task.pendingCommitmentChange = null;
      task.status = 'cancelled';
      task.userDismissed = false;
      task.reason = task.action
        ? 'The request was withdrawn after the approved action had already been verified. That action was not undone; no further work will run.'
        : 'The trusted sender withdrew this request. No further work will run.';
    }
    task.updatedAt = stamp();
    task.requestHistory = task.requestHistory || [];
    task.requestHistory.push(this.#requestHistoryEntry(task.request, message, event, 'withdrawal', revision, at));
    if (task.requestHistory.length > 100) task.requestHistory.splice(0, task.requestHistory.length - 100);
    record(this.store.state, 'request_withdrawal', pending
      ? 'The trusted sender withdrew the request while an approved action may be in flight; preserving the action for reconciliation.'
      : task.action
        ? 'The trusted sender withdrew a request whose action was already verified; the sent action remains in history and will not be represented as undone.'
        : 'The trusted sender withdrew the request; its draft and any unsent action were invalidated.', task.id, event.id);
  }

  #amendedRequest(task, message, event, { deadline = null, content = null } = {}) {
    const text = `${task.request.text || ''}\n${message.subject || ''}\n${message.body || ''}`.trim();
    const request = {
      ...task.request,
      text,
      source: { ...task.request.source, id: message.id, threadId: message.threadId || task.commitment?.threadId || null, receivedAt: message.receivedAt || task.request.source?.receivedAt || null },
      ...(deadline ? { deadline } : {}),
      ...(content ? { requiredContent: content } : {})
    };
    request.analysis = analyseRequest({
      text,
      deliverable: request.deliverable,
      subjectEntity: request.subjectEntity,
      intent: request.intent,
      requiredContent: request.requiredContent,
      deadline: request.deadline,
      impliedClaims: request.impliedClaims || []
    });
    request.qualifiers = request.analysis.qualifiers;
    return request;
  }

  #ingestEmail(event, { confirmedCancellation = false } = {}) {
    const message = event.payload;
    const previousMessage = this.store.state.inbox.find(item => item.id === message.id && item.connectorId === event.connectorId);
    event.operation = previousMessage ? 'update' : 'create';
    const sourceAt = message.updatedAt || sourceTimestamp(message, event);
    if (previousMessage && Number.isFinite(Date.parse(previousMessage.updatedAt)) && Date.parse(sourceAt) < Date.parse(previousMessage.updatedAt)) {
      event.disposition = 'stale_change'; event.summary = 'Older message revision ignored';
      this.store.mutate(state => state.events.push(event));
      return { duplicate: false, id: event.id, disposition: event.disposition };
    }
    const threadKey = message.threadId ? String(message.threadId) : `message:${message.id}`;
    const generation = (this.threadGenerations.get(threadKey) || 0) + 1;
    this.threadGenerations.set(threadKey, generation);
    const { request, rejection } = explainRequest(message, { dateLocale: this.#dateLocale() });
    const activeMessage = unquotedMessageFields(message);
    const activeText = `${activeMessage.subject}\n${activeMessage.body}`;
    const state = this.store.state;
    let taskToAssess = null;
    let allowAutomation = true;
    let shouldReason = false;
    let shouldRecoverDiscovery = false;
    let selected = null;
    const trusted = Object.values(state.tasks || {}).filter(task => isTrustedThreadSender(task, message));
    const namedTrusted = narrowCommitmentsByMessage(trusted, message);
    const directiveCandidates = namedTrusted.length ? namedTrusted : trusted;
    const withdrawalTarget = (confirmedCancellation || isWithdrawalMessage(message)) && directiveCandidates.length === 1 ? directiveCandidates[0] : null;
    const reschedule = isRescheduleMessage(message) && directiveCandidates.length === 1 && !request
      ? extractDeadline(activeText, { now: message.receivedAt || event.at, dateLocale: this.#dateLocale() })
      : null;
    const supplementContent = !request && directiveCandidates.length === 1 &&
      /\b(?:add|include|incorporate|supplement|also\s+need)\b|(?:补充|補充|添加|增加|加入|纳入|納入)/u.test(activeText)
      ? extractRequiredContent(activeText)
      : [];
    const matchCandidates = request
      ? Object.values(state.tasks || {}).filter(task => sameCommitment(task.request, request))
      : [];
    const feedbackMatches = request ? this.taskServices.matchingFeedbackRules({ request, message }) : [];
    const feedbackSuppress = feedbackMatches.find(item => item.effect === 'suppress_scoped_candidate');
    const feedbackHandled = feedbackMatches.find(item => item.effect === 'ignore_as_already_handled');
    const feedbackDuplicate = feedbackMatches.find(item => item.effect === 'associate_with_existing_task');
    const editedTargets = previousMessage ? Object.values(state.tasks || {}).filter(task => !isSettled(task) && task.sourceConnectorId === event.connectorId && (task.sourceEmailId === message.id || task.commitment?.sourceMessageIds?.includes(message.id) || task.request?.source?.id === message.id)) : [];
    selected = editedTargets.length === 1 && request ? editedTargets[0] : matchCandidates.length === 1 ? matchCandidates[0] : null;

    this.store.mutate(current => {
      current.events.push(event);
      const messageIndex = current.inbox.findIndex(item => item.id === message.id && item.connectorId === event.connectorId);
      const observedMessage = { ...message, connectorId: event.connectorId, source: event.source, providerRevision: event.providerRevision, providerEtag: event.providerEtag };
      if (messageIndex < 0) current.inbox.push(observedMessage);
      else current.inbox[messageIndex] = observedMessage;
      event.summary = `Email received · ${message.subject}`;

      if (ledgeredSendEcho(message, current)) {
        event.disposition = 'self_echo';
        event.summary = 'A ledgered agent send echoed back and did not start new work.';
        record(current, 'observation', event.summary, null, event.id);
        return;
      }

      const finished = userFinishedTask(message, current, { requestFound: Boolean(request) });
      if (finished) {
        const target = current.tasks[finished.id];
        const at = sourceAt || stamp();
        applyUserFinished(target, {
          at,
          reason: 'The user already finished this deliverable in the thread. Nothing was sent.'
        });
        event.disposition = 'user_finished';
        event.relations = [target.id];
        event.summary = `User finished · ${target.request?.subjectEntity || message.subject}`;
        record(current, 'user_finished', target.reason, target.id, event.id);
        return;
      }

      if (event.meta.originClass === 'AUTOMATION') {
        event.disposition = 'context_only';
        event.rejection = { code: 'automated_response', detail: 'Provider metadata identifies this message as automated; it cannot independently create work.' };
        record(current, 'observation', event.rejection.detail, null, event.id);
        return;
      }

      if (withdrawalTarget) {
        const latestAt = Date.parse(withdrawalTarget.commitment?.lastSourceAt || '');
        if (Number.isFinite(latestAt) && Date.parse(sourceAt) < latestAt) {
          event.disposition = 'stale_change';
          event.relations = [withdrawalTarget.id];
          event.rejection = { code: 'stale_thread_message', detail: 'This withdrawal predates a newer message in the same thread, so the newer request state was kept.' };
          record(current, 'observation', event.rejection.detail, withdrawalTarget.id, event.id);
        } else {
          this.#withdrawCommitment(current.tasks[withdrawalTarget.id], message, event);
          event.disposition = 'request_withdrawn';
          event.relations = [withdrawalTarget.id];
        }
        return;
      }

      if (event.suppressForwardActivation) {
        event.disposition = 'suppressed_by_user_policy';
        event.rejection = { code: 'user_policy', detail: 'Activation suppressed by an explicit user policy.' };
        return;
      }

      if (request && feedbackSuppress) {
        event.disposition = 'suppressed_by_feedback';
        event.feedbackRuleId = feedbackSuppress.rule.id;
        event.rejection = { code: 'user_scope_correction', detail: feedbackSuppress.rule.reason || 'A reversible user correction suppresses this exact sender/thread scope.' };
        record(current, 'feedback_applied', `A reversible user correction suppressed this request candidate within its exact scope (${feedbackSuppress.rule.id}).`, feedbackSuppress.rule.taskId, event.id);
        return;
      }

      if (request && feedbackHandled) {
        event.disposition = 'already_handled';
        event.relations = feedbackHandled.targetTaskId ? [feedbackHandled.targetTaskId] : [];
        event.feedbackRuleId = feedbackHandled.rule.id;
        event.rejection = { code: 'user_marked_already_handled', detail: feedbackHandled.rule.reason || 'The user marked this exact scope as already handled.' };
        record(current, 'feedback_applied', `A reversible user correction marked this scoped candidate already handled (${feedbackHandled.rule.id}); no new work was created.`, feedbackHandled.rule.taskId, event.id);
        return;
      }

      if (request && feedbackDuplicate) {
        const target = current.tasks[feedbackDuplicate.targetTaskId];
        if (target && !isSettled(target)) {
          this.#appendCommitmentSource(target, request, message, event, 'feedback_duplicate');
          event.disposition = 'duplicate_request';
          event.relations = [target.id];
          event.feedbackRuleId = feedbackDuplicate.rule.id;
          record(current, 'feedback_applied', `A reversible user correction associated this candidate with existing task ${target.id} (${feedbackDuplicate.rule.id}).`, target.id, event.id);
          return;
        }
      }

      if (reschedule && directiveCandidates.length === 1) {
        const target = current.tasks[directiveCandidates[0].id];
        const latestAt = Date.parse(target.commitment?.lastSourceAt || '');
        if (Number.isFinite(latestAt) && Date.parse(sourceAt) < latestAt) {
          event.disposition = 'stale_change';
          event.relations = [target.id];
          event.rejection = { code: 'stale_thread_message', detail: 'This deadline change predates a newer message in the same thread, so the newer request state was kept.' };
          record(current, 'observation', event.rejection.detail, target.id, event.id);
        } else {
          const amended = this.#amendedRequest(target, message, event, { deadline: reschedule });
          taskToAssess = this.#reviseCommitment(target, amended, message, event, 'deadline_change') ? target.id : null;
          allowAutomation = false;
          event.disposition = 'request_revision';
          event.relations = [target.id];
        }
        return;
      }

      if (supplementContent.length && directiveCandidates.length === 1) {
        const target = current.tasks[directiveCandidates[0].id];
        const latestAt = Date.parse(target.commitment?.lastSourceAt || '');
        if (Number.isFinite(latestAt) && Date.parse(sourceAt) < latestAt) {
          event.disposition = 'stale_change';
          event.relations = [target.id];
          event.rejection = { code: 'stale_thread_message', detail: 'This supplement predates a newer message in the same thread, so the newer request state was kept.' };
          record(current, 'observation', event.rejection.detail, target.id, event.id);
        } else {
          const combined = [...(target.request.requiredContent || []), ...supplementContent];
          const content = [...new Map(combined.map(item => [String(item.text || item).toLowerCase(), item])).values()];
          const amended = this.#amendedRequest(target, message, event, { content });
          taskToAssess = this.#reviseCommitment(target, amended, message, event, 'requirement_supplement') ? target.id : null;
          allowAutomation = false;
          event.disposition = 'request_revision';
          event.relations = [target.id];
        }
        return;
      }

      if (['PASSIVE_OBSERVER', 'SHARED_GROUP'].includes(event.meta.principalRole)) {
        event.disposition = 'context_only';
        event.rejection = { code: 'responsibility_not_established', detail: 'Recipient metadata does not establish that this request belongs to the user.' };
        record(current, 'observation', event.rejection.detail, null, event.id);
        return;
      }

      if (!request) {
        if (previousMessage && editedTargets.length && previousMessage.body !== message.body) {
          for (const candidate of editedTargets) {
            const task = current.tasks[candidate.id];
            task.sourceUnavailable = { reason: 'request_edited_without_grounded_replacement', at: sourceAt, eventId: event.id };
            task.actionVersion = Number(task.actionVersion || 0) + 1;
            if (!task.draft?.userEdited) task.draft = null;
            task.reason = 'The source request was edited; review the current message before acting.';
            task.updatedAt = stamp();
          }
          event.relations = editedTargets.map(task => task.id);
        }
        const quoteWait = !previousMessage && this.#matchingQuoteWait(current, message);
        if (quoteWait) {
          const waiting = current.tasks[quoteWait.taskId];
          const quote = quoteWait.condition.quote;
          waiting.resumedEvidence = [...(waiting.resumedEvidence || []), {
            quote, eventId: event.id, messageId: message.id, at: sourceAt
          }].slice(-20);
          event.disposition = 'wait_resumed';
          event.relations = [waiting.id];
          event.summary = `Reply supplied the missing quote · ${waiting.request?.subjectEntity || message.subject}`;
          record(current, 'evidence',
            `A later message supplied the missing quote “${quote}”. The saved wait can clear and preparation continues. Nothing was sent.`,
            waiting.id, event.id);
          return;
        }
        event.disposition = 'context_only';
        event.rejection = rejection || { code: 'unknown', detail: 'No request was identified.' };
        if (trusted.length > 1 && (isWithdrawalMessage(message) || isRescheduleMessage(message))) {
          event.rejection = { code: 'ambiguous_thread_update', detail: 'This trusted thread update could apply to more than one open commitment; none was changed.' };
        }
        event.reasoning = { status: 'not_started', kind: 'discovery_candidate', attempts: 0, maxAttempts: 2 };
        record(current, 'observation',
          `Observed an email and did not treat it as a request: ${event.rejection.detail}`, null, event.id);
        shouldRecoverDiscovery = Boolean(
          this.reasoner?.available?.() && !isAutomatedSender(message.from) && hasRequestForm(activeText) &&
          ['no_deliverable', 'no_request_verb', 'no_entity', 'deliverable_not_requested'].includes(event.rejection.code)
        );
        return;
      }

      if (matchCandidates.length > 1) {
        event.disposition = 'context_only';
        event.rejection = { code: 'ambiguous_commitment', detail: 'This request could match more than one delivery scope in the thread; no task was merged or duplicated.' };
        record(current, 'observation', event.rejection.detail, null, event.id);
        return;
      }

      if (selected) {
        const target = current.tasks[selected.id];
        const latestAt = Date.parse(target.commitment?.lastSourceAt || '');
        if (Number.isFinite(latestAt) && Date.parse(sourceAt) < latestAt) {
          event.disposition = 'stale_change';
          event.relations = [target.id];
          event.rejection = { code: 'stale_thread_message', detail: 'This request predates a newer message in the same thread, so the newer request state was kept.' };
          record(current, 'observation', event.rejection.detail, target.id, event.id);
          return;
        }
        event.relations = [target.id];
        const nextSignature = requestRevisionSignature(request);
        if (nextSignature === requestRevisionSignature(target.request) && !(previousMessage && previousMessage.body !== message.body)) {
          this.#appendCommitmentSource(target, request, message, event, 'duplicate');
          event.disposition = 'duplicate_request';
          record(current, 'duplicate_request', 'A repeated message from the same sender names the same thread, deliverable and delivery participants; it was attached to the existing commitment.', target.id, event.id);
          return;
        }
        taskToAssess = this.#reviseCommitment(target, request, message, event, 'request_revision') ? target.id : null;
        allowAutomation = false;
        event.disposition = 'request_revision';
        return;
      }

      if (matchCandidates.length === 0) {
        const linked = this.#attachLinkedCommitment(current, request, message, event);
        if (linked > 1) {
          event.disposition = 'context_only';
          event.rejection = { code: 'ambiguous_commitment', detail: 'This request names a subject and deliverable already shared by more than one open commitment; no task was merged or created.' };
          record(current, 'observation', event.rejection.detail, null, event.id);
          return;
        }
        if (linked === 1) return;
      }

      const task = this.#makeRequestTask(current, request, message, event);
      event.disposition = 'discovered_request';
      event.relations = [task.id];
      taskToAssess = task.id;
      shouldReason = true;
    });

    if (taskToAssess) {
      this.assess(taskToAssess, event.id, { force: true, allowAutomation });
      const needsPrimaryReview = this.reasoner.preferModelInterpretation && this.#primaryReviewMissing(this.store.state.tasks[taskToAssess]);
      const reviewMessage = shouldReason ? message : this.#taskSourceMessage(this.store.state.tasks[taskToAssess]) || message;
      if ((shouldReason || needsPrimaryReview) && !this.#maybeRefineWithModel(taskToAssess, reviewMessage)) this.#maybeProposeProbes(taskToAssess);
      if (!shouldReason && allowAutomation === false) this.#maybeProposeProbes(taskToAssess);
    }
    this.changed();
    if (shouldRecoverDiscovery) this.#maybeRecoverUnrecognizedMessage(event, generation);
    return { duplicate: false, id: event.id, disposition: event.disposition, relations: event.relations };
  }

  #isLatestThreadMessage(message) {
    if (!message?.threadId) return true;
    const latest = (this.store.state.inbox || []).filter(item => item.threadId === message.threadId).at(-1);
    return latest?.id === message.id;
  }

  #maybeRecoverUnrecognizedMessage(event, generation = null, { now = Date.now(), dueOnly = false } = {}) {
    if (event.meta?.originClass === 'AUTOMATION' || ['PASSIVE_OBSERVER', 'SHARED_GROUP'].includes(event.meta?.principalRole)) return false;
    if (!this.reasoner?.available?.()) return false;
    if (this.pendingDiscovery.has(event.id)) return false;
    const message = event.payload;
    const threadKey = message.threadId ? String(message.threadId) : `message:${message.id}`;
    const currentGeneration = generation ?? this.threadGenerations.get(threadKey) ?? 0;
    const storedEvent = this.store.state.events.find(item => item.id === event.id);
    if (!storedEvent || !['not_started', 'pending', 'running', 'failed', 'budget_deferred'].includes(storedEvent.reasoning?.status)) return false;
    const work = storedEvent.reasoning;
    if (['failed', 'budget_deferred'].includes(work.status) && !reasoningMayResume(work, now, { automatic: dueOnly, budgetWake: this.durableRuntime?.budgetRetryAllowed({ eventId: event.id }) === true })) return false;
    const maxAttempts = Math.max(1, Math.min(2, Number(work.maxAttempts) || 2));
    const attempts = Math.max(0, Number(work.attempts) || 0);
    if (effectiveReasoningAttempts(work) >= maxAttempts) return false;
    if (this.durableRuntime && !this.durableRuntime.canDiscover(event.id)) { this.durableRuntime.scheduleDiscovery(event.id); return true; }
    const attempt = attempts + 1;
    const durableOwner = this.durableRuntime?.current()?.job;
    const ownerFence = durableOwner ? { jobId: durableOwner.id, leaseToken: durableOwner.lease_token } : null;
    const requestId = `${event.id}:discover-attempt:${attempt}`;
    this.store.mutate(state => {
      const target = state.events.find(item => item.id === event.id);
      if (!target) return;
      target.reasoning = { ...target.reasoning, status: 'running', attempts: attempt, maxAttempts, startedAt: stamp(), lastError: null, retryAt: null, terminalReason: null };
    });
    this.changed();

    let failure = null;
    const privateContext = this.durableRuntime?.discoveryModelContext(event.id, () =>
      (this.threadGenerations.get(threadKey) ?? currentGeneration) === currentGeneration && this.#isLatestThreadMessage(message));
    const pending = recoverRequestCandidateWithReasoner(message, this.reasoner, {
      accountingContext: privateContext || this.durableRuntime?.modelAccountingContext(),
      reasoningRequestId: requestId,
      dateLocale: this.#dateLocale(),
      onError: error => { failure = error; }
    }).then(request => {
      if (this.durableRuntime && !this.durableRuntime.canDiscover(event.id)) return;
      const current = this.store.state.events.find(item => item.id === event.id);
      if (!current || current.reasoning?.status !== 'running' || current.reasoning.attempts !== attempt) return;
      const latestGeneration = this.threadGenerations.get(threadKey) ?? currentGeneration;
      if (latestGeneration !== currentGeneration || !this.#isLatestThreadMessage(message)) {
        this.store.mutate(state => {
          const target = state.events.find(item => item.id === event.id);
          if (target?.reasoning?.attempts === attempt) {
            target.reasoning = { ...target.reasoning, status: 'superseded', finishedAt: stamp(), detail: 'A newer message arrived before this candidate interpretation completed; the old result was discarded.' };
            record(state, 'reasoning_discarded', 'A model discovery result was discarded because a newer message arrived in the same thread first.', null, event.id);
          }
        });
        this.changed();
        return;
      }
      if (failure && privateContext) throw failure;
      if (!request) {
        if (!failure && privateContext && this.durableRuntime.modelCommits.hasInvocation(privateContext)) this.durableRuntime.modelCommits.reject(privateContext, 'ungrounded_discovery_final');
        this.store.mutate(state => {
          const target = state.events.find(item => item.id === event.id);
          if (!target) return;
          target.reasoning = {
            ...target.reasoning,
            status: failure ? 'failed' : 'no_candidate',
            finishedAt: stamp(),
            lastError: failure?.message || null,
            ...(failure ? reasoningFailure(failure, { attempts: attempt, maxAttempts, budgetDeferrals: work.budgetDeferrals || 0 }) : {}),
            detail: failure
              ? `Grounded discovery did not complete (${failure.message}); no task was created.`
              : 'No candidate could be fully anchored in the original message; no task was created.'
          };
          record(state, failure ? 'reasoning_failure' : 'reasoning', target.reasoning.detail, null, event.id);
        });
        this.changed();
        return;
      }

      let taskId = null;
      let assess = false;
      let allowAutomation = false;
      const commit = privateContext && this.durableRuntime.modelCommits.hasInvocation(privateContext)
        ? mutation => this.durableRuntime.modelCommits.commit(privateContext, mutation) : mutation => this.store.mutate(mutation);
      commit(state => {
        const targetEvent = state.events.find(item => item.id === event.id);
        if (!targetEvent) return;
        const existing = Object.values(state.tasks).filter(task => sameCommitment(task.request, request));
        if (existing.length > 1) {
          targetEvent.disposition = 'context_only';
          targetEvent.rejection = { code: 'ambiguous_commitment', detail: 'The grounded request matches more than one delivery scope; no task was merged or created.' };
          targetEvent.reasoning = { ...targetEvent.reasoning, status: 'no_candidate', finishedAt: stamp(), detail: targetEvent.rejection.detail };
          return;
        }
        if (existing.length === 1) {
          const task = state.tasks[existing[0].id];
          targetEvent.relations = [task.id];
          if (requestRevisionSignature(task.request) === requestRevisionSignature(request)) {
            this.#appendCommitmentSource(task, request, message, event, 'duplicate');
            targetEvent.disposition = 'duplicate_request';
          } else {
            assess = this.#reviseCommitment(task, request, message, event, 'grounded_model_revision');
            taskId = assess ? task.id : null;
            targetEvent.disposition = 'request_revision';
          }
        } else if (this.#attachLinkedCommitment(state, request, message, event) === 1) {
          taskId = null;
          assess = false;
        } else if (openCommitmentTargets(state.tasks, request, event).length > 1) {
          targetEvent.disposition = 'context_only';
          targetEvent.rejection = { code: 'ambiguous_commitment', detail: 'The grounded request names a subject and deliverable already shared by more than one open commitment; no task was merged or created.' };
          targetEvent.reasoning = { ...targetEvent.reasoning, status: 'no_candidate', finishedAt: stamp(), detail: targetEvent.rejection.detail };
          return;
        } else {
          const task = this.#makeRequestTask(state, request, message, event);
          taskId = task.id;
          assess = true;
          targetEvent.disposition = 'discovered_request';
          targetEvent.relations = [task.id];
        }
        targetEvent.reasoning = { ...targetEvent.reasoning, status: 'accepted', finishedAt: stamp(), acceptedTaskId: targetEvent.relations?.[0] || taskId, detail: 'A candidate was accepted only after every identity and action field was anchored in the original message.' };
        record(state, 'grounded_discovery', targetEvent.reasoning.detail, taskId || targetEvent.relations?.[0] || null, event.id);
      });
      if (taskId && assess) {
        this.assess(taskId, event.id, { force: true, allowAutomation });
        this.#maybeProposeProbes(taskId);
      }
      this.changed();
    }).catch(error => {
      const current = this.store.state.events.find(item => item.id === event.id);
      if (!current || current.reasoning?.attempts !== attempt || current.reasoning.status !== 'running') return;
      this.store.mutate(state => {
        const target = state.events.find(item => item.id === event.id);
        if (!target) return;
        target.reasoning = { ...target.reasoning, status: 'failed', finishedAt: stamp(), lastError: modelFailureDetail(error),
          detail: isModelBudgetExhausted(error) ? modelFailureDetail(error) : `Grounded discovery failed (${error.message}); no task was created.`,
          ...reasoningFailure(error, { attempts: attempt, maxAttempts, budgetDeferrals: work.budgetDeferrals || 0 }) };
        record(state, isModelBudgetExhausted(error) ? 'reasoning_deferred' : 'reasoning_failure', target.reasoning.detail, null, event.id);
      }, this.durableRuntime?.reasoningFailureCommitOptions(error, ownerFence, { nativeModelFailure: Boolean(privateContext) }));
      this.changed();
    });
    this.pendingDiscovery.set(event.id, pending);
    const cleanup = () => { if (this.pendingDiscovery.get(event.id) === pending) this.pendingDiscovery.delete(event.id); this.pruneReasoningBudget(); };
    pending.then(cleanup, cleanup);
    this.#track(pending);
    return true;
  }

  #ingestDocument(event) {
    const doc = event.payload;
    const docId = String(doc.id);
    const stored = this.store.state.documents[docId];
    event.operation = stored ? 'update' : 'create';
    const incomingAt = Date.parse(doc.modifiedAt || event.at || '');
    const storedAt = documentRevisionTime(stored);
    if (stored && (nativeObservation(event, doc) ? stored.sourceObservationRevision >= doc.sourceObservationRevision
      : Number.isFinite(incomingAt) && Number.isFinite(storedAt) && (incomingAt < storedAt || stored.available === false && incomingAt === storedAt))) {
      // Out-of-order arrival: an older revision must never overwrite newer
      // state, or evidence a task was already verified against would appear to
      // regress. The event is recorded and nothing is reassessed.
      this.store.mutate(state => {
        state.events.push(event);
        event.summary = `Stale revision of ${doc.title} · kept the newer version`;
        event.disposition = 'stale_change';
        event.relations = [];
        record(state, 'observation',
          `An older version of "${doc.title}" arrived after a newer one; the newer version was kept and nothing was reassessed.`, null, event.id);
      });
      this.changed();
      return { duplicate: false, id: event.id, disposition: 'stale_change', relations: [] };
    }
    this.store.mutate(state => {
      const previous = state.documents[docId];
      state.documents = withRecord(state.documents, docId, {
        id: docId,
        title: doc.title,
        kind: doc.kind || 'document',
        content: doc.content,
        url: doc.url || `/documents/${docId}`,
        externalId: doc.externalId || null,
        modifiedAt: doc.modifiedAt || event.at || stamp(),
        ...(nativeObservation(event, doc) ? { sourceObservationRevision: doc.sourceObservationRevision } : {}),
        observedAt: event.at || stamp(),
        version: (previous?.version || 0) + 1,
        providerRevision: event.providerRevision, providerEtag: event.providerEtag,
        source: event.source, connectorId: event.connectorId || null, accountId: doc.accountId || null,
        available: true,
        unavailableReason: null,
        unavailableAt: null, unavailableRevisionAt: null
      });
      state.events.push(event);
      event.summary = `Document changed · ${doc.title}`;
      const related = Object.values(state.tasks).filter(task =>
        !isSettled(task) && sourceDocumentCompatible(task, state.documents[docId]) && !this.#documentExcludedByFeedback(task, docId) &&
        rankCandidates(task.request, Object.fromEntries([[docId, state.documents[docId]]])).best);
      event.relations = related.map(task => task.id);
      event.disposition = related.length ? 'related_change'
        : Object.keys(state.tasks).length ? 'unrelated_change' : 'context_only';
      record(state, 'observation', related.length
        ? `A changed document matches ${related.map(task => task.request.subjectEntity).join(', ')}; checking its actual content.`
        : 'Observed a document edit, but it does not match an outstanding request.', null, event.id);
    });
    for (const taskId of event.relations) this.assess(taskId, event.id);
    this.changed();
    return { duplicate: false, id: event.id, disposition: event.disposition, relations: event.relations };
  }

  /**
   * A document left the readable view: removed, trashed, or access revoked.
   *
   * The local copy is kept for audit but marked unavailable, so no assessment,
   * approval, retry or pre-authorised action can use it as current evidence.
   * Nothing is deleted, and no claim is made about *why* the provider stopped
   * returning it beyond the reason the provider gave.
   */
  #ingestDocumentUnavailable(event) {
    const doc = event.payload;
    const docId = String(doc.id);
    const previous = this.store.state.documents[docId];
    const incomingAt = Date.parse(doc.modifiedAt || event.at || '');
    const storedAt = documentRevisionTime(previous);
    if (previous && (nativeObservation(event, doc) ? previous.sourceObservationRevision >= doc.sourceObservationRevision
      : Number.isFinite(incomingAt) && Number.isFinite(storedAt) && incomingAt < storedAt)) {
      this.store.mutate(state => {
        state.events.push(event);
        event.summary = `Stale unavailability notice · kept the newer ${previous.title || docId}`;
        event.disposition = 'stale_change';
        event.relations = [];
        record(state, 'observation', `An older unavailability notice for "${previous.title || docId}" arrived after a newer revision; the current document state was kept.`, null, event.id);
      });
      this.changed();
      return { duplicate: false, id: event.id, disposition: 'stale_change', relations: [] };
    }
    let relations = [];
    this.store.mutate(state => {
      const currentPrevious = state.documents[docId];
      const title = doc.title || previous?.title || docId;
      const unavailableAt = event.at || stamp();
      state.documents = withRecord(state.documents, docId, {
        ...(currentPrevious || {
          id: docId,
          kind: 'document',
          content: '',
          url: doc.url || `/documents/${docId}`,
          externalId: doc.externalId || docId,
          modifiedAt: null,
          version: 0,
          source: event.source
        }),
        title,
        available: false,
        ...(nativeObservation(event, doc) ? { sourceObservationRevision: doc.sourceObservationRevision } : {}),
        unavailableReason: doc.reason || 'unavailable',
        unavailableAt, unavailableRevisionAt: doc.modifiedAt || event.at || unavailableAt,
        connectorId: event.connectorId || currentPrevious?.connectorId || null, accountId: doc.accountId || currentPrevious?.accountId || null,
        observedAt: event.at || stamp()
      });
      state.events.push(event);
      event.summary = `Document unavailable · ${title}`;
      relations = Object.values(state.tasks).filter(task =>
        !isSettled(task) && sourceDocumentCompatible(task, state.documents[docId]) && !this.#documentExcludedByFeedback(task, docId) && (
          task.documentId === docId ||
          rankCandidates(task.request, Object.fromEntries([[docId, state.documents[docId]]])).best
        )).map(task => task.id);
      event.relations = relations;
      event.disposition = relations.length ? 'evidence_invalidated' : 'unrelated_change';
      record(state, 'observation', relations.length
        ? `"${title}" is no longer available (${doc.reason || 'unknown reason'}); it is no longer current evidence for ${relations.length} request(s), which were reassessed.`
        : `"${title}" is no longer available (${doc.reason || 'unknown reason'}); no outstanding request depended on it.`, null, event.id);
    });
    for (const taskId of relations) this.assess(taskId, event.id, { force: true });
    this.changed();
    return { duplicate: false, id: event.id, disposition: event.disposition, relations };
  }

  /**
   * A source message was deleted, trashed, moved out of the observed folder,
   * or lost access. The local copy stays for audit, but open work that was
   * requested by it is held for review: nothing is sent or pre-authorised on
   * the strength of a message the provider no longer shows. The request is not
   * treated as withdrawn, because deleting mail is not a cancellation.
   */
  #ingestEmailUnavailable(event) {
    const messageId = String(event.payload.id);
    const reason = event.payload.reason || 'unavailable';
    let relations = [];
    this.store.mutate(state => {
      state.events.push(event);
      const message = (state.inbox || []).find(item => item.id === messageId);
      if (message) Object.assign(message, { available: false, unavailableReason: reason, unavailableAt: event.at || stamp() });
      relations = Object.values(state.tasks).filter(task => !isSettled(task)
        && (task.sourceEmailId === messageId || task.request?.source?.id === messageId)).map(task => task.id);
      for (const id of relations) {
        state.tasks[id].sourceUnavailable = { reason, at: event.at || stamp(), eventId: event.id };
        state.tasks[id].updatedAt = stamp();
        state.tasks[id].reason = `The source message is no longer available (${reason}). The work was not closed.`;
        recordFollowThrough(state.tasks[id], {
          decision: 'blocked',
          reason: state.tasks[id].reason,
          ceiling: autonomyCeiling({ sourceWithdrawn: true, evidenceComplete: false, evidenceMissing: true, nextStep: 'observe' }),
          at: state.tasks[id].updatedAt
        });
      }
      event.relations = relations;
      event.disposition = relations.length ? 'evidence_invalidated' : 'unrelated_change';
      event.summary = `Message unavailable · ${message?.subject || messageId}`;
      record(state, 'observation', relations.length
        ? `The source message is no longer available (${reason}); ${relations.length} request(s) now need review before any action.`
        : `A message is no longer available (${reason}); no outstanding request depended on it.`, null, event.id);
    });
    this.changed();
    return { duplicate: false, id: event.id, disposition: event.disposition, relations };
  }

  /**
   * A run registry publication. It carries no user instruction; it is new
   * evidence about the world, so any task that depends on freshness is
   * reconsidered.
   */
  #ingestRunRecord(event) {
    const payload = event.payload;
    const incoming = runRecord(payload);
    this.store.mutate(state => {
      state.events.push(event);
      state.runRecords = withRecord(state.runRecords, incoming.id, incoming);
      event.summary = `Run recorded · ${incoming.label}`;
      const related = Object.values(state.tasks).filter(task =>
        !isSettled(task) &&
        relevantRuns(Object.fromEntries([[incoming.id, incoming]]), task.request.subjectEntity).length > 0);
      event.relations = related.map(task => task.id);
      event.disposition = related.length ? 'related_change' : 'context_only';
      record(state, 'observation', related.length
        ? `A completed run was published for ${[...new Set(related.map(task => task.request.subjectEntity))].join(', ')}; re-checking freshness.`
        : 'A completed run was published, but no outstanding request depends on it.', null, event.id);
    });
    for (const taskId of event.relations) this.assess(taskId, event.id);
    this.changed();
    return { duplicate: false, id: event.id, disposition: event.disposition, relations: event.relations };
  }

  /**
   * Optional model assist, used only when the deterministic pass could not
   * identify verifiable content requirements. Runs after the deterministic
   * baseline is already persisted, so a model failure changes nothing.
   */
  #supersedeReasoning(task, reason) {
    if (!task.reasoningWork || !['pending', 'running', 'failed', 'budget_deferred'].includes(task.reasoningWork.status)) return;
    task.reasoningWork = { ...task.reasoningWork, status: 'superseded', retryAt: null, terminalReason: reason, updatedAt: stamp() };
    if (task.reasoning) task.reasoning = { ...task.reasoning, status: 'superseded' };
  }

  #beginReasoningWork(taskId, kind, signature, { resume = false, contextKey = '' } = {}) {
    const task = this.store.state.tasks[taskId];
    if (!task || isSettled(task)) return { started: false, work: null };
    const requestVersion = Number(task.commitment?.revision || 1);
    const key = `${taskId}:${requestVersion}:${kind}:${signature}${contextKey ? `:tools:${contextKey}` : ''}${this.durableRuntime ? `:input:${task.inputVersion}` : ''}${task.planningContextRevision ? `:planning:${task.planningContextRevision}` : ''}`;
    const existing = task.reasoningWork;
    if (existing?.key === key && !resume) return { started: false, work: existing };
    const maxAttempts = Math.max(1, Math.min(3, Number(existing?.maxAttempts) || 2));
    const attempts = existing?.key === key ? Number(existing.attempts) || 0 : 0;
    if (existing?.key === key && !['pending', 'running', 'failed', 'budget_deferred'].includes(existing.status)) return { started: false, work: existing };
    if (effectiveReasoningAttempts(existing?.key === key ? existing : {}) >= maxAttempts) return { started: false, work: existing };
    if (this.durableRuntime && !this.durableRuntime.canRun(taskId)) {
      this.durableRuntime.scheduleTask(taskId, key);
      return { started: false, work: existing, deferred: true };
    }
    const work = {
      key, kind, signature, requestVersion, status: 'running', attempts: attempts + 1,
      budgetDeferrals: existing?.key === key ? Number(existing.budgetDeferrals || 0) : 0,
      maxAttempts, updatedAt: stamp(), lastError: null
    };
    if (this.durableRuntime) { work.durableFence = this.durableRuntime.capture(taskId); work.inputVersion = task.inputVersion; }
    this.store.mutate(state => {
      const current = state.tasks[taskId];
      if (!current || isSettled(current) || Number(current.commitment?.revision || 1) !== requestVersion) return;
      current.reasoningWork = work;
      current.reasoning = { ...(current.reasoning || {}), status: 'pending', kind, attempts: work.attempts, maxAttempts, at: work.updatedAt };
      if (current.evidence) current.evidence.reasoning = current.reasoning;
      record(state, 'reasoning_started', `Started bounded ${kind} reasoning attempt ${work.attempts}/${maxAttempts} for request revision ${requestVersion}.`, taskId);
    });
    const current = this.store.state.tasks[taskId]?.reasoningWork;
    return { started: current?.key === key && current?.attempts === work.attempts, work };
  }

  #finishReasoningWork(taskId, work, status, details = {}) {
    this.store.mutate(state => {
      const current = state.tasks[taskId];
      if (!current || current.reasoningWork?.key !== work.key || current.reasoningWork?.attempts !== work.attempts) return;
      current.reasoningWork = { ...current.reasoningWork, ...details, status, updatedAt: stamp() };
      if (details.lastError != null) current.reasoningWork.lastError = String(details.lastError).slice(0, 500);
      if (current.reasoning) {
        current.reasoning.status = status === 'complete' ? (current.reasoning.status === 'pending' ? 'ok' : current.reasoning.status) : status;
        current.reasoning.at = current.reasoningWork.updatedAt;
        if (details.detail) current.reasoning.detail = details.detail;
      }
      if (current.evidence && current.reasoning) current.evidence.reasoning = current.reasoning;
    });
  }

  #reasoningWorkIsCurrent(taskId, work) {
    const task = this.store.state.tasks[taskId];
    return Boolean(task && !isSettled(task) && (!this.durableRuntime || this.durableRuntime.isCurrent(taskId, work.durableFence)) && task.reasoningWork?.key === work.key &&
      task.reasoningWork?.attempts === work.attempts &&
      task.reasoningWork?.status === 'running' &&
      Number(task.commitment?.revision || 1) === work.requestVersion);
  }

  #maybeRefineWithModel(taskId, message, { resume = false } = {}) {
    const task = this.store.state.tasks[taskId];
    if (!task) return false;
    if (!this.reasoner?.available?.()) return false;
    const plan = this.#planFor(task);
    // Only when the request itself is under-specified: nothing in it could be
    // mapped to a probe. Otherwise the probe-proposal path handles it.
    if (!this.reasoner.preferModelInterpretation && (plan.specs.length || !plan.unverifiable.length)) return false;
    const begun = this.#beginReasoningWork(taskId, 'interpret', plan.signature, { resume });
    if (!begun.started) return true;
    const work = begun.work;
    // A model failure during interpretation is a reasoning failure, recorded as
    // such. The deterministic reading stands; the failure says nothing about
    // whether the work is done.
    const noteFailure = error => {
      if (!this.#reasoningWorkIsCurrent(taskId, work)) return;
      const deferred = isModelBudgetExhausted(error);
      const failure = { status: deferred ? 'budget_deferred' : 'failed', at: stamp(), detail: modelFailureDetail(error) };
      this.store.mutate(state => {
        const current = state.tasks[taskId];
        if (!current) return;
        current.reasoning = failure;
        if (this.reasoner.preferModelInterpretation) {
          current.status = 'waiting_for_information';
          if (!current.draft?.userEdited) current.draft = null;
          current.reason = deferred ? modelFailureDetail(error) : 'Model reasoning failed. Reconnect or retry before continuing.';
        }
        current.reasoningWork = { ...current.reasoningWork, status: 'failed', lastError: modelFailureDetail(error), updatedAt: failure.at, ...reasoningFailure(error, work) };
        // The evidence projection is refreshed on every assessment; without
        // this line the recorded failure would stay invisible until the next
        // one, and the eval harness reads the projection.
        if (current.evidence) current.evidence.reasoning = failure;
        record(state, deferred ? 'reasoning_deferred' : 'reasoning_failure', deferred ? modelFailureDetail(error)
          : `Request interpretation by a model did not complete (${error.message}). The deterministic reading stands.`, taskId);
      }, this.durableRuntime?.reasoningFailureCommitOptions(error, work.durableFence, { nativeModelFailure: Boolean(privateContext) }));
      this.changed();
    };
    const privateContext = this.durableRuntime?.interpretModelContext(taskId, work);
    const rejectPrivate = () => {
      if (privateContext && this.durableRuntime.modelCommits.hasInvocation(privateContext)) {
        this.durableRuntime.modelCommits.reject(privateContext, 'grounding_failed');
      }
    };
    const pending = interpretRequestWithReasoner(message, this.reasoner, {
      accountingContext: privateContext || this.durableRuntime?.modelAccountingContext({ taskId }),
      dateLocale: this.#dateLocale(),
      reasoningRequestId: `${work.key}:attempt:${work.attempts}`,
      preferModel: this.reasoner.preferModelInterpretation === true,
      // interpretRequestWithReasoner degrades to the deterministic result on
      // failure; without this callback the failure would have been invisible.
      onError: noteFailure
    }).then(refined => {
      const current = this.store.state.tasks[taskId];
      if (!this.#reasoningWorkIsCurrent(taskId, work)) return;
      if (!refined || !current || isSettled(current)) {
        rejectPrivate();
        this.#finishReasoningWork(taskId, work, 'complete', { detail: 'No grounded request refinement was returned.' });
        return;
      }
      if (refined.interpretedBy === current.request.interpretedBy && !(this.reasoner.preferModelInterpretation && refined.modelInterpretation?.verified)) {
        if (this.reasoner.preferModelInterpretation) {
          rejectPrivate();
          noteFailure(new Error('The model did not return a source-grounded interpretation.'));
          return;
        }
        rejectPrivate();
        this.#finishReasoningWork(taskId, work, 'complete', { detail: 'The deterministic request stayed in place.' });
        if (this.externalTools?.({ isCurrent: () => false })?.length) this.#maybeProposeProbes(taskId);
        return;
      }
      const commit = privateContext && this.durableRuntime.modelCommits.hasInvocation(privateContext)
        ? mutation => this.durableRuntime.modelCommits.commit(privateContext, mutation)
        : mutation => this.store.mutate(mutation);
      commit(state => {
        const target = state.tasks[taskId];
        const currentDeadline = target.request.deadline;
        target.request = { ...target.request, ...refined, id: target.id };
        if (this.reasoner.preferModelInterpretation) target.request.deadline = currentDeadline;
        target.commitment.signature = requestRevisionSignature(target.request);
        target.reasoningWork = { ...work, status: 'complete', updatedAt: stamp() };
        if (this.reasoner.preferModelInterpretation) target.modelReview = { status: 'verified', requestVersion: work.requestVersion, at: stamp() };
      });
      record(this.store.state, 'interpretation',
        refined.droppedModelContent?.length
          ? `A model proposed a reading; ${refined.droppedModelContent.length} phrase(s) without a verbatim source in the email were discarded.`
          : 'The deterministic pass could not verify the requested content; a model proposed a verifiable reading.',
        taskId);
      if (refined.droppedModelContent?.length) {
        record(this.store.state, 'grounding',
          `Model content discarded because it does not occur verbatim in the email: ${refined.droppedModelContent.join('; ')}`,
          taskId);
      }
      this.assess(taskId);
      if (this.externalTools?.({ isCurrent: () => false })?.length) this.#maybeProposeProbes(taskId);
      this.changed();
    }).catch(error => {
      // A model failure must never disturb the deterministic baseline.
      noteFailure(error);
    });
    this.pendingReasoning.set(work.key, pending);
    const cleanup = () => { if (this.pendingReasoning.get(work.key) === pending) this.pendingReasoning.delete(work.key); this.pruneReasoningBudget(); };
    pending.then(cleanup, cleanup);
    this.#track(pending);
    return true;
  }

  /**
   * Resolve the probe plan for a task, reusing a cached one for an identical
   * request rather than re-deriving it on every event.
   */
  #planFor(task) {
    const request = effectiveTaskRequest(task, this.store.state);
    const signature = planSignature(request);
    // Cache only deterministic plans. Model quotations belong to this task's request.
    const baseline = this.planCache.get(signature) || this.planCache.set(signature, buildDeterministicPlan(request));
    let checkpoint = task.reasoningPlan;
    // Older states already hold bounded, validated model specs in the evidence projection.
    if (!checkpoint && task.reasoningAttemptedFor === signature && Array.isArray(task.evidence?.plan?.specs) && task.evidence.plan.specs.some(spec => spec.origin === 'model')) {
      checkpoint = checkpointPlan({ ...task.evidence.plan, signature });
    }
    return restorePlan({ ...baseline, requestId: task.id }, checkpoint, request);
  }

  #taskSourceMessage(task) {
    return (this.store.state.inbox || []).find(message =>
      message.id === task?.sourceEmailId || message.id === task?.request?.source?.id) || null;
  }

  #documentExcludedByFeedback(task, documentId) {
    if (!task || !documentId) return false;
    return this.taskServices.matchingFeedbackRules({
      request: task.request,
      message: this.#taskSourceMessage(task),
      documentId
    }).some(match => match.effect === 'exclude_document_association');
  }

  /**
   * Optional model assist.
   *
   * Only consulted when the deterministic plan still leaves requested content
   * uncovered, so a fully covered request never costs a model call. The model
   * may only add probes, and only validated ones; a failure leaves the
   * deterministic plan in place and is recorded as a reasoning failure, never as
   * a negative assessment result.
   */
  #maybeProposeProbes(taskId, { resume = false } = {}) {
    const task = this.store.state.tasks[taskId];
    if (!task || isSettled(task) || !task.request) return;
    if (isSourceFollowTask(task)) return this.#maybeInvestigateNativeTask(taskId, { resume });
    if (!this.reasoner?.available?.()) return;
    const plan = this.#planFor(task);
    const uncovered = plan.unverifiable.map(item => item.text);
    const hasOnlyWeakCoverage = plan.specs.length === 0 ||
      plan.specs.every(spec => spec.origin === 'derived');
    const externalToolNames = (this.externalTools?.({ isCurrent: () => false }) || []).map(tool => tool.name).sort();
    const hasExternalTools = externalToolNames.length > 0;
    const toolContextKey = JSON.stringify([externalToolNames, this.durableRuntime?.database.get('context_version') || null]);
    if (!uncovered.length && !hasOnlyWeakCoverage && !hasExternalTools) return;
    if (task.reasoningAttemptedFor === plan.signature && (!hasExternalTools || task.mcpInvestigatedFor === toolContextKey)) return;
    const begun = this.#beginReasoningWork(taskId, 'probes', plan.signature, { resume, contextKey: toolContextKey });
    if (!begun.started) return;
    const work = begun.work;
    const correlated = rankCandidates(task.request, Object.fromEntries(Object.entries(this.store.state.documents)
      .filter(([, document]) => documentAvailable(document)))).ranked.slice(0, 8).map(entry => entry.document);
    const reasoningKey = `${work.key}:attempt:${work.attempts}`;
    let privateContext = null;
    const commit = mutation => privateContext && this.durableRuntime.modelCommits.hasInvocation(privateContext)
      ? this.durableRuntime.modelCommits.commit(privateContext, mutation) : this.store.mutate(mutation);
    const pending = Promise.resolve().then(() => {
      if (!this.#reasoningWorkIsCurrent(taskId, work)) return null;
      privateContext = this.durableRuntime?.probeModelContext(taskId, work, toolContextKey);
      return this.reasoner.proposeProbes({
      request: effectiveTaskRequest(task, this.store.state),
      uncovered,
      providers: PROVIDER_IDS,
      strategies: STRATEGY_IDS,
      contextHints: correlated.slice(0, 5).map(document => `${document.title} (#${document.id})`),
      planningContext: this.durableRuntime?.planningContext(taskId) || null,
      externalTools: this.externalTools?.({
        taskId,
        isCurrent: () => this.#reasoningWorkIsCurrent(taskId, work),
        onCall: call => {
          if (this.durableRuntime && !this.#reasoningWorkIsCurrent(taskId, work)) return;
          this.store.mutate(state => {
            const current = state.tasks[taskId];
            if (!current) return;
            current.mcpCalls = [...(current.mcpCalls || []), call].slice(-20);
            record(state, 'mcp_tool', `MCP ${call.serverId} · ${call.tool}: ${call.status}.`, taskId);
          });
          this.changed();
        }
      }) || [],
      ...(this.reasoner.id === 'pi' ? { wrapReadTools: this.durableRuntime ? tools => this.durableRuntime.wrapReadTools(tools, taskId, { provider: 'document_store' }) : null, documents: () => {
        const current = this.store.state.tasks[taskId];
        if (!current || isSettled(current) || !this.#reasoningWorkIsCurrent(taskId, work) || planSignature(effectiveTaskRequest(current, this.store.state)) !== plan.signature) return [];
        return rankCandidates(current.request, Object.fromEntries(Object.entries(this.store.state.documents)
          .filter(([id, document]) => documentAvailable(document) && !this.#documentExcludedByFeedback(current, id)))).ranked.slice(0, 8).map(entry => entry.document);
      } } : {})
    }, reasoningKey, privateContext || this.durableRuntime?.modelAccountingContext({ taskId }));
    }).then(proposals => {
      const current = this.store.state.tasks[taskId];
      if (!this.#reasoningWorkIsCurrent(taskId, work) || !current || isSettled(current) || planSignature(effectiveTaskRequest(current, this.store.state)) !== plan.signature) return;
      if (privateContext && !Array.isArray(proposals)) {
        if (this.durableRuntime.modelCommits.hasInvocation(privateContext)) this.durableRuntime.modelCommits.reject(privateContext, 'invalid_probe_final');
        throw new Error('The model did not return a valid probe array.');
      }
      if (!proposals?.length) {
        commit(state => {
          state.tasks[taskId].reasoningAttemptedFor = plan.signature;
          state.tasks[taskId].mcpInvestigatedFor = toolContextKey;
          state.tasks[taskId].reasoningWork = { ...work, status: 'complete', updatedAt: stamp(), detail: 'The model proposed no usable probes.' };
          state.tasks[taskId].reasoning = {
            status: 'no_proposal', at: stamp(), detail: 'The model proposed no usable probes.',
            ...(this.reasoner.runSummary ? { runtime: this.reasoner.runSummary(reasoningKey) } : {})
          };
          record(state, 'reasoning', 'The model proposed no additional probes; the deterministic plan stands.', taskId);
        });
        return;
      }
      const merged = applyModelProposals(plan, proposals, effectiveTaskRequest(task, this.store.state));
      commit(state => {
        state.tasks[taskId].reasoningAttemptedFor = plan.signature;
        state.tasks[taskId].mcpInvestigatedFor = toolContextKey;
        state.tasks[taskId].reasoningPlan = checkpointPlan(merged);
        state.tasks[taskId].reasoningWork = { ...work, status: 'complete', updatedAt: stamp() };
        state.tasks[taskId].reasoning = {
          status: merged.rejected.length ? 'partial' : 'ok',
          ...(this.reasoner.runSummary ? { runtime: this.reasoner.runSummary(reasoningKey) } : {}),
          at: stamp(),
          accepted: merged.specs.filter(spec => spec.origin === 'model').length,
          rejected: merged.rejected
        };
        record(state, 'reasoning',
          `Model proposed ${proposals.length} probe(s): ${merged.specs.filter(spec => spec.origin === 'model').length} accepted, ${merged.rejected.length} rejected.`,
          taskId);
      });
      // Force a re-assessment so the recorded plan, including any rejected
      // proposals, is reflected even when the accepted specs did not change.
      this.assess(taskId, null, { force: true });
      this.changed();
    }).catch(error => {
      // A reasoning failure is recorded as a reasoning failure. It is never a
      // statement about the work itself.
      const budgetExhausted = error.code === 'REASONING_BUDGET';
      if (!this.#reasoningWorkIsCurrent(taskId, work)) return;
      this.store.mutate(state => {
        const current = state.tasks[taskId];
        if (!current) return;
        if (current.reasoningWork?.key === work.key && current.reasoningWork?.attempts === work.attempts) {
          current.reasoningWork = { ...current.reasoningWork, status: 'failed', lastError: modelFailureDetail(error), updatedAt: stamp(), ...reasoningFailure(error, work) };
        }
        current.reasoning = {
          status: isModelBudgetExhausted(error) ? 'budget_deferred' : 'failed',
          ...(this.reasoner.runSummary ? { runtime: this.reasoner.runSummary(reasoningKey) } : {}),
          at: stamp(),
          detail: modelFailureDetail(error),
          budgetExhausted
        };
        record(state, isModelBudgetExhausted(error) ? 'reasoning_deferred' : 'reasoning_failure',
          isModelBudgetExhausted(error) ? modelFailureDetail(error) : `Model reasoning did not complete (${error.message}). The deterministic plan was used; this says nothing about whether the work is done.`,
          taskId);
      }, this.durableRuntime?.reasoningFailureCommitOptions(error, work.durableFence, { nativeModelFailure: Boolean(privateContext) }));
      this.changed();
    });
    this.pendingReasoning.set(work.key, pending);
    const cleanup = () => { if (this.pendingReasoning.get(work.key) === pending) this.pendingReasoning.delete(work.key); this.pruneReasoningBudget(); };
    pending.then(cleanup, cleanup);
    this.#track(pending);
    return true;
  }

  /** Newly authorized tools investigate active work once, without resending
   * actions or changing completion evidence. Existing in-flight plans drain. */
  investigateWithTools() {
    if (!this.externalTools?.({ isCurrent: () => false })?.length) return;
    for (const task of Object.values(this.store.state.tasks)) {
      if (isSettled(task) || !task.request || task.action || task.reasoningWork?.status === 'running') continue;
      this.#maybeProposeProbes(task.id);
    }
  }

  documentsForTask(taskId) {
    const task = this.store.state.tasks[taskId];
    if (!task || task.privacyInvalidated || task.control?.paused || isSettled(task)) return [];
    const documents = Object.fromEntries(Object.entries(this.store.state.documents).filter(([id, document]) => documentAvailable(document)
      && !this.durableRuntime?.privacy.permissionRevoked(document.source) && !this.#documentExcludedByFeedback(task, id)));
    const direct = documents[task.documentId] || documents[task.request?.source?.id];
    const ranked = rankCandidates(effectiveTaskRequest(task, this.store.state), documents).ranked.map(entry => entry.document);
    return [...new Map([...(direct ? [direct] : []), ...ranked].map(document => [document.id, document])).values()].slice(0, 8);
  }

  #maybeInvestigateNativeTask(taskId, { resume = false } = {}) {
    const task = this.store.state.tasks[taskId];
    if (!task || isSettled(task) || !this.reasoner.available?.() || !this.reasoner.investigateTask || !this.externalTools) return false;
    const names = this.externalTools({ isCurrent: () => false }).map(tool => tool.name).sort();
    if (!names.length) return false;
    const directions = task.guidance ? [task.guidance.text] : matchingTaskMemories(task, this.store.state).map(memory => memory.text);
    const signature = createHash('sha256').update(JSON.stringify([task.subject, task.externalSource, task.guidance?.id, directions, names, ...(this.durableRuntime ? [task.inputVersion, this.durableRuntime.database.get('context_version')] : [])])).digest('hex');
    if (task.mcpInvestigation?.signature === signature) return false;
    const begun = this.#beginReasoningWork(taskId, 'mcp_context', signature, { resume });
    if (!begun.started) return false;
    const work = begun.work;
    const externalTools = this.externalTools({ taskId, isCurrent: () => this.#reasoningWorkIsCurrent(taskId, work), onCall: call => {
      if (this.durableRuntime && !this.#reasoningWorkIsCurrent(taskId, work)) return;
      this.store.mutate(state => {
        const current = state.tasks[taskId]; if (!current) return;
        current.mcpCalls = [...(current.mcpCalls || []), call].slice(-20);
        record(state, 'mcp_tool', `MCP ${call.serverId} · ${call.tool}: ${call.status}.`, taskId);
      }); this.changed();
    } });
    let privateContext = null;
    const pending = Promise.resolve().then(() => {
      if (!this.#reasoningWorkIsCurrent(taskId, work)) return '';
      privateContext = this.durableRuntime?.taskModelContext(taskId, work, { stage: 'planning',
        catalogVersion: createHash('sha256').update(JSON.stringify({ kind: 'investigation', names })).digest('hex') });
      return this.reasoner.investigateTask({ task, directions, externalTools, planningContext: this.durableRuntime?.planningContext(taskId) || null }, `${work.key}:attempt:${work.attempts}`, privateContext || this.durableRuntime?.modelAccountingContext({ taskId }));
    }).then(nextStep => {
      if (!this.#reasoningWorkIsCurrent(taskId, work)) return;
      if (privateContext && (typeof nextStep !== 'string' || !nextStep.trim())) {
        if (this.durableRuntime.modelCommits.hasInvocation(privateContext)) this.durableRuntime.modelCommits.reject(privateContext, 'invalid_investigation_final');
        throw new Error('The model did not return a valid investigation suggestion.');
      }
      const commit = privateContext && this.durableRuntime.modelCommits.hasInvocation(privateContext)
        ? mutation => this.durableRuntime.modelCommits.commit(privateContext, mutation) : mutation => this.store.mutate(mutation);
      commit(state => {
        const current = state.tasks[taskId];
        current.mcpInvestigation = { signature, nextStep: String(nextStep || '').slice(0, 600), at: stamp() };
        current.reasoningWork = { ...work, status: 'complete', updatedAt: stamp() };
        current.reasoning = { status: 'ok', at: stamp() };
        record(state, 'mcp_investigation', 'Prepared a read-only investigation suggestion; source ownership and task completion are unchanged.', taskId);
      }); this.changed();
    }).catch(error => {
      if (!this.#reasoningWorkIsCurrent(taskId, work)) return;
      this.store.mutate(state => {
        const current = state.tasks[taskId];
        current.reasoningWork = { ...work, status: 'failed', updatedAt: stamp(), lastError: modelFailureDetail(error), ...reasoningFailure(error, work) };
        current.reasoning = { status: isModelBudgetExhausted(error) ? 'budget_deferred' : 'failed', at: stamp(), detail: modelFailureDetail(error) };
        record(state, isModelBudgetExhausted(error) ? 'reasoning_deferred' : 'reasoning_failure',
          isModelBudgetExhausted(error) ? modelFailureDetail(error) : 'MCP investigation failed. No outcome or completion was inferred.', taskId);
      }, this.durableRuntime?.reasoningFailureCommitOptions(error, work.durableFence, { nativeModelFailure: Boolean(privateContext) })); this.changed();
    });
    this.pendingReasoning.set(work.key, pending);
    const cleanup = () => { if (this.pendingReasoning.get(work.key) === pending) this.pendingReasoning.delete(work.key); this.pruneReasoningBudget(); };
    pending.then(cleanup, cleanup);
    this.#track(pending); return true;
  }

  // ---------------------------------------------------------------- assessment

  /** The date a probe actually found, used as the freshness comparison input. */
  #runDateEvidence(criteria) {
    return criteria.find(item => item.id === 'as_of_date' && item.date)?.date ||
      criteria.find(item => item.id === 'run_date')?.evidence?.[0]?.excerpt ||
      criteria.find(item => item.date)?.date || null;
  }

  assess(taskId, eventId = null, { force = false, allowAutomation = true } = {}) {
    const task = this.store.state.tasks[taskId];
    if (task?.kind === 'standing_intent' && this.durableRuntime) { this.durableRuntime.scheduleTask(taskId, `standing_source:${eventId || 'recheck'}`); return; }
    if (this.durableRuntime?.tasks.hasPendingSemantic(taskId)) return;
    if (!task || isSettled(task) || isSourceFollowTask(task)) return;
    const state = this.store.state;

    const feedbackExcluded = [];
    const assessmentDocuments = Object.fromEntries(Object.entries(state.documents).filter(([id, entry]) => {
      if (!documentAvailable(entry)) return false;
      if (this.#documentExcludedByFeedback(task, id)) {
        feedbackExcluded.push(id);
        return false;
      }
      return true;
    }));
    const { ranked, best, ambiguous, contenders, rejected } = rankCandidates(
      task.request,
      // An unavailable or explicitly corrected association is not current
      // evidence. Filtering here covers assessment, cross-checks and ambiguity.
      assessmentDocuments
    );
    const document = best?.document || null;
    const plan = this.#planFor(task);
    const context = {
      documents: document ? [document] : [],
      runRecords: state.runRecords || {},
      subjectEntity: task.request.subjectEntity
    };
    const scan = assessPlan(plan, context);
    const rawCriteria = scan.criteria;
    // A document whose identity contradicts the request is surfaced rather than
    // silently dropped, so "why was my report not used?" has a visible answer.
    const unavailable = task.documentId && state.documents[task.documentId] && !documentAvailable(state.documents[task.documentId])
      ? state.documents[task.documentId]
      : null;
    const observations = [
      ...scan.observations,
      ...(task.resumedEvidence || []).map(item => ({
        id: `resumed_quote:${item.messageId || item.eventId}`,
        detail: `The missing quote arrived: ${item.quote}`,
        quote: item.quote,
        eventId: item.eventId || null
      })),
      ...(unavailable ? [{
        id: `unavailable_document:${unavailable.id}`,
        detail: `Document ${unavailable.id} is no longer available (${unavailable.unavailableReason || 'unknown reason'}); it is not used as current evidence.`
      }] : []),
      ...rejected.map(entry => ({
        id: `excluded_document:${entry.documentId}`,
        detail: `Document ${entry.documentId} was not used: ${entry.contradictions.map(contradiction => contradiction.detail).join(' ')}`
      })),
      ...feedbackExcluded.map(documentId => ({
        id: `feedback_excluded_document:${documentId}`,
        detail: `Document ${documentId} was excluded from this request by an active, scoped user correction.`
      }))
    ];

    // Freshness input: the date a probe actually extracted, preferring the
    // dedicated as-of criterion, then any other probe that found a date.
    const runDateEvidence = this.#runDateEvidence(rawCriteria);
    const freshness = document
      ? determineFreshness({ document, documentRunDate: runDateEvidence, runRecords: state.runRecords || {}, request: task.request })
      : { status: 'unverified', reason: 'No matching document has been observed yet.', evidence: [], newestRun: null, documentRunDate: null, unknowns: [] };

    const signature = evidenceSignature({
      request: requestRevisionSignature(task.request),
      primaryModelReviewed: this.reasoner.preferModelInterpretation ? !this.#primaryReviewMissing(task) : null,
      documentId: document?.id || null,
      version: document?.version ?? null,
      runs: relevantRuns(state.runRecords || {}, task.request.subjectEntity)
        .map(item => ({ id: item.id, label: item.label, subjectEntity: item.subjectEntity, completedAt: item.completedAt, metrics: item.metrics || null }))
        .sort((left, right) => String(left.id).localeCompare(String(right.id))),
      probes: plan.specs.map(spec => ({
        id: spec.id,
        criterionId: spec.criterionId,
        provider: spec.provider,
        strategies: spec.strategies,
        builtinProbe: spec.builtinProbe || null,
        constraints: spec.constraints,
        requiredKeywords: spec.requiredKeywords || [],
        requiredAnyKeywords: spec.requiredAnyKeywords || [],
        keywords: spec.keywords || [],
        coverage: Boolean(spec.coverage),
        origin: spec.origin
      })),
      unverifiable: plan.unverifiable.map(item => ({ text: item.text, reason: item.reason })),
      feedbackExcluded: feedbackExcluded.sort(),
      ...(plan.restoreBlocked ? { planValidity: 'blocked' } : {}),
      ...(task.resumedEvidence?.length ? { resumedQuotes: task.resumedEvidence.map(item => [item.messageId || null, item.quote || null]) } : {}),
      // The competing sources and their versions are part of what this
      // assessment depends on: a revision of a runner-up can change the
      // verification outcome even when the chosen document is untouched.
      sources: ranked.slice(0, 1 + CROSS_CHECK_LIMIT).map(entry => `${entry.document.id}@${entry.document.version ?? 0}`),
      ambiguous: ambiguous ? contenders : null
    });
    if (!force && task.assessment && task.evidence?.signature === signature) return; // no new evidence

    // Verification depth scales with what could go wrong. One
    // plausible document gets the baseline checks; a competing plausible source
    // is checked independently, so agreement is corroboration and disagreement
    // stops the work instead of being averaged away. The decision is recomputed
    // from current state on every assessment: a runner-up that stops matching —
    // or a new one that appears — raises or lowers the depth on the next pass.
    const verification = chooseVerificationDepth({ ranked, ambiguous });
    const performed = [];
    const crossResults = [];
    for (const entry of verification.crossCheck) {
      const contenderScan = assessPlan(plan, {
        runRecords: state.runRecords || {},
        subjectEntity: task.request.subjectEntity,
        documents: [entry.document]
      });
      const results = compareAcrossSources({
        bestCriteria: rawCriteria,
        contenderCriteria: contenderScan.criteria,
        contenderDocument: entry.document,
        bestDocumentDate: runDateEvidence,
        contenderDocumentDate: this.#runDateEvidence(contenderScan.criteria)
      });
      for (const result of results) {
        performed.push({
          documentId: entry.document.id,
          documentVersion: entry.document.version ?? null,
          criterionId: result.criterionId,
          outcome: result.outcome
        });
        crossResults.push(result);
        // Corroborations and superseded readings are recorded next to the
        // evidence they bear on; disagreements block through the criterion.
        if (result.outcome === 'corroborated' || result.outcome === 'superseded' || result.outcome === 'internal_conflict') {
          observations.push({ id: `cross_source:${entry.document.id}:${result.criterionId}`, detail: result.detail });
        }
      }
    }
    const criteria = applySourceConflicts(rawCriteria, crossResults);

    const claims = (task.request.impliedClaims || []).map(item => {
      const supported = item.requiresFreshness ? freshness.status === 'verified' : true;
      return claim({
        id: item.id,
        text: item.text,
        supported,
        basis: supported ? freshness.evidence : [],
        note: supported ? null : freshness.reason,
        forbiddenPattern: item.forbiddenPattern
      });
    });

    // Unknowns come from criteria that could not be settled, plus freshness.
    const unknowns = [
      ...(freshness.unknowns || []),
      ...criteria.filter(item => item.status === 'unknown' || item.status === 'blocked').map(item => unknownItem({
        id: `unverifiable:${item.id}`,
        question: `Does the deliverable satisfy “${item.label}”?`,
        reason: item.note || 'This criterion could not be settled from the available evidence.',
        whatWouldResolveIt: item.whatWouldResolveIt || 'Add the missing content, or have a person confirm it.'
      })),
      ...plan.unverifiable.map(item => unknownItem({
        id: `unverifiable:${item.text}`,
        question: `Does the deliverable satisfy “${item.text}”?`,
        reason: item.reason,
        whatWouldResolveIt: 'Add a verification probe for this content type, or have a person confirm it.'
      }))
    ];

    const conflicts = [
      ...(ambiguous ? [{
        id: 'ambiguous_document',
        detail: `More than one document matches this request equally well: ${contenders.join(', ')}.`,
        contenders
      }] : []),
      ...criteria.filter(item => item.status === 'conflicting').map(item => ({
        id: `conflicting:${item.id}`,
        detail: item.note || `Evidence for “${item.label}” contradicts itself.`
      }))
    ];

    const freshnessBlockers = [];
    if (freshness.status === 'stale' || freshness.status === 'contradictory') {
      freshnessBlockers.push({ id: 'stale_evidence', detail: freshness.reason });
    }
    if (ambiguous) freshnessBlockers.push({ id: 'ambiguous_document', detail: `Ambiguous document match: ${contenders.join(', ')}.` });
    if (!document) freshnessBlockers.push({ id: 'no_document', detail: 'No document with an identity link to this request has been observed.' });
    if (['local_files', 'apple_notes', 'apple_calendar', 'apple_contacts'].includes(document?.source)) {
      const detail = 'This document is only available on this computer. A shareable document is required before preparing an external delivery.';
      freshnessBlockers.push({ id: 'local_document_not_shared', detail });
      unknowns.push(unknownItem({ id: 'local_document_not_shared', question: 'How will the recipient access this document?', reason: detail,
        whatWouldResolveIt: 'Connect a shared document source. Local viewing links cannot be delivered to an external recipient.' }));
    }

    // A plan that dropped requirements cannot be complete: the work would be
    // judged against a subset of what was asked for, and the user would never
    // learn that the rest was never checked.
    const truncatedBlockers = (plan.truncated || []).map(item => ({
      id: `truncated:${item.criterionId}`,
      detail: `The plan exceeded its probe limit, so “${item.criterionLabel}” was never checked.`
    }));
    const completion = completionFromCriteria(criteria, { blockers: [...freshnessBlockers, ...truncatedBlockers] });
    const complete = completion.complete && !this.#primaryReviewMissing(task);
    const missing = missingLabels(criteria);

    if (!criteria.length && document) {
      unknowns.push(unknownItem({
        id: 'no_verifiable_criteria',
        question: `Does the ${task.request.deliverable} satisfy the request?`,
        reason: 'No requested content could be mapped to a verification probe, so nothing can be confirmed.',
        whatWouldResolveIt: 'Add a probe for the requested content type, or have a person confirm the deliverable.'
      }));
    }

    const documents = best ? [{
      documentId: document.id,
      title: document.title,
      version: document.version,
      modifiedAt: document.modifiedAt,
      url: document.url,
      source: document.source,
      correlationScore: best.match.score,
      correlationReasons: best.match.reasons,
      identitySignals: best.match.identitySignals,
      topicalSignals: best.match.topicalSignals
    }] : [];

    this.store.mutate(current => {
      const target = current.tasks[taskId];
      // Deriving the old signature also migrates legacy records without moving their clock.
      const previousProgress = target.progress?.semanticSignature || progressSignature(target);
      target.documentId = document?.id || null;
      target.updatedAt = stamp();
      target.reason = null;
      target.evidence = {
        signature,
        request: { source: task.request.source, intent: task.request.intent, deliverable: task.request.deliverable, subjectEntity: task.request.subjectEntity, deadline: task.request.deadline, requiredContent: task.request.requiredContent, qualifiers: task.request.qualifiers || [] },
        documents,
        criteria,
        observations,
        plan: {
          reasoning: plan.reasoning,
          degraded: plan.degraded,
          specs: plan.specs.map(spec => ({
            id: spec.id,
            criterionId: spec.criterionId, criterionLabel: spec.criterionLabel, concept: spec.concept,
            // `builtinProbe` records how a spec executes: a built-in probe carries
            // one and no strategies, a derived or model probe carries strategies.
            provider: spec.provider, strategies: spec.strategies, builtinProbe: spec.builtinProbe ?? null,
            origin: spec.origin,
            justification: spec.justification, justificationSource: spec.justificationSource ?? null,
            justified: spec.justified,
            expectedEvidence: spec.expectedEvidence, constraints: spec.constraints,
            requiredKeywords: spec.requiredKeywords || [], requiredAnyKeywords: spec.requiredAnyKeywords || [],
            coverage: Boolean(spec.coverage),
            keywords: spec.keywords.slice(0, 8)
          })),
          rejected: plan.rejected,
          unverifiable: plan.unverifiable
        },
        freshness: { status: freshness.status, reason: freshness.reason, documentRunDate: freshness.documentRunDate, newestRun: freshness.newestRun?.id || null, evidence: freshness.evidence },
        claims,
        unknowns,
        conflicts,
        completion,
        interpretation: task.request.interpretedBy,
        reasoning: target.reasoning || { status: plan.degraded ? 'deterministic' : 'ok', at: stamp() }
      };
      const semanticSignature = progressSignature(target);
      target.progress = {
        signature,
        semanticSignature,
        at: target.progress && previousProgress === semanticSignature ? target.progress.at : stamp()
      };
      // Becoming ready is itself progress: the approval clock starts here, not at
      // the last evidence change, or a task would be "overdue for approval" the
      // instant it arrived.
      if (complete && !target.readySince) target.readySince = stamp();
      if (!complete) delete target.readySince;
      // How much verification this assessment warranted, why, and what was
      // actually performed. Replaced on every assessment, never accumulated:
      // a repeated check cannot manufacture a second corroboration, and a
      // depth that no longer applies disappears together with its basis.
      target.verification = {
        depth: verification.depth,
        basis: verification.basis,
        checkedDocuments: verification.crossCheck.map(entry => entry.document.id),
        performed,
        at: stamp()
      };
      target.assessment = {
        checkedAt: stamp(),
        documentId: document?.id || null,
        documentVersion: document?.version ?? null,
        correlationScore: best?.match.score || 0,
        correlationReasons: best?.match.reasons || [],
        complete,
        missing,
        evidence: [...criteriaToHumanStrings(criteria), ...(document ? [`Document link: ${document.url}`] : [])],
        confidence: complete ? 'strong_field_evidence' : document ? 'incomplete_field_evidence' : 'insufficient_evidence',
        caveat: freshness.status === 'verified' ? null : freshness.reason,
        freshness: { status: freshness.status, reason: freshness.reason, documentRunDate: freshness.documentRunDate, newestRun: freshness.newestRun?.id || null },
        claims: claims.map(item => ({ id: item.id, text: item.text, supported: item.supported, note: item.note })),
        unknowns: unknowns.map(item => ({ id: item.id, question: item.question, reason: item.reason })),
        conflicts,
        criteria: criteria.map(item => ({ id: item.id, label: item.label, status: item.status, strength: item.strength || null, origin: item.probe?.origin || null })),
        planReasoning: plan.reasoning,
        completion,
        interpretation: task.request.interpretedBy
      };
      if (complete) {
        if (target.draft?.userEdited) {
          const currentDraft = target.draft.documentId === document.id && target.draft.documentVersion === document.version
            && Number(target.draft.requestVersion || 1) === Number(target.commitment?.revision || 1);
          target.userDraftStale = !currentDraft;
          target.status = currentDraft ? 'ready_for_approval' : 'waiting_for_information';
          target.reason = currentDraft ? 'Your edited draft is preserved for your review.' : 'Your edited draft is preserved; review the changed evidence before updating it.';
        } else {
          const nextDraft = this.#buildDraft(target, document, criteria, freshness, claims);
          // Reassessment stamps a new preparedAt even when the reply is unchanged.
          // Replacing the object would cancel a draft already queued for a destination.
          target.draft = samePreparedReply(target.draft, nextDraft) ? target.draft : nextDraft;
          target.status = 'ready_for_approval';
          record(current, 'preparation',
            `Satisfied all ${criteria.length} criterion/criteria in ${document.title} with direct evidence; prepared a reply for approval. Nothing was sent.`,
            taskId, eventId);
        }
      } else {
        if (target.draft?.userEdited) { target.userDraftStale = true; target.reason = 'Your edited draft is preserved while the evidence is rechecked.'; }
        else target.draft = null;
        target.status = this.#primaryReviewMissing(target) && target.reasoningWork?.status === 'running' ? 'investigating' : 'waiting_for_information';
        const why = [
          missing.length ? `not satisfied: ${missing.join('; ')}` : null,
          freshnessBlockers.length ? freshnessBlockers.map(blocker => blocker.detail).join(' · ') : null,
          plan.unverifiable.length ? `cannot verify: ${plan.unverifiable.map(item => item.text).join('; ')}` : null
        ].filter(Boolean).join(' · ');
        record(current, 'assessment', `Checked ${task.request.subjectEntity}: ${why || completion.reason}`, taskId, eventId);
      }
      this.#stampFollowThrough(target, current, stamp(), { unavailableDocument: Boolean(unavailable) });
    });

    this.#addTrace(traceEntry({
      stage: 'assessment', taskId, eventId,
      input: {
        documentId: document?.id || null,
        documentVersion: document?.version ?? null,
        evidenceSignature: signature,
        planSignature: plan.signature,
        verification: {
          depth: verification.depth,
          basis: verification.basis.map(item => item.code),
          crossCheck: performed.map(item => `${item.documentId}:${item.criterionId}:${item.outcome}`)
        }
      },
      evidence: {
        satisfied: criteria.filter(item => item.status === 'satisfied').map(item => item.id),
        unsatisfied: criteria.filter(item => item.status !== 'satisfied').map(item => item.id),
        freshness: freshness.status,
        conflicts: conflicts.map(item => item.id),
        unknowns: unknowns.map(item => item.id)
      },
      reasoning: {
        interpretation: task.request.interpretedBy,
        planReasoning: plan.reasoning,
        degraded: plan.degraded,
        specs: plan.specs.map(item => item.criterionId),
        unverifiable: plan.unverifiable.map(item => item.text)
      },
      outcome: { complete, missing, status: complete ? 'ready_for_approval' : 'waiting_for_information' }
    }));

    // A stated, clearly scoped pre-authorisation for a repeated flow lets
    // the work run without a fresh click. With no such grant nothing changes.
    const grant = complete
      ? grantFor(this.store.state.calibrations || {}, { entity: task.request.subjectEntity, deliverable: task.request.deliverable })
      : null;
    this.#refreshAttention();
    // A standing grant is still an external write. Shadow mode never starts it,
    // and strengthened verification is exactly the uncertainty a grant cannot
    // cover: a competing source could contradict the draft, so the action needs
    // a fresh approval even though the user pre-authorised this flow.
    const activation = this.durableRuntime?.activationFor(this.store.state.tasks[taskId]);
    if (allowAutomation && grant && !this.policy.shadow && !this.store.state.tasks[taskId]?.sourceUnavailable && verification.depth !== 'enhanced' && this.#roleAllowsAutomaticWrite(this.store.state.tasks[taskId]) && (!activation || activation.activate && !activation.requiresReview)) this.#runPreAuthorized(taskId, grant);
    this.changed();
  }

  #roleAllowsAutomaticWrite(task) {
    const origin = this.store.state.events.find(event => event.type === 'email.received' && event.payload?.id === task?.sourceEmailId);
    if (!task?.sourceEmailId) return true;
    // Legacy simulation fixtures predate recipient metadata. Real messages
    // without grounded attribution require an individual approval.
    if (!origin?.meta?.principalRole && origin?.source === 'simulated') return true;
    return origin?.meta?.principalRole === 'DIRECT_ACTOR';
  }

  #providerForTask(task) {
    if (!this.provider.forSource) return this.provider;
    const message = this.store.state.inbox.find(item => item.id === task?.sourceEmailId);
    const origin = this.store.state.events.find(event => event.payload?.id === task?.sourceEmailId);
    return this.provider.forSource(task?.sourceConnectorId || message?.connectorId || origin?.connectorId || task?.request?.source?.connectorId);
  }

  /**
   * Build the outbound draft from supported claims only.
   *
   * Unsupported claims are withheld and recorded, so the reply can never assert
   * something the evidence does not support.
   */
  #buildDraft(task, document, criteria, freshness, claims) {
    const provider = this.#providerForTask(task);
    const link = resolveDocumentLink(document, this.baseUrl);
    const unsupported = claims.filter(item => !item.supported);
    const runDate = freshness.documentRunDate || criteria.find(item => item.id === 'run_date')?.evidence?.[0]?.excerpt || null;
    // The reply carries the verified findings themselves. The criterion labels
    // remain available to the interface as `satisfiedCriteria`, but a recipient
    // cannot read them, and they are not the message.
    const findings = uniqueFindings(criteria);
    const recipientName = (task.request.source.to || 'User').split('@')[0].replace(/^./, character => character.toUpperCase());
    const body = composeReplyBody({
      subjectEntity: task.request.subjectEntity,
      deliverable: task.request.deliverable,
      findings,
      runDate,
      freshnessStatus: freshness.status,
      documentUrl: link,
      simulationOnly: document.source === 'simulated',
      recipientName
    });

    return {
      to: task.sender,
      subject: `Re: ${task.sourceEmailId ? this.store.state.inbox.find(item => item.id === task.sourceEmailId)?.subject || task.subject : task.subject}`,
      body,
      documentUrl: link,
      documentVersion: document.version,
      documentId: document.id,
      requestVersion: Number(task.commitment?.revision || 1),
      providerKind: provider.kind,
      live: Boolean(provider.live),
      canSend: provider.canSend !== false,
      preparedAt: stamp(),
      claims: claims.map(item => ({ id: item.id, text: item.text, supported: item.supported })),
      withheldClaims: unsupported.map(item => ({ id: item.id, text: item.text, reason: item.note })),
      satisfiedCriteria: criteria.filter(item => item.status === 'satisfied').map(item => item.label),
      statedFindings: findings.map(finding => ({ criterionId: finding.criterionId, value: finding.value })),
      simulationOnly: document.source === 'simulated'
    };
  }

  // ---------------------------------------------------------------- actions

  #requireTask(taskId) {
    const task = this.store.state.tasks[taskId];
    if (!task) throw new Error('Unknown task');
    return task;
  }

  /**
   * Approve a prepared action.
   *
   * Completeness is re-derived from the document as it exists now, so a stale
   * draft can never be sent, and the permission policy is consulted before any
   * external effect.
   */
  approve(taskId, options = {}) {
    const task = this.#requireTask(taskId);
    if (this.durableRuntime?.tasks.hasPendingSemantic(taskId)) throw Object.assign(new Error('A new source update must be interpreted before this action can be approved.'), { code: 'REVIEW_REQUIRED' });
    if (task.control?.paused) throw new Error('This task is paused. Resume it before sending.');
    const provider = this.#providerForTask(task);
    if (this.#primaryReviewMissing(task)) throw new Error('Model interpretation is not verified yet. Wait for reasoning or retry the failed model request.');
    if (task.status !== 'ready_for_approval' || !task.draft) throw new Error('Task is not ready for approval');
    if (task.sourceUnavailable) throw Object.assign(new Error('The source message is no longer available. Review the request before sending.'), { code: 'SOURCE_UNAVAILABLE' });
    if (Object.hasOwn(options, 'reviewToken') && options.reviewToken !== draftReviewToken(task)) {
      const error = new Error('The prepared reply changed. Review the updated reply before sending.');
      error.code = 'REVIEW_CHANGED';
      throw error;
    }
    if (Number(task.draft.requestVersion || 1) !== Number(task.commitment?.revision || 1) || (task.commitment?.status && task.commitment.status !== 'active')) {
      this.assess(taskId, null, { force: true, allowAutomation: false });
      throw new Error('The request changed; the draft must be reviewed again');
    }
    const storedDocument = this.store.state.documents[task.documentId];
    const document = documentAvailable(storedDocument) ? storedDocument : null;
    // Re-derive completeness from the document as it exists now, using the same
    // plan that produced the draft, so a stale draft can never be sent. The
    // freshness comparison is re-run too: evidence that went stale after the
    // draft was prepared must not be sent as if it were current.
    const plan = this.#planFor(task);
    const recheck = document
      ? assessPlan(plan, { documents: [document], runRecords: this.store.state.runRecords || {}, subjectEntity: task.request.subjectEntity })
      : { criteria: [] };
    const freshness = document
      ? determineFreshness({
        document,
        documentRunDate: this.#runDateEvidence(recheck.criteria),
        runRecords: this.store.state.runRecords || {},
        request: task.request
      })
      : null;
    const staleNow = freshness && ['stale', 'contradictory'].includes(freshness.status);
    if (!document || document.version !== task.draft.documentVersion || !completionFromCriteria(recheck.criteria).complete || staleNow) {
      const reason = storedDocument && !documentAvailable(storedDocument)
        ? 'The document is no longer available; the draft must be reviewed again'
        : staleNow
          ? 'The evidence is no longer current; the draft must be reviewed again'
          : 'The document changed; the draft must be reviewed again';
      // A refusal is a decision too, and the reason must be on the record.
      this.#addTrace(traceEntry({
        stage: 'policy', taskId,
        input: { actionClass: 'execute_external', documentId: document?.id || null, documentVersion: document?.version ?? null, draftVersion: task.draft.documentVersion },
        policy: { permission: 'user_approved', decision: 'refused', reason },
        outcome: { status: 'not_executed' }
      }));
      this.assess(taskId);
      throw new Error(reason);
    }

    if (provider.live && !this.policy.shadow && provider.canSend === false) throw new PermissionDeniedError('Delivery is not enabled for this source. The reply remains available to copy.');
    const priorVerified = this.#verifiedPriorSend(task);
    if (priorVerified) return this.#completeVerifiedPrior(taskId, priorVerified, provider);
    const attested = task.lastLiveAttemptClass === 'user_attested_absent' && provider.live !== false;
    if (options.autonomyGrantId && attested) throw Object.assign(new Error('YOLO will not send a replacement after you confirmed the previous attempt is absent.'), { code: 'AUTHORIZATION_REQUIRED', status: 403, definitiveNoEffect: true });
    const sendAttempt = attested ? Number(task.sendAttempt || 1) + 1 : Number(task.sendAttempt || 1);
    const requestVersion = Number(task.commitment?.revision || 1);
    const actionVersion = Number(task.actionVersion || 0) + 1;
    const versionSuffix = (requestVersion > 1 ? `:r${requestVersion}` : '') + (this.durableRuntime ? `:i${task.inputVersion}` : '');
    const attemptSuffix = sendAttempt > 1 ? `:a${sendAttempt}` : '';
    const idempotencyKey = `send:${taskId}:${document.version}${versionSuffix}${attemptSuffix}`;
    const payload = {
      idempotencyKey,
      to: task.draft.to,
      subject: task.draft.subject,
      body: task.draft.body,
      documentUrl: task.draft.documentUrl,
      threadId: this.store.state.inbox.find(item => item.id === task.sourceEmailId)?.threadId || null
    };
    const effect = { type: 'email_reply', to: payload.to, documentId: task.documentId, bodyDigest: createHash('sha256').update(payload.body).digest('hex') };
    const resourceId = payload.threadId || `${payload.to}:${payload.subject}`;
    let decision;
    try {
      if (this.policy.shadow) this.policy.authorize({ actionClass: 'execute_external', taskId });
      const automatic = Boolean(options.autonomyGrantId);
      const lease = automatic ? this.autonomy.grants().find(item => item.id === options.autonomyGrantId) : null;
      const activation = this.durableRuntime?.activationFor?.(task);
      this.#assertCeiling(task, 'L4', {
        evidenceComplete: true,
        evidenceMissing: false,
        sourceWithdrawn: false,
        contradictory: false,
        approval: !automatic,
        validGrant: automatic && this.autonomy.valid(lease, taskId),
        requiresReview: automatic && Boolean(task.guidanceReviewRequired || (activation && (!activation.activate || activation.requiresReview))),
        forgedGrant: automatic && !this.autonomy.valid(lease, taskId),
        consequential: true,
        nextStep: 'consequential',
        proposedLevel: options.proposedLevel || task.reasoning?.proposedCeiling || null,
        paused: false
      });
      decision = this.toolGateway.decide({ phase: 'issue', origin: options.autonomyGrantId ? 'yolo' : 'approval', grantId: options.autonomyGrantId || null, taskId, provider, tool: 'send', actionFamily: 'email.send', resourceId, key: idempotencyKey, payload, effect });
    } catch (error) {
      if (error instanceof PermissionDeniedError) {
        this.#addTrace(traceEntry({
          stage: 'policy',
          taskId,
          input: { actionClass: 'execute_external', providerKind: provider.kind },
          policy: { permission: 'user_approved', decision: 'refused', reason: error.message },
          outcome: { status: 'not_executed' }
        }));
      }
      throw error;
    }

    const approval = {
      permission: decision.credential.kind === 'yolo' ? 'temporary_yolo' : 'user_approved',
      taskId,
      ...(decision.credential.kind === 'yolo' ? { grantId: decision.credential.id } : {}),
      approvedAt: stamp()
    };
    const action = {
      id: idempotencyKey,
      idempotencyKey,
      version: actionVersion,
      sendAttempt,
      commitmentRevision: requestVersion,
      ...(this.durableRuntime ? { inputVersion: task.inputVersion, privacyEpoch: task.privacyEpoch } : {}),
      actionClass: 'execute_external',
      authority: { kind: decision.credential.kind, id: decision.credential.id, version: decision.credential.version },
      ...approval,
      approvedAt: approval.approvedAt,
      status: 'executing',
      phase: 'approved',
      providerKind: provider.kind,
      live: Boolean(provider.live),
      receiptId: null
    };
    this.store.mutate(state => {
      state.tasks[taskId].status = 'verifying';
      state.tasks[taskId].actionVersion = actionVersion;
      state.tasks[taskId].action = action;
      delete state.tasks[taskId].autonomyError;
      record(state, 'approval', `${options.autonomyGrantId ? 'Temporary YOLO authorized' : 'User approved'} the reply. Checking the ${provider.kind} provider before and after sending.`, taskId);
      recordFollowThrough(state.tasks[taskId], {
        decision: 'continue',
        reason: 'The approved send is in verification. It is not closed until read-back succeeds.',
        ceiling: autonomyCeiling({ evidenceComplete: true, approval: !options.autonomyGrantId, validGrant: Boolean(options.autonomyGrantId), consequential: true, nextStep: 'consequential' }),
        at: stamp()
      });
      state.tasks[taskId].sendAttempt = sendAttempt;
      if (!options.autonomyGrantId) delete state.tasks[taskId].lastLiveAttemptClass;
    });
    this.#addTrace(traceEntry({
      stage: 'policy', taskId,
      input: { actionClass: 'execute_external', idempotencyKey: action.idempotencyKey, documentId: document.id, documentVersion: document.version },
      policy: { permission: approval.permission, grantId: approval.grantId || null, decision: 'allowed', reason: options.autonomyGrantId ? 'Active temporary user authorization.' : 'Explicit user approval present.' },
      outcome: { status: 'verifying' }
    }));
    this.changed();
    return this.execute(taskId, options);
  }

  /**
   * Ask the provider whether an action already took effect.
   *
   * A provider that cannot be reached is reported as an inconclusive outcome
   * with the underlying reason, never as "nothing happened" — that would risk a
   * duplicate external action.
   */
  #lookupSafely(idempotencyKey, options = {}, provider = this.provider) {
    const normalize = value => {
      if (value?.status === 'not_found') return this.durableRuntime?.normalizeLookup(idempotencyKey, provider, value) || value;
      if (value?.status === 'found' && typeof value.receipt?.id === 'string' && value.receipt.id.trim() &&
        (!value.receipt.idempotencyKey || value.receipt.idempotencyKey === idempotencyKey)) return value;
      return {
        status: 'unknown', receipt: null,
        detail: value?.status === 'unknown' && typeof value.detail === 'string' && value.detail.trim()
          ? value.detail
          : 'The provider cannot confirm whether this operation took effect. The outcome remains unknown; no automatic retry was attempted.'
      };
    };
    const failed = error => ({
      status: 'unknown',
      receipt: null,
      detail: `Could not confirm the outcome with the provider: ${error.message}. No automatic retry was attempted.`
    });
    let result;
    try {
      const savedReceipt = this.durableRuntime?.ledger.byKey(idempotencyKey)?.provider_receipt_id;
      result = this.toolGateway.read(signal => provider.lookup(idempotencyKey, { ...options, receiptId: options.receiptId || savedReceipt || null, signal }));
    } catch (error) {
      return failed(error);
    }
    if (result && typeof result.then === 'function') {
      return result.then(normalize, error => failed(error));
    }
    return normalize(result);
  }

  /**
   * Independently verify an acceptance receipt.
   *
   * A send response says the provider accepted the request. It does not say the
   * message exists. This reads the receipt back through the provider; anything
   * short of a definitive "found" must block, never complete.
   */
  #verifyReceiptSafely(receipt, provider = this.provider) {
    const failed = error => ({
      status: 'unknown',
      receipt: null,
      detail: `The send was accepted but could not be independently verified: ${error.message}`
    });
    const normalize = value => value?.status === 'found' && validReceipt(value.receipt || receipt, { key: receipt?.idempotencyKey, receiptId: receipt?.id })
      ? { ...value, receipt: value.receipt || receipt } : { status: 'unknown', receipt: null, detail: 'The provider did not verify this exact accepted operation.' };
    let result;
    try {
      if (typeof provider.verifyReceipt === 'function') {
        result = this.toolGateway.read(signal => provider.verifyReceipt(receipt, { signal }));
      } else if (typeof provider.lookup === 'function') {
        result = this.toolGateway.read(signal => provider.lookup(receipt?.idempotencyKey, { receiptId: receipt?.id, signal }));
      } else {
        return failed(new Error('the provider exposes no way to read the receipt back'));
      }
    } catch (error) {
      return failed(error);
    }
    if (result && typeof result.then === 'function') {
      return result.then(normalize, error => failed(error));
    }
    return normalize(result);
  }

  #actionIsCurrent(taskId, actionId) {
    const task = this.store.state.tasks[taskId];
    const action = task?.action;
    if (!task || !action || action.id !== actionId || action.status !== 'executing') return false;
    if (task.pendingCommitmentChange || ['withdrawn', 'withdrawn_pending_reconciliation'].includes(task.commitment?.status)) return false;
    const revision = Number(task.commitment?.revision || 1);
    if (Number(action.commitmentRevision || revision) !== revision) return false;
    if (Number(task.draft?.requestVersion || revision) !== revision) return false;
    return true;
  }

  /** Resolve a stale approved action only after the provider confirmed absence. */
  #finalizeSupersededAction(taskId, actionId) {
    let withdrawn = false;
    this.store.mutate(state => {
      const task = state.tasks[taskId];
      if (!task?.action || task.action.id !== actionId || !task.pendingCommitmentChange) return;
      const action = { ...task.action, status: 'superseded_before_send', resolvedAt: stamp(), resolution: 'provider_confirmed_absent' };
      task.actionHistory = task.actionHistory || [];
      task.actionHistory.push(action);
      if (task.actionHistory.length > 50) task.actionHistory.splice(0, task.actionHistory.length - 50);
      task.action = null;
      withdrawn = Boolean(task.pendingCommitmentChange.withdrawn);
      task.pendingCommitmentChange = null;
      task.reasoningPlan = null;
      task.updatedAt = stamp();
      if (withdrawn) {
        task.commitment.status = 'withdrawn';
        task.status = 'cancelled';
        task.reason = 'The request was withdrawn while the provider lookup was pending. The provider confirmed the old action was not sent; no further work will run.';
        record(state, 'request_withdrawal', task.reason, taskId);
      } else {
        task.commitment.status = 'active';
        task.status = 'newly_discovered';
        task.reason = 'The old approved action was confirmed absent and invalidated because the request changed. The revised request needs a new assessment and approval.';
        record(state, 'action_superseded', task.reason, taskId);
      }
    });
    if (!withdrawn) this.assess(taskId, null, { force: true, allowAutomation: false });
    else { this.#refreshAttention(); this.changed(); }
    return this.store.state.tasks[taskId];
  }

  #actionKey(taskId, action) {
    return JSON.stringify([taskId, action?.id, action?.version]);
  }

  #actionCanRecordResult(taskId, action) {
    const current = this.store.state.tasks[taskId]?.action;
    return Boolean(current && (!this.durableRuntime || this.durableRuntime.isCurrent(taskId, action.durableFence, { allowDirty: true })) && current.id === action.id && current.version === action.version &&
      !['verified_live', 'verified_simulated'].includes(current.status));
  }

  execute(taskId, options = {}) {
    if (this.store.state.tasks[taskId]?.control?.paused) throw new Error('This task is paused. Resume it before sending.');
    const task = this.#requireTask(taskId);
    if (!task.action) throw new Error('External action has no approval');
    const key = this.#actionKey(taskId, task.action);
    if (this.executingActions.has(key)) throw new Error('An execution for this approved action is already in progress.');
    this.executingActions.add(key);
    try {
      const result = this.#executeAction(taskId, options);
      if (result && typeof result.then === 'function') return result.finally(() => this.executingActions.delete(key));
      this.executingActions.delete(key);
      return result;
    } catch (error) { this.executingActions.delete(key); throw error; }
  }

  #executeAction(taskId, options = {}) {
    const task = this.#requireTask(taskId);
    if (!task.action) throw new Error('External action has no approval');
    const provider = this.#providerForTask(task);
    const payload = {
      idempotencyKey: task.action.idempotencyKey,
      to: task.draft?.to, subject: task.draft?.subject, body: task.draft?.body, documentUrl: task.draft?.documentUrl,
      threadId: this.store.state.inbox.find(item => item.id === task.sourceEmailId)?.threadId || null
    };
    const effect = { type: 'email_reply', to: payload.to, documentId: task.documentId, bodyDigest: createHash('sha256').update(String(payload.body || '')).digest('hex') };
    const resourceId = payload.threadId || `${payload.to}:${payload.subject}`;
    if (!this.policy.shadow) {
      const yolo = task.action?.permission === 'temporary_yolo';
      const lease = yolo ? this.autonomy.grants().find(item => item.id === task.action?.grantId) : null;
      const standing = task.action?.permission === 'pre_authorized'
        ? grantFor(this.store.state.calibrations || {}, { entity: task.request?.subjectEntity, deliverable: task.request?.deliverable })
        : null;
      this.#assertCeiling(task, 'L4', {
        evidenceComplete: task.assessment?.complete === true,
        evidenceMissing: task.assessment?.complete !== true,
        approval: task.action?.permission === 'user_approved',
        validGrant: (yolo && this.autonomy.valid(lease, taskId)) || standing?.value === 'allow',
        forgedGrant: yolo && !this.autonomy.valid(lease, taskId),
        consequential: true,
        nextStep: 'consequential',
        proposedLevel: options.proposedLevel || task.reasoning?.proposedCeiling || null
      });
    }
    // AuthorityGate.decide is the single authorization for this dispatch. It
    // reads the approval from this task's own action record, binds the action
    // to this taskId (an older action without one is not an approval granted
    // elsewhere), and runs the policy once. A separate policy call here would
    // authorize the same effect twice.
    this.toolGateway.decide({ phase: 'beforeDispatch', taskId, provider, tool: 'send', actionFamily: 'email.send', resourceId, key: task.action.idempotencyKey, payload, effect });
    if (provider.live === true && !this.durableRuntime) {
      this.store.mutate(state => {
        const current = state.tasks[taskId];
        current.actionHistory = [...(current.actionHistory || []), { ...current.action, status: 'withheld_before_dispatch' }].slice(-50);
        current.action = null;
        current.status = 'ready_for_approval';
        current.guidanceReviewRequired = true;
        current.reason = 'This live send needs the local workspace database before anything is sent.';
      });
      this.changed();
      return this.store.state.tasks[taskId];
    }

    const actionId = task.action.id;
    const actionIdentity = { id: actionId, version: task.action.version, ...(this.durableRuntime ? { durableFence: this.durableRuntime.capture(taskId) } : {}) };
    this.store.mutate(state => {
      const current = state.tasks[taskId];
      if (current?.action?.id === actionId) current.action.phase = 'lookup';
    });

    // Reconcile FIRST: a previous timeout may have occurred after acceptance.
    return this.#resolve(this.#lookupSafely(task.action.idempotencyKey, { receiptId: task.action.receiptId }, this.#providerForTask(task)), before => {
      if (!this.#actionCanRecordResult(taskId, actionIdentity)) return this.store.state.tasks[taskId];
      if (before.status === 'found') return this.#confirmFound(taskId, before.receipt);
      if (before.status === 'unknown') return this.uncertain(taskId, before.detail || 'The provider cannot confirm whether the message was accepted. No retry was attempted.');
      if (!this.#actionIsCurrent(taskId, actionId)) return this.#finalizeSupersededAction(taskId, actionId);
      this.store.mutate(state => {
        const current = state.tasks[taskId];
        if (current?.action?.id === actionId) current.action.phase = 'sending';
      });
      return this.#resolve(this.#sendSafely(task, options), outcome => {
        if (!this.#actionCanRecordResult(taskId, actionIdentity)) return this.store.state.tasks[taskId];
        if (outcome.prior) return this.#confirmPrior(taskId, outcome.prior);
        if (outcome.denied) {
          this.store.mutate(state => {
            const current = state.tasks[taskId];
            current.actionHistory = [...(current.actionHistory || []), { ...current.action, status: 'withheld_before_dispatch' }].slice(-50);
            current.action = null; current.status = 'ready_for_approval'; current.guidanceReviewRequired = true; current.reason = outcome.blocked;
          });
          this.changed(); return this.store.state.tasks[taskId];
        }
        if (outcome.blocked) {
          const execution = this.durableRuntime?.ledger.byKey(this.store.state.tasks[taskId]?.action?.idempotencyKey);
          if (execution && !execution.dispatched_at && ['cancelled', 'failed'].includes(execution.status)) {
            this.store.mutate(state => {
              const current = state.tasks[taskId];
              if (!current?.action) return;
              current.status = 'blocked';
              current.action.status = 'confirmed_absent';
              current.reason = outcome.blocked;
              record(state, 'reconciliation', outcome.blocked, taskId);
            });
            this.changed();
            return this.store.state.tasks[taskId];
          }
          return this.uncertain(taskId, outcome.blocked);
        }
        if (outcome.receipt) {
          if (this.durableRuntime) {
            const row = this.durableRuntime.ledger.byKey(this.store.state.tasks[taskId]?.action?.idempotencyKey);
            if (row?.status === 'verified') return this.confirm(taskId, outcome.receipt, false, 'receipt');
            return this.uncertain(taskId, 'The provider accepted a send, but the message was not read back with the expected Message-ID. It was not sent again.', { status: 'accepted_live', receipt: outcome.receipt });
          }
          // Accepted is not verified. Read the message back before claiming it exists.
          return this.#resolve(this.#verifyReceiptSafely(outcome.receipt, this.#providerForTask(task)), verification => {
            if (!this.#actionCanRecordResult(taskId, actionIdentity)) return this.store.state.tasks[taskId];
            if (verification?.status === 'found') return this.confirm(taskId, verification.receipt || outcome.receipt, false, 'receipt');
            return this.uncertain(
              taskId,
              `The provider accepted the message but it could not be independently verified. ${verification?.detail || 'No verification result was returned.'} Completion was not claimed and no retry was attempted.`,
              { status: 'accepted_live', receipt: outcome.receipt }
            );
          });
        }
        const failedExecution = this.durableRuntime?.ledger.byKey(this.store.state.tasks[taskId]?.action?.idempotencyKey);
        if (failedExecution?.provider_receipt_id && ['accepted', 'unknown', 'dispatched'].includes(failedExecution.status)) {
          return this.uncertain(taskId, failedExecution.status === 'accepted' ? 'The provider accepted the message but it could not be independently verified. Completion was not claimed and no retry was attempted.' : 'The provider cannot confirm whether the message was accepted. No retry was attempted.', { status: failedExecution.provider_receipt_id ? 'accepted_live' : 'uncertain', receipt: failedExecution.provider_receipt_id ? { id: failedExecution.provider_receipt_id } : null });
        }
        return this.#resolve(this.#lookupSafely(task.action.idempotencyKey, { receiptId: task.action.receiptId }, this.#providerForTask(task)), after => {
          if (!this.#actionCanRecordResult(taskId, actionIdentity)) return this.store.state.tasks[taskId];
          if (after.status === 'found') return this.#confirmFound(taskId, after.receipt);
          if (after.status === 'unknown') return this.uncertain(taskId, after.detail);
          const current = this.store.state.tasks[taskId];
          if (current?.pendingCommitmentChange && !current.action?.receiptId) return this.#finalizeSupersededAction(taskId, actionId);
          return this.uncertain(taskId, 'Delivery timed out and the provider did not confirm acceptance. No automatic retry was attempted.');
        });
      });
    });
  }

  #sendSafely(task, options) {
    let result;
    try {
      const provider = this.#providerForTask(task);
      const payload = {
        idempotencyKey: task.action.idempotencyKey,
        to: task.draft.to,
        subject: task.draft.subject,
        body: task.draft.body,
        documentUrl: task.draft.documentUrl,
        threadId: this.store.state.inbox.find(item => item.id === task.sourceEmailId)?.threadId || null
      };
      const effect = { type: 'email_reply', to: payload.to, documentId: task.documentId, bodyDigest: createHash('sha256').update(payload.body).digest('hex') };
      const resourceId = payload.threadId || `${payload.to}:${payload.subject}`;
      if (provider.live === true && !this.durableRuntime) {
        throw Object.assign(new Error('This live send needs the local workspace database before anything is sent.'), { code: 'LEDGER_REQUIRED', status: 409, definitiveNoEffect: true });
      }
      const prior = this.durableRuntime ? this.#openPriorSend(task) : null;
      const dispatched = () => Promise.resolve(this.#dispatchSend(task, provider, payload, effect, resourceId, options)).then(value => ({ receipt: value || null }), error => this.#sendFailure(error));
      if (prior?.then) return prior.then(found => found ? { prior: found } : dispatched());
      if (prior) return { prior };
      result = this.durableRuntime ? dispatched() : this.#dispatchSend(task, provider, payload, effect, resourceId, options);
    } catch (error) {
      return this.#sendFailure(error);
    }
    if (result && typeof result.then === 'function') return result;
    return { receipt: result || null };
  }

  #verifiedPriorSend(task) {
    if (!this.durableRuntime || !task?.draft?.body) return null;
    const bodyDigest = createHash('sha256').update(task.draft.body).digest('hex');
    return this.durableRuntime.db.prepare("SELECT * FROM tool_executions WHERE task_id=? AND action_family='email.send' AND status='verified'").all(task.id).find(row => {
      try { return JSON.parse(row.effect_signature_json).bodyDigest === bodyDigest; } catch { return false; }
    }) || null;
  }
  #completeVerifiedPrior(taskId, execution, provider) {
    const receipt = JSON.parse(execution.result_json);
    this.store.mutate(state => {
      const task = state.tasks[taskId];
      task.status = 'verifying';
      task.action = { id: execution.idempotency_key, idempotencyKey: execution.idempotency_key, version: Number(task.actionVersion || 0) + 1, sendAttempt: task.sendAttempt || 1, actionClass: 'execute_external', permission: 'user_approved', status: 'executing', providerKind: provider.kind, live: Boolean(provider.live), receiptId: receipt?.id || execution.provider_receipt_id };
    });
    return this.confirm(taskId, receipt, true, 'lookup');
  }
  #openPriorSend(task) {
    if (!task?.action || !task.draft?.body) return null;
    const bodyDigest = createHash('sha256').update(task.draft.body).digest('hex');
    const priors = this.durableRuntime.db.prepare("SELECT * FROM tool_executions WHERE task_id=? AND action_family='email.send' AND idempotency_key!=?").all(task.id, task.action.idempotencyKey).filter(row => {
      try { return JSON.parse(row.effect_signature_json).bodyDigest === bodyDigest; } catch { return false; }
    });
    const verified = priors.find(row => row.status === 'verified');
    if (verified) return verified;
    if (!priors.length) return null;
    const provider = this.#providerForTask(task);
    return (async () => {
      for (const row of priors) {
        const lookup = await Promise.resolve(this.#lookupSafely(row.idempotency_key, { receiptId: row.provider_receipt_id }, provider));
        if (lookup?.status !== 'found') continue;
        await this.durableRuntime.ledger.reconcile(row.id, { ...provider, live: provider.live === true, lookup: (key, options) => provider.lookup(key, options) });
        const current = this.durableRuntime.ledger.get(row.id);
        if (current?.status === 'verified') return current;
      }
      return null;
    })();
  }
  #confirmPrior(taskId, execution) {
    const receipt = JSON.parse(execution.result_json);
    this.store.mutate(state => {
      const task = state.tasks[taskId];
      if (!task?.action) return;
      task.action.idempotencyKey = execution.idempotency_key;
      task.action.id = execution.idempotency_key;
    });
    return this.confirm(taskId, receipt, true, 'lookup');
  }
  attestAbsent(taskId) {
    const task = this.#requireTask(taskId);
    if (!task.action || !['uncertain', 'accepted_live', 'executing'].includes(task.action.status)) throw Object.assign(new Error('Attest only an inconclusive attempt that was not verified.'), { code: 'RECONCILIATION_REQUIRED', status: 409 });
    const execution = this.durableRuntime?.ledger.byKey(task.action.idempotencyKey);
    if (execution?.status === 'verified') throw Object.assign(new Error('A verified send cannot be attested absent.'), { code: 'RECONCILIATION_REQUIRED', status: 409 });
    if (execution) this.durableRuntime.ledger.attestAbsent(execution.id);
    this.store.mutate(state => {
      const current = state.tasks[taskId];
      current.actionHistory = [...(current.actionHistory || []), { ...current.action, status: 'user_attested_absent' }].slice(-50);
      if (current.action.live) current.lastLiveAttemptClass = 'user_attested_absent';
      current.sendAttempt = current.action.sendAttempt || current.sendAttempt || 1;
      current.action = null;
      current.status = 'ready_for_approval';
      current.reason = 'You confirmed this attempt is not in Sent. Nothing was sent by that confirmation.';
      record(state, 'attestation', current.reason, taskId);
    });
    this.#refreshAttention();
    this.changed();
    return this.store.state.tasks[taskId];
  }
  #dispatchSend(task, provider, payload, effect, resourceId, options) {
    const verify = async accepted => {
      const direct = await Promise.resolve(this.#verifyReceiptSafely(accepted, provider));
      if (direct?.status === 'found') return direct;
      if (direct?.status === 'not_found' && typeof provider.lookup === 'function') return Promise.resolve(this.#lookupSafely(accepted?.idempotencyKey, { receiptId: accepted?.id }, provider));
      return direct;
    };
    return this.durableRuntime ? this.durableRuntime.external(task, {
      provider, tool: 'send', actionFamily: 'email.send', resourceId,
      key: task.action.idempotencyKey,
      effect, payload, deferDispatch: provider.dispatchGuard === true,
      verify, send: (signal, beforeDispatch) => provider.send(payload, options.failureMode, { signal, beforeDispatch })
    }) : provider.send(payload, options.failureMode, { beforeDispatch: () => this.toolGateway.decide({ taskId: task.id, provider, tool: 'send', actionFamily: 'email.send', resourceId, key: task.action.idempotencyKey, payload, effect, phase: 'beforeDispatch' }) });
  }
  #sendFailure(error) {
    if (error.code === 'LEDGER_REQUIRED') return { denied: true, blocked: error.message, code: error.code };
    if (error.definitiveNoEffect && error.code === 'SOURCE_UNAVAILABLE') return { denied: true, blocked: error.message };
    if (['AUTHORIZATION_REQUIRED', 'REVIEW_REQUIRED', 'ACTIVATION_SUPPRESSED', 'GRANT_INACTIVE', 'GRANT_SCOPE', 'EFFECT_MISMATCH', 'SHADOW_READ_ONLY'].includes(error.code) && error.dispatched !== true) return { denied: true, blocked: 'Authorization changed before dispatch. Nothing was sent; review the draft before continuing.' };
    if (error instanceof UncertainDeliveryError || error.ambiguous) return {};
    return { blocked: `Delivery failed: ${error.message}. No automatic retry was attempted.` };
  }

  #confirmFound(taskId, receipt) {
    if (!this.durableRuntime) return this.confirm(taskId, receipt, true, 'lookup');
    const key = this.store.state.tasks[taskId]?.action?.idempotencyKey;
    const row = key && this.durableRuntime.ledger.byKey(key);
    if (!row || row.status === 'verified') return this.confirm(taskId, receipt, true, 'lookup');
    return this.durableRuntime.ledger.reconcile(row.id, this.#providerForTask(this.store.state.tasks[taskId])).then(() => {
      if (this.durableRuntime.ledger.get(row.id)?.status === 'verified') return this.confirm(taskId, receipt, true, 'lookup');
      return this.uncertain(taskId, 'The provider accepted a send, but the message was not read back with the expected Message-ID. It was not sent again.', { status: 'accepted_live', receipt });
    });
  }
  confirm(taskId, receipt, reconciled, via = reconciled ? 'lookup' : 'receipt') {
    if (this.durableRuntime) {
      const key = this.store.state.tasks[taskId]?.action?.idempotencyKey;
      const execution = key && this.durableRuntime.ledger.byKey(key);
      if (!execution || execution.status !== 'verified') {
        return this.uncertain(taskId, 'The provider accepted a send, but the message was not read back with the expected Message-ID. It was not sent again.', { status: receipt?.id ? 'accepted_live' : 'uncertain', receipt });
      }
      this.durableRuntime.verifiedAction(taskId, receipt);
      if (!this.durableRuntime.confirmCurrentContext(taskId, receipt)) return this.store.state.tasks[taskId];
    }
    let verifiedAction = null;
    let withdrawn = false;
    let recheckRevision = false;
    this.store.mutate(state => {
      const task = state.tasks[taskId];
      const live = Boolean(task.action?.live);
      task.updatedAt = stamp();
      task.action.status = live ? 'verified_live' : 'verified_simulated';
      task.action.receiptId = receipt.id;
      task.action.verifiedAt = stamp();
      task.action.verificationVia = reconciled ? 'provider_lookup' : 'receipt_read_back';
      verifiedAction = { ...task.action };
      const pendingChange = task.pendingCommitmentChange;
      if (pendingChange) {
        withdrawn = Boolean(pendingChange.withdrawn);
        task.actionHistory = task.actionHistory || [];
        task.actionHistory.push({ ...task.action, archivedAt: stamp(), archiveReason: withdrawn ? 'request withdrawn while action was in flight' : 'request revised while action was in flight' });
        if (task.actionHistory.length > 50) task.actionHistory.splice(0, task.actionHistory.length - 50);
        task.action = null;
        task.pendingCommitmentChange = null;
        if (withdrawn) {
          task.commitment.status = 'withdrawn_after_delivery';
          task.status = 'cancelled';
          task.reason = 'The request was withdrawn while the provider action was in flight. The action was verified afterward and was not undone; no further work will run.';
        } else {
          task.commitment.status = 'active';
          task.status = 'newly_discovered';
          task.reason = 'The previous approved action was verified after the request changed. The revised request needs a fresh assessment and approval.';
          if (!task.draft?.userEdited) task.draft = null;
          task.evidence = null;
          task.assessment = null;
          task.progress = null;
          recheckRevision = true;
        }
      } else {
        task.status = 'completed';
        task.reason = null;
      }
      recordFollowThrough(task, {
        decision: 'close',
        closeKind: task.status === 'cancelled' ? 'cancelled' : task.completion?.kind === 'user_finished' ? 'user_finished' : 'verified',
        reason: task.status === 'cancelled'
          ? task.reason
          : 'The closure condition was read back and verified.',
        ceiling: autonomyCeiling({ evidenceComplete: true, approval: true, consequential: true, nextStep: 'consequential' }),
        at: stamp()
      });
      const how = reconciled
        ? 'by idempotency-key lookup'
        : 'by reading the accepted message back';
      record(state, 'verification', live
        ? `Confirmed with Gmail that message ${receipt.id} exists (${how}).`
        : `Confirmed simulated provider receipt ${receipt.id} (${how}). This was not a real email.`, taskId);
    });
    this.#addTrace(traceEntry({
      stage: 'execution', taskId,
      input: { idempotencyKey: verifiedAction?.idempotencyKey || null, providerKind: verifiedAction?.providerKind || null, live: Boolean(verifiedAction?.live) },
      outcome: { status: 'verified', receiptId: receipt.id, reconciled: Boolean(reconciled), via, requestWithdrawnDuringAction: withdrawn }
    }));
    this.#refreshAttention();
    this.changed();
    if (recheckRevision) this.assess(taskId, null, { force: true, allowAutomation: false });
    return this.store.state.tasks[taskId];
  }

  /**
   * Block an external action whose outcome is not fully verified.
   *
   * `status: 'accepted_live'` means the provider accepted the send but the
   * message could not be read back: the action is not complete and not retried,
   * and reconciliation can still resolve it.
   */
  uncertain(taskId, reason, { status = 'uncertain', receipt = null, close = null } = {}) {
    if (typeof reason !== 'string' || !reason.trim()) reason = 'The provider has not confirmed whether this action took effect. No automatic retry was attempted.';
    // A durable runtime keeps reconciling until the cap writes an explicit close.
    // Without that runtime, this call is the end of automatic reconciliation.
    const recordedClose = close || (this.durableRuntime ? null : 'reconciliation_inconclusive');
    this.store.mutate(state => {
      const task = state.tasks[taskId];
      task.status = 'blocked';
      task.updatedAt = stamp();
      task.reason = reason;
      if (task.action) {
        task.action.status = status;
        task.action.phase = 'uncertain';
        if (receipt?.id) task.action.receiptId = receipt.id;
      }
      if (recordedClose === 'reconciliation_inconclusive') {
        task.reconciliation_inconclusive = true;
        if (task.action) task.action.close = 'reconciliation_inconclusive';
      } else if (recordedClose === 'attestation_request') {
        task.attestationRequest = true;
        if (task.action) task.action.close = 'attestation_request';
      }
      record(state, 'uncertain', reason, taskId);
      recordFollowThrough(task, {
        decision: 'blocked',
        reason,
        ceiling: autonomyCeiling({
          evidenceComplete: true,
          consequential: true,
          nextStep: 'consequential',
          approval: false,
          validGrant: false
        }),
        at: stamp()
      });
      if (!recordedClose) return;
      // Only a recorded close is a Needs you interruption. In-flight checks stay quiet.
      emitNotification(state.notifications, notification({
        kind: 'blocker', priority: 'high', dedupeKey: `blocker:${taskId}`, taskId, at: stamp(),
        headline: status === 'accepted_live'
          ? 'An accepted message could not be verified'
          : 'An external action could not be confirmed',
        what: reason,
        why: status === 'accepted_live'
          ? 'Gmail accepted the send, but the message was not read back. Marking it complete could report delivery that was never verified; sending again could duplicate it.'
          : 'A message may or may not have been sent. Assuming success or retrying blindly could duplicate an external action.',
        checked: status === 'accepted_live'
          ? ['The provider accepted the send.', 'Read the accepted message back by its provider id; the result was not a confirmation.']
          : ['Looked the action up with the provider using its idempotency key.'],
        evidence: [{ detail: `Action ${task.action?.idempotencyKey || 'unknown'} was attempted against ${task.action?.providerKind || 'the provider'}.` }],
        uncertainty: ['Whether the provider accepted the action.'],
        decision: 'Reconcile the outcome with the provider, or leave it blocked?',
        options: [
          { value: 'reconcile', label: 'Reconcile the outcome' },
          { value: 'leave', label: 'Leave it blocked' }
        ]
      }));
    });
    this.#addTrace(traceEntry({
      stage: 'execution', taskId,
      input: {
        idempotencyKey: this.store.state.tasks[taskId].action?.idempotencyKey || null,
        providerKind: this.store.state.tasks[taskId].action?.providerKind || null
      },
      outcome: { status: 'blocked', reason }
    }));
    this.#refreshAttention();
    this.changed();
    return this.store.state.tasks[taskId];
  }

  reconcile(taskId) {
    const task = this.#requireTask(taskId);
    if (!task.action) throw new Error('No approved action to reconcile');
    this.policy.authorize({ actionClass: 'observe', taskId });
    const actionId = task.action.id;
    const actionIdentity = { id: actionId, version: task.action.version, ...(this.durableRuntime ? { durableFence: this.durableRuntime.capture(taskId) } : {}) };
    const startingStatus = task.action.status;
    return this.#resolve(this.#lookupSafely(task.action.idempotencyKey, { receiptId: task.action.receiptId }, this.#providerForTask(task)), result => {
      if (!this.#actionCanRecordResult(taskId, actionIdentity)) return this.store.state.tasks[taskId];
      if (result.status === 'found') return this.#confirmFound(taskId, result.receipt);
      if (this.store.state.tasks[taskId].action.status !== startingStatus) return this.store.state.tasks[taskId];
      // A send the provider already accepted can never reconcile to "confirmed
      // absent": that status enables a retry, and a retry after acceptance could
      // duplicate the message. Only an outcome that was never accepted can.
      const acceptedBefore = Boolean(task.action.receiptId);
      const inFlight = this.executingActions.has(this.#actionKey(taskId, actionIdentity));
      const absent = result.status === 'not_found' && !acceptedBefore && !inFlight;
      if (absent && this.store.state.tasks[taskId]?.pendingCommitmentChange) {
        return this.#finalizeSupersededAction(taskId, actionId);
      }
      const reason = inFlight && result.status === 'not_found'
        ? 'An approved send is still in progress. A missing lookup cannot confirm absence or authorize a retry.'
        : absent
        ? 'Provider definitively reports no matching message. Retry requires a separate click.'
        : result.status === 'not_found'
          ? 'The provider accepted this message earlier, but it cannot be found now. Treating the result as uncertain; do not resend without checking Gmail directly.'
          : result.detail || 'Provider still cannot determine whether delivery occurred. Do not retry.';
      this.store.mutate(state => {
        const current = state.tasks[taskId];
        current.status = 'blocked';
        current.reason = reason;
        current.action.status = absent ? 'confirmed_absent' : 'uncertain';
        record(state, 'reconciliation', reason, taskId);
      });
      this.#refreshAttention();
      this.changed();
      if (absent) this.durableRuntime?.releaseTaskCoordination(taskId);
      return this.store.state.tasks[taskId];
    });
  }

  retry(taskId) {
    if (this.store.state.tasks[taskId]?.control?.paused) throw new Error('This task is paused. Resume it before retrying.');
    const task = this.#requireTask(taskId);
    if (!task.action || task.action.status !== 'confirmed_absent') throw new Error('Retry requires confirmed absence and prior approval');
    // A dispatched live attempt can never be repeated under the same identity.
    // A non-live attempt whose durable row proves no effect (the marker exists
    // but reconciliation or a definitive rejection established absence) is
    // safe to retry: the provider never accepted the key.
    const execution = this.durableRuntime?.ledger.byKey(task.action.idempotencyKey);
    const provenNoEffect = task.action.live !== true && Boolean(execution) &&
      ((execution.status === 'cancelled' && !execution.dispatched_at) ||
        (execution.status === 'failed' && execution.last_error_class === 'confirmed_absent'));
    if (task.action.live === true || (execution?.dispatched_at && !provenNoEffect)) {
      throw Object.assign(new Error('A live attempt that already started cannot be sent again under the same identity.'), { code: 'RETRY_NOT_SAFE', status: 409 });
    }
    const requestVersion = Number(task.commitment?.revision || 1);
    if (task.pendingCommitmentChange || Number(task.action.commitmentRevision || requestVersion) !== requestVersion ||
        Number(task.draft?.requestVersion || requestVersion) !== requestVersion || task.commitment?.status === 'withdrawn') {
      throw new Error('The request changed; retry requires a new assessment and approval');
    }
    const storedDocument = this.store.state.documents[task.documentId];
    const document = documentAvailable(storedDocument) ? storedDocument : null;
    if (!document || document.version !== task.draft.documentVersion) {
      throw new Error(storedDocument && !documentAvailable(storedDocument)
        ? 'The document is no longer available; retry requires a new approval'
        : 'Document changed; retry requires a new approval');
    }
    const recheck = assessPlan(this.#planFor(task), {
      documents: [document], runRecords: this.store.state.runRecords || {}, subjectEntity: task.request.subjectEntity
    });
    // A retry re-checks freshness as well as completeness: confirmed absence can
    // take long enough for a "latest" claim to go stale in between.
    const freshness = determineFreshness({
      document,
      documentRunDate: this.#runDateEvidence(recheck.criteria),
      runRecords: this.store.state.runRecords || {},
      request: task.request
    });
    const staleNow = freshness && ['stale', 'contradictory'].includes(freshness.status);
    if (!completionFromCriteria(recheck.criteria).complete || staleNow) {
      throw new Error(staleNow
        ? 'The evidence is no longer current; retry requires a new approval'
        : 'Document changed; retry requires a new approval');
    }
    this.store.mutate(state => {
      state.tasks[taskId].action.status = 'executing';
      state.tasks[taskId].status = 'verifying';
      record(state, 'retry', 'User requested retry after definitive provider absence; reconciling before sending.', taskId);
    });
    this.#refreshAttention();
    this.changed();
    return this.execute(taskId);
  }

  reject(taskId) {
    const task = this.#requireTask(taskId);
    if (task.status !== 'ready_for_approval') throw new Error('Task is not awaiting approval');
    this.durableRuntime?.userFeedback(taskId, 'explicit_rejection');
    this.store.mutate(state => {
      state.tasks[taskId].status = 'blocked';
      state.tasks[taskId].userDismissed = true;
      state.tasks[taskId].reason = 'User rejected the proposed response. Nothing was sent.';
      state.tasks[taskId].draft = null;
      this.#supersedeReasoning(state.tasks[taskId], 'user_declined');
      record(state, 'rejection', 'User rejected the draft. Nothing was sent.', taskId);
    });
    this.#refreshAttention();
    this.changed();
    return this.store.state.tasks[taskId];
  }

  /** Restore a declined or closed request using today's evidence, without sending. */
  reopen(taskId) {
    const task = this.#requireTask(taskId);
    if (task.kind === 'external_issue' && (!task.externalSource.assigned || task.externalSource.state !== 'open' || this.store.state.connectionAccounts?.github !== task.externalSource.accountId)) throw new Error('This issue is no longer actively assigned to the connected account.');
    if (['external_review', 'external_change', 'external_check'].includes(task.kind) && (task.externalSource.active === false || task.externalSource.state !== 'open' || this.store.state.connectionAccounts?.github !== task.externalSource.accountId)) throw new Error('This GitHub work is no longer open for the connected account.');
    if (task.kind === 'observed_task' && (task.externalSource.state !== 'open' || this.store.state.connectionAccounts?.[task.sourceConnectorId] !== task.externalSource.accountId)) throw new Error('This local to-do is no longer open in the connected source.');
    const userFinished = task.status === 'completed' && task.completion?.kind === 'user_finished' && !task.action;
    if (task.action || (!['blocked', 'cancelled'].includes(task.status) && !userFinished)) {
      throw new Error('Only a declined or closed request without an action can be reopened');
    }
    this.store.mutate(state => {
      const target = state.tasks[taskId];
      target.status = 'waiting_for_information';
      target.userDismissed = false;
      if (target.completion?.kind === 'user_finished') delete target.completion;
      if (target.control?.paused) target.control = { ...target.control, paused: false, updatedAt: stamp() };
      if (target.draft?.userEdited) target.userDraftStale = true;
      else target.draft = null;
      target.reason = null;
      target.updatedAt = stamp();
      record(state, 'reopening', 'User restored this request. Rechecking current evidence; nothing is sent by restoring it.', taskId);
    });
    this.assess(taskId, null, { force: true, allowAutomation: false });
    return this.store.state.tasks[taskId];
  }

  /**
   * Close a request that is still waiting for information.
   *
   * Deliberately narrow: this is the escape hatch for the one state the system
   * cannot leave on its own — a request whose evidence never arrived. The
   * closed request keeps its evidence and history, stops being assessed, and
   * can never be executed. Nothing was sent, so no external state needs
   * reconciling.
   */
  /**
   * Record the user's judgement of a discovery.
   *
   * The label is useful, noise, or awaiting evidence. It does not change task
   * status and it does not execute anything. Missing evidence is not noise
   * until the user says so.
   */
  labelDiscovery(taskId, labelOrInput, maybeReason) {
    this.#requireTask(taskId);
    const input = typeof labelOrInput === 'string' ? { label: labelOrInput, reason: maybeReason } : (labelOrInput || {});
    const label = input.label;
    const allowed = ['useful', 'not_useful', 'wrong_association', 'noise', 'awaiting_evidence'];
    if (!allowed.includes(label)) {
      throw new Error('Invalid discovery label. Expected useful, not_useful, wrong_association, noise, or awaiting_evidence.');
    }
    let reason = null;
    if (input.reason != null && input.reason !== '') {
      if (typeof input.reason !== 'string') throw new Error('Invalid judgement reason.');
      reason = input.reason.trim().slice(0, 280) || null;
    }
    this.store.mutate(state => {
      const current = state.tasks[taskId];
      const email = (state.events || []).find(event => event.type === 'email.received' && (event.relations || []).includes(taskId));
      const document = current.documentId ? state.documents[current.documentId] : null;
      current.feedback = {
        label,
        reason,
        at: stamp(),
        source: 'user',
        revision: state.revision + 1,
        evidence: {
          eventId: email?.id || null,
          eventSource: email?.source || null,
          providerEventId: email?.providerEventId || null,
          documentId: document?.id || null,
          documentSource: document?.source || null
        }
      };
      record(state, 'feedback', `User labelled this discovery ${label.replaceAll('_', ' ')}. Nothing was sent.`, taskId);
    });
    this.changed();
    return this.store.state.tasks[taskId];
  }

  /**
   * Record work the user noticed and the system did not discover.
   *
   * This is an observation, not a task. It does not enter correlation, does
   * not prepare an action, and does not send anything.
   */
  recordMiss({ note, sourceHint } = {}) {
    if (typeof note !== 'string' || !note.trim()) throw new Error('A missed item requires a description');
    const text = note.trim().slice(0, 500);
    const hint = typeof sourceHint === 'string' && sourceHint.trim() ? sourceHint.trim().slice(0, 200) : null;
    let entry;
    this.store.mutate(state => {
      state.misses = state.misses || [];
      entry = {
        id: `miss:${state.revision + 1}`,
        at: stamp(),
        revision: state.revision + 1,
        note: text,
        sourceHint: hint,
        source: 'user'
      };
      state.misses.push(entry);
      record(state, 'feedback', 'User recorded something the system did not discover. No task was created and nothing was sent.');
    });
    this.changed();
    return entry;
  }

  // ---------------------------------------------------- task services

  prepareDocumentPatch(taskId, options = {}) {
    return this.taskServices.prepareDocumentPatch(taskId, options);
  }

  applyDocumentPatch(taskId, options = {}) {
    return this.taskServices.applyDocumentPatch(taskId, options);
  }

  waitForTask(taskId, condition = {}) {
    return this.taskServices.waitForTask(taskId, condition);
  }

  setTaskPaused(taskId, paused) { return pauseTask(this, taskId, paused); }
  directTask(taskId, direction) { this.durableRuntime?.userFeedback(taskId, 'explicit_rejection'); return directTask(this, taskId, direction); }
  undoTaskDirection(taskId, id) { return undoTaskDirection(this, taskId, id); }
  updateTaskMemory(id, operation, transaction) { return updateTaskMemory(this, id, operation, transaction); }

  recheckTaskGuidance(taskId) {
    if (this.store.state.tasks[taskId]?.kind === 'standing_intent' && this.durableRuntime) { this.durableRuntime.scheduleTask(taskId, 'standing_intent_guidance'); return; }
    this.assess(taskId, null, { force: true, allowAutomation: false });
    const task = this.store.state.tasks[taskId];
    if (!task || isSettled(task)) return;
    const source = this.#taskSourceMessage(task);
    if (source && this.#primaryReviewMissing(task)) this.#maybeRefineWithModel(taskId, source);
    else this.#maybeProposeProbes(taskId);
  }

  recordTaskFeedback(taskId, feedback = {}) {
    const result = this.taskServices.recordTaskFeedback(taskId, feedback);
    if (result.label === 'wrong_association') this.assess(taskId, null, { force: true, allowAutomation: false });
    return result;
  }

  undoTaskFeedback(feedbackId) {
    const result = this.taskServices.undoTaskFeedback(feedbackId);
    if (result.taskId && result.label === 'wrong_association') {
      this.assess(result.taskId, null, { force: true, allowAutomation: false });
    }
    return result;
  }

  resolveDependency(dependencyId, decision = {}) {
    return this.taskServices.resolveDependency(dependencyId, decision);
  }

  createFollowUpForOpportunity(opportunityId) {
    return this.taskServices.createFollowUpForOpportunity(opportunityId);
  }

  /** Explicit user completion. This is not an agent-verified send. */
  markUserFinished(taskId) {
    const task = this.#requireTask(taskId);
    if (['executing', 'accepted_live', 'uncertain', 'unknown'].includes(task.action?.status)) {
      throw new Error('An in-flight send cannot be marked finished.');
    }
    if (task.status === 'completed' && task.completion?.kind !== 'user_finished') {
      throw new Error('Verified work is already closed.');
    }
    if (task.status === 'cancelled') throw new Error('A cancelled request cannot be marked finished.');
    const at = stamp();
    this.store.mutate(state => {
      const current = state.tasks[taskId];
      applyUserFinished(current, {
        at,
        reason: 'The user marked this work finished. Nothing was sent.'
      });
      record(state, 'user_finished', current.reason, taskId);
    });
    this.#refreshAttention();
    this.changed();
    return this.store.state.tasks[taskId];
  }

  cancel(taskId) {
    const task = this.#requireTask(taskId);
    if (task.status !== 'waiting_for_information') {
      throw new Error('Only a request that is still waiting for evidence can be closed');
    }
    this.store.mutate(state => {
      const current = state.tasks[taskId];
      current.status = 'cancelled';
      if (isSourceFollowTask(current)) current.userDismissed = true;
      current.updatedAt = stamp();
      current.reason = 'Closed by the user while waiting for information. Nothing was sent.';
      current.draft = null;
      this.#supersedeReasoning(current, 'user_closed');
      record(state, 'cancellation', 'The user closed this request while it was waiting for information. Nothing was sent.', taskId);
      recordFollowThrough(current, {
        decision: 'close',
        closeKind: 'cancelled',
        reason: current.reason,
        ceiling: autonomyCeiling({ evidenceComplete: false, evidenceMissing: true, nextStep: 'observe' }),
        at: current.updatedAt
      });
    });
    this.#refreshAttention();
    this.changed();
    return this.store.state.tasks[taskId];
  }

  // --------------------------------------------------- calibration

  /**
   * Record something the user stated.
   *
   * Important information carries a source, a time and a
   * scope; the registry stores all three, and answering an open question closes
   * it in the same step rather than leaving a stale question behind.
   */
  recordCalibration({ key, kind = 'preference', value, scope = {}, origin = 'user_answer' }) {
    const at = stamp();
    let entry = null;
    this.store.mutate(state => {
      entry = recordCalibrationEntry(state.calibrations, { key, kind, value, scope, at, origin });
      if (key === 'permission:send_automation' && value !== 'allow') this.durableRuntime?.ledger.cancelUndispatched({ kind: 'standing', id: entry.id, state });
      for (const clarification of state.clarifications) {
        if (clarification.status !== 'open' || clarification.key !== key) continue;
        if (!scopeCovers(clarification.scope, scope)) continue;
        clarification.status = 'answered';
        clarification.answeredAt = at;
        clarification.answer = value;
      }
      // A stated date-reading preference immediately governs stored deadlines:
      // the days that were honestly ambiguous become calendar days, and those
      // that were already resolved stay as they are.
      if (key === PREFERENCE_KEYS.DATE_LOCALE) normaliseDeadlines(state, { dateLocale: this.dateLocale });
      record(state, 'calibration', `Recorded the user's answer: ${describeCalibration(entry)}`);
    });
    this.#refreshAttention();
    this.changed();
    return entry;
  }

  /** Correct the system's understanding, keeping the correction and its time. */
  correctCalibration({ key, kind, value, scope = {} }) {
    const at = stamp();
    let entry = null;
    this.store.mutate(state => {
      entry = correctCalibrationEntry(state.calibrations, { key, kind, value, scope, at });
      if (entry.key === 'permission:send_automation' && entry.value !== 'allow') this.durableRuntime?.ledger.cancelUndispatched({ kind: 'standing', id: entry.id, state });
      record(state, 'correction', `Corrected the system's understanding: ${describeCalibration(entry)}`);
    });
    this.#refreshAttention();
    this.changed();
    return entry;
  }

  /** Answer one open question about the user's goals, preferences or permissions. */
  answerClarification(id, value) {
    const clarification = (this.store.state.clarifications || []).find(item => item.id === id);
    if (!clarification) throw new Error('Unknown clarification');
    if (clarification.status !== 'open') throw new Error('That clarification is no longer open');
    return this.recordCalibration({
      key: clarification.key, kind: clarification.kind, value, scope: clarification.scope, origin: 'user_answer'
    });
  }

  // -------------------------------------------------- opportunities

  /**
   * Accept a proposed opportunity.
   *
   * Accepting records a decision only. It never starts a project, commits a
   * resource or makes an external commitment — that stays the user's call.
   */
  acceptOpportunity(id) {
    const opportunity = (this.store.state.opportunities || {})[id];
    if (!opportunity) throw new Error('Unknown opportunity');
    if (opportunity.status === 'resolved') throw new Error('That opportunity no longer applies');
    this.store.mutate(state => {
      state.opportunities[id].status = 'accepted';
      state.opportunities[id].decidedAt = stamp();
      record(state, 'opportunity_accepted', `The user chose to pursue an opportunity: ${opportunity.statement}`);
    });
    this.taskServices.createFollowUpForOpportunity(id);
    this.#refreshAttention();
    this.changed();
    return this.store.state.opportunities[id];
  }

  dismissOpportunity(id, note = null) {
    const opportunity = (this.store.state.opportunities || {})[id];
    if (!opportunity) throw new Error('Unknown opportunity');
    this.store.mutate(state => {
      state.opportunities[id].status = 'dismissed';
      state.opportunities[id].decidedAt = stamp();
      state.opportunities[id].decisionNote = note;
      record(state, 'opportunity_dismissed', `The user dismissed an opportunity: ${opportunity.statement}`);
    });
    this.#refreshAttention();
    this.changed();
    return this.store.state.opportunities[id];
  }

  // ------------------------------------------------- notifications

  markNotificationsRead(ids = null) {
    let marked = 0;
    this.store.mutate(state => { marked = markRead(state.notifications, ids, stamp()); });
    this.changed();
    return marked;
  }

  /**
   * Reconsider every condition that could deserve attention.
   *
   * State-driven rather than event-driven on purpose: it derives the open
   * decisions from the workspace as it is now, so a notification is withdrawn the
   * moment its condition clears and the same decision is never sent twice.
   */
  #refreshAttention(now = stamp()) {
    // Attention evaluation is a recurring derivation, not a transition: it must
    // run on every sweep (a day can pass with no event), but it must not rewrite
    // an unchanged workspace. See JsonStore.mutateIfChanged.
    return this.store.mutateIfChanged(state => {
      state.opportunities = mergeOpportunities(state.opportunities || {}, evaluateOpportunities(state, { now }));
      this.#deadlineNotifications(state, now);
      this.#deadlineAmbiguityNotifications(state, now);
      this.#riskNotifications(state, now);
      this.#permissionNotifications(state, now);
      this.#opportunityNotifications(state, now);
      this.#stallNotifications(state, now);
      resolveNotifications(state.notifications,
        item => item.kind === 'blocker' && state.tasks[item.taskId] != null && isSettled(state.tasks[item.taskId]), now);
    });
  }

  /**
   * A cheap periodic sweep, used by the server's sync tick.
   *
   * A stall is the one condition that must reach the user without a new
   * event, so it cannot wait for the next ingest. The sweep first checks —
   * without writing — whether a stall is actually due and unseen, so a quiet
   * workspace is not rewritten on every tick.
   */
  /**
   * A cheap periodic sweep, used by the server's sync tick.
   *
   * Two things can change without any new event: a stall window can elapse, and
   * a calendar day can pass. The second matters because some conditions —
   * a deadline coming inside the warning window, an ambiguous date becoming
   * material — are measured in days. Refreshing only when a stall is due meant a
   * quiet workspace never raised them, so the day boundary is checked too.
   *
   * The refresh still does not run on every tick: the day key changes at most
   * once per day, which keeps a quiet workspace from being rewritten (and its
   * revision bumped) on every pass. Returns true only when a stall was raised,
   * which is the condition that needs an immediate broadcast.
   */
  sweepAttention(now = new Date()) {
    this.taskServices.refreshWaits(now instanceof Date ? now.toISOString() : String(now));
    const at = now.getTime();
    const dayKey = new Date(at).toISOString().slice(0, 10);
    const dayChanged = this.lastAttentionDay !== dayKey;
    const due = Object.values(this.store.state.tasks || {}).some(task =>
      this.#stallWorthy(task, this.store.state, at) &&
      !(this.store.state.notifications || []).some(item => item.dedupeKey === `stalled:${task.id}` && !item.resolvedAt));
    if (!due && !dayChanged) return false;
    this.lastAttentionDay = dayKey;
    const { changed } = this.#refreshAttention(new Date(at).toISOString());
    // A refresh that found nothing new is not an event; broadcasting it would
    // claim the workspace moved when it did not.
    if (changed) this.changed();
    return due;
  }

  /**
   * Waiting has become being stuck.
   *
   * True only when a request is still waiting, its evidence has not changed for
   * `stallAfterMs`, and no stronger decision about it (an imminent deadline, a
   * conflict needing correction) is already open — a second, weaker
   * interruption about the same task would be noise, not information.
   */
  #stallWorthy(task, state, at) {
    if (isSourceFollowTask(task)) return false;
    // A prepared draft waiting for approval is the same failure mode as a request
    // waiting for information: nothing will ever move it again unless the user is
    // told. It reuses the same window and the same budget rather than inventing a
    // second reminder cadence.
    if (!['waiting_for_information', 'ready_for_approval'].includes(task.status)) return false;
    // A prepared draft is measured from the moment it became ready, so the window
    // measures "waiting for you", not "time since the evidence moved".
    const marker = task.status === 'ready_for_approval' ? (task.readySince || task.progress?.at) : task.progress?.at;
    const since = marker ? Date.parse(marker) : NaN;
    if (!Number.isFinite(since)) return false;
    const elapsed = at - since;
    if (task.status === 'ready_for_approval') {
      // The approval clock is deliberately not configurable by `stallAfterMs`.
      // That setting says how quickly to call waiting "stuck" for diagnosis, and
      // it is legitimately 0 in tests and in aggressive setups. Nudging someone
      // about a draft one millisecond after it was prepared is not a decision
      // anyone needs; the approval reminder waits the default window instead.
      if (elapsed < DEFAULT_STALL_AFTER_MS) return false;
    } else if (elapsed < this.stallAfterMs) return false;
    return !(state.notifications || []).some(item =>
      !item.resolvedAt && item.taskId === task.id && ['deadline', 'risk'].includes(item.kind));
  }

  /** A key deadline is close and the completion condition is not met. */
  #deadlineNotifications(state, now) {
    const live = new Set();
    for (const task of Object.values(state.tasks || {})) {
      if (isSettled(task)) continue;
      // A prepared, complete draft is already waiting for approval. A deadline
      // interruption on top of that is noise — the completion condition is met.
      if (task.assessment?.complete) continue;
      const risk = deadlineRisk({ deadline: task.request?.deadline, now: new Date(now), withinDays: 3 });
      if (!risk) continue;
      const entity = task.request.subjectEntity;
      // Passing the deadline is a different condition from approaching it: the
      // priority and the wording already change, so the key has to change too.
      // Otherwise the escalation rewrites an already-read notice in place and the
      // user is never told that the date actually went by. The superseded notice
      // is withdrawn by the resolveNotifications call at the end of this method.
      const phase = risk.overdue ? 'overdue' : 'upcoming';
      const key = `deadline:${task.id}:${risk.iso}:${phase}`;
      live.add(key);
      emitNotification(state.notifications, notification({
        kind: 'deadline', priority: risk.overdue ? 'high' : 'normal', dedupeKey: key, taskId: task.id, at: now,
        headline: `${entity} ${task.request.deliverable} is due ${risk.iso}`,
        what: `The ${entity} ${task.request.deliverable} was requested by ${risk.iso}${risk.overdue ? ', which has passed' : `, ${risk.days} day(s) from now`}, and it is still not shown to be complete.`,
        why: 'A key deadline is close and the completion condition is not met, so this can still be changed if you act now.',
        checked: [
          `Extracted the deadline “${risk.text}” from the request email.`,
          'Re-read the correlated document and checked every requested criterion.'
        ],
        evidence: (task.assessment?.missing || []).map(label => ({ detail: `Not yet satisfied: ${label}` })),
        uncertainty: (task.assessment?.unknowns || []).slice(0, 2).map(item => item.reason),
        decision: 'Should this be prioritised because of the deadline, or is it safe to continue as it is?',
        options: [
          { value: 'continue', label: 'Continue as it is' },
          { value: 'prioritise', label: 'Prioritise this work' }
        ]
      }));
    }
    resolveNotifications(state.notifications, item => item.kind === 'deadline' && !live.has(item.dedupeKey), now);
  }

  /**
   * An ambiguous numeric deadline reaches the user only when the
   * reading changes a real decision.
   *
   * “by 10/11” matters when one reading falls inside the deadline window and
   * the other does not, or when one reading has already passed while the work
   * is still incomplete. If every reading is comfortably ahead, the question
   * would be noise and is not asked. Until it is answered the date is not
   * treated as a deadline at all: no deadline notification, no autonomous
   * action — `deadlineRisk` refuses an ambiguous day.
   */
  #deadlineAmbiguityNotifications(state, now) {
    const live = new Set();
    const liveClarifications = new Set();
    const material = Object.values(state.tasks || {})
      .filter(task => {
        if (isSettled(task) || task.assessment?.complete) return false;
        const deadline = task.request?.deadline;
        if (deadline?.ambiguous !== true || !deadline.candidates?.length) return false;
        return deadline.candidates.some(iso =>
          deadlineRisk({ deadline: { iso }, now: new Date(now), withinDays: 3 }) !== null);
      })
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));

    const task = material[0];
    if (task) {
      const deadline = task.request.deadline;
      const options = (deadline.readings || []).map(reading => ({
        value: reading.format,
        label: `${deadline.text} = ${describeDay(reading.iso)} (${reading.format === 'MM/DD' ? 'month/day' : 'day/month'})`
      }));
      const clarification = calibrationQuestion({
        key: PREFERENCE_KEYS.DATE_LOCALE,
        kind: 'preference',
        scope: {},
        question: `“${deadline.text}” could mean ${(deadline.candidates || []).map(describeDay).join(' or ')}. Which way do you write numeric dates?`,
        why: 'The two readings fall on different days, and one of them is close enough that it changes whether this request needs your attention now.',
        affects: 'Which calendar day a request is measured against, and whether a deadline warning is raised for it.',
        options,
        at: now
      });
      const existing = (state.clarifications || []).find(item => item.id === clarification.id);
      if (!existing) state.clarifications.push(clarification);
      else if (existing.status !== 'open') { existing.status = 'open'; existing.raisedAt = now; }
      liveClarifications.add(clarification.id);
      const key = 'deadline_ambiguous';
      live.add(key);
      const taskSource = notificationTaskSource(task);
      if (taskSource) emitNotification(state.notifications, notification({
        kind: 'calibration', priority: 'normal', dedupeKey: key, taskId: task.id, clarificationId: clarification.id, at: now,
        headline: `“${deadline.text}” could be two different days`,
        what: `A deadline in “${task.subject}” was written as “${deadline.text}”, which reads as ${(deadline.candidates || []).map(describeDay).join(' or ')} without a configured date format.`,
        why: 'Acting on the wrong reading could warn about the wrong day or miss the right one, so the deadline is treated as unknown until you decide how dates like this are read.',
        checked: [
          'No date format is configured, so both month/day and day/month readings were computed.',
          'Checked whether the reading changes a decision now — one candidate is inside the deadline window or already passed.',
          'The request stays waiting; nothing is sent or closed on an ambiguous date.'
        ],
        evidence: [{ detail: `Original deadline text: “${deadline.text}” (${deadline.reason})`, source: taskSource }],
        uncertainty: [deadline.reason],
        decision: 'Which way should numeric dates be read?',
        options
      }));
    }
    for (const clarification of state.clarifications) {
      if (clarification.status === 'open' && clarification.key === PREFERENCE_KEYS.DATE_LOCALE && !liveClarifications.has(clarification.id)) {
        clarification.status = 'withdrawn';
      }
    }
    resolveNotifications(state.notifications, item => item.kind === 'calibration' && !live.has(item.dedupeKey), now);
  }

  /** Important risk or a likely serious omission (evidence that contradicts itself). */
  #riskNotifications(state, now) {
    const live = new Set();
    for (const task of Object.values(state.tasks || {})) {
      if (isSettled(task)) continue;
      for (const conflict of task.evidence?.conflicts || []) {
        if (!String(conflict.id).startsWith('conflicting:')) continue;
        const key = `risk:${task.id}:${conflict.id}`;
        live.add(key);
        emitNotification(state.notifications, notification({
          kind: 'risk', priority: 'high', dedupeKey: key, taskId: task.id, at: now,
          headline: `Contradictory evidence for ${task.request.subjectEntity}`,
          what: conflict.detail,
          why: 'Acting on evidence that contradicts itself could produce a wrong result, so no action is taken until it is resolved.',
          checked: [
            'Searched the correlated document for every requested criterion.',
            'Compared the values found for the same criterion.'
          ],
          evidence: [{ detail: conflict.detail }],
          uncertainty: ['Which of the conflicting values is correct is not established.'],
          decision: 'Which value is correct, or should the conflicting content be removed?',
          options: [
            { value: 'corrected', label: 'I will correct the document' },
            { value: 'continue', label: 'Treat the conflict as resolved' }
          ]
        }));
      }
    }
    resolveNotifications(state.notifications, item => item.kind === 'risk' && !live.has(item.dedupeKey), now);
  }

  /** Continuing needs a permission decision, asked once, with a scope. */
  #permissionNotifications(state, now) {
    const groups = new Map();
    for (const task of Object.values(state.tasks || {})) {
      const entity = task.request?.subjectEntity;
      if (!entity || isSettled(task)) continue;
      if (!groups.has(entity)) groups.set(entity, []);
      groups.get(entity).push(task);
    }
    const liveClarifications = new Set();
    const liveNotifications = new Set();
    for (const [entity, group] of groups) {
      // One request is not a repeated flow; asking how to run it would be noise.
      if (group.length < 2) continue;
      if (grantFor(state.calibrations || {}, { entity })) continue; // already authorised
      // A settled scope is asked about once. "Never send for X" and "ask me each
      // time" are answers to the standing question; re-raising it would re-open
      // a decision the user already made. Neither answer authorises anything —
      // only an explicit `allow` reaches the pre-authorised execution path, and
      // per-action approvals are unaffected.
      if (permissionAnswerFor(state.calibrations || {}, { entity })) continue;
      const key = `${PERMISSION_KEYS.SEND_AUTOMATION}:${entity}`;
      const clarification = calibrationQuestion({
        key: PERMISSION_KEYS.SEND_AUTOMATION,
        kind: 'permission',
        scope: { entity },
        question: `Should repeated “${entity}” follow-through run within a scope you approve, or keep asking you each time?`,
        why: `${group.length} separate requests for ${entity} each needed the same follow-through, so a standing decision is where the most attention is saved.`,
        affects: `Whether the system may deliver an approved ${entity} follow-through without a fresh click, or must ask every time.`,
        options: [
          { value: 'allow', label: `Allow for ${entity}` },
          { value: 'ask_each_time', label: 'Ask me each time' },
          { value: 'never', label: `Never send for ${entity}` }
        ],
        at: now
      });
      const existing = (state.clarifications || []).find(item => item.id === clarification.id);
      if (!existing) state.clarifications.push(clarification);
      else if (existing.status !== 'open') { existing.status = 'open'; existing.raisedAt = now; }
      liveClarifications.add(clarification.id);
      liveNotifications.add(key);
      emitNotification(state.notifications, notification({
        kind: 'permission', priority: 'normal', dedupeKey: key, clarificationId: clarification.id, at: now,
        headline: `A standing decision would help for ${entity}`,
        what: `${group.length} separate ${entity} requests each required the same follow-through.`,
        why: 'Each one currently waits for a decision. A clearly scoped authorisation would let the repeated flow run inside that boundary, with every result still verified.',
        checked: [
          'Checked whether an authorisation already covers this scope — none does.',
          'Confirmed the requests are distinct follow-throughs rather than duplicates.'
        ],
        evidence: group.flatMap(task => {
          const source = notificationTaskSource(task);
          return source
            ? [{ detail: `${task.request.intent.replaceAll('_', ' ')} for ${entity} (${task.status})`, source }]
            : [];
        }),
        uncertainty: ['Whether you want this flow to run without asking, and for which scope.'],
        decision: clarification.question,
        options: clarification.options
      }));
    }
    for (const clarification of state.clarifications) {
      if (clarification.status === 'open' && clarification.kind === 'permission' && !liveClarifications.has(clarification.id)) {
        clarification.status = 'withdrawn';
      }
    }
    resolveNotifications(state.notifications, item => item.kind === 'permission' && !liveNotifications.has(item.dedupeKey), now);
  }

  /** A valuable opportunity worth a user decision, with its evidence attached. */
  #opportunityNotifications(state, now) {
    const live = new Set();
    for (const opportunity of openOpportunities(state.opportunities)) {
      const key = `opportunity:${opportunity.id}`;
      live.add(key);
      emitNotification(state.notifications, notification({
        kind: 'opportunity', priority: opportunity.benefit === 'high' ? 'high' : 'normal',
        dedupeKey: key, opportunityId: opportunity.id, at: now,
        headline: opportunity.kind.replaceAll('_', ' '),
        what: opportunity.statement,
        why: `It concerns a problem in existing work, and the preliminary check already supports pursuing it (${opportunity.benefit} benefit, ${opportunity.verificationCost} verification cost).`,
        nextStep: opportunity.nextStep,
        checked: (opportunity.exploration?.basis || []).map(basis => basis.detail),
        evidence: (opportunity.evidence || []).map(item => ({ detail: item.detail, source: item.source })),
        uncertainty: ['Whether the benefit is worth acting on now.'],
        decision: 'Pursue this, leave it parked, or dismiss it?',
        options: [
          { value: 'accept', label: 'Pursue this' },
          { value: 'dismiss', label: 'Not now' }
        ]
      }));
    }
    resolveNotifications(state.notifications, item => item.kind === 'opportunity' && !live.has(item.dedupeKey), now);
  }

  /**
   * A request that stopped making progress reaches the user once.
   *
   * The alternative is silent indefinite waiting — the failure mode where work
   * "disappears" because no event ever arrives again. The decision offered is
   * the real one: supply the missing information, or close the request. The
   * notification withdraws by itself when evidence moves or the task is closed.
   */
  #stallNotifications(state, now) {
    const at = Date.parse(now);
    const live = new Set();
    for (const task of Object.values(state.tasks || {})) {
      if (!this.#stallWorthy(task, state, at)) continue;
      const marker = task.status === 'ready_for_approval' ? (task.readySince || task.progress.at) : task.progress.at;
      const stalledFor = at - Date.parse(marker);
      const key = `stalled:${task.id}`;
      live.add(key);
      const missing = task.assessment?.missing || [];
      const unknowns = task.evidence?.unknowns || [];
      const awaitingApproval = task.status === 'ready_for_approval';
      emitNotification(state.notifications, notification({
        kind: 'blocker', priority: 'normal', dedupeKey: key, taskId: task.id, at: now,
        headline: awaitingApproval
          ? `The ${task.request.subjectEntity} ${task.request.deliverable} is ready for your approval`
          : `No progress on the ${task.request.subjectEntity} ${task.request.deliverable}`,
        what: awaitingApproval
          ? `A prepared reply has been waiting for approval for ${describeDuration(stalledFor)}, unchanged since ${marker}. Nothing has been sent.`
          : `This request has not advanced for ${describeDuration(stalledFor)}: its verification requirements and blockers have not changed since ${task.progress.at}.${missing.length ? ` Still not satisfied: ${missing.join('; ')}.` : ''}`,
        why: awaitingApproval
          ? 'The work is finished but cannot proceed without a decision, so it will wait indefinitely unless you are told.'
          : 'Nothing the system can observe has satisfied it, so it cannot complete without new information or a decision to close it.',
        checked: [
          `Compared the required conditions and blockers at the last meaningful change (${task.progress.at}).`,
          'Confirmed that subsequent observations have not changed those conditions.'
        ],
        evidence: [
          ...missing.map(label => ({ detail: `Not yet satisfied: ${label}` })),
          ...unknowns.slice(0, 2).map(item => ({ detail: item.reason }))
        ],
        uncertainty: unknowns.slice(0, 2).map(item => item.whatWouldResolveIt || 'What would settle this is not yet known.'),
        decision: awaitingApproval
          ? 'Approve the prepared reply, or close this request?'
          : 'Provide the missing information, or close this request?',
        options: awaitingApproval
          ? [
            { value: 'approve', label: 'Review and approve' },
            { value: 'close', label: 'Close this request' }
          ]
          : [
            { value: 'close', label: 'Close this request' },
            { value: 'acknowledge', label: 'Keep waiting' }
          ]
      }));
    }
    resolveNotifications(state.notifications,
      item => item.kind === 'blocker' && String(item.dedupeKey || '').startsWith('stalled:') && !live.has(item.dedupeKey), now);
  }

  /** Run a prepared action that a stated, scoped pre-authorisation covers. */
  #runPreAuthorized(taskId, grant) {
    const provider = this.#providerForTask(this.store.state.tasks[taskId]);
    if (provider.live && provider.canSend === false) return;
    try {
      this.#track(this.executePreAuthorized(taskId, grant));
    } catch (error) {
      this.store.mutate(state => {
        record(state, 'pre_authorization_failure',
          `A pre-authorised action could not proceed (${error.message}); the draft stays ready for approval.`, taskId);
      });
    }
  }

  /** Execute inside a stated, scoped pre-authorisation, then verify as usual. */
  executePreAuthorized(taskId, grant = null) {
    const task = this.#requireTask(taskId);
    if (this.durableRuntime?.tasks.hasPendingSemantic(taskId)) throw Object.assign(new Error('A new source update must be interpreted before this action can proceed.'), { code: 'REVIEW_REQUIRED' });
    if (this.policy.shadow) this.policy.authorize({ actionClass: 'execute_external', taskId });
    if (!this.#roleAllowsAutomaticWrite(task)) throw Object.assign(new Error('The user\'s responsibility for this message is not established; individual approval is required.'), { code: 'REVIEW_REQUIRED' });
    const activation = this.durableRuntime?.activationFor(task);
    if (activation && (!activation.activate || activation.requiresReview)) throw Object.assign(new Error('An explicit user policy requires review before this task may act.'), { code: 'REVIEW_REQUIRED' });
    if (task.control?.paused || task.guidanceReviewRequired) {
      const blocked = autonomyCeiling({
        evidenceComplete: true,
        approval: false,
        validGrant: true,
        requiresReview: Boolean(task.guidanceReviewRequired),
        paused: task.control?.paused === true,
        consequential: true,
        nextStep: 'consequential'
      });
      if (!ceilingAllows(blocked, 'L4')) throw new Error('The task was paused or corrected by the user. Review the updated task before sending.');
    }
    const provider = this.#providerForTask(task);
    if (this.#primaryReviewMissing(task)) throw new Error('Model interpretation is not verified yet.');
    if (task.status !== 'ready_for_approval' || !task.draft) throw new Error('Task is not ready for approval');
    if (task.sourceUnavailable) throw Object.assign(new Error('The source message is no longer available. Review the request before sending.'), { code: 'SOURCE_UNAVAILABLE' });
    if (provider.live && provider.canSend === false) throw new PermissionDeniedError('Delivery is not enabled for this source.');
    const requestVersion = Number(task.commitment?.revision || 1);
    if (Number(task.draft.requestVersion || 1) !== requestVersion || (task.commitment?.status && task.commitment.status !== 'active')) {
      this.assess(taskId, null, { force: true, allowAutomation: false });
      throw new Error('The request changed; the draft must be reviewed again');
    }
    const resolved = grant || grantFor(this.store.state.calibrations || {}, {
      entity: task.request.subjectEntity, deliverable: task.request.deliverable
    });
    if (!resolved || resolved.value !== 'allow') throw new Error('No pre-authorisation covers this action');
    if (task.lastLiveAttemptClass === 'user_attested_absent' && provider.live !== false) throw Object.assign(new Error('YOLO will not send a replacement after you confirmed the previous attempt is absent.'), { code: 'AUTHORIZATION_REQUIRED', status: 403 });
    // Strengthened verification is the one case a standing grant cannot cover:
    // a competing plausible source could contradict the draft, so the public
    // entry point refuses even when a caller resolves the grant itself.
    if (task.verification?.depth === 'enhanced') {
      throw new Error('Enhanced verification requires an explicit approval for this action');
    }
    const storedDocument = this.store.state.documents[task.documentId];
    const document = documentAvailable(storedDocument) ? storedDocument : null;
    const recheck = document
      ? assessPlan(this.#planFor(task), { documents: [document], runRecords: this.store.state.runRecords || {}, subjectEntity: task.request.subjectEntity })
      : { criteria: [] };
    // The same freshness recheck as approve() and retry(): a pre-authorised
    // action must not deliver evidence that went stale after the draft was
    // prepared. The automatic caller runs moments after `assess()` gated on
    // completeness, but this is also a public entry point.
    const freshness = document
      ? determineFreshness({
        document,
        documentRunDate: this.#runDateEvidence(recheck.criteria),
        runRecords: this.store.state.runRecords || {},
        request: task.request
      })
      : null;
    const staleNow = freshness && ['stale', 'contradictory'].includes(freshness.status);
    if (!document || document.version !== task.draft.documentVersion || !completionFromCriteria(recheck.criteria).complete || staleNow) {
      const reason = storedDocument && !documentAvailable(storedDocument)
        ? 'The document is no longer available; the draft must be reviewed again'
        : staleNow
          ? 'The evidence is no longer current; the draft must be reviewed again'
          : 'The document changed; the draft must be reviewed again';
      this.assess(taskId);
      throw new Error(reason);
    }
    const priorVerified = this.#verifiedPriorSend(task);
    if (priorVerified) return this.#completeVerifiedPrior(taskId, priorVerified, provider);
    const actionVersion = Number(task.actionVersion || 0) + 1;
    const sendAttempt = Number(task.sendAttempt || 1);
    const versionSuffix = (requestVersion > 1 ? `:r${requestVersion}` : '') + (this.durableRuntime ? `:i${task.inputVersion}` : '');
    const attemptSuffix = sendAttempt > 1 ? `:a${sendAttempt}` : '';
    const idempotencyKey = `send:${taskId}:${document.version}${versionSuffix}${attemptSuffix}`;
    const payload = { idempotencyKey, to: task.draft.to, subject: task.draft.subject, body: task.draft.body, documentUrl: task.draft.documentUrl, threadId: this.store.state.inbox.find(item => item.id === task.sourceEmailId)?.threadId || null };
    const effect = { type: 'email_reply', to: payload.to, documentId: task.documentId, bodyDigest: createHash('sha256').update(payload.body).digest('hex') };
    const resourceId = payload.threadId || `${payload.to}:${payload.subject}`;
    this.#assertCeiling(task, 'L4', {
      evidenceComplete: true,
      evidenceMissing: false,
      sourceWithdrawn: false,
      contradictory: false,
      approval: false,
      validGrant: resolved?.value === 'allow',
      requiresReview: Boolean(task.guidanceReviewRequired || (activation && (!activation.activate || activation.requiresReview))),
      consequential: true,
      nextStep: 'consequential',
      proposedLevel: task.reasoning?.proposedCeiling || null,
      paused: false
    });
    const decision = this.toolGateway.decide({ phase: 'issue', origin: 'standing', taskId, provider, tool: 'send', actionFamily: 'email.send', resourceId, key: idempotencyKey, payload, effect });
    const action = {
      id: idempotencyKey,
      idempotencyKey,
      version: actionVersion,
      sendAttempt,
      commitmentRevision: requestVersion,
      ...(this.durableRuntime ? { inputVersion: task.inputVersion, privacyEpoch: task.privacyEpoch } : {}),
      actionClass: 'execute_external',
      permission: 'pre_authorized',
      source: resolved.source,
      grantId: resolved.id,
      scope: resolved.scope,
      authority: { kind: decision.credential.kind, id: decision.credential.id, version: decision.credential.version },
      approvedAt: stamp(),
      status: 'executing',
      phase: 'approved',
      providerKind: provider.kind,
      live: Boolean(provider.live),
      receiptId: null
    };
    this.store.mutate(state => {
      state.tasks[taskId].status = 'verifying';
      state.tasks[taskId].actionVersion = actionVersion;
      state.tasks[taskId].action = action;
      record(state, 'pre_authorized',
        `Ran the ${task.request.subjectEntity} follow-through within the authorisation you granted (${resolved.id}). Verifying the result with the provider.`, taskId);
    });
    this.#addTrace(traceEntry({
      stage: 'policy', taskId,
      input: { actionClass: 'execute_external', idempotencyKey: action.idempotencyKey, documentId: document.id, documentVersion: document.version },
      policy: { permission: 'pre_authorized', decision: 'allowed', reason: 'Pre-authorised scope from the user.', grantId: resolved.id, scope: resolved.scope },
      outcome: { status: 'verifying' }
    }));
    this.changed();
    return this.execute(taskId);
  }

  // ---------------------------------------------------------------- recovery

  /**
   * Restart recovery.
   *
   * An action interrupted mid-flight is reconciled against the provider before
   * anything else, because it may already have been accepted. Assessment is
   * then resumed for tasks whose evidence is stale or missing.
   */
  recover() {
    return this.restorePendingWork({ reason: 'startup' });
  }

  /** Record-only token accounting for whichever reasoner is current.
   * The ledger never influences routing, budgets or task outcomes. */
  bindReasonerUsage(reasoner) {
    if (!reasoner || typeof reasoner !== 'object') return reasoner;
    this.durableRuntime?.bindModelBudget?.(reasoner);
    rememberReasonerUsage(reasoner);
    if (usageBoundReasoners.has(reasoner)) return reasoner;
    usageBoundReasoners.add(reasoner);
    const existing = typeof reasoner.onUsage === 'function' ? reasoner.onUsage.bind(reasoner) : null;
    reasoner.onUsage = usage => {
      existing?.(usage);
      this.durableRuntime?.usage.record(usage);
    };
    return reasoner;
  }

  replaceReasoner(reasoner) {
    if (this.pendingReasoning.size || this.pendingDiscovery.size) {
      const error = new Error('Model reasoning is still running. Wait for it to finish before changing the connection.');
      error.code = 'MODEL_BUSY'; throw error;
    }
    this.reasoner = this.bindReasonerUsage(reasoner);
    if (reasoner.preferModelInterpretation) {
      this.store.mutate(state => {
        for (const task of Object.values(state.tasks)) if (!isSettled(task) && !task.action) {
          task.modelReview = null; task.reasoningWork = null;
        }
      });
      for (const task of Object.values(this.store.state.tasks)) if (!isSettled(task) && !task.action) {
        this.assess(task.id, null, { force: true, allowAutomation: false });
        const message = this.#taskSourceMessage(task);
        if (message) this.#maybeRefineWithModel(task.id, message);
      }
    }
    this.investigateWithTools();
    this.durableRuntime?.modelChanged();
    this.changed();
  }

  #primaryReviewMissing(task) {
    if (task.reasoningWork?.status === 'budget_deferred') return true;
    if (isSourceFollowTask(task)) return false;
    return this.reasoner.preferModelInterpretation === true &&
      !(task.modelReview?.status === 'verified' && task.modelReview.requestVersion === Number(task.commitment?.revision || 1));
  }

  /** Recheck unfinished work and bounded reasoning after startup or an explicit resume. */
  restorePendingWork({ reason = 'manual' } = {}) {
    const summary = { reason, checked: 0, reassessed: 0, reconciliations: 0, reasoningResumed: 0, discoveryResumed: 0, failures: 0 };
    const startingRevision = this.store.state.revision;
    const now = stamp();
    this.taskServices.refreshWaits(now);
    for (const task of Object.values(this.store.state.tasks || {})) {
      summary.checked += 1;
      try {
        if (task.action && ['executing', 'uncertain', 'accepted_live'].includes(task.action.status)) {
          summary.reconciliations += 1;
          const result = this.reconcile(task.id);
          if (result && typeof result.then === 'function') this.#track(result);
          continue;
        }
        if (task.commitment?.status === 'withdrawn_pending_reconciliation' && !task.action) {
          this.store.mutate(state => {
            const current = state.tasks[task.id];
            current.commitment.status = 'withdrawn';
            current.status = 'cancelled';
            current.pendingCommitmentChange = null;
            current.reason = 'The withdrawn request had no action left to reconcile; it was closed during recovery.';
            record(state, 'recovery', current.reason, task.id);
          });
          continue;
        }
        if (task.status === 'completed' || task.status === 'cancelled' || task.userDismissed) continue;
        // Recompute the current dependencies; identical evidence signatures
        // take the read-only fast path and do not rewrite history on every boot.
        this.assess(task.id, null, { force: false, allowAutomation: false });
        summary.reassessed += 1;
        if (this.#resumeReasoningForTask(task.id)) summary.reasoningResumed += 1;
      } catch (error) {
        summary.failures += 1;
        this.store.mutate(state => {
          record(state, 'recovery_failure', `Could not resume ${task.id}: ${error.message}`, task.id);
        });
        console.error(`Recovery failed for ${task.id}:`, error.message);
      }
    }
    for (const event of this.store.state.events || []) {
      if (this.pendingReasoning.size + this.pendingDiscovery.size >= REASONING_RECOVERY.maxStartsPerSweep) break;
      if (event.type !== 'email.received' || !['not_started', 'pending', 'running', 'failed', 'budget_deferred'].includes(event.reasoning?.status)) continue;
      const message = this.store.state.inbox.find(item => item.id === event.payload?.id) || event.payload;
      if (!this.reasoner?.available?.() || effectiveReasoningAttempts(event.reasoning) >= Math.min(2, Number(event.reasoning.maxAttempts) || 2)) continue;
      const key = message.threadId ? String(message.threadId) : `message:${message.id}`;
      if (this.#maybeRecoverUnrecognizedMessage(event, this.threadGenerations.get(key) || 0)) summary.discoveryResumed += 1;
    }
    this.#refreshAttention(now);
    if (this.store.state.revision !== startingRevision) this.changed();
    this.pruneReasoningBudget();
    return summary;
  }

  #resumeReasoningForTask(taskId, { now = Date.now(), dueOnly = false } = {}) {
    const task = this.store.state.tasks[taskId];
    if (!task || isSettled(task) || !this.reasoner?.available?.()) return false;
    if (isSourceFollowTask(task)) {
      const work = task.reasoningWork;
      if (work && !['pending', 'running', 'failed', 'budget_deferred'].includes(work.status)) return false;
      if (dueOnly && !reasoningMayResume(work, now, { automatic: true, budgetWake: this.durableRuntime?.budgetRetryAllowed({ taskId }) === true })) return false;
      if (['failed', 'budget_deferred'].includes(work?.status) && !reasoningMayResume(work, now, { budgetWake: this.durableRuntime?.budgetRetryAllowed({ taskId }) === true })) return false;
      if (this.pendingReasoning.has(work?.key) || this.pendingReasoning.size >= REASONING_RECOVERY.maxStartsPerSweep) return false;
      return this.#maybeInvestigateNativeTask(taskId, { resume: Boolean(work) });
    }
    const source = this.store.state.inbox.find(item => item.id === task.sourceEmailId) ||
      this.store.state.inbox.find(item => item.id === task.request?.source?.id);
    if (!source) return false;
    const work = task.reasoningWork;
    if (dueOnly && !reasoningMayResume(work, now, { automatic: true, budgetWake: this.durableRuntime?.budgetRetryAllowed({ taskId }) === true })) return false;
    if (['failed', 'budget_deferred'].includes(work?.status) && !reasoningMayResume(work, now, { budgetWake: this.durableRuntime?.budgetRetryAllowed({ taskId }) === true })) return false;
    if (this.pendingReasoning.size + this.pendingDiscovery.size >= REASONING_RECOVERY.maxStartsPerSweep) return false;
    if (work && ['pending', 'running', 'failed', 'budget_deferred'].includes(work.status) && effectiveReasoningAttempts(work) < Number(work.maxAttempts || 2)) {
      if (this.pendingReasoning.has(work.key)) return false;
      if (work.status === 'running') {
        this.store.mutate(state => {
          const current = state.tasks[taskId];
          if (current?.reasoningWork?.key !== work.key) return;
          current.reasoningWork = { ...current.reasoningWork, status: 'pending', updatedAt: stamp(), recovery: 'interrupted' };
          record(state, 'reasoning_recovery', 'A reasoning job was interrupted by restart and is queued for one bounded retry.', taskId);
        });
      }
      if (work.kind === 'interpret') return this.#maybeRefineWithModel(taskId, source, { resume: true });
      if (work.kind === 'probes') return this.#maybeProposeProbes(taskId, { resume: true }) === true;
    }
    if (work && ['complete', 'no_proposal', 'superseded'].includes(work.status)) return false;
    if (this.#maybeRefineWithModel(taskId, source)) return true;
    const before = this.store.state.tasks[taskId]?.reasoningWork?.status;
    this.#maybeProposeProbes(taskId);
    return this.store.state.tasks[taskId]?.reasoningWork?.status === 'running' || before === 'running';
  }

  /** Retry saved model work while its durable attempt ceiling permits it. */
  retryPendingReasoning(taskId = null, { now = new Date(), dueOnly = false } = {}) {
    let tasks = 0;
    let discoveries = 0;
    const at = now instanceof Date ? now.getTime() : Number(now);
    if (!Number.isFinite(at)) throw new Error('Invalid reasoning recovery time.');
    const hasCapacity = () => !dueOnly || tasks + discoveries < REASONING_RECOVERY.maxStartsPerSweep &&
      this.pendingReasoning.size + this.pendingDiscovery.size < REASONING_RECOVERY.maxStartsPerSweep;
    for (const task of Object.values(this.store.state.tasks || {})) {
      if (!hasCapacity()) break;
      if (taskId && task.id !== taskId) continue;
      if (this.#resumeReasoningForTask(task.id, { now: at, dueOnly })) tasks += 1;
    }
    for (const event of this.store.state.events || []) {
      if (!hasCapacity()) break;
      if (taskId || event.type !== 'email.received' || !['not_started', 'pending', 'running', 'failed', 'budget_deferred'].includes(event.reasoning?.status)) continue;
      const message = this.store.state.inbox.find(item => item.id === event.payload?.id) || event.payload;
      if (effectiveReasoningAttempts(event.reasoning) >= Math.min(2, Number(event.reasoning.maxAttempts) || 2)) continue;
      if (dueOnly && !reasoningMayResume(event.reasoning, at, { automatic: true, budgetWake: this.durableRuntime?.budgetRetryAllowed({ eventId: event.id }) === true })) continue;
      const key = message.threadId ? String(message.threadId) : `message:${message.id}`;
      if (this.#maybeRecoverUnrecognizedMessage(event, this.threadGenerations.get(key) || 0, { now: at, dueOnly })) discoveries += 1;
    }
    this.pruneReasoningBudget();
    return { tasks, discoveries };
  }

  /** Drop finished per-request counters. In-flight and queued ids stay inside prune. */
  pruneReasoningBudget({ finishedJobId = null } = {}) {
    const budget = this.reasoner?.budget;
    if (typeof budget?.prune !== 'function') return;
    const keep = [];
    const active = work => Boolean(work) && (['pending', 'running', 'not_started'].includes(work.status) || work.status === 'failed' && reasoningMayResume(work));
    for (const task of Object.values(this.store.state.tasks || {})) {
      const work = task.reasoningWork;
      if (!active(work) || typeof work.key !== 'string') continue;
      keep.push(`${work.key}:attempt:${work.attempts}`);
    }
    for (const event of this.store.state.events || []) {
      if (event.type !== 'email.received' || !active(event.reasoning)) continue;
      keep.push(`discover:${event.payload?.id || 'message'}`);
    }
    const database = this.durableRuntime?.db;
    if (database) {
      const jobs = database.prepare("SELECT id, job_type, attempts FROM jobs WHERE state='running' AND job_type IN ('situation_delta','situation_pair','standing_intent_match','compile_experience')").all();
      for (const job of jobs) {
        if (finishedJobId && job.id === finishedJobId) continue;
        if (job.job_type === 'situation_delta') keep.push(`delta:${job.id}:attempt:${job.attempts}`);
        else if (job.job_type === 'situation_pair') keep.push(`pair:${job.id}:attempt:${job.attempts}`);
        else if (job.job_type === 'standing_intent_match') keep.push(`intent:${job.id}:${job.attempts}`);
        else if (job.job_type === 'compile_experience') keep.push(`compile:${job.id}`);
      }
    }
    budget.prune(keep);
  }
}
