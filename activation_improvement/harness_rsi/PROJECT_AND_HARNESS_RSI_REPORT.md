# Project-Wide & Harness RSI Audit Report (`PROJECT_AND_HARNESS_RSI_REPORT.md`)

> Broadens the RSI loop from isolated Notion/Gmail event-triggering to Unprompted's actual production codebase (`src/durable/planning-context.js`, `src/engine.js`, `src/durable/rsi.js`), evaluation harness (`eval/harness.js`, `eval/activation-quality.js`, `eval/framework.js`), and core project documentation (`README.md`, `docs/PRD.md`, `docs/PRODUCT_DIRECTION.md`, `docs/TESTING.md`).

## 1. Real Production Code RSI: `src/durable/planning-context.js`

### Real Bug Confirmed on Unmodified Production Code
Running `node activation_improvement/harness_rsi/run-harness-rsi.mjs` against unmodified `src/durable/planning-context.js` reproduced the exact order-sensitivity vulnerability previously theorized in cold-wake notes:
- **`H01_manifest_global_policy_at_tail` (FAILED before fix)**: Under `budgetChars: 2200` (the exact budget used in `src/durable/runtime.js:345`), 24 ordinary task memories evicted a global refund policy (`scopeType: 'global', memoryKind: 'policy'`) at the tail to `deferred` (`selected=7, deferred=18`).
- **`H02_manifest_experience_not_starved` (FAILED before fix)**: 20 ordinary memories starved an arbitrated, non-advisory `omission_guard` Experience (`arbitration.decisions`) to `deferred`.
- **`H03_manifest_mandatory_deferred_flag` (FAILED before fix)**: When `budgetChars` was too small to fit even a mandatory global policy, `planningContextManifest` silently deferred it with no top-level signal for the runtime to halt/expand.

### Minimal Production Patch Applied (`src/durable/planning-context.js`)
Upgraded `planningContextManifest` to **strict constraint-first tiering** while keeping every existing return field intact:
1. **Tier 1 (Mandatory)**: Non-advisory active `experiences` + `global` / `policy` / `constraint` / `preference` / `retraction` / `rule` memories.
2. **Tier 2 (Advisory)**: Advisory `experiences`.
3. **Tier 3 (Ordinary)**: Remaining background memories in original order.
4. Added additive `selectionPolicy: 'constraint_first'` and `mandatoryConstraintsDeferred: boolean` (plus `mandatory` tag on deferred entries) so `runtime.js` can detect mandatory constraint overflow and trigger targeted expansion instead of acting blindly.

### Before vs. After Production RSI Verification
- `activation_improvement/harness_rsi/run-harness-rsi.mjs`: **`H01`/`H02`/`H03` went from `0/3` -> `3/3` PASS**; overall real production suite **`10/10` PASS**.
- `npm run eval`: **`27/27` scenarios PASS** (zero regression).
- `npm run eval:framework`: **`25/25` labelled accuracy (100%), `19/19` verified completions, `7/7` invariants OK** (zero regression).
- `npm run check:syntax` & `npm run check:public`: **PASS**.

## 2. Project Docs & Harness Audit Findings

1. **Stale Gap Note in `eval/activation-quality.js` (`KNOWN_GAP_NOTES.U3`)**:
   - `eval/activation-quality.js:46` still lists `U3` (*"Cancelled Calendar event is resurrected by a late older revision"*) as a known gap, **but real execution in `H04_engine_unavailable_watermark` proves `src/engine.js:72` already fixed it** (`Math.max(modifiedAt, unavailableRevisionAt || unavailableAt)` returns `disposition: 'stale_change'` and keeps `available: false`). `KNOWN_GAP_NOTES.U3` should be marked resolved after confirming on SQLite `npm run eval:activation-quality`.
2. **Missing Cold-Wake & Budget-Eviction Coverage in `eval/harness.js` & `eval/framework.js`**:
   - Existing `eval/scenarios.js` (27 scenarios) thoroughly validates evidence grounding, freshness withdrawal, and probe justification, **but has zero tests for**: (a) `planningContextManifest` constraint retention under budget pressure (`H01`–`H03`), (b) noise-flood zero-task silence (`H05`), (c) duplicate email / double-approve idempotency (`H06`), and (d) cold-wake token/cost telemetry.
3. **Expanding `src/durable/rsi.js` (`BoundedRsi`) Safely Within PRD Invariant #12**:
   - `BoundedRsi` currently tunes only 4 numeric parameters (`pairWindowMs`, `maxPairCandidates`, `maxInteractivePerHour`, `minIntervalMs`) with strict offline replay verification (`passed: candidate.errors < baseline.errors && candidate.falsePositives <= baseline.falsePositives`).
   - Next safe bounded RSI parameters to add (respecting PRD Invariant #12 — never touching authority, permissions, or prohibited actions): `contextBudgetChars` (`1500..8000`) and `triageConfidenceThreshold` (`60..95`), evaluated over versioned labeled replay datasets via the exact same `BoundedRsi.evaluate -> propose -> transition` lineage contract.
4. **Docs Alignment (`README.md`, `docs/PRD.md`, `docs/PRODUCT_DIRECTION.md`, `docs/TESTING.md`)**:
   - Core product boundaries (*"Models interpret context; the engine owns identity, evidence, authority and completion"*) align cleanly with our L0–L3 cold-wake architecture: deterministic engine ownership of version locks, idempotency receipts, constraint ledgers, and evidence slots is the exact mechanism that solves both cold-wake cost and amnesia rework.

## 3. Reproducibility

```bash
node activation_improvement/harness_rsi/run-harness-rsi.mjs
npm run eval
npm run eval:framework
```
