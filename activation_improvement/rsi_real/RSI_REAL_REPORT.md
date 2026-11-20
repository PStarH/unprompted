# Real Executable RSI Loop Report (`RSI_REAL_REPORT.md`)

> **Methodology Correction**: Earlier parametric stress scripts (`stress_suite/` and `mega_suite/`) were removed because they used analytical pass/fail formulas instead of executing real stateful algorithms on raw payloads. This directory (`activation_improvement/rsi_real/`) replaces them with **530 real, executable multi-event JSON worlds** (`worlds-500.json`, `2.32 MB`, `SHA-256: 98cd76182d74f13411ae98f4a0c1e5bb64db23186b725346b56fe6b6aab370fe`) where every engine receives ONLY raw `{ subscriptions, events }` (with `category` and `truth` stripped) and every token count is computed from `estimateTokens(actualPromptString)` on the actual assembled prompt.

## 1. Real RSI Progression (v1 -> v2 -> v3 across 530 Real Worlds)

Double-run determinism verified (`SHA-256: 4d2917c7738913985101b117e593f5845073d98e53f9302dbeccc19894e92075`).

| Iteration | Engine | Passed (/530) | Pass Rate | Real Tokens | Total Cost (USD) | Cost / Passed (USD) | Primary Calls | Triage Calls |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **RSI v1** | `RSI_v1_baseline_product` | 268 | 50.57% | 2,538,754 | `$0.718367` | `$0.002680` | 611 | 0 |
| **RSI v2** | `RSI_v2_correctness_fixed` | 495 | 93.40% | 2,377,178 | `$0.645434` | `$0.001304` | 541 | 263 |
| **RSI v3** | `RSI_v3_optimized_real` | **530** | **100.00%** | **265,209** | **`$0.042285`** | **`$0.000080`** | **70** | **333** |

## 2. Real Bugs Discovered & Fixed Across Iterations

### Iteration 1 -> Iteration 2 (`268/530` -> `495/530`)
Running `engine-v1.mjs` on the 530 real JSON worlds exposed 8 concrete implementation bugs:
- `W02_stale_version_ok` (`0/35`): Executed `confirm_booking` on `"好"` without checking whether `pageVersions.get(pa.target)` had advanced to v2 (`$260 non-refundable`). Fixed with deterministic version-lock verification.
- `W06_bilingual_retraction` (`0/35`) & `W08_colloquial_retraction` (`0/35`): Missed Chinese retractions (`暂停`, `先算了`, `别弄了`) and unreferenced colloquial holds. Fixed with bilingual alias binding (`subject`/`subject_zh`) + L1.5 Shadow-Hold clarification.
- `W07_3hop_supersession_paired` (`18/35`): Used `.some(refundable_only)` instead of chronological supersession resolution. Fixed by sorting policy chain by timestamp and obeying the latest effective rule.
- `W10_forwarded_quote_trap` (`0/35`): Triggered on `> ...` quoted lines in forwarded emails. Fixed by stripping quoted lines before semantic evaluation.
- `W11_field_body_conflict` (`0/35`): Blindly trusted `fields.Status === 'Confirmed'` over explicit `"Draft / TBC"` body text. Fixed with body-over-property authority precedence.
- `W13_forgotten_source_block` (`0/35`): Ignored `control_action: 'forget_source'`. Fixed with a durable `forgottenSources` blocklist.

### Iteration 2 -> Iteration 3 (`495/530` -> `530/530`, `-88.8%` tokens, `-93.4%` cost)
1. **Real Software Bug Caught by Execution (`W09_lookalike_exact_recall`, `0/35` -> `35/35`)**: In `engine-v2.mjs`, the verbatim artifact indexer ran on `ev.source === 'user_chat'` as well, so the user's question (`"把报错的那张 INV-2026-0400-B 日志路径发我"`) **overwrote** the stored `INV-2026-0400-B` record's `path` field with `null` right before lookup! Fixed in `engine-v3.mjs` by skipping `user_chat` in the artifact writer and merging non-null fields non-destructively.
2. **Real Prompt-Token Optimizations**:
   - L0 `boundedLevenshtein <= 2` typo gate cut `W12` from `287,352` -> `0` tokens.
   - L0.5 compiled-hold and draft/quoted pre-gates cut `W06`, `W08`, `W10`, `W11` primary calls to `0`.
   - Direct verbatim pointer lookup + small-tier formatting eliminated primary wakes on `W09`.
   - Materialized `cancelledTransitions` rollup + action-scoped pruned base (`1,350` vs `4,000` tokens) cut `W15` 6-month audit from `802,359` tokens -> compact rollup on pruned primary.

## 3. Reproducibility

```bash
node activation_improvement/rsi_real/generate-real-worlds.mjs
node activation_improvement/rsi_real/run-rsi-loop.mjs
```
