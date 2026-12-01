import { randomUUID } from 'node:crypto';
import { iso } from './database.js';

const count = value => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
};

// `model_usage.input_tokens` keeps the provider-reported number for backward
// compatibility. OpenAI chat-completions and responses include cached reads in
// that number; Anthropic messages already separate them, and the Pi SDK
// reports input net of both cache read and cache write. Canonical uncached
// input subtracts only when the stored provider count includes the cache read.
const NON_CACHED_INPUT = `CASE WHEN protocol='messages' OR provider='pi'
  THEN input_tokens ELSE MAX(input_tokens-cache_read_tokens,0) END`;

const inputExcludesCache = ({ provider, protocol }) => protocol === 'messages' || provider === 'pi';

const canonicalTotals = (tokens, { provider, protocol }) => {
  const nonCachedInput = inputExcludesCache({ provider, protocol })
    ? tokens.input
    : Math.max(0, tokens.input - tokens.cacheRead);
  return { nonCachedInput, total: nonCachedInput + tokens.output + tokens.cacheRead + tokens.cacheWrite };
};

const withTotal = row => ({ ...row, total: row.nonCachedInput + row.output + row.cacheRead + row.cacheWrite });

/** Record-only model token accounting.
 *
 * One row per provider response. This is an observation ledger, not a budget:
 * there is no threshold, routing decision or cost estimate here. A response
 * without usage fields writes no row so an unknown report is never mistaken
 * for a real zero-token call.
 *
 * `input` is the legacy provider-reported count and is preserved unchanged:
 * chat-completions and responses include cache reads in it, while `messages`
 * and the Pi SDK report input and cache separately. `nonCachedInput` is the
 * canonical uncached prompt count. `total` is
 * `nonCachedInput + output + cacheRead + cacheWrite`, the same total the
 * token budget settles for identical usage. Both fields are additive. */
export class UsageLedger {
  constructor(database) { this.database = database; this.db = database.db; }
  record({ provider = 'model', protocol = 'unknown', model = null, input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = {}) {
    const storedProvider = String(provider || 'model').slice(0, 80);
    const storedProtocol = String(protocol || 'unknown').slice(0, 40);
    const tokens = { input: count(input), output: count(output), cacheRead: count(cacheRead), cacheWrite: count(cacheWrite) };
    if (!tokens.input && !tokens.output && !tokens.cacheRead && !tokens.cacheWrite) return null;
    const id = randomUUID(), at = iso(this.database.now());
    // A requestId supplied by a reasoner is deliberately not persisted:
    // token totals do not need workspace identifiers, so forgetting a task or
    // message needs no ledger purge. The request_id column stays unpopulated.
    this.db.prepare(`INSERT INTO model_usage(id,provider,protocol,model,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,created_at)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(id, storedProvider, storedProtocol,
      model == null ? null : String(model).slice(0, 200),
      tokens.input, tokens.output, tokens.cacheRead, tokens.cacheWrite, at);
    return { id, ...tokens, ...canonicalTotals(tokens, { provider: storedProvider, protocol: storedProtocol }), createdAt: at };
  }
  summary({ since = iso(this.database.now() - 30 * 86400000) } = {}) {
    // Grouping is capped for display; the total is aggregated separately so a
    // workspace with more than 50 provider/model combinations still totals all rows.
    const total = this.db.prepare(`SELECT COUNT(*) calls,COALESCE(SUM(input_tokens),0) input,
      COALESCE(SUM(output_tokens),0) output,COALESCE(SUM(cache_read_tokens),0) cacheRead,
      COALESCE(SUM(cache_write_tokens),0) cacheWrite,COALESCE(SUM(${NON_CACHED_INPUT}),0) nonCachedInput
      FROM model_usage WHERE created_at>=?`).get(since);
    const byProviderModel = this.db.prepare(`SELECT provider,protocol,model,COUNT(*) calls,
      COALESCE(SUM(input_tokens),0) input,COALESCE(SUM(output_tokens),0) output,
      COALESCE(SUM(cache_read_tokens),0) cacheRead,COALESCE(SUM(cache_write_tokens),0) cacheWrite,
      COALESCE(SUM(${NON_CACHED_INPUT}),0) nonCachedInput
      FROM model_usage WHERE created_at>=? GROUP BY provider,protocol,model ORDER BY calls DESC LIMIT 50`).all(since);
    return { since, total: withTotal(total), byProviderModel: byProviderModel.map(withTotal) };
  }
}
