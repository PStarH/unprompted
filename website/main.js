/* main.js */
/* Presentation only. No accounts, analytics, storage, or application API calls. */
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const fallbackDynamic = window.unpromptedCopy?.dynamic?.en || { connectors: {}, steps: {}, scenarios: {} };

const menu = $('.menu-toggle');
const navigation = $('#navigation');
menu?.addEventListener('click', () => {
  const open = menu.getAttribute('aria-expanded') !== 'true';
  menu.setAttribute('aria-expanded', String(open));
  navigation.classList.toggle('open', open);
});
navigation?.addEventListener('click', event => {
  if (event.target.closest('a')) {
    navigation.classList.remove('open');
    menu?.setAttribute('aria-expanded', 'false');
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && navigation?.classList.contains('open')) {
    navigation.classList.remove('open');
    menu?.setAttribute('aria-expanded', 'false');
    menu?.focus();
  }
});

$$('[data-connector]').forEach(button => button.addEventListener('click', () => {
  $$('[data-connector]').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  const connectors = window.unpromptedLanguage?.dynamic.connectors || fallbackDynamic.connectors;
  $('#connector-description').textContent = connectors[button.dataset.connector] || '';
}));

// Manual-activation tabs: arrow keys move focus; Enter/Space activates a tab.
$$('[role="tablist"]').forEach(tablist => {
  tablist.addEventListener('keydown', event => {
    const tabs = $$('[role="tab"]', tablist);
    const current = tabs.indexOf(document.activeElement);
    if (current < 0) return;
    let next;
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = (current + 1) % tabs.length;
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = tabs.length - 1;
    if (next !== undefined) {
      event.preventDefault();
      tabs.forEach((tab, i) => tab.tabIndex = i === next ? 0 : -1);
      tabs[next].focus();
    }
  });
});

function selectTab(button, panel) {
  $$('[role="tab"]', button.closest('[role="tablist"]')).forEach(tab => {
    tab.setAttribute('aria-selected', String(tab === button));
    tab.tabIndex = tab === button ? 0 : -1;
  });
  panel.setAttribute('aria-labelledby', button.id);
}

function showResult(key) {
  const button = $(`[data-step="${key}"]`);
  if (!button) return;
  selectTab(button, $('#workflow-panel'));
  $$('[data-result-frame]').forEach(frame => {
    const active = frame.dataset.resultFrame === key;
    frame.classList.toggle('is-active', active);
    frame.setAttribute('aria-hidden', String(!active));
  });
  const text = (window.unpromptedLanguage?.dynamic.steps || fallbackDynamic.steps)[key];
  if (text) {
    $('#product-title').textContent = text.title;
    $('#product-description').textContent = text.description;
  }
}

const scenarioComponents = {
  followup: 'followup-change',
  evidence: 'followup-wait',
  change: 'followup-resume'
};

function showScenario(key) {
  const button = $(`[data-scenario="${key}"]`);
  if (!button) return;
  selectTab(button, $('#scenario-panel'));
  const componentName = scenarioComponents[key];
  const text = (window.unpromptedLanguage?.dynamic.scenarios || fallbackDynamic.scenarios)[key];
  if (!componentName || !text) return;
  $('#scenario-source').textContent = text.source;
  const component = $('#scenario-component');
  component.dataset.component = componentName;
  component.innerHTML = window.unpromptedComponents.render(componentName);
  $('#example-status').textContent = text.status;
  $('#example-result').textContent = text.result;
  $('#example-boundary').textContent = text.boundary;
}

window.unpromptedExperience = { showResult, showScenario };

$$('[data-step]').forEach(button => button.addEventListener('click', () => {
  showResult(button.dataset.step);
}));

$$('[data-scenario]').forEach(button => button.addEventListener('click', () => {
  showScenario(button.dataset.scenario);
  window.ScrollTrigger?.refresh();
}));

$('#copy-command')?.addEventListener('click', async () => {
  const status = $('#copy-status');
  try {
    await navigator.clipboard.writeText($('#install-command').textContent);
    status.textContent = window.unpromptedLanguage?.text('copy.success') || 'Commands copied.';
  } catch {
    const range = document.createRange();
    range.selectNodeContents($('#install-command'));
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    status.textContent = window.unpromptedLanguage?.text('copy.fallback') || 'Commands selected. Use your browser’s Copy command.';
  }
});

// ScrollTo moves only after an explicit navigation click. Ordinary wheel and
// touch scrolling stay native, and an interrupted navigation tween auto-kills.
if (window.gsap && window.ScrollToPlugin) {
  gsap.registerPlugin(ScrollToPlugin);
  document.documentElement.classList.add('gsap-navigation');
  document.addEventListener('click', event => {
    const link = event.target.closest('a[href^="#"]');
    if (!link || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const target = document.getElementById(link.hash.slice(1));
    if (!target) return;
    event.preventDefault();
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const complete = () => {
      history.replaceState(null, '', link.hash);
      const focusTarget = target.querySelector('h1,h2') || target;
      if (!focusTarget.hasAttribute('tabindex')) focusTarget.setAttribute('tabindex', '-1');
      focusTarget.focus({ preventScroll: true });
    };
    gsap.to(window, {
      duration: reduced ? 0 : .75,
      scrollTo: { y: target, offsetY: 28, autoKill: true },
      ease: 'power2.inOut', overwrite: 'auto',
      onComplete: complete
    });
  });
}

