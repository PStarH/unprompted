#!/usr/bin/env sh
set -eu

ROOT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> [1/5] Generating deterministic 180-day corpus..."
node activation_improvement/corpus/generate.mjs

echo "==> [2/5] Running 7-arm benchmark twice (verifying byte-for-byte determinism)..."
node activation_improvement/src/run-benchmark.mjs --verify-determinism

echo "==> [3/5] Running activation_improvement unit tests..."
node --test activation_improvement/src/activation-improvement.test.mjs

echo "==> [4/5] Running repository syntax and public-release checks..."
npm run check:syntax
npm run check:public

echo "==> [5/5] Checking durable test suite..."
if [ -d "node_modules/better-sqlite3" ]; then
  npm run test:durable
else
  echo "SKIP: node_modules/better-sqlite3 not installed (run 'npm ci' on Node >= 20 to execute npm run test:durable)."
fi

echo "==> Reproduction complete."
