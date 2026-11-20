# Unprompted Engineering Standards (Poteto Pyramid Edition)

Built directly on Lauren Tan's *"All Code Is Slop (Except Mine)"* (AI Engineer CODE 2026) **Inverted Trust Pyramid**: put the strongest constraints in deterministic code and static checks first, runtime verification second, and keep prose minimal.

> **Core Law**: Whenever an agent or human repeats a mistake, **do not add another warning paragraph here**. Fix the API/architecture so the mistake is impossible, or add a deterministic rule to `scripts/check-slop-guard.mjs` whose error message points straight to the root fix.

---

## Layer 1 — Deterministic Code & Architecture (Widest / Cheapest)

- **Strict DAG in `src/`**: `ConnectorError` lives in leaf module `src/connectors/errors.js` (`0` circular dependencies across all `src/` modules).
- **Explicit Layer Isolation**: `public/` (browser) never imports `src/` or `server.js`; `src/connectors/` never imports `src/durable/runtime.js` or `server.js`; `src/durable/` never imports `server.js`.
- **Fail-Closed Parsers & Boundaries**: Untrusted payloads (`normalizeUsage`, `POST /api/autonomy` money caps, static file paths) reject non-plain objects, negatives, floats, and unconfirmed spend caps by default.
- **Software Garden Hygiene**: Never leave a workaround or hack in the repo with a comment justifying it — future agents copy weeds as precedent.

---

## Layer 2 — Deterministic Static Checks (Mandatory Gate)

Every PR must pass these machine-enforced commands (zero manual policing):

```bash
npm run check:syntax
npm run check:public
npm run check:slop
```

What `npm run check:slop` (`scripts/check-slop-guard.mjs`) enforces automatically:
1. `0` circular dependencies in `src/`.
2. `0` cross-layer import violations (`public/`, `src/connectors/`, `src/durable/`, `src/`).
3. `0` N+1 `db.prepare()` calls inside loops.
4. `0` workaround/excuse comments (`HACK`, `workaround`, `quick fix`, `temporary fix`, `kludge`, `FIXME`, `XXX`).
5. **God-file LOC ratchet** (`src/engine.js <= 4183`, `src/durable/runtime.js <= 2691`, `public/app.js <= 2498`, `server.js <= 1774`) + `600 LOC` hard cap on new `src/` modules.
6. **Timer ratchet** (`<= 56` `setTimeout`/`setInterval`/`rAF` calls across runtime files) to prevent timer-hack spread.
7. `0` undocumented static `/api/*` routes in `docs/API.md`.
8. `try/finally` cleanup for every `mkdtempSync` in `eval/`.

---

## Layer 3 — Runtime & Behavioral Verification

Review **verification evidence**, not just diffs. Every user-facing flow is mapped in `docs/FEATURE_MAP.json` (feature → UI/API entry point → invariants → proof command):

```bash
node activation_improvement/e2e_user_test.mjs
node activation_improvement/senior_audit/run-6role-audit.mjs
node --test test/workflow.test.js test/framework-eval.test.js test/generalization.test.js activation_improvement/src/activation-improvement.test.mjs
```

*(Note: Run `npm run test:durable` in environments with native `better-sqlite3` bindings; never report a skipped suite as passed.)*

---

## Layer 4 — Thin Judgment Prose (Only What Machines Cannot Check)

1. **Incremental God-File Extraction**: When touching `src/engine.js` or `src/durable/runtime.js`, extract a cohesive submodule and keep existing named exports intact so high fan-in callers (`101` for `engine.js`) never break.
2. **Async I/O on Request/Poll Paths**: New I/O inside `server.js` or `src/connectors/*` must use `fs.promises` / async `spawn` rather than adding to the legacy `88` `*Sync` calls.
3. **Explicit Git Hygiene**: Use explicit `git add <paths>`, never `git add -A`, and never commit `context/` or credentials.
