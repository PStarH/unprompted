import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startFixtureServer } from './fixture-server.mjs';

const { chromium } = await import(process.env.UNPROMPTED_PLAYWRIGHT_MODULE || 'playwright');
const views = ['home', 'activity', 'memory', 'sources', 'preferences'];
const currentLink = '[data-view][aria-current="page"]';
const navLink = (page, view) => page.locator(`[data-view="${view}"]`);

async function assertView(page, view, hash = `#${view}`) {
  await navLink(page, view).and(page.locator(currentLink)).waitFor();
  const state = await page.evaluate(() => {
    const links = [...document.querySelectorAll('[data-view]')];
    return {
      links: links.map(link => [link.dataset.view, link.getAttribute('href')]),
      current: links.filter(link => link.hasAttribute('aria-current')).map(link => link.dataset.view),
      active: links.filter(link => link.classList.contains('active')).map(link => link.dataset.view),
      panels: [...document.querySelectorAll('main > .view:not([hidden])')].map(panel => panel.id),
      hash: location.hash,
      fits: document.documentElement.scrollWidth <= innerWidth && links.every(link => {
        const { left, right, top, bottom, width, height } = link.getBoundingClientRect();
        return width > 0 && height > 0 && left >= 0 && right <= innerWidth && top >= 0 && bottom <= innerHeight;
      }),
    };
  });
  assert.deepEqual(state, {
    links: views.map(name => [name, `#${name}`]),
    current: [view],
    active: [view],
    panels: [`view${view[0].toUpperCase()}${view.slice(1)}`],
    hash,
    fits: true,
  });
}

test('section navigation in the local demo', async t => {
  const fixture = await startFixtureServer({ demo: true });
  t.after(() => fixture.close());
  const browser = await chromium.launch({ channel: process.env.UNPROMPTED_BROWSER_CHANNEL || undefined, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  page.setDefaultTimeout(8_000);
  const bootstrap = await page.request.get(fixture.bootstrapUrl, { maxRedirects: 0 });
  assert.equal(bootstrap.status(), 303);
  const errors = [], writes = [], external = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (!['GET', 'HEAD'].includes(request.method())) writes.push(request.method());
    if (!request.url().startsWith(`${fixture.base}/`) && !request.url().startsWith('data:')) external.push(request.url());
  });

  let entry = 0;
  async function openHash(hash = '') {
    const response = await page.goto(`${fixture.base}/?entry=${++entry}${hash}`, { waitUntil: 'domcontentloaded' });
    assert.equal(response?.status(), 200);
    await page.locator(currentLink).first().waitFor();
  }

  for (const { width, language, reducedMotion } of [
    { width: 1440, language: 'en', reducedMotion: 'no-preference' },
    { width: 320, language: 'en', reducedMotion: 'reduce' },
    { width: 390, language: 'zh-CN', reducedMotion: 'no-preference' },
  ]) {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ reducedMotion });

    await t.test(`${width}px links and browser history`, async () => {
      await openHash('#home');
      await page.selectOption('#languageSelect', language);
      for (const view of ['activity', 'memory', 'sources', 'preferences', 'home']) {
        await navLink(page, view).click();
        await assertView(page, view);
        assert.equal(await page.locator('main > .view:not([hidden]) h1').evaluate(heading => heading === document.activeElement), true);
      }
      await page.goBack();
      await assertView(page, 'preferences');
      await page.goForward();
      await assertView(page, 'home');
    });

    await t.test(`${width}px direct links and fallback fragments`, async () => {
      for (const view of views) {
        await openHash(`#${view}`);
        await assertView(page, view);
      }
      for (const hash of ['', '#unknown', '#work', '#approval', '#decisions']) {
        await openHash(hash);
        await assertView(page, 'home', hash);
      }
      await openHash('#attention');
      await assertView(page, 'home');
      await page.waitForFunction(() => document.querySelector('#taskStatusFilter').value === 'attention');
      await page.evaluate(() => new Promise(resolve => {
        window.addEventListener('hashchange', resolve, { once: true });
        location.hash = '#unknown';
      }));
      await assertView(page, 'home', '#unknown');
      assert.equal(await page.inputValue('#taskStatusFilter'), 'all');
    });

    await t.test(`${width}px keyboard navigation and shortcuts`, async () => {
      await openHash('#activity');
      await navLink(page, 'activity').focus();
      await page.keyboard.press('Tab');
      assert.equal(await navLink(page, 'memory').evaluate(link => link === document.activeElement && link.matches(':focus-visible')), true);
      await page.keyboard.press('Enter');
      await assertView(page, 'memory');
      await page.keyboard.press('/');
      await assertView(page, 'home');
      assert.equal(await page.locator('#taskSearch').evaluate(input => input === document.activeElement), true);
      await navLink(page, 'activity').click();
      await assertView(page, 'activity');
      await page.keyboard.press('g');
      await assertView(page, 'home');
    });

    await t.test(`${width}px language change preserves navigation`, async () => {
      const nextLanguage = language === 'en' ? 'zh-CN' : 'en';
      await openHash('#memory');
      await page.selectOption('#languageSelect', nextLanguage);
      await assertView(page, 'memory');
      const memoryLabel = nextLanguage === 'en' ? 'Memory' : '记忆';
      assert.equal(await navLink(page, 'memory').getAttribute('title'), memoryLabel);
      assert.equal(await page.locator('#pageCrumb').textContent(), memoryLabel);
      await openHash('#attention');
      await page.waitForFunction(() => document.querySelector('#taskStatusFilter').value === 'attention');
      await page.selectOption('#languageSelect', language);
      await assertView(page, 'home');
      assert.equal(await page.inputValue('#taskStatusFilter'), 'attention');
    });

    if (width <= 390) {
      await t.test(`${width}px pending decision badge remains visible on Activity`, async () => {
        await openHash('#activity');
        await page.locator('#demoJourney[data-phase="ready"]').waitFor({ state: 'attached', timeout: 25_000 });
        await assertView(page, 'activity');
        const badge = navLink(page, 'home').locator('#workDecisionCount');
        assert.equal(await badge.isVisible(), true);
        assert.equal(await badge.textContent(), '1');
        assert.equal(await navLink(page, 'home').getAttribute('aria-describedby'), 'workDecisionStatus');
      });
    }
  }

  await t.test('desktop brand link returns to the workbench', async () => {
    await page.setViewportSize({ width: 1440, height: 800 });
    await openHash('#memory');
    await page.locator('.sidebar .brand').click();
    await assertView(page, 'home');
    await page.goBack();
    await assertView(page, 'memory');
  });

  await t.test('a later click wins while the previous view transition is pending', async () => {
    await openHash('#home');
    const transitions = await page.evaluate(async () => {
      const start = document.startViewTransition;
      const pending = [];
      document.startViewTransition = function (update) {
        const transition = start.call(this, update);
        pending.push(transition.updateCallbackDone);
        return transition;
      };
      try {
        document.querySelector('[data-view="activity"]').click();
        document.querySelector('[data-view="home"]').click();
      } finally {
        document.startViewTransition = start;
      }
      await Promise.all(pending);
      return pending.length;
    });
    assert.ok(transitions > 0);
    await assertView(page, 'home');
  });

  await t.test('a view transition timeout applies the view before a late callback', async () => {
    await openHash('#home');
    const callback = await page.evaluateHandle(() => {
      const start = document.startViewTransition;
      let pendingUpdate;
      document.startViewTransition = update => {
        pendingUpdate = update;
        const timeout = new DOMException('DOM update timed out', 'TimeoutError');
        return {
          ready: Promise.reject(timeout),
          updateCallbackDone: Promise.reject(timeout),
          finished: Promise.reject(timeout),
        };
      };
      try {
        document.querySelector('[data-view="memory"]').click();
      } finally {
        document.startViewTransition = start;
      }
      return pendingUpdate;
    });
    await assertView(page, 'memory');
    await callback.evaluate(update => update());
    await callback.dispose();
    await assertView(page, 'memory');
  });

  assert.deepEqual(errors, []);
  assert.deepEqual(writes, []);
  assert.deepEqual(external, []);
});
