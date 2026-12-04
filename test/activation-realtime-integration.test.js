import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const read = name => fs.readFileSync(new URL('../' + name, import.meta.url), 'utf8');

test('combined HTML retains both feature assets, realtime container, and original module ordering', () => {
  const html = read('public/index.html');
  const modules = [], styles = [];
  for (const [tag, name] of html.matchAll(/<(script|link)\s[^>]*>/g)) {
    const attributes = new Map(Array.from(tag.matchAll(/\s([\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g),
      ([, key, doubleQuoted, singleQuoted]) => [key, doubleQuoted ?? singleQuoted]));
    const isModule = name === 'script' && attributes.get('type') === 'module';
    const isStylesheet = name === 'link' && attributes.get('rel') === 'stylesheet';
    if (!isModule && !isStylesheet) continue;
    const url = attributes.get(isModule ? 'src' : 'href');
    const [pathname, query] = (url || '').split('?', 2);
    if (new URLSearchParams(query).get('v')) (isModule ? modules : styles).push(pathname);
  }
  for (const name of ['app.js', 'page-focus.js', 'calm-ui.js']) {
    assert.ok(modules.includes(`/${name}`), name);
  }
  for (const name of ['design-system.css', 'page-focus.css', 'realtime-panel.css']) {
    assert.ok(styles.includes(`/${name}`), name);
  }
  assert.equal((html.match(/id="realtimePanel"/g) || []).length, 1);
  assert.equal((html.match(/id="realtimeContent"/g) || []).length, 1);
  assert.ok(modules.indexOf('/app.js') < modules.indexOf('/page-focus.js'));
  assert.ok(modules.indexOf('/page-focus.js') < modules.indexOf('/calm-ui.js'));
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
