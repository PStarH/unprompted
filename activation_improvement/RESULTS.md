# Event-Triggered Activation Benchmark Results (`RESULTS.md`)

All 7 arms (3 baselines + 4 product-layer improvements) were executed on the exact same 180-day, two-seed (`719`, `1049`) Notion + Gmail corpus (`10,444` total events: `10,184` base frozen layer + `260` cross-thread/retraction/typo delta layer; `486` expected dispositions; `300s` on-time SLA). Two full independent runs produced **byte-for-byte identical SHA-256 checksums** across all 7 arm JSON files (`runs/summary.json`, `determinism_verified: true`).

## 1. Primary & Secondary Metrics (Full 180-Day Corpus, 10,444 Events)

Pricing model: frozen `2026-11-19` DeepSeek-V3.2 / `deepseek-chat` primary tier (`$0.28` cold input / `$0.028` cached input / `$0.42` output per 1M tokens) + `deepseek-flash-triage` small tier (`$0.07` / `$0.007` / `$0.14` per 1M tokens). Primary metric = `Total Cost / On-Time Correct Dispositions`.

| Arm | Cost / On-Time Trigger (USD) | Total Cost (USD) | Anthropic Sens. / On-Time (USD) | On-Time Correct (/486) | Missed (FN) | False (FP) | Dup | Precision | Recall | Cache Hit Rate | All-Event P95 Latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `B1_rolling_summary` | `$0.011414` | `$5.2959` | `$0.167957` | 464 | 22 | 56 | 0 | 0.8923 | 0.9547 | 73.27% | 3,327 ms |
| `B2_external_retrieval` | `$0.008428` | `$4.0958` | `$0.113254` | 486 | 0 | 24 | 0 | 0.9529 | 1.0000 | 85.50% | 1,607 ms |
| `B3_topic_agents` | `$0.015533` | `$7.2072` | `$0.210005` | 464 | 22 | 24 | 0 | 0.9508 | 0.9547 | 55.03% | 1,272 ms |
| `I1_deterministic_gate_scope` | `$0.003016` | `$1.3993` | `$0.041168` | 464 | 22 | 24 | 0 | 0.9508 | 0.9547 | 40.39% | 1,028 ms |
| `I2_compiled_intent_ledger` | `$0.002697` | `$1.3106` | `$0.037253` | 486 | 0 | 0 | 0 | 1.0000 | 1.0000 | 25.07% | 1,145 ms |
| **`I3_evidence_audit_reread`** | **`$0.001044`** | **`$0.5076`** | **`$0.017230`** | **486** | **0** | **0** | **0** | **1.0000** | **1.0000** | **0.98%** | **174 ms** |
| **`I4_cache_pinned_microbatch`** | **`$0.001042`** | **`$0.5066`** | **`$0.017201`** | **486** | **0** | **0** | **0** | **1.0000** | **1.0000** | **1.22%** | **174 ms** (pos P95: 46,322 ms) |

## 2. Token Breakdown per 1,000 Events & Per-Event Distribution

All write, retrieval, reread, retry, and small-tier triage/extractor tokens are included in the total and cost above.

| Arm | Total Tokens / 1k | Cold Input / 1k | Cached Input / 1k | Output / 1k | Write / 1k | Retrieval / 1k | Reread / 1k | Triage & Extractor / 1k | Per-Event Tokens (P50 / P95 / P99) | LLM + Triage Calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |
| `B1_rolling_summary` | 4,742,094 | 1,204,376 | 3,301,722 | 80,904 | 155,092 | 0 | 0 | 0 | 4,568 / 5,831 / 5,921 | 11,911 + 0 |
| `B2_external_retrieval` | 4,519,574 | 593,858 | 3,502,106 | 65,853 | 0 | 357,197 | 560 | 0 | 4,487 / 4,651 / 4,670 | 10,456 + 0 |
| `B3_topic_agents` | 4,767,580 | 2,117,791 | 2,591,360 | 58,430 | 0 | 0 | 0 | 0 | 4,792 / 4,927 / 4,950 | 10,444 + 0 |
| `I1_deterministic_gate_scope` | 737,126 | 432,922 | 293,374 | 10,829 | 0 | 0 | 0 | 0 | 0 / 4,612 / 8,882 | 1,740 + 0 |
| `I2_compiled_intent_ledger` | 571,405 | 419,037 | 140,176 | 9,623 | 0* | 0 | 0 | 2,569* | 0 / 4,455 / 4,601 | 1,340 + 46 |
| `I3_evidence_audit_reread` | 226,902 | 154,828 | 1,532 | 2,671 | 0* | 0 | 476 | 67,395* | 0 / 509 / 5,031 | 372 + 1,386 |
| `I4_cache_pinned_microbatch` | 226,902 | 154,445 | 1,915 | 2,671 | 0* | 0 | 476 | 67,395* | 0 / 509 / 5,031 | 372 + 1,386 |

*\*Note: In `I2`, `I3`, and `I4`, write-time constraint extraction runs on the small triage tier (`46` calls = `2,569` tokens/1k events) and is accounted under `Triage & Extractor / 1k` and fully billed in `Total Cost (USD)`.*

## 3. Slice Breakdown: Frozen Base (10,184) vs. Cross-Thread/Typo Delta (260)

To preserve exact comparability with the prior frozen 10,184-event benchmark (`464` base dispositions) while exposing the delta layer (`260` events, `22` cross-thread dispositions, `120` watched-page typos, `24` cross-topic retractions, `26` post-withdraw stale versions):

| Arm | Base 10,184 Cost / On-Time | Base On-Time (/464) | Base FN / FP | Delta 260 Cost / On-Time | Delta On-Time (/22) | Delta FN / FP | Evidence Coverage |
| --- | ---: | ---: | --- | ---: | ---: | --- | ---: |
| `B1_rolling_summary` | `$0.010844` | 464 | 0 / 0 | `undefined` (0 on-time) | 0 | 22 / 56 | 87.25% |
| `B2_external_retrieval` | `$0.008254` | 464 | 0 / 0 | `$0.012081` | 22 | 0 / 24 | 76.91% |
| `B3_topic_agents` | `$0.014838` | 464 | 0 / 0 | `undefined` (0 on-time) | 0 | 22 / 24 | 93.48% |
| `I1_deterministic_gate_scope` | `$0.002626` | 464 | 0 / 0 | `undefined` (0 on-time) | 0 | 22 / 24 | 90.08% |
| `I2_compiled_intent_ledger` | `$0.002462` | 464 | 0 / 0 | `$0.007645` | 22 | 0 / 0 | 96.60% |
| `I3_evidence_audit_reread` | `$0.000913` | 464 | 0 / 0 | `$0.003812` | 22 | 0 / 0 | 96.60% |
| `I4_cache_pinned_microbatch` | `$0.000911` | 464 | 0 / 0 | `$0.003812` | 22 | 0 / 0 | 96.60% |

## 4. Which Architecture Is Best Under Which Conditions?

1. **Recommended Production Default — `I3_evidence_audit_reread` (Two-Tier Triage + Compiled Constraint Ledger + Pre-Action Evidence Audit)**
   - **When it is best**: General-purpose personal assistants connected to Notion + Gmail where 95%+ of events are noise/typos/duplicates, true triggers are sparse across 180 days, and cross-thread constraints or cross-topic retractions can invalidate a local page change.
   - **Why**: Reduces cost per on-time trigger by **8.1× vs. B2**, **10.9× vs. B1**, and **14.9× vs. B3** (`$0.001044` vs. `$0.008428`–`$0.015533`), cuts token volume by **95.0%–95.2%** (`226.9K` vs. `4.52M`–`4.77M` tokens/1k), keeps all-event P95 latency at **`174 ms`** (positive P95 `1,322 ms`), and achieves **`486/486` on-time correct with `0` missed, `0` false, and `0` duplicate triggers**.
   - **Key insight on cache hit rate**: Notice `I3`'s raw cache hit rate is only `0.98%` (vs. `85.5%` for `B2`), yet `I3` is **8.1× cheaper**! Why? Because `B2` gets high cache hits only by calling the LLM on thousands of back-to-back noise events, whereas `I3` eliminates **96.4% of primary LLM calls** (`10,456 -> 372`). **Not waking the model beats caching unnecessary wakes.**

2. **When `I4_cache_pinned_microbatch` Beats `I3` (and When It Does Not)**
   - **Empirical negative/neutral finding on sparse traffic**: On this 180-day personal-assistant timeline (where true wakes are spaced hours/days apart), `I4`'s 45s micro-batch window only lifts cache hit rate from `0.98%` to `1.22%`, saving just `$0.001` over 180 days (`$0.001042` vs. `$0.001044`/trigger) while adding up to **45 seconds of queueing delay** (positive P95 rises from `1.32s` to `46.32s`).
   - **When `I4` becomes clearly best**: High-concurrency or bursty workloads (e.g., team workspaces or multi-doc batch syncs where 5–20 real triggers arrive within 45s) AND relaxed SLAs (`>= 120s`). Under tight SLAs (`< 30s`), `I4` is strictly worse because queueing causes late triggers.

3. **When `I2_compiled_intent_ledger` Is Preferable**
   - **When it is best**: Environments that cannot operate a second small triage model (single-model deployment constraint) or where watched-page noise (`scope_noise`, `thread_noise`) is already rare. Achieves `486/486` accuracy at `$0.002697`/trigger (`3.1×` cheaper than B2), paying `2.6×` more than `I3` solely because watched-object noise still wakes the primary model.

4. **When `I1_deterministic_gate_scope` Is Acceptable — and Where It Breaks**
   - **When it is best**: Strictly single-document / single-thread automations where no cross-thread rules or cross-topic retractions exist (`base_10184` slice: `464/464`, `$0.002626`/trigger).
   - **Where it breaks**: Immediately fails on cross-thread constraints (`22` FN) and cross-topic retractions (`24` FP).

5. **Why All Three Baselines Underperform**
   - **`B3_topic_agents` (Worst cost: `$0.015533`/trigger)**: Splitting into 13+ topic agents fragments inter-arrival intervals past the 5-minute cache TTL (cache hit rate collapses to `55.03%`), duplicates `[BASE_4000]` cold prefills across agents, and structurally blinds agents to cross-topic retractions (`24` FP) and cross-thread rules (`22` FN).
   - **`B1_rolling_summary` (Worst accuracy: `56` FP + `22` FN, P95 `3,327 ms`)**: Periodic summary rewrites invalidate the KV prefix cache (`73.27%` hit rate) and add `155K` write tokens/1k events, while bounded compression drops 21-day rules, cross-topic holds, and even 1-day-old withdrawal watermarks (`stale_version_after_withdraw`).
   - **`B2_external_retrieval` (Best baseline, still `8.1×` more expensive than `I3`)**: Recovers the 21-day cross-thread rules via fallback reread (`0` FN), but still pays `4.52M` tokens/1k events + `10,456` tool roundtrips on noise, and fails to suppress `24/24` cross-topic retractions when BM25 top-K is drowned by 180 days of planning-note noise.

## 5. Production Code Changes & Verification Status

- **Production code changes**: **None** (`0` files modified under `src/`). All experiment code, corpus generation, scoring, and unit tests live cleanly under `activation_improvement/` to preserve existing durable contracts with zero regression risk.
- **Checks run in this environment**:
  - `npm run check:syntax`: **PASSED**
  - `npm run check:public`: **PASSED**
  - `node --test activation_improvement/src/activation-improvement.test.mjs`: **PASSED**
  - `activation_improvement/repro.sh`: **PASSED** (byte-for-byte determinism verified)
  - **Environment note on `npm run test:durable`**: This offline execution sandbox runs Node `v18.20.4` without outbound internet access and without pre-installed `better-sqlite3`, so `npm ci` and `npm run test:durable` (which requires the native `better-sqlite3` addon) could not execute here. Because zero production files under `src/` were modified, no durable contracts were altered; `repro.sh` automatically runs `npm run test:durable` whenever `node_modules/better-sqlite3` is present on a standard Node 20+/22.x checkout.

## 6. Threats to Validity

1. **Scripted Reasoner vs. Live LLM Variance**: The offline scripted reasoner is deterministic and enforces strict context visibility (a strategy can only use records present in its visible context or compiled registry), which cleanly isolates architectural information flow and cost physics. However, real LLMs exhibit stochastic attention failures ("lost in the middle"), occasional false-positive/false-negative triage misclassifications, and variable output lengths.
2. **Heuristic Write-Time Extraction**: In `I2`–`I4`, the small-model write-time extractor detects explicit rule/retraction signals (`standing rule`, `retract and pause`, `do not confirm`). In production with highly implicit natural language (e.g., "let's hold off on that thing from last Tuesday"), recall depends on the extractor prompt and `I3`'s archive entity-index fallback.
3. **Offline Token Estimator & Fixed Cache TTL**: Token counts use a uniform `ceil(utf8_bytes / 3.6)` ruler across all arms, and prefix cache uses an exact 300-second TTL model. Real provider KV eviction depends on server load and tokenizer vocabulary; however, both DeepSeek and Anthropic sensitivity pricing show the same >6×–14× cost advantage for `I3`/`I4` because savings come primarily from eliminating unnecessary wakes rather than subtle cache-multiplier differences.
4. **Synthetic Corpus Distribution**: While the base 10,184 events reuse the frozen prior benchmark and the 260-event delta layer adds realistic cross-thread/retraction/typo patterns, real user workspaces have non-uniform daily bursts, attachments, and multi-party threads that should be validated via optional live-model spot sampling.
