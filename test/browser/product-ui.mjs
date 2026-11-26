import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { startFixtureServer } from './fixture-server.mjs';

const fixture = await startFixtureServer({ demo: true });
const session = `unprompted-product-ui-${process.pid}`;
const browser = process.env.AGENT_BROWSER_BINARY || 'agent-browser';
const output = process.env.UNPROMPTED_BROWSER_OUTPUT || 'outputs/product-ui';
const temporary = process.env.UNPROMPTED_BROWSER_TMP || '/private/tmp/unprompted-tmp';
fs.mkdirSync(temporary, { recursive: true });
process.env.TMPDIR = temporary;
fs.mkdirSync(output, { recursive: true });
let opened = false;

function run(...args) {
  return execFileSync(browser, ['--session-name', session, ...args], {
    encoding: 'utf8',
    timeout: 90_000,
    env: { ...process.env, TMPDIR: temporary }
  }).trim();
}

function evaluate(expression) {
  return JSON.parse(JSON.parse(run('eval', `JSON.stringify(${expression})`)));
}

try {
  run('open', fixture.bootstrapUrl);
  opened = true;
  run('wait', '#demoJourney[data-phase="ready"]');
  const initial = evaluate(`({
    canvas: getComputedStyle(document.body).backgroundColor,
    evidence: document.querySelector('#taskContent [data-task-card] .ws-node-evidence')?.textContent,
    taskCount: document.querySelectorAll('#taskContent [data-task-card]').length
  })`);
  assert.equal(initial.canvas, 'rgb(247, 247, 242)');
  assert.ok(initial.taskCount > 0);
  assert.match(initial.evidence || '', /\d+ of \d+ requirements found in source/);
  run('screenshot', `${output}/workspace-desktop.png`);

  run('click', '#taskContent [data-task-card] [data-select-task]');
  run('wait', '#taskContent .ws-inspector.detail-focus-host');
  const review = evaluate(`(() => {
    const host = document.querySelector('#taskContent .ws-inspector');
    const checklist = host.querySelector('.ws-detail-main .ws-checklist');
    const action = host.querySelector('.ws-detail-main .task-action');
    const approve = host.querySelector('[data-action="approve"]');
    return {
      checklistBeforeAction: Boolean(checklist && action && (checklist.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING)),
      checklistText: checklist?.innerText || '',
      approvalCount: host.querySelectorAll('[data-action="approve"]').length,
      approvalText: approve?.innerText || ''
    };
  })()`);
  assert.equal(review.checklistBeforeAction, true);
  assert.match(review.checklistText, /Requirements\s+\d+\/\d+/);
  assert.equal(review.approvalCount, 1);
  assert.match(review.approvalText, /simulated reply/i);
  assert.equal(evaluate(`document.querySelector('#taskContent .patch-review')?.checkVisibility() || false`), false);
  run('click', '#taskContent .detail-focus-navigation [role="tab"]:nth-of-type(2)');
  assert.equal(evaluate(`document.querySelector('#taskContent .patch-review')?.checkVisibility() || false`), true);
  run('click', '#taskContent .detail-focus-navigation [role="tab"]:first-of-type');
  run('screenshot', `${output}/evidence-before-confirmation-desktop.png`);

  run('set', 'viewport', '390', '844');
  const mobile = evaluate(`(() => {
    const controls = [...document.querySelectorAll('#taskContent .task-action > .action-row > button')]
      .map(node => { const rect = node.getBoundingClientRect(); return { text: node.innerText, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, width: rect.width, height: rect.height }; })
      .filter(rect => rect.width && rect.height);
    const overlaps = controls.flatMap((rect, index) => controls.slice(index + 1).filter(other =>
      rect.left < other.right && rect.right > other.left && rect.top < other.bottom && rect.bottom > other.top)
      .map(other => [rect, other]));
    return { width: innerWidth, documentWidth: document.documentElement.scrollWidth, controls, overlaps };
  })()`);
  assert.ok(mobile.documentWidth <= mobile.width, 'task detail overflows the mobile viewport');
  assert.deepEqual(mobile.overlaps, [], `confirmation controls overlap on mobile: ${JSON.stringify(mobile.overlaps)}`);
  run('screenshot', `${output}/evidence-before-confirmation-mobile.png`);
  assert.equal(run('errors', '--clear'), '', 'browser reported page errors');

  console.log(JSON.stringify({ checks: [
    'task cards show source-backed requirement counts',
    'the existing requirement checklist precedes the existing simulated approval action',
    'patch preparation remains available from the Evidence tab',
    'paper palette and mobile task detail render without overflow or overlapping controls'
  ], initial, review: { checklistBeforeAction: review.checklistBeforeAction, approvalText: review.approvalText }, mobile, output }, null, 2));
} finally {
  try {
    if (opened) run('close');
  } finally {
    await fixture.close();
  }
}
