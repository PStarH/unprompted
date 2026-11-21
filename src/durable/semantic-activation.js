import { StandingSemanticRouting } from './standing-semantic-routing.js';
import { createHash } from 'node:crypto';
import { ActivationPipeline } from './activation-pipeline.js';
import { iso, parse } from './database.js';
import { isAutomatedSender } from '../requests.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const VERSION = 'semantic-standing-v1';
const RESULT_CAP = 5000;

/** Opt-in admission for standing-intent jobs, not a grant or an action executor.
 * SQLite inbox rows are the sole replay journal: no second plaintext snapshot,
 * no new privacy retention path, and no separate timer or deferred queue.
 */
export class DurableSemanticActivation {
  constructor(runtime) { this.runtime = runtime; this.routing=new StandingSemanticRouting(runtime); this.invalidate(); }
  invalidate() {
    this.pipeline = new ActivationPipeline({ coalesceWindowMs: 0, now:()=>this.runtime.database.now() });
    this.results = new Map();
    this.cursor = 0;
    this.epoch = null;
  }
  applyTaskPolicy(task, activation) {
    if (!this.runtime.flags().semanticGate || task?.kind !== 'standing_intent') return activation;
    let allowed = false;
    try { allowed = this.allows(this.runtime.sourceForTask(task).eventId,{intentId:task.standingIntentId,intentVersion:task.intentVersion}); } catch {}
    return allowed ? activation : { ...activation, activate: false, semanticHold: true };
  }
  #event(input, receivedAt) {
    if (!input || !['email.received', 'document.modified'].includes(input.type)) return null;
    if (['AGENT_SELF', 'AUTOMATION'].includes(input.meta?.originClass)
      || input.type === 'email.received' && isAutomatedSender(input.payload?.from)) return null;
    const payload = input.payload || {};
    const account = payload.accountEmail || payload.accountId || '';
    const resource = input.type === 'email.received' ? payload.threadId || payload.id : payload.id;
    if (!resource) return null;
    // Only connector-supplied structural project IDs link threads. No LLM/text
    // entity guesses and no implicit cross-provider or cross-account aliases.
    const objectId = digest([input.connectorId, account, input.type === 'email.received' ? 'thread' : 'resource', resource]);
    const entityKey = payload.projectId ? digest([input.connectorId, account, 'project', payload.projectId]) : objectId;
    return { id: input.id, source: digest([input.connectorId, account, payload.projectId || null]), objectId, entityKey,
      version: input.providerRevision, providerAt: input.at, at: receivedAt, effectiveAt: receivedAt,
      text: input.type === 'email.received' ? `${payload.subject || ''}\n${payload.body || ''}` : `${payload.title || ''}\n${payload.content || ''}` };
  }
  #available(id) {
    const { db, privacy } = this.runtime;
    const row = db.prepare("SELECT e.event_json,e.provider FROM durable_inbox e JOIN source_records s ON s.kind='event' AND s.id=e.id WHERE e.id=? AND e.state!='forgotten' AND s.active=1").get(String(id));
    if (!row || privacy.permissionRevoked(row.provider) || privacy.forgotten('event', String(id))) return null;
    return parse(row.event_json);
  }
  #refresh() {
    const { database, db, privacy } = this.runtime;
    const epoch = `${database.get('privacy_epoch')}|${database.get('revoked_connectors', '[]')}`;
    if (this.epoch !== epoch) { this.invalidate(); this.epoch = epoch; }
    const rows = db.prepare("SELECT rowid,id,provider,event_json,received_at FROM durable_inbox WHERE rowid>? ORDER BY rowid");
    for (const row of rows.iterate(this.cursor)) {
      this.cursor = row.rowid;
      if (privacy.permissionRevoked(row.provider) || !this.#available(row.id)) continue;
      const event = this.#event(parse(row.event_json), row.received_at);
      if (!event) continue;
      const result = this.pipeline.process(event, {
        archiveLookup: ids => ids.map(id => this.#available(id)).filter(Boolean),
        // Semantic admission never grants work: the existing intent prefilter,
        // predicate, budgets, current policy, and grounded executor still apply.
        decide: ({ missingRecordIds }) => ({ trigger: missingRecordIds.length === 0 })
      });
      if (this.results.size >= RESULT_CAP) this.results.delete(this.results.keys().next().value);
      this.results.set(event.id, {...result,objectId:event.objectId,entityKey:event.entityKey});
    }
  }
  routingContext(event, currentFields) {
    const payload = event.payload || {};
    const resource = event.type === 'email.received' ? payload.threadId || payload.id : payload.id;
    const account = payload.accountEmail || payload.accountId || '';
    // Structural scope is the same host/connector-bound scope as #event. Text
    // aliases and model-supplied IDs cannot expand this retrieval boundary.
    const rows = this.runtime.db.prepare(`SELECT e.id FROM durable_inbox e
      JOIN source_records s ON s.kind='event' AND s.id=e.id AND s.active=1
      WHERE e.rowid<(SELECT rowid FROM durable_inbox WHERE id=?) AND e.state!='forgotten' AND e.provider=?
      AND COALESCE(NULLIF(json_extract(e.event_json,'$.payload.accountEmail'),''),json_extract(e.event_json,'$.payload.accountId'),'')=?
      AND ((json_extract(e.event_json,'$.type')=? AND
        CASE WHEN json_extract(e.event_json,'$.type')='email.received'
        THEN COALESCE(NULLIF(json_extract(e.event_json,'$.payload.threadId'),''),json_extract(e.event_json,'$.payload.id'))
        ELSE json_extract(e.event_json,'$.payload.id') END=?)
        OR (? IS NOT NULL AND json_extract(e.event_json,'$.payload.projectId')=?))
      ORDER BY e.rowid DESC LIMIT 65`).all(event.id, event.connectorId, account, event.type, resource, payload.projectId || null, payload.projectId || null);
    if (rows.length > 64) return { complete: false, priorSources: [] };
    let characters = currentFields.subject.length + currentFields.body.length;
    const priorSources = [];
    for (const row of rows) {
      const source = this.#available(row.id);
      if (!source || !this.#event(source, iso(this.runtime.database.now()))) continue;
      const fields = this.routing.fields(source);
      characters += fields.subject.length + fields.body.length;
      if (!fields.complete || characters > 800) return { complete: false, priorSources: [] };
      priorSources.unshift({ id: source.id, subject: fields.subject, body: fields.body });
    }
    return { complete: true, priorSources };
  }
  #reviewBlocked(mapped, intentId, intentVersion) {
    for (const id of this.routing.reviewEvents(intentId, intentVersion)) {
      const source = this.#available(id);
      const prior = source && this.#event(source, iso(this.runtime.database.now()));
      if (prior && (prior.objectId === mapped.objectId || prior.entityKey === mapped.entityKey)) return true;
    }
    return false;
  }
  allows(eventOrId,{evaluation=false,intentId=null,intentVersion=null}={}) {
    if (!this.runtime.flags().semanticGate) return true;
    this.#refresh();
    const id = typeof eventOrId === 'string' ? eventOrId : eventOrId?.id;
    const source = this.#available(id);
    if (!source) return false;
    const mapped = this.#event(source, iso(this.runtime.database.now()));
    // Unhandled source families keep their existing production contracts.
    if (!mapped) return true;
    const result = this.results.get(id);
    const constraints = this.pipeline.ledger.query({ entityKey: mapped.entityKey, objectId: mapped.objectId, at: iso(this.runtime.database.now()) });
    const blocker = constraints.find(item => ['cancel', 'retract', 'hold'].includes(item.effect));
    const missing = constraints.some(item => item.requiredRecords.some(record => !this.#available(record)));
    // The delivered classifier recognizes arbitrary rule prose but does not evaluate
    // its conditions. A successful archive reread is not proof they are satisfied.
    // Until an explicitly grounded interpreter exists, keep those constraints
    // restrictive (including late rules at preparation/acceptance), never bypassed.
    const needsReview = constraints.some(item => !['cancel', 'retract', 'hold'].includes(item.effect));
    const routing=this.routing.enabled();
    const candidate=routing && this.routing.candidate(result);
    const reviewBlocked=routing && this.#reviewBlocked(mapped,intentId,intentVersion);
    const latest=routing ? [...this.results.entries()].filter(([,r])=>this.routing.candidate(r) && (r.objectId===mapped.objectId || r.entityKey===mapped.entityKey)).at(-1)?.[0] : id;
    const routed=!routing || latest===id && (evaluation || this.routing.admitted(source,intentId,intentVersion));
    const allowed = !reviewBlocked && !blocker && !missing && !needsReview && (result?.action === 'trigger' || candidate) && routed;
    const reason = reviewBlocked ? 'semantic_review_requires_owner' : routing && !routed ? 'semantic_model_pending_or_stale' : blocker ? `blocked_by_${blocker.effect}` : missing ? 'required_record_unavailable' : needsReview ? 'constraint_requires_explicit_review' : result?.reason || 'gate_history_evicted';
    const outcome = allowed ? routing && evaluation ? 'EVALUATE' : 'ADMITTED' : 'SUPPRESSED';
    const decisionId = `semantic:${digest([id, outcome, reason, blocker?.id || null])}`;
    this.runtime.db.prepare("INSERT OR IGNORE INTO activation_decisions(id,event_a,event_b,stage,outcome,reason_code,evaluator_version,created_at) VALUES(?,?,?,'semantic_gate',?,?,?,?)")
      .run(decisionId, id, blocker?.sourceEventId || null, outcome, reason, VERSION, iso(this.runtime.database.now()));
    return allowed;
  }
}
