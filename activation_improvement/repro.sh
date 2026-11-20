#!/usr/bin/env sh
set -eu

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> [1/7] Generating deterministic 180-day corpus..."
node activation_improvement/corpus/generate.mjs

echo "==> [2/7] Running 7-arm 180-day benchmark twice (verifying byte-for-byte determinism)..."
node activation_improvement/src/run-benchmark.mjs --verify-determinism

echo "==> [3/7] Running 530-world real executable RSI progression (v1 -> v2 -> v3)..."
node activation_improvement/rsi_real/run-rsi-loop.mjs

echo "==> [4/7] Running production WorkEngine & planningContextManifest harness RSI (11/11)..."
node activation_improvement/harness_rsi/run-harness-rsi.mjs

echo "==> [5/7] Running OpenAI Responses live-LLM runner local loopback self-test..."
node activation_improvement/live_llm/run-live-eval.mjs --self-test --api-mode responses

echo "==> [6/7] Running unit tests, eval suite, syntax and public-release checks..."
node --test activation_improvement/src/activation-improvement.test.mjs test/workflow.test.js
npm run eval
npm run check:syntax
npm run check:public

echo "==> [7/7] Checking durable test suite..."
if [ -d "node_modules/better-sqlite3" ]; then
  npm run test:durable
else
  echo "SKIP: node_modules/better-sqlite3 not installed (run 'npm ci' on Node >= 20 to execute npm run test:durable)."
fi

echo "==> Full reproduction complete."
