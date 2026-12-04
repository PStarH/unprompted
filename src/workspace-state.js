import { draftReviewToken, preparedWorkReviewToken } from './draft-review.js';
import { computeProductMetrics, summariseSources } from './metrics.js';
import { openNotifications, summarise } from './notifications.js';
import { publicPreparation, recordPreparation } from './preexecution-ledger.js';
import { describeProviders } from './probes/providers.js';
import { projectWorkspaceTaskManagement } from './task-management.js';
import { publicSourceCursors } from './connectors/connector.js';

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

export function projectWorkspaceState({ store, autonomy, durableRuntime, mode, reasoner, planCache }, now) {
  const state = store.state;
  const taskValues = Object.values(state.tasks)
    .filter(task => !task.privacyInvalidated)
    .map(task => publicTaskProjection(task, state, now));
  const managementByTaskId = projectWorkspaceTaskManagement(taskValues, state, now);
  const preparations = taskValues.map(task => task.preparation).filter(Boolean)
    .sort((left, right) => left.taskId.localeCompare(right.taskId));
  return {
    revision: state.revision,
    autonomy: autonomy.describe(),
    ...(durableRuntime ? { durable: durableRuntime.describe() } : {}),
    ...(durableRuntime ? { groundedMemories: store.db.prepare('SELECT id,scope_type,scope_key,content,version,source_kind,source_id FROM user_memories').all() } : {}),
    mode,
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
    reasoner: typeof reasoner.status === 'function' ? reasoner.status() : { id: 'none', available: false },
    planCache: planCache.describe(),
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
