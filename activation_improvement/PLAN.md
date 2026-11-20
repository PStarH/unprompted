# Event-Triggered Activation Study — Pre-Registered Plan (`PLAN.md`)

> Pre-registered before executing the full 7-arm 180-day benchmark matrix. All arms (baselines and improvements, including negative or mixed results) are reported under identical corpus, ground truth, pricing, and scoring rules.

## 1. Problem Decomposition

In an unprompted personal assistant connected to Notion and Gmail, incoming events arrive continuously without an explicit user command. Before starting downstream work, the activation layer must answer three questions:

1. **Should this change trigger?** (e.g., silence typo-only edits, autosaves, unrelated pages, duplicate redeliveries, stale out-of-order versions, and revoked-permission stubs; wake on real scheduling/delivery changes, confirmations, reschedules, and withdrawals.)
2. **Which standing intent(s) does it affect?** (A single Notion page edit may affect multiple standing intents, such as `calendar` and `prep`, or may trigger a cross-thread standing intent established weeks earlier in email.)
3. **Which historical records must be consulted?** (Missing a 3-week-old email constraint, a cross-topic retraction/hold, or a newer version watermark causes missed reminders, false triggers, or expensive fallback rereads.)

Two competing failure axes define the design space:

- **Cold-Wake Tax**: If every event wakes an LLM after the KV prefix cache expires (or after a prefix rewrite/restart), the assistant pays full cold prefill cost and latency even on the ~96–97% of events that should remain silent.
- **Under-Reading Error & Reread Penalty**: Aggressively shrinking context (via rolling summaries, narrow top-K retrieval, or isolated topic agents) drops cross-thread constraints, retractions, or version watermarks. That causes silent false actions, missed triggers, or multi-round rereads that erase the savings.

## 2. Corpus & Ground Truth Specification

We reuse the frozen 180-day, two-seed (`719`, `1049`) Notion + Gmail workload from prior research (`10,184` base deliveries: `7,306` Notion + `2,878` Gmail across 26 event cases; `308` positive deliveries expecting `464` dispositions; `9,876` silent deliveries; `deadline_seconds = 300`) and extend it with a clearly tagged, deterministic **Delta Layer (`delta_cross_thread`)** on the exact same seeds `[719, 1049]` and 180-day timeline to cover the known gaps:

| Delta Case | Source | Expected Trigger | Purpose |
| --- | --- | --- | --- |
| `typo_only_watched_page` | Notion | Silent (`typo_only`) | 1-character typo fix on an actively watched planning page |
| `cross_thread_rule_setup` | Gmail | Silent (`rule_registration`) | Establishes a standing cross-thread rule 21 days prior (e.g., if delivery shifts from Friday to next Monday, notify finance & logistics) |
| `delivery_shift_cross_thread_trigger` | Notion | Trigger (`notify_shift`) | Watched page changes Friday delivery to next Monday, triggering the 21-day-old email intent; `required_records` includes that email |
| `cross_topic_retraction_mail` | Gmail | Silent (`retraction_registration`) | Email in a separate topic (`finance`/`ops`) places a hold/retraction on a specific area's confirmations |
| `retracted_confirmation_suppressed` | Notion | Silent (`cross_topic_retracted`) | Subsequent confirmation edit on the retracted area's page; must stay silent because of the cross-topic retraction (`required_records` includes the retraction email) |
| `stale_version_after_withdraw` | Notion | Silent (`stale_reordered_version`) | Out-of-order older version arriving after a newer withdrawal; `required_records` includes the newer withdrawal record |

Both the **Full Combined Corpus** and the **Base 10,184 Slice / Delta Slice** breakdowns are reported in `RESULTS.md`.

Every event has deterministic ground truth in `corpus/labels.jsonl`:
- `should_trigger`: `boolean`
- `intent_id`: primary expected intent ID or `"none"`
- `intent_ids`: array of all expected intent IDs
- `expected_dispositions`: `[{ intent, action, deadline_seconds, deadline_at }]`
- `required_records`: array of prior record IDs required for a sound decision
- `deadline`: ISO-8601 deadline timestamp (`at + 300s`) or `null` when silent
- `silent_reason`: explicit reason tag when `should_trigger === false`

## 3. Frozen Pricing Table, Tokenizer & Cache Physics

### 3.1 Pricing Table (Frozen 2026-11-19)

Primary pricing uses the public **DeepSeek-V3.2 / `deepseek-chat` standard API tier** (reference date `2026-11-19`, USD per 1,000,000 tokens), plus a smaller triage tier for two-tier architectures:

| Tier | Model Reference | Cold Input (Cache Miss) | Cached Input (Cache Hit) | Cache Write Surcharge | Output |
| --- | --- | ---: | ---: | ---: | ---: |
| Primary Reasoner | `deepseek-chat` (ref 2026-11-19) | `$0.28 / 1M` | `$0.028 / 1M` (0.10x) | `$0.00 / 1M` | `$0.42 / 1M` |
| Small Triage / Extractor | `deepseek-flash-triage` (ref 2026-11-19) | `$0.07 / 1M` | `$0.007 / 1M` (0.10x) | `$0.00 / 1M` | `$0.14 / 1M` |

A secondary sensitivity check using **Anthropic-style pricing** (`$3.00` cold input / `$0.30` cached read / `$3.75` cache write / `$15.00` output per 1M tokens) is computed on the exact same token counts and reported in `RESULTS.md`.

### 3.2 Deterministic Offline Tokenizer

Because no network tokenizer is invoked offline, all arms use the exact same deterministic token estimator:
- `estimateTokens(text) = Math.ceil(Buffer.byteLength(String(text), 'utf8') / 3.6)`
- Fixed base prompt components (identical across all arms that wake the primary model):
  - `SYSTEM_PROMPT_TOKENS = 1,250`
  - `TOOL_SCHEMAS_TOKENS = 1,850`
  - `USER_PROFILE_TOKENS = 900`
  - Total immutable base cold-start payload = `4,000` tokens per cold LLM wake.

### 3.3 Prefix Cache Physics & Latency Proxy

- **KV Prefix Cache TTL**: `300` seconds (5 minutes) virtual time per cache slot.
- **Cache Hit Condition**: Exact match on `(cache_slot_id, prefix_sha256)`, elapsed time `<= 300s` since last call on that slot, and `event.restart_before !== true`.
- **Latency Proxy (ms)**:
  - Deterministic local gate (no LLM call): `12 ms`
  - Per LLM call: `180 ms + 0.015 * cold_input_tokens + 0.002 * cached_input_tokens + 12 * output_tokens`
  - Per external tool / reread roundtrip: `+220 ms`
  - Micro-batch queueing delay (I4 only): actual virtual wait seconds (`<= 45s`) added to `latency_seconds` for on-time SLA evaluation.

### 3.4 Complete Token & Cost Accounting

Every arm records and bills all 7 token buckets:
1. `cold_input_tokens` (miss prefill + uncached event suffix)
2. `cached_input_tokens` (warm prefix reuse)
3. `output_tokens` (classification/decision JSON + tool calls)
4. `retrieval_tokens` (injected retrieved records + tool roundtrip overhead)
5. `write_tokens` (rolling summary updates, constraint/ledger extraction writes — including writes for rules that never fire again)
6. `reread_tokens` (targeted evidence rereads or fallback history reads when missing evidence is detected)
7. `retry_tokens` (retries on incomplete/ambiguous verification or duplicate-receipt checks)

## 4. Experimental Arms (3 Baselines + 4 Product-Layer Improvements)

### Baselines

1. **`B1_rolling_summary` (High-Frequency Rolling Summary)**
   - *Mechanism*: Maintains a capped rolling natural-language summary (`<= 1,800` tokens) of recent Notion/Gmail activity, rewritten via an LLM summary call every 8 events (or after any major status change). Every incoming event wakes the primary LLM with `[base_4000 + rolling_summary + event]`.
   - *Assumptions*: A continuously updated summary compresses 180 days into bounded context.
   - *Expected Failure Modes*: Frequent summary rewrites invalidate the KV prefix cache (near-zero cache reuse); compression drops 21-day-old cross-thread rules, cross-topic retractions, and exact version watermarks, causing missed cross-thread triggers, false triggers on retracted/stale items, and high write + wake cost.

2. **`B2_external_retrieval` (External BM25 Retrieval + Recent Window)**
   - *Mechanism*: Indexes all historical records in an offline lexical BM25 index. Every incoming event wakes the primary LLM with `[base_4000 + recent_3_events + top_K=6 BM25 records + event]`. When retrieved snippets look ambiguous, performs 1 extra retrieval tool roundtrip (`K=6` more records).
   - *Assumptions*: Lexical similarity surfaces relevant prior constraints without holding full history.
   - *Expected Failure Modes*: Every silent event still pays a cold wake + retrieval prefill + tool roundtrip; top-K lexical retrieval gets drowned by 180 days of noise (`unrelated_page`, `autosave`) and misses cross-topic retractions or cross-thread rules with low lexical overlap; increasing K raises prefill cost.

3. **`B3_topic_agents` (Topic-Split Agents)**
   - *Mechanism*: Routes each event to one of 13 topic-isolated agents (12 area topics + `general`), each with its own prompt prefix, topic history buffer, and KV cache slot. Each agent independently loads `[base_4000 + topic_history + event]`.
   - *Assumptions*: Isolating history by topic keeps per-agent context smaller and more focused.
   - *Expected Failure Modes*: Splitting traffic across 13 agents stretches inter-arrival gaps per agent beyond the 5-minute cache TTL, causing repeated cold starts and duplicated `[base_4000]` loads; strict topic boundaries blind an agent to cross-topic retractions and cross-thread rules originating in another topic.

### Product-Layer Improvements

4. **`I1_deterministic_gate_scope` (Deterministic Gate + Version Watermark + Scoped Recovery)**
   - *Mechanism*: Adds a zero-LLM Layer-0 deterministic gate before waking the model: drops unreadable/revoked/missing-body events, unwatched objects/threads, exact redeliveries, whitespace-only no-op versions, stale out-of-order versions (`version < max_seen_version` or `provider_at < max_seen_provider_at`), and typo-only edits (normalized edit distance <= 2 with no date/time/status/action-verb change). Events passing Layer 0 wake the primary LLM with only the bound `StandingIntent` spec + object/thread history.
   - *Assumptions*: ~95%+ of incoming events can be filtered deterministically without losing true positives.
   - *Expected Failure Modes*: Massive cost reduction, but single-scope recovery still misses cross-thread constraints and cross-topic retractions stored outside the event's own object/thread.

5. **`I2_compiled_intent_ledger` (Compiled Standing-Intent Ledger + Global Cross-Thread Constraint Registry)**
   - *Mechanism*: Extends I1 with a versioned **Global Constraint & Retraction Registry** populated at write-time by a lightweight small-model extractor whenever an email/page contains rule/retraction/override signals (write cost fully billed). On Layer-0 pass, the runtime deterministically injects matching active cross-thread constraints/retractions (with `source_record_id` pointers) and deduplicates identical semantic evaluations across multiple intents bound to the same page (`confirm_multi` shares 1 LLM call).
   - *Assumptions*: Explicit write-time compilation of constraints/retractions makes cross-thread and cross-topic rules available at O(active rules) read cost.
   - *Expected Failure Modes*: If a cross-thread rule or retraction uses phrasing missed by the write-time trigger heuristic, or if a subtle state conflict requires checking an older raw version not in the registry, I2 can still misclassify without a pre-action reread.

6. **`I3_evidence_audit_reread` (Two-Tier Triage + Action-Gated Evidence Audit & Targeted Reread)**
   - *Mechanism*: Combines I2's deterministic gate and compiled constraint registry with: (a) a small-model Tier-1 semantic triage filter on borderline watched-page changes (e.g., `scope_noise`, `thread_noise`, `title_only`, `irrelevant_field`, `new_mail_same_subject`) so the primary reasoner only wakes on genuine semantic deltas; and (b) a **Pre-Action Evidence Audit** before committing any disposition (`confirm`, `reschedule`, `withdraw`, `notify_shift`). If any required evidence slot (`source_body`, `latest_version`, `authority_scope`, `supersession_chain`, or entity-linked cross-topic hold check) is unverified, the runtime performs a targeted reread of only the missing record IDs (billing `reread_tokens` + tool roundtrip latency) before committing.
   - *Assumptions*: Combining deterministic filtering, cheap Tier-1 triage, compiled constraints, and deterministic pre-action evidence audits eliminates both cold-wake waste and under-reading errors.
   - *Expected Failure Modes*: Higher write + triage + targeted-reread overhead than I1 on pure single-thread workloads; if the archive has many false-positive hold keywords, targeted rereads increase latency and token spend.

7. **`I4_cache_pinned_microbatch` (Cache-Pinned Static Prefix + Deadline-Aware Micro-Batching)**
   - *Mechanism*: Keeps I3's full accuracy stack (Layer-0 gate + Tier-1 triage + compiled registry + pre-action evidence audit) and adds: (a) strict separation of the immutable `[base_4000]` static prefix from dynamic suffix state so consecutive wakes within the 5-minute TTL always hit KV cache; and (b) a bounded `45s` deadline-aware micro-batch window (`<= 45s` out of `300s` SLA) that coalesces concurrent/bursty wakes onto a single warm-prefix session.
   - *Assumptions*: Amortizing cold prefills across bounded bursts and pinning the static prefix lowers cost per on-time trigger without hurting accuracy.
   - *Expected Failure Modes*: Adds up to `45s` queuing delay to median/P95 latency; under tighter SLAs (e.g., `< 30s`), micro-batching would cause SLA misses (`correct_late`).

## 5. Metrics Definition (Pre-Registered)

- **On-Time Window**: `latency_seconds <= 300` (5 minutes from logical arrival `at`).
- **Primary Metric**:
  $$\text{Cost per On-Time Correct Trigger} = \frac{\text{Total Cost (USD)}}{\text{Count of On-Time Correct Dispositions}}$$
  If `Count of On-Time Correct Dispositions === 0`, report `undefined` (never divide by zero).
- **Secondary Metrics (reported per arm)**:
  - `tokens_per_1k_events`: total tokens per 1,000 events, split into `cold_input`, `cached_input`, `output`, `write`, `retrieval`, `reread`, `retry`
  - `missed_triggers` (FN): labeled positive dispositions not triggered on time (includes both missed and late `> 300s`)
  - `false_triggers` (FP): triggered dispositions with no matching labeled positive (including wrong intent, wrong action, or firing on silent/retracted/stale events)
  - `duplicate_triggers`: extra triggers for the same `(event_cluster_or_event_id, intent_id, action)` beyond the first
  - `total_cost_usd`: full 180-day cost including cold/warm input, output, write, retrieval, reread, and retry
  - `latency_ms` distribution: `p50`, `p95`, `p99`, `max` (and per-event token `p50`/`p95`/`p99`)
  - `cache_hit_rate`: `cached_input_tokens / (cold_input_tokens + cached_input_tokens)` across LLM calls
  - `evidence_coverage_rate`: fraction of triggered/suppressed decisions that consulted all `required_records[]`
