# Whole-Repository `poteto-mode` Code-Quality Audit (`WHOLE_REPO_POTETO_AUDIT.md`)

Automated full-repository sweep executed by `node activation_improvement/repo_audit.mjs` across **662 repository files** (**453 JavaScript files** + **47 HTML files**).

## 1. Automated Scan Summary (After Fixes)

| Check | Scope | Initial Findings | After Fixes | Notes |
| --- | --- | ---: | ---: | --- |
| HTML5 tag nesting & duplicate IDs | All 47 `.html` files | 1 (`public/index.html:51`) | **0** | Fixed `</details>` closed inside `<section id="experienceContent">`. |
| N+1 `db.prepare()` inside callbacks | `src/durable/` | 3 (`memory.js:164`, `privacy.js:458`, `privacy.js:524`) | **0** | Batched `filterCached`, hoisted `redactedKeys` Set, hoisted `executionStatus` & `deleteDelivery` statements; removed triple `JSON.parse` in `privacy.js:470`. |
| `console.log` leaks in library code | `src/` | 0 | **0** | Clean. |
| Real `TODO`/`FIXME`/`HACK` debt | Non-test JS | 0 | **0** | Only regex matching user Markdown `TODO:` in `src/connectors/local-snapshot.js:15`. |
| Unguarded `mkdtempSync` | Non-test JS | 1 real leak (`eval/harness.js:131`) | **0 leaks** | Fixed `eval/harness.js` with `try/finally`. Remaining 4 (`prepare-public-release.mjs` outputs artifact intentionally; `demo.mjs` cleans up on child exit; `activation-replay.js` cleans up in `close()`; `eval/soak.js` retains optional artifact dir). |
| Vector dot-product hot loop | `src/durable/memory.js` | 1 (`decodeBlob` + `.reduce`) | **Fixed (35x speedup)** | Measured `481.28 ms -> 13.76 ms` over 2,000 x 384-dim vectors x 10 runs (`maxDiff = 0`). |
| Missing hot-path SQLite indexes | `src/durable/schema.sql` | 3 | **0** | Added `ix_user_memories_scope_active`, `ix_notification_deliveries_due`, `ix_activation_decisions_budget`. |
| Provider cache-hit parsing | `src/token-accounting.js` | 1 | **0** | Added DeepSeek top-level `prompt_cache_hit_tokens` fallback (including proxy zero-stub `cached_tokens: 0`). |
| Constraint-first budget selection | `src/durable/planning-context.js` | 1 | **0** | Single-pass 3-tier constraint-first selection + `mandatoryConstraintsDeferred` flag. |
| Harness real `modelCalls` & receipt gate | `eval/harness.js`, `eval/framework.js` | 2 | **0** | Replaced hardcoded `calls: 1` with real counter (`3 -> 4`); added `unverified_by_receipt` defect check. |

## 2. Structural Complexity Hotspots (Architectural Debt for Future Waves)

Per `poteto-mode` (**Minimize Reader Load** + **Subtract Before You Add**), the four largest non-vendor files account for over half of the application surface and should be split along domain seams in dedicated future PRs (not touched in a low-risk fix wave):

| File | Lines | Bytes | Recommended Decomposition Seam |
| --- | ---: | ---: | --- |
| `src/engine.js` | 4,183 | 234.9 KB | Extract document/email ingestion (`#ingest*`), freshness/verification orchestration, and approval execution into focused modules. |
| `src/durable/runtime.js` | 2,691 | 228.5 KB | Split into `runtime-activation.js`, `runtime-jobs.js`, and `runtime-privacy.js` around the SQLite store. |
| `public/app.js` | 2,498 | 226.8 KB | Split view renderers (`home`, `activity`, `sources`, `preferences`) from state/SSE transport. |
| `server.js` | 1,774 | 127.4 KB | Split route handlers by prefix (`/api/tasks`, `/api/setup`, `/api/experiences`, `/api/autonomy`). |

## 3. Reproducibility

```bash
node activation_improvement/repo_audit.mjs
sh activation_improvement/repro.sh
node activation_improvement/e2e_user_test.mjs
```
