import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fixturePost, startFixtureServer } from './fixture-server.mjs';

const { chromium } = await import(process.env.UNPROMPTED_PLAYWRIGHT_MODULE || 'playwright');
const fixture = await startFixtureServer({ ruleDemo: false, root: process.env.UNPROMPTED_CALM_FIXTURE_ROOT || null });
const browser = await chromium.launch({ channel: process.env.UNPROMPTED_BROWSER_CHANNEL || 'chrome', headless: true });
const output = process.env.UNPROMPTED_BROWSER_OUTPUT || 'outputs/calm-accessibility';
fs.mkdirSync(output, { recursive: true });
const checks = [], errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 900 }, reducedMotion: 'reduce' });
  page.on('pageerror', error => errors.push(error.message));
  const policy = await fixturePost(fixture.base, '/api/experiences/attention-policy', {
    maxInteractivePerHour: 100, minIntervalMs: 86400000, quietHours: { startHour: 22, endHour: 8, timeZone: 'UTC' }
  });
  assert.equal(policy.status, 200);
  await page.goto(fixture.bootstrapUrl);
  await page.locator('#calmFocusToggle').waitFor();
  await page.selectOption('#languageSelect', 'en');
  assert.match(await page.locator('#calmFocusToggle').innerText(), /Focus/);
  await page.locator('[data-view="preferences"]').click();
  await page.locator('#viewPreferences .page-focus-nav [role=tab]').filter({ hasText: /Follow-up|自动跟进/ }).click();
  const form = page.locator('[data-attention-settings]');
  await form.locator('.calm-scrubber-group').waitFor();
  assert.equal(await form.locator('[name=hourly]').inputValue(), '100');
  assert.equal(await form.locator('[name=interval]').inputValue(), '1440');
  assert.equal(await form.locator('.calm-band-cell.is-on').count(), 10);
  await form.locator('[name=quietStart]').fill('8'); await form.locator('[name=quietStart]').dispatchEvent('input');
  assert.equal(await form.locator('.calm-band-cell.is-on').count(), 0);
  checks.push('enhancement-preserves-large-policy-values-and-equal-endpoints-stay-disabled');
  const hourly = form.locator('input[type=range]').first();
  await hourly.focus(); await hourly.press('End');
  assert.equal(await form.locator('[name=hourly]').inputValue(), '100');
  await form.locator('[name=quietStart]').fill('22'); await form.locator('[name=quietEnd]').fill('8');
  await form.locator('[name=quietEnd]').dispatchEvent('input');
  assert.equal(await form.locator('.calm-band-cell.is-on').count(), 10);
  await form.locator('.calm-band-cell').nth(21).click();
  await form.locator('.calm-band-cell').nth(2).click({ modifiers: ['Shift'] });
  assert.equal(await form.locator('[name=quietStart]').inputValue(), '21');
  assert.equal(await form.locator('[name=quietEnd]').inputValue(), '3');
  assert.equal(await form.locator('.calm-band-cell.is-on').count(), 6);
  checks.push('keyboard-scrubber-and-contiguous-overnight-selection-match-submitted-fields');
  await page.locator('[data-view=home]').click();
  const trigger = page.locator('#calmCmdTrigger');
  await trigger.click();
  const dialog = page.locator('#calmCmdMask');
  assert.equal(await dialog.evaluate(el => el instanceof HTMLDialogElement && el.open), true);
  const search = page.locator('#calmCmdInput');
  assert.equal(await search.evaluate(el => el === document.activeElement), true);
  await search.press('ArrowDown');
  assert.equal(await page.locator('#calmCmdList [aria-selected=true]').count(), 1);
  const focused = await search.getAttribute('aria-activedescendant');
  assert.ok(focused && await page.locator('#' + focused).count() === 1);
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    assert.equal(await dialog.evaluate(el => el.contains(document.activeElement)), true);
  }
  await page.keyboard.press('Escape');
  assert.equal(await dialog.evaluate(el => el.open), false);
  assert.equal(await trigger.evaluate(el => el === document.activeElement), true);
  checks.push('native-modal-traps-tab-announces-active-option-and-restores-focus-on-escape');
  await trigger.click(); await search.fill('memory'); await search.press('Enter');
  await page.locator('#viewMemory').waitFor({ state: 'visible' });
  checks.push('command-navigation-invokes-existing-production-handler');
  await page.locator('[data-view=home]').click();
  await page.selectOption('#languageSelect', 'zh-CN');
  await page.waitForFunction(() => document.querySelector('#calmFocusToggle').textContent.includes('专注'));
  await trigger.click(); assert.equal(await dialog.getAttribute('aria-label'), '快捷命令');
  await search.fill('不存在的命令');
  assert.equal(await page.locator('#calmCmdList [role=status]').count(), 1);
  await page.keyboard.press('Escape');
  await page.selectOption('#languageSelect', 'en');
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await trigger.click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, JSON.stringify(await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth, overflow: [...document.querySelectorAll('body *')].filter(el => el.getBoundingClientRect().right > innerWidth + 1).slice(0, 8).map(el => ({ tag: el.tagName, id: el.id, class: el.className, width: el.getBoundingClientRect().width })) }))));
    await page.screenshot({ path: `${output}/commands-${width}.png` });
    await page.keyboard.press('Escape');
  }
  checks.push('live-bilingual-controls-empty-search-and-four-narrow-wide-dialog-layouts');
  assert.equal(await page.locator('.page-focus-nav > :not(button)').count(), 0);
  assert.deepEqual(errors, []);
  fs.writeFileSync(`${output}/result.json`, JSON.stringify({ checks, errors, evidence: 'Mocked local headless browser; no human timing or assistive-technology claim.' }, null, 2));
  console.log(JSON.stringify({ checks, errors }, null, 2));
} finally { await browser.close(); await fixture.close(); }
