# Unprompted — Six-Role Senior Staff Engineer Audit Report

- **Repository**: `PStarH/unprompted` (`v0.5.1`, branch `activation-improvement`)
- **Executable Audit Runner**: `node activation_improvement/senior_audit/run-6role-audit.mjs`
- **Machine-Readable Evidence**: `activation_improvement/senior_audit/six_role_audit.json`
- **Companion Standard**: `activation_improvement/senior_audit/ENGINEERING_STANDARDS.md`

---

## 1. Code Auditor (Adversarial Review of Our Own Changes & Core)

Trying to overturn our own design choices rather than rationalize them:

1. **Constraint-first packing (`src/durable/planning-context.js`) — verified solid, one residual risk**:
   - Single-pass 3-tier classification (`mandatory` → `advisory` → `ordinary`) eliminates the O(N) triple-scan and prevents routine notes from starving `global` policy/preference constraints.
   - **Residual adversarial edge**: If a user accumulates >4,000 chars of `global` policies alone, `mandatoryConstraintsDeferred` flips `true` and downstream policies still drop. Mitigation: callers (`runtime.js` / UI) should surface `mandatoryConstraintsDeferred === true` as an explicit warning banner instead of silently proceeding.
2. **DeepSeek / Proxy usage normalization (`src/token-accounting.js`) — fail-closed verified**:
   - `normalizeUsage()` correctly accepts `prompt_cache_hit_tokens` when a proxy emits `{ prompt_tokens_details: { cached_tokens: 0 }, prompt_cache_hit_tokens: 4000 }`, while failing closed (`null`) on negative integers, floats (`12.5`), numeric strings (`'100'`), or objects with custom prototypes (`plainObject()` guard).
3. **Regex cache in `src/correlation.js` — bounded & safe**:
   - `WORD_REGEX_CACHE` caps at 512 entries (`clear()` on overflow) and escapes regex metacharacters (`C++ (v2.0) [beta]*`), preventing unbounded memory growth and ReDoS.
   - **Residual critique**: Clearing the entire map on entry 513 is O(1) simple, though an LRU eviction would avoid cold-miss spikes under >512 distinct entity tokens. Acceptable at current scale; watch if multi-tenant.
4. **Eval harness (`eval/harness.js`, `eval/framework.js`)**:
   - `runFixture()` now cleans up temp directories inside `try/finally`, `scriptedReasoner` counts real calls accurately, and `foldRun()` gates on `unverified_by_receipt`.
   - **Residual critique**: `npm run test:durable` remains skipped in offline VMs lacking native `better-sqlite3` bindings; CI must enforce `test:durable` on every PR touching `src/durable/`.

---

## 2. Test Engineer (Boundary, Adversarial & Concurrency Matrix)

All **6/6** adversarial unit tests and **5/5** live HTTP red-team/concurrency tests pass (`run-6role-audit.mjs`):

| ID | Target | Adversarial Input / Scenario | Result |
| --- | --- | --- | --- |
| `A01` | `planningContextManifest` | Missing/null `memories`, `experiences`, `arbitration` | PASS (`selected: 0`, `mandatoryConstraintsDeferred: false`) |
| `A02` | `planningContextManifest` | `budgetChars: 0` with `global` policy memory | PASS (`selected: 0`, `mandatoryConstraintsDeferred: true`) |
| `A03` | `planningContextManifest` | Experience listed in both `arbitration.decisions` and `arbitration.conflicts` | PASS (conflict wins; excluded from `selected`) |
| `A04` | `normalizeUsage` | Proxy zero-stub `cached_tokens: 0` + `prompt_cache_hit_tokens: 4000`; negative `-5`; float `12.5`; string `'100'`; custom prototype; `Object.create(null)` | PASS (valid fallback parsed; hostile/non-plain rejected as `null`) |
| `A05` | `publicFailureText` | Raw `Bearer sk-...`, email address, `?access_token=secret123` | PASS (all secrets/PII redacted) |
| `A06` | `correlate` | Regex metacharacters `C++ (v2.0) [beta]*` & `report+plan?` | PASS (no throw, numeric score returned) |
| `RT05` | `POST /api/tasks/:id/approve` | **5× parallel concurrent approve** on same task | PASS (HTTP `[200, 400, 400, 400, 400]`, `outboxCount: 1`) |

---

## 3. Codebase Archaeologist (Module Graph, Cycles & God-File Decomposition)

Static ESM import graph across **146 modules** in `src/` (plus `server.js`, `scripts/`, `eval/`, `examples/`, `test/`):

- **Circular Dependencies (`1`)**:
  - `src/connectors/connector.js -> src/connectors/platform-api.js -> src/connectors/connector.js`
  - **Fix**: Extract shared connector types/constants (`ConnectorError`, status enums, redaction helpers) into `src/connectors/types.js` so both modules depend downward on `types.js` with zero cycle.
- **Orphan Modules (`1`)**:
  - `src/native-source-script.jxa.js` — **not dead code**; executed out-of-process by macOS `osascript -l JavaScript`. Document with a header comment and exclude from dead-code linters.
- **Coupling Hotspots (Top Fan-In / Fan-Out)**:
  - **Highest Fan-In** (blast radius on API changes): `src/engine.js` (101), `src/durable/database.js` (83), `src/durable/store.js` (71), `src/reasoning.js` (69), `src/store.js` (59), `src/durable/runtime.js` (58).
  - **Highest Fan-Out** (orchestration god-files): `src/durable/runtime.js` (42 imports, 2,691 LOC), `src/engine.js` (33 imports, 4,183 LOC), `src/connected-sources.js` (13 imports), `src/durable/store.js` (12 imports).
- **God-File Split Plan (Priority Order)**:
  1. `src/engine.js` (4,183 LOC): split into `engine/ingestion.js`, `engine/task-lifecycle.js`, `engine/approval.js`, `engine/simulation.js`; keep `src/engine.js` as a thin re-export facade so the 101 importers do not break.
  2. `src/durable/runtime.js` (2,691 LOC): split into `runtime/wake-cycle.js`, `runtime/delivery.js`, `runtime/autonomy-gate.js`.
  3. `public/app.js` (2,498 LOC): split into `public/js/api.js`, `public/js/state.js`, `public/js/render-tasks.js`, `public/js/render-settings.js`.
  4. `server.js` (1,774 LOC): extract route handlers into `src/http/routes/*.js` with a declarative route table (which also auto-generates/checks `docs/API.md`).

---

## 4. Performance Engineer (Measured Benchmarks & Event-Loop Audit)

### Measured Microbenchmarks (Node `v18.20.4`)
- `dotBuffer()` vs legacy `decodeBlob` + `dot` (`src/durable/memory.js`): **`13.76 ms` vs `481.28 ms`** (**35× faster**, `maxDiff = 0`).
- `planningContextManifest` (200 iterations × 100 memories): **`29.04 ms`** (`0.145 ms/call`).
- `correlate()` (2,000 doc evaluations): **`90.15 ms`** (`0.045 ms/doc`).
- SQLite hot-path indexes added (`src/durable/schema.sql`): `ix_user_memories_scope_active`, `ix_notification_deliveries_due`, `ix_activation_decisions_budget`.
- N+1 `db.prepare()` loops eliminated in `src/durable/memory.js` (`filterCached`) and `src/durable/privacy.js` (lines 458, 470, 524).

### Remaining Event-Loop Risk: `88` Blocking `*Sync` I/O Calls in Runtime
Top offenders inside `server.js` and `src/`:
- `src/at-rest.js` (`26`), `src/store.js` (`17`), `src/connectors/local-files.js` (`12`), `src/durable/privacy.js` (`6`), `src/local-files.js` (`6`), `src/durable/store.js` (`5`), `src/durable/database.js` (`4`), `src/mcp-presets.js` (`3`), `server.js` (`2`), `src/durable/activation-replay.js` (`2`).
- **Action**: Startup/bootstrap sync reads (`database.js`, `mcp-presets.js`) are acceptable. Request-path and connector-poll sync calls (`src/connectors/local-files.js`, `src/store.js`, `server.js`) should migrate to `fs.promises` so large local folders or disk stalls never block HTTP `/api/health` or SSE streams.

---

## 5. Red Team / Security Auditor (Live HTTP on `server.js`)

Executed against a live spawned `server.js` process (`5/5` passed):

- `RT01_path_traversal_blocked`: `/../../package.json`, `/%2e%2e/%2e%2e/package.json`, `/..%2fserver.js` all rejected (non-200, zero file content leak).
- `RT02_malformed_json_no_crash`: Truncated JSON to `POST /api/autonomy` returned `400`; subsequent `GET /api/health` returned `200`.
- `RT03_prototype_pollution_blocked`: `__proto__` payload in `POST /api/calibrations` left `({}).polluted === undefined`.
- `RT04_yolo_unconfirmed_money_rejected`: `POST /api/autonomy` with `capMicros: 5000000, confirmed: false` returned `400` (fail-closed monetary boundary).
- `RT05_concurrent_5x_approve_race`: 5 simultaneous `POST /api/tasks/:id/approve` requests yielded `[200, 400, 400, 400, 400]` and exactly `1` outbox entry (no double-send side effect).

---

## 6. Technical Researcher (API & Documentation Drift)

- Audited **53** exact static `/api/...` routes in `server.js` against `docs/API.md`.
- **2 undocumented routes found**:
  1. `/api/activation/metrics`
  2. `/api/privacy/revoke`
- **Action**: Document both endpoints (request/response schema, auth/error codes) in `docs/API.md` and wire `run-6role-audit.mjs` into CI so future route additions fail the check if `docs/API.md` is not updated in the same PR.
