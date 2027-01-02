import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startConnectedFixture } from '../fixtures/connected-workspace.mjs';
import { fixturePost } from './fixture-server.mjs';
const { chromium } = await import(process.env.UNPROMPTED_PLAYWRIGHT_MODULE || 'playwright');
const output = process.env.UNPROMPTED_BROWSER_OUTPUT || 'outputs/connectors-validation';
fs.mkdirSync(output, { recursive: true });
const fixture = await startConnectedFixture();
const browser = await chromium.launch({ channel: process.env.UNPROMPTED_BROWSER_CHANNEL || undefined, headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
const page = await context.newPage(), errors = [], checks = [];
const localFolder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unprompted-browser-local-')));
page.on('pageerror', error => errors.push(error.message));
const record = id => checks.push({ id, passed: true });
for (const [url, id] of [['https://github.com/login/device', 'github']]) {
  await context.route(url, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Scripted provider consent</title><p>Scripted consent; no real account is used.</p><form method="post" action="${fixture.endpoint}/grant/${id}"><button id="grant">Confirm selected access</button></form>` }));
}
let lastMicrosoftScopes = [];
await context.route('https://login.microsoftonline.com/common/oauth2/v2.0/authorize*', route => {
  const authorize = new URL(route.request().url());
  const callback = new URL(authorize.searchParams.get('redirect_uri'));
  fixture.controls.microsoftAuthorized = true;
  lastMicrosoftScopes = authorize.searchParams.get('scope').split(/\s+/);
  fixture.controls.microsoftDrafts = lastMicrosoftScopes.includes('Mail.ReadWrite');
  fixture.controls.microsoftExtraScopes = lastMicrosoftScopes.filter(scope => scope === 'Mail.Send');
  return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Scripted provider consent</title><form action="${callback.href}"><input name="state" value="${authorize.searchParams.get('state')}"><input name="code" value="fixture-code"><button id="grant">Confirm selected access</button></form>` });
});
try {
  await page.goto(fixture.bootstrapUrl, { waitUntil: 'domcontentloaded' });
  const home = page.locator('#connectionCatalogHome'); await home.waitFor();
  const native = (await (await page.request.get(fixture.base + '/api/setup')).json()).localSources;
  const offered = ['google', 'github', 'microsoft', 'slack', 'notion', 'local_files', 'todoist'];
  if (native.apple_notes.available || native.apple_notes.connected) offered.push('apple_notes');
  if (native.apple_reminders.available || native.apple_reminders.connected) offered.push('apple_reminders');
  for (const id of offered) assert.equal(await home.locator(`[data-connection-card="${id}"]`).count(), 1, id);
  if (native.apple_notes.available) assert.equal(await home.locator('[data-native-source=apple_notes]').isEnabled(), true);
  else if (!native.apple_notes.connected) assert.equal(await home.locator('[data-connection-card="apple_notes"]').count(), 0);
  if (native.local_files.nativePicker) assert.equal(await home.locator('[data-native-source=local_files]').isEnabled(), true);
  else assert.equal(await home.locator('[data-native-path-form] [name=path]').isVisible(), true);
  assert.equal(await page.locator('#workspaceOnboarding').isVisible(), false, 'Google setup does not block selecting another source');
  const model = page.locator('[data-model-form]');
  await model.locator('[name="baseUrl"]').fill(fixture.endpoint + '/model/v1');
  await model.locator('[name="model"]').fill('scripted-model');
  await model.locator('button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#modelOnboarding')?.textContent.includes('Model connected'));
  record('first-use-offers-local-and-cloud-sources-without-forcing-google-setup');
  await page.locator('[data-view="sources"]').click();
  await page.locator('#connectorContent [data-inspect-connection="notion"]').click();
  const notionCard = page.locator('#connectorContent [data-connection-card="notion"]');
  assert.equal(await notionCard.locator('[data-mcp-oauth="notion"]').isVisible(), true);
  assert.match(await notionCard.innerText(), /does not automatically observe page changes/i);
  await page.route('**/api/mcp/oauth/notion', async route => {
    await new Promise(resolve => setTimeout(resolve, 300));
    await route.fulfill({ json: { oauth: { phase: 'authorized', authorizeUrl: 'https://notion-consent.example.test/' } } });
  }, { times: 1 });
  await context.route('https://notion-consent.example.test/', route => route.fulfill({ contentType: 'text/html', body: '<title>Scripted Notion sign-in</title>' }));
  const notionPopupPromise = page.waitForEvent('popup');
  await notionCard.locator('[data-mcp-oauth="notion"]').click();
  const notionPopup = await notionPopupPromise;
  await notionPopup.waitForURL('https://notion-consent.example.test/');
  assert.equal(await notionPopup.title(), 'Scripted Notion sign-in');
  await notionPopup.close();
  await page.locator('[data-view="home"]').click();
  record('notion-offers-official-mcp-sign-in-when-native-client-is-not-provisioned');
  // Microsoft is configured but not connected here, so a replayed click would start authorization.
  await page.locator('[data-view="sources"]').click();
  const writes = [], popups = [];
  const trackWrite = request => { if (request.method() !== 'GET') writes.push(new URL(request.url()).pathname); };
  const trackPopup = popup => popups.push(popup);
  page.on('request', trackWrite); page.on('popup', trackPopup);
  const panel = id => page.locator(`#connectorContent [data-connection-card="${id}"]`);
  await page.locator('#connectorContent [data-inspect-connection="github"]').click();
  await page.reload(); await panel('github').waitFor();
  for (const id of ['microsoft', 'google']) {
    for (const language of ['en', 'zh-CN']) {
      await page.selectOption('#languageSelect', language);
      await page.evaluate(id => localStorage.setItem('unprompted:selected-connection', JSON.stringify(id)), id);
      await page.reload();
      await page.locator(`#connectorContent [data-inspect-connection="${id}"][aria-pressed="true"]`).waitFor();
      await page.waitForTimeout(500);
    }
  }
  await page.selectOption('#languageSelect', 'en');
  await page.locator('[data-close-connection-inspector]').click();
  await page.reload();
  await page.locator('#connectorContent .connection-inspector-empty').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#connectorContent [aria-pressed="true"][data-inspect-connection]').count(), 0);
  assert.deepEqual(writes, []);
  assert.equal(popups.length, 0);
  page.off('request', trackWrite); page.off('popup', trackPopup);
  await page.locator('[data-view="home"]').click();
  record('reload-restores-the-selected-connection-without-authorizing-or-writing');
  for (const id of ['github', 'microsoft']) {
    const other = home.locator('.home-other-sources');
    if (await other.count() && !await other.evaluate(node => node.open)) await other.locator('summary').click();
    const disclosure = home.locator('.home-connections');
    if (await disclosure.count() && !await disclosure.evaluate(details => details.open)) await disclosure.locator('summary').click();
    if (id === 'microsoft') await page.locator('[data-view="sources"]').click();
    const opened = page.waitForEvent('popup');
    if (id === 'microsoft') await page.locator('[data-inspect-connection="microsoft"]').click();
    else await home.locator(`[data-select-connection="${id}"]`).click();
    const popup = await opened; await popup.locator('#grant').waitFor();
    const card = home.locator(`[data-connection-card="${id}"]`);
    if (id === 'github') {
      await card.locator('[data-copy-device-code]').click();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'CODE-1234');
    } else assert.equal(await card.locator('[data-copy-device-code]').count(), 0);
    await popup.locator('#grant').click();
    if (id === 'microsoft') await page.locator('[data-view="home"]').click();
    await page.waitForFunction(id => document.querySelector(`#connectionCatalogHome [data-connection-card="${id}"]`)?.textContent.includes('Connected · read-only'), id, { timeout: 15_000 });
    record(`${id}-uses-provider-authorization-and-activates-without-restart`);
  }
  await page.reload();
  await page.locator('#taskContent [data-task-card]:visible').first().waitFor();
  assert.equal(await home.locator('.home-connections').evaluate(details => details.open), false);
  record('connected-home-opens-with-work-visible-and-source-management-collapsed');
  await page.waitForFunction(() => document.querySelectorAll('#taskContent [data-task-card]').length === 2);
  const issue = page.locator('#taskContent [data-task-card^="issue:"]');
  const issuePanel = await issue.locator('..').locator('..').getAttribute('aria-labelledby');
  await page.locator(`#${issuePanel}`).click();
  assert.match(await issue.innerText(), /GitHub.*team\/project/s);
  assert.match(await issue.innerText(), /Following assigned issue/);
  assert.equal(await issue.locator('[data-action="approve"]').count(), 0);
  await issue.locator('[data-select-task]').click();
  await page.locator('.ws-task-page .detail-focus-navigation').getByRole('tab', { name: 'Evidence', exact: true }).click();
  assert.match(await page.locator('#taskContent .ws-task-page').innerText(), /This issue is assigned to reader/);
  assert.equal(await page.locator('#taskDialog').count(), 0);
  record('assigned-issues-keep-native-provenance-in-the-task-page-without-an-email-send');
  await page.locator('[data-view="sources"]').click();
  const account = (await (await page.request.get(fixture.base + '/api/setup')).json()).connections.github.account.label;
  await page.locator('[data-connection-search]').fill(account);
  assert.equal(await page.locator('#connectorContent [data-connection-card="github"]').count(), 1);
  assert.equal(await page.locator('#connectorContent [data-connection-card="microsoft"]').count(), 0);
  await page.locator('[data-connection-search]').fill('');
  record('connection-search-finds-the-connected-account');
  const githubCard = page.locator('#connectorContent [data-connection-card="github"]');
  await page.locator('[data-inspect-connection="github"]').click();
  assert.equal(await githubCard.locator('[data-select-connection="github"]').getAttribute('aria-expanded'), 'true');
  const connectionTabs = page.locator('#connectorContent .connection-inspector .detail-focus-navigation');
  await connectionTabs.getByRole('tab', { name: 'Status', exact: true }).click();
  assert.equal(await githubCard.locator('.source-detail-grid').isVisible(), true);
  assert.equal(await githubCard.locator('[data-connection-form]').count(), 1);
  await connectionTabs.getByRole('tab', { name: 'Permissions', exact: true }).click();
  const apiGrant = page.locator('[data-platform-grant="github"]');
  await apiGrant.locator('[name=pathPrefix]').fill('/repos/team/project');
  await apiGrant.locator('[name=confirmed]').check();
  await apiGrant.locator('[type=submit]').click();
  await page.locator('[data-revoke-platform-grant]').waitFor();
  let grants = await (await page.request.get(fixture.base + '/api/connector-grants')).json();
  assert.equal(grants.enabled, true);
  assert.equal((await (await page.request.get(fixture.base + '/api/setup')).json()).connections.github.readOnly, false);
  assert.ok(grants.grants.some(grant => grant.connectorId === 'github' && grant.pathPrefix === '/repos/team/project' && grant.status === 'active'));
  const fundsResponse = await fixturePost(fixture.base, '/api/autonomy', { mode: 'time', durationMinutes: 30, money: { currency: 'USD', capMicros: 2000000, durationMinutes: 20, confirmed: true } });
  assert.equal(fundsResponse.status, 200);
  const allowanceId = (await fundsResponse.json()).grant.moneyBudget.grantId;
  await page.locator('[data-revoke-platform-grant]').click();
  await page.waitForFunction(() => !document.querySelector('[data-revoke-platform-grant]'));
  grants = await (await page.request.get(fixture.base + '/api/connector-grants')).json();
  assert.equal(grants.grants.find(grant => grant.connectorId === 'github').status, 'revoked');
  assert.equal((await (await page.request.get(fixture.base + '/api/setup')).json()).connections.github.readOnly, true);
  record('native-platform-action-access-can-be-scoped-and-revoked');
  await apiGrant.locator('details > summary').click();
  await apiGrant.locator('[name=platformMoneyGrant]').selectOption(allowanceId);
  await apiGrant.locator('[name=pathPrefix]').fill('/repos/team/project');
  await apiGrant.locator('[name=confirmed]').check();
  await apiGrant.locator('[name=transfer]').check();
  await apiGrant.locator('[name=platformPaid]').check();
  assert.equal(await apiGrant.locator('[name=transfer]').isChecked(), false);
  await apiGrant.locator('[name=platformFinancialConfirmed]').check();
  await apiGrant.locator('[name=platformCurrencyPointer]').fill('/request/body/currencyCode');
  assert.equal(await apiGrant.locator('[name=platformFinancialConfirmed]').isChecked(), false);
  await apiGrant.locator('[name=platformCurrencyPointer]').fill('/request/body/currency');
  await apiGrant.locator('[name=platformFinancialConfirmed]').check();
  const paidSaved = page.waitForResponse(response => response.url().endsWith('/api/connector-grants') && response.request().method() === 'POST');
  await apiGrant.locator('[type=submit]').click();
  const paidResponse = await paidSaved;
  assert.equal(paidResponse.status(), 200, await paidResponse.text());
  await page.locator('[data-revoke-platform-grant]').waitFor();
  const paidGrants = await (await page.request.get(fixture.base + '/api/connector-grants')).json();
  const paidGrant = paidGrants.grants.find(grant => grant.connectorId === 'github' && grant.status === 'active');
  assert.equal(paidGrant.transfer, 'paid');
  assert.equal(paidGrant.monetaryGrantId, allowanceId);
  assert.equal(paidGrant.amountMicrosPointer, '/request/body/amountMicros');
  assert.equal(paidGrant.currencyPointer, '/request/body/currency');
  for (const language of ['en', 'zh-CN']) {
    await page.locator('#languageSelect').selectOption(language);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.screenshot({ path: `${output}/platform-funds-${language}.png`, fullPage: true });
  }
  await page.locator('#languageSelect').selectOption('en');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.locator('[data-revoke-platform-grant]').click();
  await page.waitForFunction(() => !document.querySelector('[data-revoke-platform-grant]'));
  record('paid-platform-access-requires-explicit-cap-and-currency-confirmation-without-provider-payment');

  await page.screenshot({ path: `${output}/connections-desktop.png`, fullPage: true, animations: 'disabled' });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: `${output}/connections-mobile.png`, animations: 'disabled' });
  await page.locator('[data-close-connection-inspector]').click();
  await page.locator('[data-inspect-connection="microsoft"]').click();
  await page.waitForFunction(() => {
    const bounds = document.querySelector('.connection-inspector').getBoundingClientRect();
    return bounds.top >= 0 && bounds.top < 40;
  });
  assert.equal(await page.locator('#connectorContent [data-connection-card="microsoft"]').isVisible(), true);
  await page.locator('[data-close-connection-inspector]').click();
  assert.equal(await page.evaluate(() => document.activeElement.dataset.inspectConnection), 'microsoft');
  await page.locator('[data-inspect-connection="github"]').click();
  record('mobile-connection-inspector-opens-in-view-and-close-returns-to-the-source');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await connectionTabs.getByRole('tab', { name: 'Account', exact: true }).click();
  await githubCard.locator('[data-select-connection="github"]').click();
  assert.equal(await githubCard.locator('[data-select-connection="github"]').getAttribute('aria-expanded'), 'false');
  assert.equal(await githubCard.locator('.source-detail-grid').count(), 0);
  record('connection-details-open-in-an-adjacent-inspector-and-close-in-place');
  const artifactDetails = page.locator('#artifactPermissions details').first();
  await page.locator('#viewSources > .page-focus-navigation').getByRole('tab', { name: 'Destinations', exact: true }).click();
  if (!await artifactDetails.evaluate(details => details.open)) await artifactDetails.locator('summary').click();
  await page.selectOption('#languageSelect', 'zh-CN');
  assert.equal(await artifactDetails.evaluate(details => details.open), true);
  await page.selectOption('#languageSelect', 'en');
  assert.equal(await artifactDetails.evaluate(details => details.open), true);
  record('artifact-permission-details-remain-open-across-live-renders');
  await page.locator('#viewSources > .page-focus-navigation').getByRole('tab', { name: 'Connections', exact: true }).click();
  await page.locator('#connectorContent [data-inspect-connection="microsoft"]').click();
  const microsoftForm = page.locator('#connectorContent [data-connection-form="microsoft"]');
  await microsoftForm.locator('[name="scopes"]').fill('Mail.Send');
  const writeConsent = page.waitForEvent('popup'); await microsoftForm.locator('button[type="submit"]').click();
  const writePopup = await writeConsent; await writePopup.locator('#grant').click();
  await page.waitForFunction(async () => (await (await fetch('/api/setup')).json()).connections.microsoft.oauth.phase === 'connected');
  assert.ok(lastMicrosoftScopes.includes('Mail.Send'));
  await page.waitForFunction(() => document.querySelector('#artifactPermissions [data-artifact-scope="microsoft"] [name="scopes"]')?.value.includes('Mail.Send'));
  await page.locator('#viewSources > .page-focus-navigation').getByRole('tab', { name: 'Destinations', exact: true }).click();
  const artifactSource = page.locator('#artifactPermissions [data-artifact-source="microsoft"]');
  await artifactSource.evaluate(details => { details.open = true; });
  const draftConsent = page.waitForEvent('popup');
  await artifactSource.locator('[data-artifact-scope="microsoft"] button[type="submit"]').click();
  const draftPopup = await draftConsent;
  await draftPopup.locator('#grant').waitFor();
  assert.ok(lastMicrosoftScopes.includes('Mail.Send'), 'requesting drafts preserves Microsoft send scope');
  await draftPopup.locator('#grant').click();
  await artifactSource.locator('[data-artifact-grant-form="microsoft"]').waitFor({ timeout: 15000 });
  const draftGrant = artifactSource.locator('[data-artifact-grant-form="microsoft"]');
  await draftGrant.locator('[name="confirmed"]').check();
  await draftGrant.locator('button[type="submit"]').click();
  await page.locator('#artifactPermissions [data-artifact-revoke]').waitFor();
  const creationSetup = await (await page.request.get(fixture.base + '/api/setup')).json();
  assert.equal(creationSetup.connections.microsoft.readOnly, false);
  assert.equal(creationSetup.google.allowExternalWrites, false);
  await page.locator('#artifactPermissions [data-artifact-revoke]').click();
  await page.waitForFunction(() => document.querySelectorAll('#artifactPermissions [data-artifact-revoke]').length === 0);
  assert.equal((await (await page.request.get(fixture.base + '/api/setup')).json()).connections.microsoft.readOnly, true);
  record('draft-consent-and-destination-grant-work-in-the-ui-and-revoke-without-enabling-send');
  record('outlook-draft-reauthorization-preserves-existing-action-scopes');
  await page.locator('#viewSources > .page-focus-navigation').getByRole('tab', { name: 'Observation', exact: true }).click();
  const observation = page.locator('#observationContent');
  await observation.locator('[name="enabled"]').uncheck();
  await observation.locator('button[type="submit"]').click();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await observation.locator('[data-monitor-form]').waitFor();
  assert.equal(await observation.locator('[name="enabled"]').isChecked(), false);
  record('one-observation-control-pauses-all-sources-and-survives-reload');
  fixture.controls.githubClosed = true;
  const synced = page.waitForResponse(response => response.url().endsWith('/api/connectors/sync') && response.request().method() === 'POST');
  await observation.locator('[data-sync-now]').click(); await (await synced).finished();
  const state = await (await page.request.get(fixture.base + '/api/state')).json();
  assert.equal(state.tasks.find(task => task.kind === 'external_issue').status, 'cancelled');
  assert.equal(state.tasks.find(task => task.kind === 'external_issue').action, null);
  record('provider-closure-stops-tracking-without-claiming-agent-completion');
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    for (const locale of ['en', 'zh-CN']) {
      await page.selectOption('#languageSelect', locale);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.screenshot({ path: `${output}/sources-${locale}-${width}.png`, fullPage: true, animations: 'disabled' });
    }
  }
  record('both-languages-and-three-layout-widths-remain-readable-without-overflow');
  await page.selectOption('#languageSelect', 'en');
  await page.locator('#viewSources > .page-focus-navigation').getByRole('tab', { name: 'Connections', exact: true }).click();
  const sources = page.locator('#connectorContent');
  await sources.locator('[data-inspect-connection="github"]').click();
  await sources.locator('[data-provider-operation="forget"][data-provider="github"]').click();
  await page.waitForFunction(() => document.querySelector('#connectorContent [data-connection-card="github"]')?.textContent.includes('Not connected'));
  const setup = await (await page.request.get(fixture.base + '/api/setup')).json();
  assert.equal(setup.connections.microsoft.connected, true); assert.equal(setup.connections.github.authorized, false);
  assert.equal(setup.monitoring.enabled, false);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /PRIVATE_/);
  assert.doesNotMatch(JSON.stringify(setup), /PRIVATE_|accessToken|refreshToken/);
  assert.equal(fixture.calls.some(call => /\/(?:send|comments)$/.test(call.path)), false);
  record('disconnecting-one-source-retains-the-other-and-no-provider-write-is-issued');
  fs.writeFileSync(path.join(localFolder, 'work.md'), '- [ ] Follow supplier delivery\nSelected local source text');
  const linuxFixture = await startConnectedFixture({ platform: 'linux' });
  const linuxContext = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'en-US', reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
  const linuxPage = await linuxContext.newPage();
  try {
    await linuxPage.goto(linuxFixture.bootstrapUrl, { waitUntil: 'domcontentloaded' });
    const selected = await linuxPage.evaluate(async path => {
      const csrf = document.cookie.split(';').map(item => item.trim().split('='))
        .find(([name]) => name === 'unprompted_csrf')?.[1];
      const response = await fetch('/api/setup/local-sources/local_files/select-path', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-unprompted-csrf': decodeURIComponent(csrf || '') },
        body: JSON.stringify({ path })
      });
      return { status: response.status, body: await response.text() };
    }, localFolder);
    assert.equal(selected.status, 200, selected.body);
    const localSync = await linuxPage.evaluate(async () => {
      const csrf = document.cookie.split(';').map(item => item.trim().split('='))
        .find(([name]) => name === 'unprompted_csrf')?.[1];
      const response = await fetch('/api/connectors/sync', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-unprompted-csrf': decodeURIComponent(csrf || '') }, body: '{}'
      });
      return { status: response.status, body: await response.text() };
    });
    assert.equal(localSync.status, 200, localSync.body);
    await linuxPage.locator('[data-view="home"]').click();
    const localTask = linuxPage.locator('#taskContent [data-task-card^="observed:"]'); await localTask.waitFor();
    assert.match(await localTask.innerText(), /Follow supplier delivery/); assert.equal(await localTask.locator('[data-action="approve"]').count(), 0);
    await localTask.locator('[data-select-task]').click();
    const localUrl = await linuxPage.locator('#taskContent .ws-inspector .task-action a').getAttribute('href');
    assert.match(await (await linuxPage.request.get(localUrl)).text(), /Selected local source text/);
    record('selected-local-folder-produces-real-source-task-without-email-actions');
    await linuxPage.locator('#taskContent .ws-inspector').getByRole('button', { name: 'Stop following', exact: true }).click();
    await linuxPage.waitForFunction(() => document.querySelector('#taskContent .ws-inspector .ws-state')?.dataset.state === 'closed');
    await linuxPage.locator('#taskContent [data-close-inspector]').click();
    await linuxPage.waitForFunction(() => document.querySelector('#taskContent [data-task-card^="observed:"]')?.dataset.state === 'closed');
    record('native-card-stop-without-navigation');
    await linuxPage.locator('[data-view="sources"]').click();
    await linuxPage.locator('#connectorContent [data-inspect-connection="local_files"]').click();
    await linuxPage.locator('[data-connection-card="local_files"] [data-native-operation="remove-scope"]:visible').first().click();
    await linuxPage.waitForFunction(() => !document.querySelector('#connectorContent [data-connection-card="local_files"] [data-native-operation="forget"]'));
    assert.equal((await linuxPage.request.get(localUrl)).status(), 404);
    record('removing-local-scope-revokes-current-document-access');
  } finally {
    await linuxContext.close();
    await linuxFixture.close();
  }
  await sources.locator('[data-inspect-connection="todoist"]').click();
  const todoistForm = sources.locator('[data-connection-form="todoist"]');
  await todoistForm.locator('[name="token"]').fill('personal_fixture_token');
  await todoistForm.locator('[name="observe"]').uncheck();
  await todoistForm.locator('[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#connectorContent [data-connection-card="todoist"]')?.textContent.includes('todoist@example.test'));
  const todoistSetup = await (await page.request.get(fixture.base + '/api/setup')).json();
  assert.equal(todoistSetup.connections.todoist.connected, true);
  assert.equal(todoistSetup.connections.todoist.counts.tasks, 1);
  assert.doesNotMatch(JSON.stringify(todoistSetup), /personal_fixture_token/);
  record('todoist-native-token-form-connects-without-developer-app');
  await page.screenshot({ path: `${output}/todoist-connected.png`, fullPage: true, animations: 'disabled' });
  assert.deepEqual(errors, []);
} catch (error) {
  checks.push({ passed: false, error: error.message, stack: error.stack }); process.exitCode = 1;
  await page.screenshot({ path: `${output}/failure.png`, fullPage: true, animations: 'disabled' });
} finally {
  await browser.close(); await fixture.close();
  fs.rmSync(localFolder, { recursive: true, force: true });
  const report = { checks, errors, providerKind: 'scripted-device-oauth-and-provider-http', realAccountsValidated: false };
  fs.writeFileSync(`${output}/connected-sources.json`, JSON.stringify(report, null, 2) + '\n'); console.log(JSON.stringify(report, null, 2));
}
