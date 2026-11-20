#!/usr/bin/env node
/**
 * Whole-repository structural, reliability, and poteto-mode code-quality auditor.
 * Scans every .js, .mjs, .html, .css, and .sql file in the repository (excluding
 * activation_improvement/ and node_modules/) and emits concrete, file:line findings.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function gitFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' });
  return out
    .split('\0')
    .filter(Boolean)
    .filter(f => !f.startsWith('activation_improvement/') && fs.existsSync(path.join(ROOT, f)));
}

const files = gitFiles();
const jsFiles = files.filter(f => /\.(?:js|mjs|cjs)$/.test(f));
const htmlFiles = files.filter(f => f.endsWith('.html'));

const findings = {
  files_scanned: files.length,
  js_files_scanned: jsFiles.length,
  html_files_scanned: htmlFiles.length,
  largest_files: [],
  unguarded_mkdtemp: [],
  unbounded_regex_in_loop_or_fn: [],
  console_log_in_src: [],
  todo_fixme_markers: [],
  empty_catch_blocks: [],
  n_plus_one_prepare_in_callbacks: [],
  html_issues: []
};

const sizes = [];

for (const rel of jsFiles) {
  const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const lines = content.split('\n');
  sizes.push({ file: rel, lines: lines.length, bytes: Buffer.byteLength(content, 'utf8') });

  // 1. Check mkdtempSync without try/finally in non-test source/eval/scripts
  if (!rel.startsWith('test/') && content.includes('mkdtempSync')) {
    const hasFinally = /finally\s*\{[\s\S]{0,400}rmSync/.test(content);
    if (!hasFinally) {
      lines.forEach((l, i) => {
        if (l.includes('mkdtempSync')) {
          findings.unguarded_mkdtemp.push(`${rel}:${i + 1}: mkdtempSync without try/finally rmSync`);
        }
      });
    }
  }

  // 2. Check console.log in src/ (excluding scripts/eval/test/cli)
  if (rel.startsWith('src/')) {
    lines.forEach((l, i) => {
      if (/\bconsole\.log\(/.test(l) && !/^\s*\/\//.test(l)) {
        findings.console_log_in_src.push(`${rel}:${i + 1}: ${l.trim().slice(0, 100)}`);
      }
    });
  }

  // 3. Check TODO / FIXME / HACK / XXX markers
  if (!rel.startsWith('test/')) {
    lines.forEach((l, i) => {
      if (/\b(?:TODO|FIXME|HACK|XXX)\b/.test(l)) {
        findings.todo_fixme_markers.push(`${rel}:${i + 1}: ${l.trim().slice(0, 100)}`);
      }
    });
  }

  // 4. Check silent empty catch blocks `catch {}` or `catch (e) {}` in src/
  if (rel.startsWith('src/') || rel === 'server.js') {
    lines.forEach((l, i) => {
      if (/catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(l)) {
        findings.empty_catch_blocks.push(`${rel}:${i + 1}: ${l.trim().slice(0, 100)}`);
      }
    });
  }

  // 5. Check new RegExp inside src/ hot functions
  if (rel.startsWith('src/')) {
    lines.forEach((l, i) => {
      if (/new RegExp\(/.test(l) && !/^\s*const\s+[A-Z0-9_]+\s*=/.test(l)) {
        findings.unbounded_regex_in_loop_or_fn.push(`${rel}:${i + 1}: ${l.trim().slice(0, 100)}`);
      }
    });
  }

  // 6. Check db.prepare(...).get/all inside .filter() / .map() / .forEach()
  if (rel.startsWith('src/durable/')) {
    lines.forEach((l, i) => {
      if (/\.(?:filter|map|forEach)\([^)]*\.prepare\(/.test(l)) {
        findings.n_plus_one_prepare_in_callbacks.push(`${rel}:${i + 1}: ${l.trim().slice(0, 100)}`);
      }
    });
  }
}

findings.largest_files = sizes
  .filter(s => !s.file.startsWith('test/'))
  .sort((a, b) => b.bytes - a.bytes)
  .slice(0, 12);

// 7. Validate all HTML files for unclosed / mismatched tags or duplicate IDs
const VOID = new Set(['meta', 'link', 'input', 'br', 'hr', 'img', 'source', 'area', 'base', 'col', 'embed', 'param', 'track', 'wbr', 'path', 'circle', 'rect', 'line', 'polygon', 'polyline', 'ellipse', 'stop', 'use']);
for (const rel of htmlFiles) {
  const raw = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const clean = raw.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '');
  const stack = [];
  const ids = new Set();
  const tagRe = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(clean))) {
    const full = m[0];
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const isClose = full.startsWith('</');
    const isSelf = full.endsWith('/>') || VOID.has(tag);
    if (!isClose) {
      const idM = attrs.match(/\bid="([^"]+)"/);
      if (idM) {
        if (ids.has(idM[1])) findings.html_issues.push(`${rel}: duplicate id="${idM[1]}"`);
        ids.add(idM[1]);
      }
      if (!isSelf) stack.push(tag);
    } else if (!VOID.has(tag)) {
      if (!stack.length || stack[stack.length - 1] !== tag) {
        findings.html_issues.push(`${rel}: mismatched </${tag}> (stack top=${stack[stack.length - 1] || 'empty'})`);
      } else {
        stack.pop();
      }
    }
  }
  if (stack.length) {
    findings.html_issues.push(`${rel}: unclosed tags ${stack.join(',')}`);
  }
}

console.log(JSON.stringify({
  files_scanned: findings.files_scanned,
  js_files_scanned: findings.js_files_scanned,
  html_files_scanned: findings.html_files_scanned,
  counts: {
    unguarded_mkdtemp: findings.unguarded_mkdtemp.length,
    console_log_in_src: findings.console_log_in_src.length,
    todo_fixme_markers: findings.todo_fixme_markers.length,
    empty_catch_blocks: findings.empty_catch_blocks.length,
    unbounded_regex_in_src: findings.unbounded_regex_in_loop_or_fn.length,
    n_plus_one_prepare_in_callbacks: findings.n_plus_one_prepare_in_callbacks.length,
    html_issues: findings.html_issues.length
  },
  unguarded_mkdtemp: findings.unguarded_mkdtemp,
  console_log_in_src: findings.console_log_in_src,
  todo_fixme_markers: findings.todo_fixme_markers,
  n_plus_one_prepare_in_callbacks: findings.n_plus_one_prepare_in_callbacks,
  html_issues: findings.html_issues,
  empty_catch_sample: findings.empty_catch_blocks.slice(0, 12),
  largest_files: findings.largest_files
}, null, 2));
