// Calm Center-Stage Focus, Precision Scrubbers, Nav Gliders & Command Palette
// Progressively enhances existing views without altering DOM IDs, app.js LOC, or timer budgets.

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
    dock.querySelectorAll('[data-calm-section]').forEach(btn => {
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
    byId('calmFocusToggle').textContent = next ? '专注视图' : '全部展开';
    if (!next) revealedSection = null;
    syncVisibility();
  });

  const syncSummary = () => {
    const statusText = byId('agentStatus')?.textContent?.trim() || byId('sidebarStatus')?.textContent?.trim() || '正在照看';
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
  syncSummary();
  syncVisibility();
}

function buildScrubber({ label, input, min, max, step, presets, format }) {
  const row = document.createElement('div');
  row.className = 'calm-ctrl-row';
  const current = Math.min(max, Math.max(min, Number(input.value || 0)));
  row.innerHTML = `
    <div class="calm-ctrl-head"><strong>${label}</strong><span class="calm-ctrl-val"></span></div>
    <div class="calm-track">
      <div class="calm-track-fill"></div>
      <div class="calm-track-needle"></div>
      <input type="range" min="${min}" max="${max}" step="${step}" value="${current}" aria-label="${label}">
    </div>
    <div class="calm-ticks">${presets.map(v => `<button type="button" data-preset="${v}">${format(v)}</button>`).join('')}</div>`;
  const valEl = row.querySelector('.calm-ctrl-val');
  const fill = row.querySelector('.calm-track-fill');
  const needle = row.querySelector('.calm-track-needle');
  const range = row.querySelector('input[type="range"]');

  const paint = v => {
    const clamped = Math.min(max, Math.max(min, Number(v)));
    const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0;
    fill.style.width = `${pct}%`;
    needle.style.left = `${Math.max(1, Math.min(99, pct))}%`;
    valEl.textContent = format(clamped);
    range.value = String(clamped);
    if (String(input.value) !== String(clamped)) {
      input.value = String(clamped);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  };
  range.addEventListener('input', () => paint(range.value));
  row.querySelector('.calm-ticks').addEventListener('click', e => {
    const btn = e.target.closest('[data-preset]');
    if (btn) paint(btn.dataset.preset);
  });
  paint(current);
  return row;
}

function buildQuietBand(startInput, endInput) {
  const row = document.createElement('div');
  row.className = 'calm-ctrl-row';
  row.innerHTML = `
    <div class="calm-ctrl-head"><strong>免打扰时段（拖动涂抹）</strong><span class="calm-ctrl-val"></span></div>
    <div class="calm-band" role="group" aria-label="24 小时免打扰时段"></div>
    <div class="calm-ticks"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>24:00</span></div>`;
  const valEl = row.querySelector('.calm-ctrl-val');
  const band = row.querySelector('.calm-band');
  const hours = Array.from({ length: 24 }, () => false);
  const s = startInput.value === '' ? null : Number(startInput.value);
  const e = endInput.value === '' ? null : Number(endInput.value);
  if (s !== null && e !== null && Number.isInteger(s) && Number.isInteger(e)) {
    for (let h = 0; h < 24; h++) hours[h] = s < e ? (h >= s && h < e) : (h >= s || h < e);
  }
  const cells = hours.map((_, h) => {
    const cell = document.createElement('div');
    cell.className = 'calm-band-cell';
    cell.dataset.hour = String(h);
    cell.title = `${String(h).padStart(2, '0')}:00`;
    band.appendChild(cell);
    return cell;
  });

  const syncBand = () => {
    const active = [];
    for (let h = 0; h < 24; h++) {
      const on = hours[h];
      const prev = hours[(h + 23) % 24];
      const next = hours[(h + 1) % 24];
      cells[h].classList.toggle('is-on', on);
      cells[h].classList.toggle('is-cap-l', on && !prev);
      cells[h].classList.toggle('is-cap-r', on && !next);
      if (on) active.push(h);
    }
    if (!active.length) {
      startInput.value = '';
      endInput.value = '';
      valEl.textContent = '未开启';
      return;
    }
    let start = active[0];
    for (const h of active) if (!hours[(h + 23) % 24]) { start = h; break; }
    let end = (start + 1) % 24;
    while (hours[end] && end !== start) end = (end + 1) % 24;
    startInput.value = String(start);
    endInput.value = String(end);
    valEl.textContent = `${String(start).padStart(2, '0')}:00 – ${String(end).padStart(2, '0')}:00`;
  };

  let painting = null;
  band.addEventListener('pointerdown', ev => {
    const cell = ev.target.closest('.calm-band-cell');
    if (!cell) return;
    const h = Number(cell.dataset.hour);
    painting = !hours[h];
    hours[h] = painting;
    syncBand();
  });
  band.addEventListener('pointerover', ev => {
    if (painting === null) return;
    const cell = ev.target.closest('.calm-band-cell');
    if (!cell) return;
    const h = Number(cell.dataset.hour);
    if (hours[h] !== painting) {
      hours[h] = painting;
      syncBand();
    }
  });
  window.addEventListener('pointerup', () => { painting = null; });
  syncBand();
  return row;
}

function enhanceAttentionSettings() {
  const host = byId('durableSettingsContent');
  if (!host) return;
  const apply = () => {
    const form = host.querySelector('form[data-attention-settings]');
    if (!form || form.dataset.calmEnhanced === '1') return;
    const hourly = form.querySelector('input[name="hourly"]');
    const interval = form.querySelector('input[name="interval"]');
    const qStart = form.querySelector('input[name="quietStart"]');
    const qEnd = form.querySelector('input[name="quietEnd"]');
    if (!hourly || !interval || !qStart || !qEnd) return;
    form.dataset.calmEnhanced = '1';
    for (const inp of [hourly, interval, qStart, qEnd]) inp.closest('label')?.classList.add('calm-source-hidden');
    const wrap = document.createElement('div');
    wrap.className = 'calm-scrubber-group';
    wrap.append(
      buildScrubber({ label: '每小时最多主动询问', input: hourly, min: 0, max: 20, step: 1, presets: [0, 3, 6, 12, 20], format: v => `${v} 次/时` }),
      buildScrubber({ label: '最短提醒间隔', input: interval, min: 0, max: 240, step: 1, presets: [0, 15, 30, 60, 120, 240], format: v => v >= 60 ? `${Math.floor(v / 60)}h${v % 60 ? ` ${v % 60}m` : ''}` : `${v}m` }),
      buildQuietBand(qStart, qEnd)
    );
    form.insertBefore(wrap, form.firstChild);
  };
  new MutationObserver(apply).observe(host, { childList: true, subtree: true });
  apply();
}

function attachGlider(container, activeSelector, mode = 'line') {
  if (!container || container.classList.contains('has-calm-glider')) return;
  container.classList.add('has-calm-glider');
  const glider = document.createElement('span');
  glider.className = 'calm-nav-glider';
  glider.setAttribute('aria-hidden', 'true');
  container.appendChild(glider);
  const place = () => {
    const active = container.querySelector(activeSelector);
    if (!active || active.offsetWidth === 0) return;
    if (mode === 'pill') {
      glider.style.width = `${active.offsetWidth}px`;
      glider.style.height = `${Math.max(24, active.offsetHeight - 4)}px`;
      glider.style.transform = `translateX(${active.offsetLeft}px)`;
      return;
    }
    const vertical = container.getAttribute('aria-orientation') === 'vertical' || container.offsetHeight > container.offsetWidth;
    container.classList.toggle('is-vertical', vertical);
    if (vertical) {
      glider.style.width = '2px';
      glider.style.height = `${active.offsetHeight}px`;
      glider.style.transform = `translateY(${active.offsetTop}px)`;
    } else {
      glider.style.height = '2px';
      glider.style.width = `${active.offsetWidth}px`;
      glider.style.transform = `translateX(${active.offsetLeft}px)`;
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
  const mask = document.createElement('div');
  mask.id = 'calmCmdMask';
  mask.className = 'calm-cmd-mask';
  mask.hidden = true;
  mask.innerHTML = `
    <div class="calm-cmd-panel" role="dialog" aria-label="快捷命令">
      <input id="calmCmdInput" type="search" placeholder="输入跳转页面或操作…" autocomplete="off">
      <div id="calmCmdList" class="calm-cmd-list"></div>
    </div>`;
  document.body.appendChild(mask);

  const navigate = view => document.querySelector(`.nav-item[data-view="${view}"]`)?.click();
  const commands = [
    { label: '切到工作台（专注视图）', hint: 'G', run: () => navigate('home') },
    { label: '查看日志与效果指标', hint: '日志', run: () => navigate('activity') },
    { label: '搜索记忆、规则与经验', hint: '记忆', run: () => navigate('memory') },
    { label: '管理连接与授权范围', hint: '连接', run: () => navigate('sources') },
    { label: '设置提醒滑轨、免打扰与护栏', hint: '设置', run: () => navigate('preferences') },
    { label: '切换专注视图 / 全部展开', hint: '视图', run: () => byId('calmFocusToggle')?.click() },
    { label: '聚焦任务搜索', hint: '/', run: () => { navigate('home'); const s = byId('taskSearch'); if (s) { s.hidden = false; s.focus(); } } },
    { label: '切换浅色 / 深色主题', hint: '外观', run: () => byId('themeToggle')?.click() },
    { label: '查看全部键盘快捷键', hint: '?', run: () => byId('openShortcuts')?.click() }
  ];

  const input = byId('calmCmdInput');
  const list = byId('calmCmdList');
  let activeIndex = 0;
  let visible = [];
  const close = () => { mask.hidden = true; };
  const highlight = idx => {
    const btns = [...list.querySelectorAll('.calm-cmd-item')];
    if (!btns.length) return;
    activeIndex = (idx + btns.length) % btns.length;
    btns.forEach((b, i) => b.classList.toggle('is-active', i === activeIndex));
  };
  const render = (q = '') => {
    list.innerHTML = '';
    const needle = q.trim().toLowerCase();
    visible = commands.filter(cmd => !needle || cmd.label.toLowerCase().includes(needle) || cmd.hint.toLowerCase().includes(needle));
    activeIndex = 0;
    visible.forEach((cmd, i) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'calm-cmd-item' + (i === 0 ? ' is-active' : '');
      item.innerHTML = `<span>${cmd.label}</span><kbd>${cmd.hint}</kbd>`;
      item.addEventListener('click', () => { close(); cmd.run(); });
      list.appendChild(item);
    });
  };
  const open = () => { mask.hidden = false; input.value = ''; render(''); input.focus(); };

  byId('calmCmdTrigger')?.addEventListener('click', open);
  input.addEventListener('input', () => render(input.value));
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') { event.preventDefault(); highlight(activeIndex + 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); highlight(activeIndex - 1); }
    else if (event.key === 'Enter' && visible[activeIndex]) { event.preventDefault(); close(); visible[activeIndex].run(); }
  });
  mask.addEventListener('click', event => { if (event.target === mask) close(); });
  document.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      if (mask.hidden) open(); else close();
      return;
    }
    if (event.key === 'Escape' && !mask.hidden) close();
  });
}

function boot() {
  installCalmHome();
  enhanceAttentionSettings();
  installNavGliders();
  installCommandPalette();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
