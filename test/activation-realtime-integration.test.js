import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');

test('combined HTML retains both feature assets, realtime container, and original module ordering', () => {
  const html = read('public/index.html');
  for (const name of ['app.js', 'page-focus.js', 'calm-ui.js', 'design-system.css', 'realtime-panel.css']) {
    assert.ok(html.includes(`/${name}?v=audit20261121`), name);
  }
  assert.equal((html.match(/id="realtimePanel"/g) || []).length, 1);
  assert.equal((html.match(/id="realtimeContent"/g) || []).length, 1);
  assert.ok(html.indexOf('/app.js?') < html.indexOf('/page-focus.js?'));
  assert.ok(html.indexOf('/page-focus.js?') < html.indexOf('/calm-ui.js?'));
  assert.ok(read('public/app.js').includes("import { createRealtimePanel } from './realtime-panel.js'"));
  assert.ok(read('public/page-focus.js').includes("'#realtimePanel'"));
});

test('global task-filter keyboard listener does not hijack page-focus/settings tabs', () => {
  const app = read('public/app.js');
  const start = app.indexOf("document.addEventListener('keydown', event => {");
  const end = app.indexOf('interactions = createInteractions', start);
  assert.ok(start >= 0 && end > start);
  let handler, prevented = 0, filterCalls = 0;
  const context = { document: { addEventListener: (name, fn) => { handler = fn; }, querySelector: () => null },
    setFilter: () => { filterCalls++; } };
  vm.runInNewContext(app.slice(start, end), context);
  const target = { closest: selector => selector === '[role="tab"]' ? target : null };
  handler({ target, key: 'ArrowRight', preventDefault: () => { prevented++; } });
  assert.equal(prevented, 0);
  assert.equal(filterCalls, 0);
});
