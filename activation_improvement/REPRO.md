# Reproduction Guide (`REPRO.md`)

## One-Command Reproduction

From a clean checkout of branch `activation-improvement`:

```bash
bash activation_improvement/repro.sh
```

- **Expected runtime**: ~20 seconds on a standard laptop/VM CPU (generates the 180-day corpus, runs the full 7-arm benchmark **twice** to assert byte-for-byte determinism, runs unit tests, and executes `npm run check:syntax` and `npm run check:public`).
- **Requirements**: Node.js `>= 18.20` (recommended `22.x`). Zero network access and zero external npm packages are required to reproduce the benchmark itself. If `node_modules/better-sqlite3` is installed (via `npm ci` on Node `>= 20`), `repro.sh` also runs `npm run test:durable`.

## Step-by-Step Commands

```bash
# 1. Regenerate 180-day corpus & ground truth from fixed seeds (719, 1049)
node activation_improvement/corpus/generate.mjs

# 2. Run all 7 arms twice and verify byte-for-byte SHA-256 identity
node activation_improvement/src/run-benchmark.mjs --verify-determinism

# 3. Run activation_improvement unit tests
node --test activation_improvement/src/activation-improvement.test.mjs

# 4. Run repository syntax and public-release checks
npm run check:syntax
npm run check:public

# 5. (When better-sqlite3 is installed via `npm ci` on Node >= 20)
npm run test:durable
```

## Expected SHA-256 Checksums

### Corpus (`activation_improvement/corpus/`)
- `events.jsonl`: `84c062e610e6db0c222833d97e54d12928c4b72cf879b54832df65b954fe5020`
- `labels.jsonl`: `d750933e11e67d8609b85f390ed61ed0015f3d3527353673b1f7e4505d53679e`
- `subscriptions.jsonl`: `b0c3a9e1bab4e416f39dbcbb020dbdd66f7a7fad3c7e1ea4dd62b2bd3aadebe1`

### Benchmark Runs (`activation_improvement/runs/`)
- `B1_rolling_summary.json`: `13712a6afa5129be20bd60798d856e79a4e56e084f30c226d2d271b3bdedc16d`
- `B2_external_retrieval.json`: `67670392aa5a0edf50a3ec64fba5bfa0ef51530e6428b7e1095e033eccf9f89c`
- `B3_topic_agents.json`: `715967d154d141dd8a6c5ba6c065036a0d0e9ce80d631c6393ec3b840632fe40`
- `I1_deterministic_gate_scope.json`: `8686467557f42204d2fd5df725fc80c4d4859e839114bb65c825e433e7162aad`
- `I2_compiled_intent_ledger.json`: `57d97da7e2433bd964f8328c1d287678a362a96474dc3b655054b53a98edc2f8`
- `I3_evidence_audit_reread.json`: `5877faf6e809bef38e4bc6b2c4226c2c63a270eaddfc03757a450140c737a910`
- `I4_cache_pinned_microbatch.json`: `82d896d60204c910fe43515dc4e8530879985ba57c027d1b2ce60b2a14fff97f`
