import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const pages = readdirSync(root).filter(file => file.endsWith('.html'));

test('every page and asset link resolves under a GitHub Pages project prefix', () => {
  const origin = 'https://example.github.io/unprompted/';
  for (const page of pages) {
    const html = readFileSync(resolve(root, page), 'utf8');
    for (const [, value] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const url = new URL(value, origin + page);
      if (url.origin !== new URL(origin).origin) {
        if (url.protocol === 'mailto:') continue;
        assert.equal(url.protocol, 'https:', `External link must use HTTPS: ${value}`);
        continue;
      }
      assert.ok(url.pathname.startsWith('/unprompted/'), `Link escapes repository prefix: ${page}: ${value}`);
      const file = resolve(root, decodeURIComponent(url.pathname.slice('/unprompted/'.length) || 'index.html'));
      assert.ok(!relative(root, file).startsWith('..'), `Link escapes website: ${value}`);
      assert.ok(existsSync(file), `Missing asset: ${page}: ${value}`);
      if (url.hash) {
        const target = readFileSync(file.endsWith('.html') ? file : resolve(file, 'index.html'), 'utf8');
        assert.ok(target.includes(`id="${decodeURIComponent(url.hash.slice(1))}"`), `Missing anchor: ${page}: ${value}`);
      }
    }
  }
});

test('CSS assets are local and included in the deployable directory', () => {
  const css = readFileSync(resolve(root, 'styles.css'), 'utf8');
  for (const [, asset] of css.matchAll(/url\(["']?([^\s"')]+)["']?\)/g)) {
    assert.ok(!asset.startsWith('/') && !asset.includes('://'), `Non-local CSS asset: ${asset}`);
    assert.ok(existsSync(resolve(root, asset)), `Missing CSS asset: ${asset}`);
  }
});

test('self-hosted animation distributions preserve their license notices', () => {
  for (const file of ['gsap.min.js', 'ScrollTrigger.min.js', 'ScrollToPlugin.min.js']) {
    const js = readFileSync(resolve(root, 'assets/vendor', file), 'utf8');
    assert.match(js.slice(0, 600), /@license/);
    assert.match(js.slice(0, 600), /gsap.com\/standard-license/);
    assert.ok(js.length > (file === 'ScrollToPlugin.min.js' ? 3000 : 10000), `Incomplete vendor download: ${file}`);
  }
});

test('landing copy stays honest about official unsigned v0.5.2.2, connectors, and zero stars', () => {
  const html = readFileSync(resolve(root, 'index.html'), 'utf8');
  const copy = readFileSync(resolve(root, 'copy.js'), 'utf8');
  const css = readFileSync(resolve(root, 'styles.css'), 'utf8');
  const i18n = readFileSync(resolve(root, 'i18n.js'), 'utf8');
  assert.equal((html + copy).includes('preview · v0.5.1'), false);
  assert.equal((html + copy).includes('开源预览 · v0.5.1'), false);
  assert.equal((html + copy).includes('Official main remains v0.5.1'), false);
  assert.match(copy, /Official v0\.5\.2\.2 · unsigned macOS/);
  assert.match(copy, /官方 v0\.5\.2\.2 · 未签名 macOS/);
  assert.match(html + copy, /This preview does not have connectors or OAuth live/);
  assert.match(html, /releases\/download\/v0\.5\.2\.2\/Unprompted-0\.5\.2\.2-macos-arm64-unsigned\.zip/);
  assert.equal(html.includes('v0.5.2-preview.20261203.1'), false);
  assert.equal(html.includes('Unprompted-0.5.2-macos-arm64-unsigned.zip'), false);
  assert.match(copy, /本次预览尚未上线连接器或 OAuth/);
  assert.equal(copy.includes('Connect one tool'), false);
  assert.equal(html.includes('Connect one tool'), false);
  assert.match(html, /class="github-star-count" hidden/);
  assert.doesNotMatch(html, /id="github-stars">0</);
  assert.match(css, /\.github-star-count:not\(\[hidden\]\)/);
  assert.match(css, /\.github-star-count\[hidden\]\{display:none\}/);
  assert.match(i18n, /stars > 0/);
  assert.match(i18n, /countWrap\.hidden = true/);
});
