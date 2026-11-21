import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { createHmac } from 'node:crypto';
import { startConnectedFixture } from '../fixtures/connected-workspace.mjs';
import { createRelayServer } from '../../src/realtime/relay-server.js';
const { chromium } = await import(process.env.UNPROMPTED_PLAYWRIGHT_MODULE || 'playwright');
const output = process.env.UNPROMPTED_BROWSER_OUTPUT || 'outputs/realtime-setup';
fs.mkdirSync(output, { recursive: true });
const fixture = await startConnectedFixture();
const token = 'browser-fixture-relay-key-with-sufficient-length';
const managementToken = 'browser-fixture-management-key-with-sufficient-length';
const secret = 'browser-fixture-provider-secret-with-sufficient-length';
const routeId = 'browser_fixture_route_12345';
const browser = await chromium.launch({ channel: process.env.UNPROMPTED_BROWSER_CHANNEL || 'chrome', headless: true });
let relay, page;
const timings = {}, errors = [];
try {
  const post = (url, data) => fetch(fixture.base + url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
  const connected = await post('/api/setup/connections/todoist/authorize', { token: 'personal_fixture_token', observe: false });
  assert.equal(connected.status, 200);
  let setup = await (await fetch(fixture.base + '/api/setup')).json();
  const binding = setup.realtime.accounts.find(a => a.connector === 'todoist').binding;
  relay = createRelayServer({ config: { token, managementToken, routes: { [routeId]: { provider: 'todoist', binding, secret, match: { userId: 'todoist-a' } } } } });
  relay.listen(0, '127.0.0.1'); await once(relay, 'listening');
  const url = `http://127.0.0.1:${relay.address().port}`;
  page = await browser.newPage({ viewport: { width: 1365, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' });
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.base + '/#sources', { waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: '实时通知', exact: true }).click();
  const panel = page.locator('#realtimeContent'), form = panel.locator('[data-realtime-form="relay"]');
  await form.locator('[name="url"]').fill(url);
  await form.locator('[name="token"]').fill('incorrect-fixture-key-with-sufficient-length');
  await form.getByRole('button', { name: '检测并连接', exact: true }).click();
  await panel.locator('.realtime-feedback').filter({ hasText: '服务器拒绝' }).waitFor();
  assert.equal((await (await fetch(fixture.base + '/api/setup')).json()).realtime.relay.configured, false);

  const start = performance.now();
  await form.locator('[name="token"]').fill(token);
  await form.getByRole('button', { name: '检测并连接', exact: true }).click();
  await panel.locator('.realtime-feedback').filter({ hasText: '已连接并立即生效' }).waitFor();
  timings.connectMs = Math.round(performance.now() - start);
  assert.equal(await form.locator('[name="token"]').inputValue(), '');
  setup = await (await fetch(fixture.base + '/api/setup')).json();
  assert.equal(setup.monitoring.enabled, true);
  assert.deepEqual(setup.realtime.relay.sources, ['todoist']);
  assert.ok(!JSON.stringify(setup).includes(token));

  const payload = JSON.stringify({ user_id: 'todoist-a', event_name: 'item:updated' });
  const delivered = await fetch(`${url}/hooks/${routeId}`, { method: 'POST', body: payload,
    headers: { 'x-todoist-hmac-sha256': createHmac('sha256', secret).update(payload).digest('base64') } });
  assert.equal(delivered.status, 200);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('tab', { name: '实时通知', exact: true }).click();
  await panel.locator('.realtime-sources').filter({ hasText: '已收到来源通知' }).waitFor();
  assert.equal(await form.locator('[name="token"]').inputValue(), '');
  await page.screenshot({ path: `${output}/desktop-connected.png`, fullPage: true });

  await panel.locator('[data-realtime-disconnect="relay"]').click();
  await panel.locator('.realtime-feedback').filter({ hasText: '通知连接已断开' }).waitFor();
  setup = await (await fetch(fixture.base + '/api/setup')).json();
  assert.equal(setup.connections.todoist.connected, true);
  assert.equal(setup.realtime.relay.configured, false);

  const importStart = performance.now();
  await panel.locator('[data-realtime-import]').setInputFiles({ name: 'client.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ url, token, managementToken, sources: [] })) });
  await panel.locator('.realtime-feedback').filter({ hasText: '已连接并立即生效' }).waitFor();
  timings.importMs = Math.round(performance.now() - importStart);
  assert.equal(await form.locator('[name="url"]').inputValue(), url);
  const guide = panel.locator('[data-preserve="event-guide-todoist"]');
  await guide.locator('summary').click();
  const providerForm = guide.locator('[data-realtime-form="provider"]');
  await providerForm.locator('[name="enabled"]').check();
  await providerForm.locator('[name="signingSecret"]').fill(secret);
  await providerForm.getByRole('button', { name: '保存订阅设置', exact: true }).click();
  await panel.locator('.realtime-feedback').filter({ hasText: '订阅设置已保存' }).waitFor();
  setup = await (await fetch(fixture.base + '/api/setup')).json();
  assert.equal(setup.realtime.providers.find(p => p.connector === 'todoist').enabled, true);
  assert.ok(!JSON.stringify(setup).includes(secret));
  assert.ok(!JSON.stringify(setup).includes(managementToken));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${output}/mobile-connected.png`, fullPage: true });
  assert.equal(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), true, 'notification panel must fit a narrow viewport');
  assert.equal((await page.request.get(fixture.base + '/api/setup/realtime/guide')).status(), 200);
  await page.locator('#languageSelect').selectOption('en');
  await panel.getByRole('heading', { name: 'Realtime notifications', exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Realtime', exact: true }).waitFor();
  assert.deepEqual(errors, []);
  fs.writeFileSync(`${output}/result.json`, JSON.stringify({ passed: true, timings, note: 'Local scripted providers and relay; excludes human typing, DNS and provider provisioning.' }, null, 2));
  console.log(JSON.stringify({ passed: true, timings }));
} catch (error) {
  if (page) { await page.screenshot({ path: `${output}/failure.png`, fullPage: true }); fs.writeFileSync(`${output}/failure.json`, JSON.stringify({ errors, text: await page.locator('body').innerText() })); }
  throw error;
} finally {
  await browser.close(); await fixture.close();
  if (relay) { relay.closeAllConnections(); await new Promise(resolve => relay.close(resolve)); }
}
