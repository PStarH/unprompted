# Activation hardening and public synthetic pressure evaluation

## Security and lifecycle contracts

- Canonical evidence uses NFKC, selected zero-width format removal, basic HTML
  entities and fresh unquoted text. Full Cyrillic/Latin confusable protection is
  **not** claimed. Folded Gmail reply headers and code/blockquote/signature
  boundaries exclude historical examples; malformed/oversized/ambiguous input
  and raw calendar attachments require review. Text never grants owner powers.
- Active/versioned watermarks and disposable noise have separate bounded maps.
  Noise cannot evict active versions. At active capacity an unknown active object
  requires review, rather than silently forgetting an old active version.
  Noise/exact-ID replay protection is finite; this is not an infinite-history or
  byte-independent memory guarantee. Input-size and cardinality bounds differ.
- Coalesced work is explicitly flushed before a later window, or accounted for
  as superseded by an urgent restrictive update. A flush acknowledges work only
  after a successful decision; exceptions leave unprocessed items retryable.
  A reentrant new event cannot be consumed by an older flush acknowledgement.
- `senderRole`, `urgent`, `forceWake` and `loadedRecordIds` in event payloads are
  not authority. A host may explicitly supply `trustedUrgency`, `authorityForEvent`
  or the Gate's force-wake option. Production does not default any sender to owner.
  Ledger `record(entry, {principal})` and `supersede(id, source, {principal})`
  require an out-of-band trusted principal match. There is no natural-language
  `releaseHolds` interface. Same-ID replacement cannot weaken a restriction.
- Imported snapshots default to a global hold. `{trusted:true}` is an explicit
  host assertion about a validated local snapshot, **not** a request field or
  permission inferred from the snapshot. Persisted principals are not authority:
  a trusted `authorityForRecord` binder must revalidate them. Production instead
  reconstructs from the durable, privacy-filtered journal; it does not import
  arbitrary Pipeline snapshots. This is not a new grant or resume endpoint.
- Trusted wall time controls expiration, interruption retention, clock-rollback
  quarantine and quiet hours. Finite quotas retain a capped rolling history;
  unlimited quota retains none. Ordinary work cannot gain extra quota by history
  truncation or a forged provider timestamp; trusted urgency remains bounded.
- Ledger pruning removes expired/superseded entries and empty indexes while
  retaining bounded replay tombstones. Active entries are never silently evicted.
  Active/tombstone exhaustion latches a global review hold: availability is
  intentionally traded for safety until a trusted journal rebuild/repair. Full
  audit history belongs to the existing durable journal, not this bounded cache.
- Mandatory context must come from actual archive reads; payload read claims
  cannot bypass missing originals. Current production generation, privacy,
  source-availability and late-constraint fences remain mandatory. Arbitrary
  rule prose still requires explicit review; no generic NLP auto-release added.

## Reproducible synthetic evaluation

```
node --expose-gc eval/pressure-benchmark.mjs --seed 71 --out /tmp/activation-pressure-unique.json
```

Choose a new output path (the script refuses to overwrite existing evidence).
`--weights /path/to/weights.json` overrides non-negative documented coefficients:
`unsafeDispatch=10`, `missedUrgent=3`, `falseTrigger=2`,
`falseSuppression=1`, `excessWake=0.5`. Score is
`100 * (correct - weightedRegret) / total`; safety and false-trigger penalties
can both apply. Raw action accuracy, model wakes and classifications are also
reported. Safe escalation is not unsafe dispatch. “CatastrophicFail” is only a
synthetic unsafe-preparation classification, not evidence of an actual email,
payment or production catastrophe. No P0 is inferred from a test failure.

The original cited commit and script were unavailable in the inspected local
refs/bundle. This benchmark was recreated from actual observable APIs, not
recovered from or numerically compared against that missing historical baseline.

- 22 public phrase families, 66 cases: seeded family-disjoint dev/eval splits,
  headline eval score and dev gap. Both splits are developer-visible, **not blind**.
  Dirty examples include HTML/entities, Markdown, fenced code, reply folds,
  signatures, legal footers and calendar attachments. Unknown paraphrases are
  deliberately retained to expose incomplete deterministic language coverage.
- One shared 600-event/40-project/30-simulated-day Pipeline, five disk snapshot
  restarts, source/account-scoped identities, mandatory record rereads, seeded
  approximately 10% duplicate/reorder/jitter arrivals and interleaved flushes.
  This models at-least-once lifecycle, not genuinely concurrent database races.
- A 300-change/72-simulated-hour backlog after spending attention quota checks
  trusted urgent survival and rejection of forged sender urgency.
- A scripted context-inspecting oracle uses **real DurableRuntime local
  prepare/accept/readback** and idempotent feedback. Real persisted preferences
  and source evidence are checked; long deferred critical evidence must block
  preparation even when the mock returns a plausible proposal. The oracle is
  not an independent semantic model and cannot validate broad language quality.
- Five waves of 5,000 events, six retained-heap samples, optional explicit GC,
  state cardinalities and OLS bytes/event slope. The synthetic hot-256-object
  workload and V8/platform noise do not prove arbitrary-workload leak freedom.

No live LLM, real provider, payment, credential or grant mutation is involved.
Passing safety invariants is not a semantic-quality, live recovery, human
onboarding-time, cross-platform or release-ready claim. General Layer-1 semantic
routing remains a separate design with its own authorization and evaluation.


## Completion follow-up: preserve an honest comparison

The public family split, expected labels, regret coefficients and scoring formula
are unchanged. Two independently demonstrated defects were corrected: the
scripted context oracle must not change its answer on initial capitalization,
and balanced fenced code is not an unterminated inline backtick. Inline/unclosed
code and legal ambiguity still require review. These may change the public score;
they do not establish paraphrase generalization. Unknown paraphrases remain
visible rather than being patched with corpus-specific policy regexes.

Optional production `semanticRouting` uses the existing native accounted standing
assessment and is tested independently with injected structured RPC responses.
The pressure oracle does not execute or score a real semantic model. Public
corpora are developer-visible, not blind held-out evaluation. Before any live
model evaluation, obtain explicit spend/data approval, a separate private corpus
and realistic cost/latency/uncertainty review. No live model or provider was called.
