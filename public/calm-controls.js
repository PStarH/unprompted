import { quietHourActive, quietSpan, scrubberBounds } from './calm-controls-model.js';

function buildScrubber({ labels, input, presets, format, t, onLocale }) {
  const { min, max, step } = scrubberBounds(input);
  const row = document.createElement('div'); row.className = 'calm-ctrl-row';
  row.innerHTML = `<div class="calm-ctrl-head"><strong></strong><span class="calm-ctrl-val"></span></div><div class="calm-track"><div class="calm-track-fill"></div><div class="calm-track-needle"></div><input type="range" min="${min}" max="${max}" step="${step}"></div><div class="calm-ticks"></div>`;
  const range = row.querySelector('input'), value = row.querySelector('.calm-ctrl-val');
  const paint = () => {
    const v = Math.min(max, Math.max(min, Number(input.value)));
    range.value = String(v); range.setAttribute('aria-valuetext', format(v));
    value.textContent = format(v);
    row.querySelector('.calm-track-fill').style.width = `${(v - min) / (max - min) * 100}%`;
    row.querySelector('.calm-track-needle').style.left = `${Math.max(1, Math.min(99, (v - min) / (max - min) * 100))}%`;
  };
  const set = v => { input.value = String(v); input.dispatchEvent(new Event('input', { bubbles: true })); };
  range.addEventListener('input', () => set(range.value)); input.addEventListener('input', paint);
  for (const v of [...new Set([...presets, max])].filter(v => v >= min && v <= max)) {
    const button = document.createElement('button'); button.type = 'button'; button.dataset.preset = String(v);
    button.addEventListener('click', () => set(v)); row.querySelector('.calm-ticks').appendChild(button);
  }
  const localize = () => {
    const label = t(...labels); row.querySelector('strong').textContent = label; range.setAttribute('aria-label', label);
    for (const button of row.querySelectorAll('[data-preset]')) button.textContent = format(Number(button.dataset.preset));
    paint();
  };
  onLocale(row, localize); localize(); return row;
}

function buildQuietBand(startInput, endInput, { t, onLocale }) {
  const row = document.createElement('div'); row.className = 'calm-ctrl-row';
  row.innerHTML = '<div class="calm-ctrl-head"><strong></strong><span class="calm-ctrl-val" role="status"></span></div><div class="calm-band" role="group"></div><p class="setup-note calm-band-help"></p><button type="button" class="text-button calm-band-clear"></button>';
  const band = row.querySelector('.calm-band'), value = row.querySelector('.calm-ctrl-val');
  const cells = Array.from({ length: 24 }, (_, hour) => {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'calm-band-cell';
    button.dataset.hour = String(hour); button.tabIndex = hour === 0 ? 0 : -1; band.appendChild(button); return button;
  });
  let anchor = Number(startInput.value || 0), dragging = false;
  const sync = () => {
    cells.forEach((cell, hour) => {
      const active = quietHourActive(startInput.value, endInput.value, hour);
      cell.classList.toggle('is-on', active); cell.setAttribute('aria-pressed', String(active));
      cell.classList.toggle('is-cap-l', active && !quietHourActive(startInput.value, endInput.value, (hour + 23) % 24));
      cell.classList.toggle('is-cap-r', active && !quietHourActive(startInput.value, endInput.value, (hour + 1) % 24));
    });
    const active = cells.some(cell => cell.classList.contains('is-on'));
    value.textContent = active ? `${String(startInput.value).padStart(2, '0')}:00 – ${String(endInput.value).padStart(2, '0')}:00` : t('未开启', 'Disabled');
  };
  const select = hour => {
    const span = quietSpan(anchor, hour);
    startInput.value = span.start === span.end ? '' : String(span.start); endInput.value = span.start === span.end ? '' : String(span.end);
    startInput.dispatchEvent(new Event('input', { bubbles: true })); endInput.dispatchEvent(new Event('input', { bubbles: true }));
  };
  band.addEventListener('pointerdown', event => {
    const cell = event.target.closest('[data-hour]'); if (!cell || event.button !== 0) return;
    if (!event.shiftKey) anchor = Number(cell.dataset.hour);
    dragging = true; cell.focus(); select(Number(cell.dataset.hour)); event.preventDefault();
  });
  band.addEventListener('pointerover', event => {
    const cell = event.target.closest('[data-hour]');
    if (dragging && event.buttons === 1 && cell) select(Number(cell.dataset.hour));
  });
  for (const type of ['pointerup', 'pointerleave', 'pointercancel']) band.addEventListener(type, () => { dragging = false; });
  band.addEventListener('click', event => {
    const cell = event.target.closest('[data-hour]'); if (!cell || event.detail !== 0) return;
    if (!event.shiftKey) anchor = Number(cell.dataset.hour); select(Number(cell.dataset.hour));
  });
  band.addEventListener('keydown', event => {
    const cell = event.target.closest('[data-hour]'); if (!cell || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation(); const hour = Number(cell.dataset.hour);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? 23 : (hour + (event.key === 'ArrowRight' ? 1 : 23)) % 24;
    cells.forEach((button, index) => { button.tabIndex = index === next ? 0 : -1; }); cells[next].focus();
    if (event.shiftKey) select(next);
  });
  row.querySelector('.calm-band-clear').addEventListener('click', () => {
    startInput.value = ''; endInput.value = ''; startInput.dispatchEvent(new Event('input', { bubbles: true })); endInput.dispatchEvent(new Event('input', { bubbles: true }));
  });
  startInput.addEventListener('input', sync); endInput.addEventListener('input', sync);
  const localize = () => {
    row.querySelector('strong').textContent = t('免打扰时段', 'Quiet hours'); band.setAttribute('aria-label', t('24 小时免打扰时段', '24-hour quiet interval'));
    row.querySelector('.calm-band-help').textContent = t('拖动或按 Shift 选择连续时段，也可编辑下方起止时间；使用清除按钮关闭。', 'Drag or Shift-select one continuous interval, or edit the endpoints below. Use Clear to disable quiet hours.');
    row.querySelector('.calm-band-clear').textContent = t('清除免打扰时段', 'Clear quiet hours');
    cells.forEach((cell, hour) => cell.setAttribute('aria-label', `${String(hour).padStart(2, '0')}:00`)); sync();
  };
  onLocale(row, localize); localize(); return row;
}

export function enhanceAttentionSettings({ t, onLocale }) {
  const host = document.getElementById('durableSettingsContent'); if (!host) return;
  const apply = () => {
    const form = host.querySelector('form[data-attention-settings]'); if (!form || form.dataset.calmEnhanced === '1') return;
    const [hourly, interval, start, end] = ['hourly', 'interval', 'quietStart', 'quietEnd'].map(name => form.querySelector(`[name="${name}"]`));
    if (!hourly || !interval || !start || !end) return;
    form.dataset.calmEnhanced = '1';
    // Preserve native bounds and submitted values; only explicit user input writes.
    for (const input of [hourly, interval]) { input.closest('label').classList.add('calm-source-hidden'); input.closest('label').setAttribute('aria-hidden', 'true'); input.tabIndex = -1; }
    const wrap = document.createElement('div'); wrap.className = 'calm-scrubber-group';
    wrap.append(buildScrubber({ labels: ['每小时最多主动询问', 'Interactive notifications per hour'], input: hourly, presets: [0, 3, 6, 12, 20], format: v => t(`${v} 次/时`, `${v}/hour`), t, onLocale }),
      buildScrubber({ labels: ['最短提醒间隔', 'Minimum interruption interval'], input: interval, presets: [0, 15, 30, 60, 120, 240], format: v => `${v}m`, t, onLocale }), buildQuietBand(start, end, { t, onLocale }));
    form.prepend(wrap);
  };
  new MutationObserver(apply).observe(host, { childList: true, subtree: true }); apply();
}
