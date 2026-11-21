import { enhanceAttentionSettings } from './calm-controls.js';

const t = (zh, en) => document.documentElement.lang.startsWith('zh') ? zh : en;
const localeListeners = new Set();
const onLocale = (node, callback) => localeListeners.add({ node, callback });

const byId = id => document.getElementById(id);

function installCalmHome() {
  const home = byId('viewHome');
  const taskContent = byId('taskContent');
  if (!home || !taskContent || byId('calmEdgeTop')) return;

  const edgeTop = document.createElement('div');
  edgeTop.id = 'calmEdgeTop';
  edgeTop.className = 'calm-edge-top';
  edgeTop.innerHTML = `
    <div class="calm-edge-left">
      <span class="calm-dot" aria-hidden="true"></span>
      <button type="button" class="calm-edge-btn" id="calmAmbientToggle" aria-expanded="false">正在照看工作空间</button>
    </div>
    <div class="calm-edge-right">
      <button type="button" class="calm-edge-btn" id="calmFocusToggle" aria-pressed="true">专注视图</button>
      <span class="calm-sep" aria-hidden="true">·</span>
      <button type="button" class="calm-edge-btn" id="calmCmdTrigger">命令 <kbd>⌘K</kbd></button>
    </div>`;
  home.insertBefore(edgeTop, home.firstChild);

  const dock = document.createElement('div');
  dock.id = 'calmQuietDock';
  dock.className = 'calm-quiet-dock';
  dock.innerHTML = `
    <div class="calm-dock-links">
      <button type="button" class="calm-edge-btn" data-calm-section="homeAmbient">后台动态</button>
      <button type="button" class="calm-edge-btn" data-calm-section="durableDigestContent">汇总</button>
      <button type="button" class="calm-edge-btn" data-calm-section="parkedContent">已搁置</button>
    </div>
    <span class="calm-dock-hint"><kbd>⌘K</kbd> 全部操作</span>`;
  home.appendChild(dock);

  home.classList.add('calm-focus-active');
  let revealedSection = null;

  const syncVisibility = () => {
    const isCalm = home.classList.contains('calm-focus-active');
    for (const id of ['homeAmbient', 'durableDigestContent', 'parkedContent']) {
      const el = byId(id);
      if (!el) continue;
      if (!isCalm) el.classList.remove('calm-tucked');
      else el.classList.toggle('calm-tucked', revealedSection !== id);
    }
    byId('calmAmbientToggle').setAttribute('aria-expanded', String(!isCalm || revealedSection === 'homeAmbient'));
    dock.querySelectorAll('[data-calm-section]').forEach(btn => {
      btn.setAttribute('aria-controls', btn.dataset.calmSection);
      btn.setAttribute('aria-expanded', String(!isCalm || btn.dataset.calmSection === revealedSection));
      btn.classList.toggle('is-active', btn.dataset.calmSection === revealedSection);
    });
  };

  dock.addEventListener('click', event => {
    const btn = event.target.closest('[data-calm-section]');
    if (!btn) return;
    const id = btn.dataset.calmSection;
    revealedSection = revealedSection === id ? null : id;
    syncVisibility();
  });

  byId('calmAmbientToggle').addEventListener('click', () => {
    revealedSection = revealedSection === 'homeAmbient' ? null : 'homeAmbient';
    byId('calmAmbientToggle').setAttribute('aria-expanded', String(revealedSection === 'homeAmbient'));
    syncVisibility();
  });

  byId('calmFocusToggle').addEventListener('click', () => {
    const next = !home.classList.contains('calm-focus-active');
    home.classList.toggle('calm-focus-active', next);
    byId('calmFocusToggle').setAttribute('aria-pressed', String(next));
    byId('calmFocusToggle').textContent = next ? t('专注视图', 'Focus view') : t('全部展开', 'All sections');
    if (!next) revealedSection = null;
    syncVisibility();
  });

  const syncSummary = () => {
    const statusText = byId('agentStatus')?.textContent?.trim() || byId('sidebarStatus')?.textContent?.trim() || t('正在照看', 'Watching');
    const countsText = byId('homeCounts')?.textContent?.trim() || '';
    const label = countsText ? `${statusText} · ${countsText}` : statusText;
    const btn = byId('calmAmbientToggle');
    if (btn && btn.textContent !== label) btn.textContent = label;
  };
  const observer = new MutationObserver(syncSummary);
  for (const id of ['agentStatus', 'homeCounts', 'sidebarStatus']) {
    const el = byId(id);
    if (el) observer.observe(el, { childList: true, subtree: true, characterData: true });
  }
  const localize = () => {
    byId('calmFocusToggle').textContent = home.classList.contains('calm-focus-active') ? t('专注视图', 'Focus view') : t('全部展开', 'All sections');
    byId('calmCmdTrigger').innerHTML = `${t('命令', 'Commands')} <kbd>⌘K</kbd>`;
    const labels = { homeAmbient: ['后台动态', 'Background activity'], durableDigestContent: ['汇总', 'Digest'], parkedContent: ['已搁置', 'Parked'] };
    for (const button of dock.querySelectorAll('[data-calm-section]')) button.textContent = t(...labels[button.dataset.calmSection]);
    dock.querySelector('.calm-dock-hint').textContent = t('⌘K 全部操作', '⌘K All actions');
    byId('calmAmbientToggle').setAttribute('aria-controls', 'homeAmbient'); syncSummary();
  };
  onLocale(home, localize); localize(); syncVisibility();
}

function attachGlider(container, activeSelector, mode = 'line') {
  if (!container || container.classList.contains('has-calm-glider')) return;
  container.classList.add('has-calm-glider');
  const position = (name, value) => container.style.setProperty(`--calm-glider-${name}`, value);
  const place = () => {
    const active = container.querySelector(activeSelector);
    if (!active || active.offsetWidth === 0) return;
    if (mode === 'pill') {
      position('width', `${active.offsetWidth}px`);
      position('height', `${Math.max(24, active.offsetHeight - 4)}px`);
      position('transform', `translateX(${active.offsetLeft}px)`);
      return;
    }
    const vertical = container.getAttribute('aria-orientation') === 'vertical' || container.offsetHeight > container.offsetWidth;
    container.classList.toggle('is-vertical', vertical);
    if (vertical) {
      position('width', '2px');
      position('height', `${active.offsetHeight}px`);
      position('transform', `translateY(${active.offsetTop}px)`);
    } else {
      position('height', '2px');
      position('width', `${active.offsetWidth}px`);
      position('transform', `translateX(${active.offsetLeft}px)`);
    }
  };
  container.addEventListener('click', place);
  new MutationObserver(place).observe(container, { attributes: true, subtree: true, attributeFilter: ['aria-selected', 'aria-checked', 'aria-pressed', 'aria-orientation'] });
  if (typeof ResizeObserver === 'function') new ResizeObserver(place).observe(container);
  place();
}

function installNavGliders() {
  document.querySelectorAll('.page-focus-nav').forEach(nav => attachGlider(nav, 'button[aria-selected="true"]', 'line'));
  document.querySelectorAll('.theme-options').forEach(group => attachGlider(group, 'button[aria-checked="true"]', 'pill'));
  document.querySelectorAll('.collection-filters').forEach(group => attachGlider(group, 'button[aria-pressed="true"]', 'pill'));
}

function installCommandPalette() {
  if (byId('calmCmdMask')) return;
  const mask = document.createElement('dialog'); mask.id = 'calmCmdMask'; mask.className = 'calm-cmd-mask'; mask.hidden = true;
  mask.setAttribute('aria-modal', 'true');
  mask.innerHTML = '<div class="calm-cmd-panel"><button type="button" class="text-button calm-cmd-close"></button><input id="calmCmdInput" type="search" autocomplete="off" role="combobox" aria-autocomplete="list" aria-controls="calmCmdList" aria-expanded="true"><div id="calmCmdList" class="calm-cmd-list" role="listbox"></div></div>';
  document.body.appendChild(mask);
  const navigate = view => document.querySelector(`.nav-item[data-view="${view}"]`)?.click();
  const definitions = [
    [['切到工作台（专注视图）', 'Open workspace (focus view)'], ['工作台', 'Home'], () => navigate('home')],
    [['查看日志与效果指标', 'View activity and outcomes'], ['日志', 'Activity'], () => navigate('activity')],
    [['搜索记忆、规则与经验', 'Search memory, rules and experiences'], ['记忆', 'Memory'], () => navigate('memory')],
    [['管理连接与授权范围', 'Manage connections and permissions'], ['连接', 'Connections'], () => navigate('sources')],
    [['设置提醒、免打扰与护栏', 'Notification, quiet-hour and safety settings'], ['设置', 'Settings'], () => navigate('preferences')],
    [['切换专注视图 / 全部展开', 'Toggle focus view / all sections'], ['视图', 'View'], () => { navigate('home'); byId('calmFocusToggle')?.click(); }],
    [['聚焦任务搜索', 'Focus task search'], ['搜索', 'Search'], () => { navigate('home'); const search = byId('taskSearch'); if (search) { search.hidden = false; search.focus(); } }],
    [['切换浅色 / 深色主题', 'Toggle light / dark theme'], ['外观', 'Appearance'], () => byId('themeToggle')?.click()],
    [['查看全部键盘快捷键', 'Show keyboard shortcuts'], ['快捷键', 'Shortcuts'], () => byId('openShortcuts')?.click()]
  ];
  const input = byId('calmCmdInput'), list = byId('calmCmdList');
  let activeIndex = 0, visible = [], opener = null;
  const close = () => { mask.close(); mask.hidden = true; if (opener?.isConnected) opener.focus(); };
  const highlight = index => {
    const buttons = [...list.querySelectorAll('[role=option]')];
    if (!buttons.length) { input.removeAttribute('aria-activedescendant'); return; }
    activeIndex = (index + buttons.length) % buttons.length;
    buttons.forEach((button, i) => { button.classList.toggle('is-active', i === activeIndex); button.setAttribute('aria-selected', String(i === activeIndex)); });
    input.setAttribute('aria-activedescendant', buttons[activeIndex].id);
    buttons[activeIndex].scrollIntoView({ block: 'nearest' });
  };
  const render = (query = '') => {
    list.replaceChildren(); const needle = query.trim().toLocaleLowerCase();
    visible = definitions.map(([label, hint, run]) => ({ label: t(...label), hint: t(...hint), run }))
      .filter(command => !needle || `${command.label} ${command.hint}`.toLocaleLowerCase().includes(needle));
    visible.forEach((command, i) => {
      const button = document.createElement('button'); button.type = 'button'; button.className = 'calm-cmd-item'; button.id = `calm-command-${i}`;
      button.setAttribute('role', 'option'); button.tabIndex = -1;
      const label = document.createElement('span'), hint = document.createElement('kbd'); label.textContent = command.label; hint.textContent = command.hint; button.append(label, hint);
      button.addEventListener('click', () => { close(); command.run(); }); list.appendChild(button);
    });
    if (!visible.length) { const empty = document.createElement('div'); empty.setAttribute('role', 'status'); empty.textContent = t('没有匹配的命令', 'No matching commands'); list.appendChild(empty); }
    highlight(0);
  };
  const localize = () => {
    mask.setAttribute('aria-label', t('快捷命令', 'Quick commands')); input.setAttribute('aria-label', t('搜索命令', 'Search commands'));
    input.placeholder = t('输入跳转页面或操作…', 'Find a page or action…'); mask.querySelector('.calm-cmd-close').textContent = t('关闭', 'Close');
    list.setAttribute('aria-label', t('命令', 'Commands')); if (mask.open) render(input.value);
  };
  const open = () => { if (document.querySelector('dialog[open]')) return; opener = document.activeElement; mask.hidden = false; mask.showModal(); input.value = ''; localize(); render(); input.focus(); };
  byId('calmCmdTrigger')?.addEventListener('click', open);
  input.addEventListener('input', () => render(input.value));
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); event.stopPropagation(); highlight(activeIndex + (event.key === 'ArrowDown' ? 1 : -1)); }
    else if (event.key === 'Enter' && visible[activeIndex]) { event.preventDefault(); close(); visible[activeIndex].run(); }
  });
  mask.addEventListener('keydown', event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key !== 'Tab') return;
    const stops = [...mask.querySelectorAll('button:not([tabindex="-1"]):not([disabled]), input:not([disabled])')];
    const first = stops[0], last = stops.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
  mask.querySelector('.calm-cmd-close').addEventListener('click', close);
  mask.addEventListener('cancel', event => { event.preventDefault(); close(); });
  mask.addEventListener('click', event => { if (event.target === mask) close(); });
  document.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      if (!mask.open && document.querySelector('dialog[open]')) return;
      event.preventDefault(); if (mask.open) close(); else open();
    }
  });
  onLocale(mask, localize); localize();
}

function boot() {
  installCalmHome();
  enhanceAttentionSettings({ t, onLocale });
  installNavGliders();
  installCommandPalette();
  new MutationObserver(() => {
    for (const entry of localeListeners) {
      if (entry.node.isConnected) entry.callback(); else localeListeners.delete(entry);
    }
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
