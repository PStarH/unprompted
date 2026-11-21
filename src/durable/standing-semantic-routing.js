import { createHash } from 'node:crypto';
import { analyzeActivationText } from './activation-text.js';
import { iso } from './database.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Optional L1 uses the existing accounted standing predicate operation.
 * Receipts are restrictive classification metadata, never authority or prose.
 */
export class StandingSemanticRouting {
  constructor(runtime) { this.runtime = runtime; }

  enabled() {
    const flags = this.runtime.flags();
    return flags.semanticGate && flags.semanticRouting;
  }

  supports(event) { return ['email.received', 'document.modified'].includes(event?.type); }
  candidate(result) { return result?.action === 'trigger' || result?.reason === 'no_semantic_signal'; }

  fields(event) {
    const payload = event.payload || {};
    const subject = analyzeActivationText(event.type === 'email.received' ? payload.subject : payload.title);
    const body = analyzeActivationText(event.type === 'email.received' ? payload.body : payload.content);
    return {
      subject: subject.fresh,
      body: body.fresh,
      complete: !subject.ambiguous && !body.ambiguous && subject.fresh.length <= 200 && body.fresh.length <= 600
    };
  }

  valid(proposal, fields) {
    return Boolean(proposal && !Array.isArray(proposal)
      && Object.keys(proposal).sort().join(',') === 'confidence,disposition,matched,quote'
      && typeof proposal.matched === 'boolean'
      && Number.isFinite(proposal.confidence) && proposal.confidence >= 0 && proposal.confidence <= 1
      && ['CHANGE', 'IRRELEVANT', 'RESTRICT', 'REVIEW'].includes(proposal.disposition)
      && (proposal.quote === null || typeof proposal.quote === 'string' && proposal.quote.length > 0
        && (fields.subject + '\n' + fields.body).includes(proposal.quote))
      && (!proposal.matched || proposal.disposition === 'CHANGE')
      && (proposal.disposition === 'REVIEW' || proposal.confidence >= 0.8));
  }

  key(event, intent) {
    const runtime = this.runtime;
    return 'routing:' + digest(['l1-standing-v1', event.id, event.payload, intent.id, intent.version,
      runtime.database.get('activation_generation:semanticGate', '0'),
      runtime.database.get('model_version', '0'), runtime.database.get('privacy_epoch')]);
  }

  record(event, intent, outcome) {
    const runtime = this.runtime;
    runtime.db.prepare("INSERT OR IGNORE INTO activation_decisions(id,event_a,event_b,stage,outcome,reason_code,evaluator_version,created_at) VALUES(?,?,NULL,'semantic_routing',?,?,?,?)")
      .run(this.key(event, intent), event.id, outcome, 'structured_native_assessment', this.reviewScope(intent.id, intent.version), iso(runtime.database.now()));
  }

  // Review is host-scoped and survives a model change. Only an explicit owner
  // intent revision/mode change can reset this barrier, never another model answer.
  reviewScope(intentId, intentVersion) {
    return digest([intentId, intentVersion, this.runtime.database.get('activation_generation:semanticGate', '0')]);
  }

  *reviewEvents(intentId, intentVersion) {
    if (!intentId || intentVersion == null) return;
    const rows = this.runtime.db.prepare("SELECT event_a FROM activation_decisions WHERE stage='semantic_routing' AND outcome='REVIEW' AND evaluator_version=?");
    for (const row of rows.iterate(this.reviewScope(intentId, intentVersion))) yield row.event_a;
  }

  admitted(event, intentId, intentVersion) {
    const runtime = this.runtime;
    const intent = runtime.intents.get(intentId);
    return Boolean(intent && intent.status === 'active' && intent.version === intentVersion
      && runtime.db.prepare("SELECT 1 FROM activation_decisions WHERE id=? AND stage='semantic_routing' AND outcome='ADMITTED'")
        .get(this.key(event, intent)));
  }
}
