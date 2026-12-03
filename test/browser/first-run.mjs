// Exercise the actual demo story, SSE, approval and receipt without API stubs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startFixtureServer } from './fixture-server.mjs';
const { chromium } = await import(process.env.UNPROMPTED_PLAYWRIGHT_MODULE || 'playwright');
const output = process.env.UNPROMPTED_BROWSER_OUTPUT || 'outputs/first-run-validation';
fs.mkdirSync(output, { recursive: true });
const checks = [];
const browser = await chromium.launch({ channel: process.env.UNPROMPTED_BROWSER_CHANNEL || undefined, headless: true });
const assertNoOverflow = async (page, label) => {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${label} overflow`);
};
try {
  for (const { locale, desktop } of [{ locale: 'en-US', desktop: false }, { locale: 'zh-CN', desktop: false }, { locale: 'en-US', desktop: true }]) {
    const kind = desktop ? 'desktop' : 'disposable';
    const label = `${kind}-${locale}`;
    const fixture = await startFixtureServer({ demo: true, desktop, root: process.env.UNPROMPTED_FIRST_RUN_ROOT });
    const width = desktop ? 1440 : locale === 'zh-CN' ? 390 : 320;
    const context = await browser.newContext({ viewport: { width, height: desktop ? 940 : 740 }, locale, reducedMotion: 'reduce' });
    const page = await context.newPage();
    const homeLink = page.getByRole('link', { name: locale === 'zh-CN' ? '工作台' : 'Overview', exact: true });
    const activityLink = page.locator('[data-view="activity"]');
    const decisionBadge = homeLink.locator('#workDecisionCount');
    const decisionStatus = page.locator('#workDecisionStatus');
    const errors = [], posts = [], remote = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => {
      if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
      if (!request.url().startsWith(fixture.base) && !request.url().startsWith('data:')) remote.push(request.url());
    });
    try {
      const bootstrap = await page.request.get(fixture.bootstrapUrl, { maxRedirects: 0 });
      assert.equal(bootstrap.status(), 303);
      const before = await (await page.request.get(fixture.base + '/api/state')).json();
      assert.equal(before.events.length, 0);
      // First load can lose the server too. A clear, localized retry must lead
      // back into the same real story without a full page refresh.
      await page.route('**/api/**', route => route.abort('failed'));
      await page.goto(fixture.base, { waitUntil: 'domcontentloaded' });
      await page.locator('#agentStatus [data-sync-state]').waitFor();
      assert.match(await page.locator('#agentStatus').innerText(), locale === 'zh-CN' ? /暂时无法连接工作空间/ : /Can't connect to the workspace yet/);
      assert.equal(await decisionBadge.isVisible(), false);
      await page.unroute('**/api/**');
      await page.locator('#agentStatus [data-sync-state]').click();
      await page.waitForFunction(() => ['watching', 'checking'].includes(document.querySelector('#demoJourney')?.dataset.phase));
      assert.equal(await page.locator('#languageSelect').inputValue(), locale === 'zh-CN' ? 'zh-CN' : 'en');
      await page.screenshot({ path: `${output}/start-${label}.png`, fullPage: true, animations: 'disabled' });
      const checkingReadout = page.locator('#demoJourney .demo-readout[data-demo-readout-state="checking"]');
      await checkingReadout.waitFor();
      assert.equal(await page.locator('#demoJourney [data-demo-next-confirmation]').count(), 0);
      assert.equal(await page.locator('#demoJourney form, #demoJourney input, #demoJourney select').count(), 0);
      assert.match(await page.locator('#demoJourney [data-demo-privacy]').innerText(), locale === 'zh-CN' ? /本地模拟数据/ : /Local simulation data/);
      await page.screenshot({ path: `${output}/checking-readout-${label}.png`, fullPage: true, animations: 'disabled' });
      assert.equal(posts.length, 0, 'The environment must advance without a task prompt or analysis button.');
      assert.equal((await (await page.request.get(fixture.base + '/api/state')).json()).outbox.length, 0);
      if (!desktop) await activityLink.click();
      await page.waitForFunction(() => document.querySelector('#demoJourney')?.dataset.phase === 'ready', null, { timeout: 25_000 });
      assert.equal(await decisionBadge.isVisible(), !desktop, 'Pending decisions must be visible in the phone navigation.');
      assert.equal(await decisionBadge.textContent(), '1');
      assert.equal(await homeLink.getAttribute('aria-describedby'), 'workDecisionStatus');
      assert.equal(await decisionStatus.getAttribute('role'), 'status');
      assert.equal(await decisionStatus.textContent(), locale === 'zh-CN' ? '有 1 项待处理' : '1 pending decision');
      await assertNoOverflow(page, `${label}/${width} pending`);
      if (!desktop) {
        assert.equal(await activityLink.getAttribute('aria-current'), 'page');
        const badge = await decisionBadge.boundingBox();
        assert.ok(badge.x >= 0 && badge.x + badge.width <= width && badge.y >= 0 && badge.y + badge.height <= 740);
        await page.screenshot({ path: `${output}/pending-nav-${label}-${width}.png`, animations: 'disabled' });
        await activityLink.focus();
        await page.keyboard.press('Shift+Tab');
        assert.equal(await homeLink.evaluate(link => link === document.activeElement && link.matches(':focus-visible')), true);
        await page.keyboard.press('Enter');
        assert.equal(await homeLink.getAttribute('aria-current'), 'page');
        await assertNoOverflow(page, `${label}/${width} workbench`);
      }
      assert.equal(await page.locator('#demoJourney .demo-readout').getAttribute('data-demo-readout-state'), 'ready');
      assert.equal(await page.locator('#demoJourney [data-demo-metric="freshness"]').getAttribute('data-status'), 'verified');
      assert.match(await page.locator('#demoJourney [data-demo-metric="evidence"]').innerText(), locale === 'zh-CN' ? /\d+\/\d+/ : /\d+ of \d+ requirements found/);
      assert.match(await page.locator('#demoJourney [data-demo-metric="confidence"]').innerText(), /\d+%/);
      assert.equal(await page.locator('#demoJourney [data-demo-next-confirmation]').count(), 1);
      assert.equal(await page.locator('#demoJourney [data-demo-next-confirmation] button').count(), 1);
      await page.screenshot({ path: `${output}/ready-${label}.png`, fullPage: true, animations: 'disabled' });
      await page.locator('#taskContent [data-state="needs_user"] [data-select-task]').first().press('Enter');
      assert.equal(await page.locator('#viewHome').isVisible(), true);
      await page.locator('.ws-detail-drawer [data-action="approve"]').waitFor();
      await assertNoOverflow(page, `${label}/${width} inspector`);
      assert.deepEqual(posts, [], 'Reaching a pending decision must not submit it.');
      await page.locator('.ws-detail-drawer [data-action="approve"]').click();
      await page.waitForFunction(() => document.querySelector('#demoJourney')?.dataset.phase === 'verified');
      assert.equal(await decisionBadge.isVisible(), false);
      assert.equal(await decisionBadge.textContent(), '');
      assert.equal(await decisionStatus.textContent(), '');
      await assertNoOverflow(page, `${label}/${width} verified`);
      const complete = await (await page.request.get(fixture.base + '/api/state')).json();
      assert.equal(complete.tasks[0].status, 'completed');
      assert.equal(complete.tasks[0].action.status, 'verified_simulated');
      assert.equal(complete.outbox.length, 1);
      assert.deepEqual(posts, [`/api/tasks/${encodeURIComponent(complete.tasks[0].id)}/approve`]);
      const closeInspector = page.locator('.ws-detail-drawer [data-close-inspector]');
      if (await closeInspector.count()) await closeInspector.click();
      assert.equal(await page.locator('.ws-detail-drawer').count(), 0);
      await page.locator('#demoJourney [data-open-task]').click();
      await page.locator('#taskContent .ws-task-page .task-action .receipt').waitFor();
      assert.match(await page.locator('#taskContent .task-action .receipt').innerText(), /sim-1/);
      await page.keyboard.press('Escape');
      await page.locator('#demoJourney [data-go="sources"]').click();
      assert.match(await page.locator('#connectorContent').innerText(), /npm start/);
      assert.equal(await page.locator('#connectorContent .demo-source-list li').count(), 3);
      if (!desktop) assert.equal(await page.locator('#setupContent input[type="file"]').count(), 0, 'A disposable demonstration must not invite account setup that will be discarded.');
      const setup = await (await page.request.get(fixture.base + '/api/setup')).json();
      assert.equal(setup.google.allowExternalWrites, false);
      assert.equal(setup.google.hasRefreshToken, false);
      await page.locator('[data-view="home"]').click();
      for (const width of [390, 768, 1280, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await assertNoOverflow(page, `${label}/${width} verified`);
        if (width === 390 || width === 1440) await page.screenshot({ path: `${output}/verified-${label}-${width}.png`, fullPage: true, animations: 'disabled' });
      }
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelector('#demoJourney')?.dataset.phase === 'verified');
      assert.equal((await (await page.request.get(fixture.base + '/api/state')).json()).outbox.length, 1, 'Reload must not replay or resend.');
      await page.locator('#demoJourney [data-demo-replay]').click();
      await page.waitForFunction(() => document.querySelector('#demoJourney')?.dataset.phase === 'ready', null, { timeout: 25_000 });
      await page.locator('#taskContent [data-select-task]').first().click();
      await page.locator('.ws-detail-drawer [data-action="reject"]').click();
      await page.waitForFunction(() => document.querySelector('#demoJourney')?.dataset.phase === 'stopped');
      assert.equal((await (await page.request.get(fixture.base + '/api/state')).json()).outbox.length, 0);
      assert.deepEqual(errors, []); assert.deepEqual(remote, []);
      checks.push({ kind, locale, passed: true, initialConnectionRecovery: true, realSse: true, externalRequests: 0, verifiedSimulatedDeliveries: 1, approvalViewport: width, responsiveWidths: [390, 768, 1280, 1440], replayAndDecline: true });
    } finally {
      fs.writeFileSync(`${output}/server-${label}.log`, fixture.log());
      await context.close(); await fixture.close();
    }
  }
} catch (error) { checks.push({ passed: false, error: error.message, stack: error.stack }); process.exitCode = 1; }
finally {
  await browser.close();
  fs.writeFileSync(output + '/first-run-report.json', JSON.stringify({ checks, evidenceScope: 'synthetic' }, null, 2) + '\n');
  console.log(JSON.stringify(checks, null, 2));
}
