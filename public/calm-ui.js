// Calm Center-Stage Focus & Command Palette (Stageshow-restrained layer)
// Progressively enhances #viewHome without altering existing DOM IDs or app.js contracts.

const byId = id => document.getElementById(id);

function installCalmHome() {
  const home = byId('viewHome');
  const taskContent = byId('taskContent');
  if (!home || !taskContent || byId('calmEdgeTop')) return;

  // 1. Whisper-quiet top hairline (ambient status + quick Calm/Full toggle)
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

  // 2. Whisper-quiet bottom dock for secondary sections (homeAmbient, durableDigestContent, parkedContent)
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

  // Keep ambient summary synced with live #agentStatus & #homeCounts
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

  const navigate = view => {
    document.querySelector(`.nav-item[data-view="${view}"]`)?.click();
  };
  const commands = [
    { label: '切到工作台（专注视图）', hint: 'G', run: () => navigate('home') },
    { label: '查看日志与效果指标', hint: '日志', run: () => navigate('activity') },
    { label: '搜索记忆、规则与经验', hint: '记忆', run: () => navigate('memory') },
    { label: '管理连接与授权范围', hint: '连接', run: () => navigate('sources') },
    { label: '设置 YOLO 护栏与偏好', hint: '设置', run: () => navigate('preferences') },
    { label: '切换专注视图 / 全部展开', hint: '视图', run: () => byId('calmFocusToggle')?.click() },
    { label: '聚焦任务搜索', hint: '/', run: () => { navigate('home'); const s = byId('taskSearch'); if (s) { s.hidden = false; s.focus(); } } },
    { label: '切换浅色 / 深色主题', hint: '外观', run: () => byId('themeToggle')?.click() },
    { label: '查看全部键盘快捷键', hint: '?', run: () => byId('openShortcuts')?.click() }
  ];

  const input = byId('calmCmdInput');
  const list = byId('calmCmdList');
  const close = () => { mask.hidden = true; };
  const render = (q = '') => {
    list.innerHTML = '';
    const needle = q.trim().toLowerCase();
    for (const cmd of commands) {
      if (needle && !cmd.label.toLowerCase().includes(needle) && !cmd.hint.toLowerCase().includes(needle)) continue;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'calm-cmd-item';
      item.innerHTML = `<span>${cmd.label}</span><kbd>${cmd.hint}</kbd>`;
      item.addEventListener('click', () => { close(); cmd.run(); });
      list.appendChild(item);
    }
  };
  const open = () => { mask.hidden = false; input.value = ''; render(''); input.focus(); };

  byId('calmCmdTrigger')?.addEventListener('click', open);
  input.addEventListener('input', () => render(input.value));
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

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { installCalmHome(); installCommandPalette(); });
} else {
  installCalmHome();
  installCommandPalette();
}
