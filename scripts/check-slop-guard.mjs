#!/usr/bin/env node
import { documentedRouteDrift } from './api-doc-routes.mjs';
/**
 * Deterministic Slop Guard — Enforces Lauren Tan's "All Code Is Slop (Except Mine)"
 * Poteto Pyramid Layer 2 (Deterministic Static Checks) with root-fix diagnostics.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// Exact LOC ratchet for legacy >600-LOC files (no PR may grow these; only shrink or extract).
const LEGACY_LOC_RATCHET = Object.freeze({
  'src/engine.js': 4183,
  'src/durable/runtime.js': 2691,
  'public/app.js': 2498,
  'server.js': 1774,
  'src/durable/money-budget.js': 1487,
  'src/requests.js': 1419,
  'src/connectors/google.js': 1172,
  'src/durable/reasoning-sessions.js': 1033,
  'src/durable/transaction-money.js': 1001,
  'src/task-services.js': 983,
  'src/setup.js': 894,
  'src/github-webhooks.js': 841,
  'src/mcp.js': 785,
  'src/durable/experience.js': 772,
  'src/reasoning.js': 632,
  'src/token-accounting.js': 626
});
const NEW_SRC_FILE_MAX_LOC = 600;
const TIMER_RATCHET_MAX = 56;
const LOOP_PREPARE_RATCHET_MAX = 147;
const EXCUSE_COMMENT_RE = /\b(hack|workaround|quick fix|temporary fix|kludge|fixme|xxx)\b/i;

function trackedJs(prefixes) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0');
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0');
  const all = [...new Set([...tracked, ...untracked])];
  return all.filter(f => f && prefixes.some(p => f === p || f.startsWith(p)) && /\.(?:js|mjs)$/.test(f) && fs.existsSync(path.join(ROOT, f)));
}

// Strip string literals & comments into spaces (preserving line breaks) for accurate brace/import scanning.
function stripCodeAndCollectComments(source) {
  const out = [];
  const comments = [];
  let line = 1;
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '\n') { out.push('\n'); line++; i++; continue; }
    if (ch === '/' && next === '/') {
      const start = i;
      while (i < n && source[i] !== '\n') i++;
      comments.push({ line, text: source.slice(start, i) });
      out.push(' '.repeat(i - start));
      continue;
    }
    if (ch === '/' && next === '*') {
      const startLine = line;
      const start = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') { out.push('\n'); line++; } else out.push(' ');
        i++;
      }
      if (i < n) { i += 2; out.push('  '); }
      comments.push({ line: startLine, text: source.slice(start, i) });
      continue;
    }
    if (ch === '/' && next !== '/' && next !== '*') {
      let k = out.length - 1;
      while (k >= 0 && (out[k] === ' ' || out[k] === '\t' || out[k] === '\n')) k--;
      const prevCh = k >= 0 ? out[k] : '';
      const canStartRegex = !prevCh || '([{:;,=!?&|+-*%^~<>'.includes(prevCh) ||
        /\b(?:return|case|throw|in|of|typeof|void|delete|new|else|do|await|yield)$/.test(out.slice(Math.max(0, k - 10), k + 1).join(''));
      if (canStartRegex) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n && source[j] !== '\n') {
          if (source[j] === '\\') { j += 2; continue; }
          if (source[j] === '[') inClass = true;
          else if (source[j] === ']') inClass = false;
          else if (source[j] === '/' && !inClass) { closed = true; j++; break; }
          j++;
        }
        if (closed) {
          while (j < n && /[a-z]/i.test(source[j])) j++;
          out.push(' '.repeat(j - i));
          i = j;
          continue;
        }
      }
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out.push(' ');
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\') { out.push('  '); i += 2; continue; }
        if (source[i] === '\n') {
          out.push('\n'); line++; i++;
          if (quote !== '`') break;
          continue;
        }
        out.push(' ');
        i++;
      }
      if (i < n && source[i] === quote) { out.push(' '); i++; }
      continue;
    }
    out.push(ch);
    i++;
  }
  return { code: out.join(''), comments };
}

const failures = [];
function fail(rule, target, diagnostic) {
  failures.push({ rule, target, diagnostic });
}

const srcFiles = trackedJs(['src/']);
const publicFiles = trackedJs(['public/']);
const evalFiles = trackedJs(['eval/']);
const runtimeFiles = [...new Set(['server.js', ...srcFiles, ...publicFiles, ...evalFiles])];

// 1. Build ESM import graph (static + dynamic) & check circular dependencies + layer boundaries
const staticImportRe = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
const dynamicImportRe = /\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
const graph = new Map();

for (const rel of runtimeFiles) {
  const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const withoutComments = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  const deps = new Set();
  for (const re of [staticImportRe, dynamicImportRe]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(withoutComments))) {
      const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (!fs.existsSync(path.join(ROOT, resolved))) continue;
      deps.add(resolved);

      if (rel.startsWith('public/') && (resolved.startsWith('src/') || resolved === 'server.js')) {
        fail('layer-boundary', `${rel} -> ${resolved}`,
          'Root fix: Browser code under public/ must never import server/src modules. Expose data via HTTP API or move pure helpers to a browser-safe module.');
      }
      if (rel.startsWith('src/connectors/') && (resolved === 'src/durable/runtime.js' || resolved === 'server.js')) {
        fail('layer-boundary', `${rel} -> ${resolved}`,
          'Root fix: Connectors are pure provider adapters and must never import durable/runtime.js or server.js. Pass callbacks via constructor options.');
      }
      if (rel.startsWith('src/durable/') && resolved === 'server.js') {
        fail('layer-boundary', `${rel} -> ${resolved}`,
          'Root fix: Core persistence/runtime under src/durable/ must never import HTTP transport (server.js). Invert the dependency via handler injection.');
      }
      if (rel.startsWith('src/') && (resolved === 'server.js' || resolved.startsWith('eval/') || resolved.startsWith('test/'))) {
        fail('layer-boundary', `${rel} -> ${resolved}`,
          'Root fix: Production code under src/ must never import server.js, eval/, or test/.');
      }
    }
  }
  graph.set(rel, deps);
}

// Cycle detection in src/
const visiting = new Set();
const visited = new Set();
function dfs(node, stack) {
  visiting.add(node);
  stack.push(node);
  for (const next of graph.get(node) || []) {
    if (!next.startsWith('src/')) continue;
    if (visiting.has(next)) {
      const cycle = stack.slice(stack.indexOf(next)).concat(next).join(' -> ');
      fail('no-circular-deps', cycle,
        'Root fix: Break the cycle by extracting shared types/errors/constants into a leaf module (e.g., errors.js or types.js) so imports form a strict DAG.');
    } else if (!visited.has(next)) {
      dfs(next, stack);
    }
  }
  stack.pop();
  visiting.delete(node);
  visited.add(node);
}
for (const f of srcFiles) if (!visited.has(f)) dfs(f, []);

// 2. LOC ratchet, new-file ceiling, excuse comments (including inline), timer ratchet, loop .prepare()
let totalTimers = 0;
let loopPrepareHits = 0;

for (const rel of runtimeFiles) {
  const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const rawLines = raw.split('\n');

  if (Object.hasOwn(LEGACY_LOC_RATCHET, rel)) {
    if (rawLines.length > LEGACY_LOC_RATCHET[rel]) {
      fail('god-file-ratchet', `${rel} (${rawLines.length} > ${LEGACY_LOC_RATCHET[rel]} LOC)`,
        `Root fix: Do not grow legacy large file ${rel}. Extract new logic into a cohesive submodule (<=400 LOC) and keep ${rel} as a thin facade.`);
    }
  } else if (rel.startsWith('src/') && rawLines.length > NEW_SRC_FILE_MAX_LOC) {
    fail('module-size-cap', `${rel} (${rawLines.length} > ${NEW_SRC_FILE_MAX_LOC} LOC)`,
      `Root fix: Split ${rel} into smaller single-responsibility modules (target <=400 LOC, hard cap ${NEW_SRC_FILE_MAX_LOC} LOC).`);
  }

  const { code, comments } = stripCodeAndCollectComments(raw);
  for (const c of comments) {
    if (EXCUSE_COMMENT_RE.test(c.text)) {
      fail('no-excuse-comments', `${rel}:${c.line}`,
        `Root fix: Remove workaround/excuse comment ("${c.text.trim().slice(0, 80)}") and fix the underlying defect.`);
    }
  }

  const codeLines = code.split('\n');
  let braceDepth = 0;
  const loopEndDepths = [];

  codeLines.forEach((line, idx) => {
    const timerMatches = line.match(/\b(setTimeout|setInterval|requestAnimationFrame|requestIdleCallback)\s*\(/g);
    if (timerMatches) totalTimers += timerMatches.length;

    const opensLoopBlock =
      /\b(for|while)\s*\(.*\)\s*\{/.test(line) ||
      /\.(forEach|map|filter|reduce)\s*\(.*=>\s*\{/.test(line);

    if (loopEndDepths.length > 0 && /\bdb\.prepare\s*\(/.test(line)) {
      loopPrepareHits++;
      if (rel === 'src/durable/memory.js') {
        fail('no-n-plus-1-prepare', `${rel}:${idx + 1}`,
          'Root fix: Hoist db.prepare(...) outside the loop or batch rows with IN (...) / transaction.');
      }
    }

    const depthBefore = braceDepth;
    for (const ch of line) {
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    }
    if (opensLoopBlock && braceDepth > depthBefore) {
      loopEndDepths.push(depthBefore);
    }
    while (loopEndDepths.length > 0 && braceDepth <= loopEndDepths[loopEndDepths.length - 1]) {
      loopEndDepths.pop();
    }
  });
}

if (loopPrepareHits > LOOP_PREPARE_RATCHET_MAX) {
  fail('loop-prepare-ratchet', `${loopPrepareHits} > ${LOOP_PREPARE_RATCHET_MAX} loop db.prepare() calls`,
    'Root fix: Hoist db.prepare(...) outside loops or batch rows with IN (...) / transaction.');
}
if (totalTimers > TIMER_RATCHET_MAX) {
  fail('timer-ratchet', `${totalTimers} > ${TIMER_RATCHET_MAX} timer calls`,
    'Root fix: Do not add ad-hoc setTimeout/setInterval/rAF workarounds. Use deterministic event-driven state transitions or lifecycle hooks instead.');
}

// 3. Eval temp-dir cleanup check
for (const rel of evalFiles) {
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  if ((text.includes('mkdtempSync') || text.includes('mkdtemp(')) && !/finally\s*\{[\s\S]*rm(?:Sync)?\s*\(/.test(text)) {
    fail('eval-cleanup-finally', rel,
      'Root fix: Wrap mkdtempSync/mkdtemp temp directories in try { ... } finally { fs.rmSync(tmp, { recursive: true, force: true }); } so failed runs never leak temp folders.');
  }
}

// 4. Zero API.md route drift (static routes)
const serverCode = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const apiDoc = fs.readFileSync(path.join(ROOT, 'docs/API.md'), 'utf8');
const serverRoutes = [...new Set([...serverCode.matchAll(/pathname === '(\/api\/[^']+)'/g)].map(m => m[1]))].sort();
for (const route of serverRoutes) {
  if (!apiDoc.includes(route)) {
    fail('api-doc-drift', route,
      `Root fix: Document ${route} in docs/API.md in the same PR (method, request/response contract, and error semantics).`);
  }
}

for (const route of documentedRouteDrift(serverCode, apiDoc)) {
  fail('api-doc-phantom-route', route,
    'Root fix: Remove the unsupported API promise or add its tested handler. This check covers path existence, not methods or permissions.');
}

if (failures.length > 0) {
  console.error(`SLOP GUARD FAILED (${failures.length} violation${failures.length === 1 ? '' : 's'}):`);
  for (const f of failures) {
    console.error(`  [${f.rule}] ${f.target}\n    -> ${f.diagnostic}`);
  }
  process.exit(1);
}

console.log(
  `Slop guard passed: ${srcFiles.length} src modules (0 cycles, 0 layer violations), ` +
  `${serverRoutes.length}/${serverRoutes.length} API routes documented, ${totalTimers}/${TIMER_RATCHET_MAX} timers, ` +
  `0 excuse comments, legacy loop-prepare debt=${loopPrepareHits}.`
);
