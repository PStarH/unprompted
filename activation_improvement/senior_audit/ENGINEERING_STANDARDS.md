# Unprompted Engineering Standards (Anti-Spaghetti Specification)

Enforceable coding, architecture, performance, and security rules derived from the 6-role audit of `PStarH/unprompted`. Every rule below is either machine-checked today or has a concrete PR review gate.

---

## 1. Module Architecture & Anti-God-File Rules

1. **File size ceiling**:
   - **New modules**: soft cap `400 LOC`, hard cap `600 LOC`.
   - **Legacy god-files** (`src/engine.js` 4,183 LOC, `src/durable/runtime.js` 2,691 LOC, `public/app.js` 2,498 LOC, `server.js` 1,774 LOC): **ratchet-only** — no PR may increase their LOC unless accompanied by an extraction reducing net size.
2. **Zero circular dependencies**:
   - `src/` must remain a strict DAG (`cycles_count === 0` in `run-6role-audit.mjs`).
   - Current single debt item (`src/connectors/connector.js <-> src/connectors/platform-api.js`) must be broken via a shared `src/connectors/types.js` leaf module; no new cycles are permitted.
3. **Facade stability for high fan-in hubs**:
   - Any file imported by >20 modules (`engine.js`, `durable/database.js`, `durable/store.js`, `reasoning.js`, `store.js`, `durable/runtime.js`, `providers.js`, `connectors/connector.js`) must keep backward-compatible named exports when decomposing internals.
4. **Explicit non-JS entrypoints**:
   - Out-of-process scripts (e.g., `src/native-source-script.jxa.js`) must declare `// @entrypoint: osascript-jxa` on line 1 so dead-code scanners do not misclassify them.

---

## 2. Concurrency, State & Resource Lifecycle

1. **Idempotent state transitions on external side effects**:
   - Every action that sends messages, spends money, or mutates external tools (`approve`, `deliver`, `revoke`) must perform an atomic state check-and-transition before emitting side effects.
   - Verify with a parallel race test (like `RT05_concurrent_5x_approve_race`: 5 concurrent requests → 1 success, 4× `400`, 1 outbox entry).
2. **Mandatory `try/finally` resource cleanup**:
   - Temp directories (`fs.mkdtempSync`), spawned child processes, file locks, and timers must always be released inside `finally` blocks — including in `eval/` and `test/`.
3. **Bounded in-memory caches**:
   - Every module-level `Map`/`Set` cache (e.g., `WORD_REGEX_CACHE` in `src/correlation.js`) must enforce an explicit max size. Unbounded module-scope caches are forbidden.

---

## 3. Database & Event-Loop Performance

1. **Zero N+1 SQLite queries**:
   - Never call `db.prepare(...)` inside a `for`/`forEach`/`map` loop. Hoist prepared statements outside loops or batch with `IN (...)` / transactions.
2. **Index every hot-path `WHERE` / `ORDER BY` predicate**:
   - New queries on `user_memories`, `notification_deliveries`, `activation_decisions`, `jobs`, or `tasks` must be backed by an index in `src/durable/schema.sql`.
3. **Zero-copy binary math on hot paths**:
   - Operate directly on `Buffer` / `Float32Array` views (`dotBuffer()` pattern) instead of allocating intermediate JS arrays per row.
4. **No new blocking `*Sync` I/O on request/poll paths**:
   - `fs.*Sync` and `exec*Sync` are allowed **only** in one-time startup/CLI scripts. Runtime HTTP handlers (`server.js`) and connector pollers (`src/connectors/*`) must use `fs.promises` / async `spawn`.

---

## 4. Security & Fail-Closed Boundaries

1. **Fail-closed parsing on untrusted payloads**:
   - Reject non-plain objects (`plainObject()`), negative numbers, `NaN`, `Infinity`, floats where integers are required, and numeric strings when normalizing usage, budgets, or autonomy grants.
2. **Explicit confirmation for monetary or destructive autonomy**:
   - Any YOLO money grant without `confirmed: true` must return `400`. Never default `confirmed` to `true`.
3. **Mandatory secret & PII redaction at error boundaries**:
   - All connector/provider errors surfaced to UI, logs, or state snapshots must pass through `publicFailureText()` (stripping `Bearer` tokens, API keys, emails, and query-string secrets).
4. **Strict static file serving & JSON body handling**:
   - Resolve static paths against `public/` with prefix verification; malformed JSON must return `400` without crashing or degrading `/api/health`.
5. **Never commit secrets or local context**:
   - Always use explicit `git add <files>` (never `git add -A`), keep `context/` ignored, and run `npm run check:public` before every commit.

---

## 5. Documentation & Contract Hygiene

1. **Zero API route drift**:
   - Every `/api/...` route added to `server.js` must be documented in `docs/API.md` in the same PR.
2. **Truthful eval & test reporting**:
   - Tests must assert real execution outcomes (receipts, call counts, outbox counts), never mocked pass-throughs. If a suite is skipped due to missing native dependencies (e.g., `better-sqlite3`), report it explicitly as `SKIPPED`, never `PASSED`.

---

## 6. Mandatory Pre-Merge Gate (`poteto-mode` + Automated Checks)

Before merging any PR, run:

```bash
npm run check:syntax
npm run check:public
node activation_improvement/repo_audit.mjs
node activation_improvement/senior_audit/run-6role-audit.mjs
node --test test/workflow.test.js test/framework-eval.test.js test/generalization.test.js activation_improvement/src/activation-improvement.test.mjs
```

**PR Review Checklist (4 questions)**:
1. Does this change add a new cycle, increase a god-file's LOC, or add `*Sync` I/O on a request path?
2. What happens under `null`, `0`, negative numbers, malformed JSON, or 5× concurrent duplicate requests?
3. Are all temp files, timers, and child processes cleaned up in `finally`?
4. If an `/api/*` route or schema column changed, are `docs/API.md` and `src/durable/schema.sql` updated in the same commit?
