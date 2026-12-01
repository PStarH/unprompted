/* components.js */
/* Native, bilingual examples of the product's result and task components.
   All actions are confined to this preview; no provider API is contacted. */
(() => {
  const copy = {
    en: {
      replyTitle: 'Release-plan reply', to: 'To', recipient: 'Jordan · jordan@example.com', subject: 'Subject', subjectText: 'Re: Friday release',
      reply: 'Hi Jordan,\n\nThe release checklist and API tests are checked. Friday remains the target, pending confirmation of the rate-limit fix.\n\nPlease confirm the remaining dependency by Thursday at 16:00.',
      unsent: 'Draft · not sent', approve: 'Approve reply', approved: 'Approved in demo', reset: 'Reset demo', demoReceipt: 'Demo only · no email sent.',
      briefTitle: 'Product review brief', briefIntro: 'Agenda and open questions for the next review.',
      briefItems: [['Import experience', 'Make progress and errors clear so people don’t repeat an operation.'], ['Release dependencies', 'Confirm the API fix and configuration before committing to a date.'], ['Customer feedback', 'Review the four feedback themes and agree on owners.']],
      briefEnd: 'Open questions: team capacity and when release dependencies will be confirmed.', download: 'Download brief', downloadNote: 'Plain-text brief',
      documentTitle: 'Customer feedback, organized', documentIntro: 'Twelve example feedback entries, grouped into four themes with proposed next steps.',
      themes: [['Import experience', 'Show progress and explain errors.'], ['Search context', 'Include the matching passage.'], ['Member permissions', 'Make the access scope visible.'], ['Repeated notifications', 'Combine updates about the same event.']],
      verified: 'Updated and checked', details: 'See the evidence', evidence: 'The saved document matches the approved changes. All twelve feedback entries are accounted for.',
      attentionTitle: 'Reply to the release plan', attentionBody: 'Release details checked. Reply prepared.', attentionStatus: 'Needs your confirmation', attentionAction: 'Review reply',
      workingTitle: 'Check release dependencies', workingBody: 'Following up on two open items.', workingStatus: 'In motion', waitingTitle: 'Confirm the budget limit', waitingBody: 'Waiting for the answer in the original thread.', waitingStatus: 'Waiting',
      sources: 'Sources', sourcesText: 'Release checklist · API test notes · Original request', example: 'Interactive demo'
    },
    zh: {
      replyTitle: '发布计划回复', to: '收件人', recipient: '林悦 · linyue@example.com', subject: '主题', subjectText: 'Re: 周五发布计划',
      reply: '林悦，你好：\n\n发布清单和 API 测试已核对。周五仍是目标日期，需要先确认限流修复结果。\n\n请在周四 16:00 前确认剩余依赖。',
      unsent: '草稿 · 尚未发送', approve: '批准回复', approved: '已批准（演示）', reset: '恢复草稿', demoReceipt: '仅作本地演示，未真正发信。',
      briefTitle: '产品评审纪要', briefIntro: '下次评审的核心议题与待拍板事项。',
      briefItems: [['导入体验', '明确进度与异常原因，减少重复操作。'], ['发布依赖', '先确认 API 修复与配置，再确定发布日期。'], ['客户反馈', '核对四类反馈主题，确认后续事项与负责人。']],
      briefEnd: '待确认：本周可投入的人力，以及发布依赖的确认时间。', download: '下载简报', downloadNote: '文本简报',
      documentTitle: '客户反馈归类整理', documentIntro: '已将 12 条示例反馈归成四个主题，并附上下一步建议。',
      themes: [['导入体验', '展示进度，说明异常原因。'], ['搜索上下文', '显示与结果对应的原文片段。'], ['成员权限', '明确说明当前访问范围。'], ['重复提醒', '合并同一事件的多次更新。']],
      verified: '已更新并核验', details: '查看依据', evidence: '已回读保存后的文档，内容与批准版本完全一致，12 条反馈无一遗漏。',
      attentionTitle: '回复发布计划', attentionBody: '发布信息已核对，回复已备好。', attentionStatus: '需要你确认', attentionAction: '查看回复',
      workingTitle: '核对发布依赖', workingBody: '正在跟进两个未关闭事项。', workingStatus: '进行中', waitingTitle: '确认预算上限', waitingBody: '等待原始邮件线程中的答复。', waitingStatus: '等待外部',
      sources: '来源', sourcesText: '发布清单 · API 测试记录 · 原始请求', example: '交互演示'
    }
  };
  const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
  let language = 'en';
  function render(kind, lang = language) {
    const t = copy[lang];
    const source = `<details class="preview-evidence"><summary>${t.sources}</summary><p>${t.sourcesText}</p></details>`;
    if (kind.startsWith('followup-')) {
      const flows = lang === 'zh' ? {
        'followup-change': [['文档有变动','察觉关联文档刚刚被改过。'],['重新比对','复核手头草稿是否已经过时。'],['撤回重写','作废旧草稿，按最新内容重拟。']],
        'followup-wait': [['卡在外部答复','记下还缺哪一条确认信息。'],['静默等待','本地挂起，盯着原线程的新回信。'],['回信即续跑','收到答复后自动核对并往下推进。']],
        'followup-resume': [['进度落盘','把当前状态和待办稳妥存在本地。'],['醒来复核','重启后先核对期间来源有没有变。'],['无缝续跑','直接从上次确认的位置继续推进。']]
      } : {
        'followup-change': [['Source updated','A relevant document changes.'],['Work rechecked','Prepared content is checked again.'],['Result updated','Stale work is withdrawn or revised.']],
        'followup-wait': [['Answer missing','The needed information is recorded.'],['Waiting','The original thread is watched for a reply.'],['Work continues','New information is checked before continuing.']],
        'followup-resume': [['Progress saved','The task state and next steps are kept.'],['Context checked','Sources and outcomes are checked after resuming.'],['Work continues','The task continues from confirmed progress.']]
      };
      return `<article class="preview-continuity" lang="${lang === 'zh' ? 'zh-CN' : 'en'}"><header><span>${lang === 'zh' ? '持续跟进' : 'Continuous follow-through'}</span><span>${t.example}</span></header><ol>${flows[kind].map(([title, body], i) => `<li><span class="continuity-mark" aria-hidden="true">${i < 2 ? '✓' : '→'}</span><h3>${title}</h3><p>${body}</p></li>`).join('')}</ol></article>`;
    }
    if (kind === 'activation-funnel') {
      const items = lang === 'zh' ? [
        { id: 'e1', time: '09:14', src: 'Gmail', title: '每周产品通讯 · Issue #142', status: '已静音', kept: false, gate: 'noise_filter', wake: '0 次唤醒 · 0 Token', detail: '判定为批量订阅邮件，没有需要你出面的事；本地规则直接挡下，不惊动模型。' },
        { id: 'e2', time: '11:02', src: 'GitHub', title: 'dependabot: bump pi-ai 1.4.0 → 1.5.2', status: '已静音', kept: false, gate: 'owner_scope', wake: '0 次唤醒 · 0 Token', detail: '常规依赖升级 PR，没指派给你也不阻塞发布，静默归档不弹窗。' },
        { id: 'e3', time: '13:45', src: 'Slack', title: '林悦：周五发布计划有更新吗？', status: '已归并', kept: false, gate: 'situation_merge', wake: '0 次重复打扰', detail: '和已有邮件说的是同一件事，顺手并入同一上下文，不再多建一条待办。' },
        { id: 'e4', time: '14:10', src: 'Gmail', title: 'Re: 季度预算确认（等财务回信）', status: '已挂起', kept: false, gate: 'persisted_wait', wake: '本地休眠 · 0 消耗', detail: '还差财务确认，先安静挂在本地等回信，既不空转烧 Token，也不催你。' },
        { id: 'e5', time: '14:32', src: 'Gmail + Drive', title: '回复周五发布计划（已对好清单与测试）', status: '待拍板', kept: true, gate: 'human_decision', wake: '1 次起草 · 附 3 份原文', detail: '已核对最新发布清单与限流修复记录，拟好回复并绑定单次批准凭证，等你花十秒拍板。' }
      ] : [
        { id: 'e1', time: '09:14', src: 'Gmail', title: 'Weekly product digest · Issue #142', status: 'Muted', kept: false, gate: 'noise_filter', wake: '0 model wakes · 0 tokens', detail: 'Bulk newsletter with no direct ask. Dropped by local rule before touching any model.' },
        { id: 'e2', time: '11:02', src: 'GitHub', title: 'dependabot: bump pi-ai 1.4.0 → 1.5.2', status: 'Muted', kept: false, gate: 'owner_scope', wake: '0 model wakes · 0 tokens', detail: 'Routine automated PR not assigned to you. Logged quietly without an alert.' },
        { id: 'e3', time: '13:45', src: 'Slack', title: 'Jordan: Any update on Friday release?', status: 'Merged', kept: false, gate: 'situation_merge', wake: '0 duplicate alerts', detail: 'Matched to the active release-plan thread so context stays unified without a second task.' },
        { id: 'e4', time: '14:10', src: 'Gmail', title: 'Re: Q4 budget cap (waiting on finance)', status: 'Parked', kept: false, gate: 'persisted_wait', wake: 'Sleeping locally', detail: 'Missing an external reply. Held quietly in local state until the answer arrives.' },
        { id: 'e5', time: '14:32', src: 'Gmail + Drive', title: 'Reply to Friday release plan', status: 'Needs you', kept: true, gate: 'human_decision', wake: '1 staged draft · 3 sources cited', detail: 'Checked the release checklist and rate-limit test notes, staged the reply with a bound approval token, and surfaced it for your call.' }
      ];
      const summary = lang === 'zh'
        ? '今日 124 条入站 · 112 条静音（0 Token） · 11 条挂起 · 仅 1 项待你拍板'
        : '124 inbound · 112 muted (0 tokens) · 11 parked · 1 ready';
      const labels = lang === 'zh'
        ? { source: '来源', gate: '处理门控', wake: '模型消耗', why: '决策日志' }
        : { source: 'Source', gate: 'Gate', wake: 'Model wake', why: 'Decision trace' };
      const initial = items[4];
      return `<div class="gate-inspector" lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
        <div class="gate-summary"><span class="gate-dot" aria-hidden="true"></span><span>${summary}</span></div>
        <div class="gate-split">
          <ul class="gate-feed" role="list">${items.map(it => `
            <li><button type="button" class="gate-row ${it.kept ? 'is-admitted is-selected' : 'is-dropped'}" data-funnel-stage="${it.id}" data-gate-src="${escape(it.src)}" data-gate-name="${escape(it.gate)}" data-gate-wake="${escape(it.wake)}" data-gate-detail="${escape(it.detail)}" data-gate-title="${escape(it.title)}" aria-pressed="${it.kept ? 'true' : 'false'}">
              <span class="gate-time">${it.time}</span>
              <span class="gate-row-title funnel-stage-title">${it.title}</span>
              <span class="gate-status">${it.status}</span>
            </button></li>`).join('')}
          </ul>
          <div class="gate-detail" data-gate-detail-pane>
            <h4 class="gate-detail-title" data-gd-title>${initial.title}</h4>
            <dl class="gate-meta">
              <div><dt>${labels.source}</dt><dd data-gd-src>${initial.src}</dd></div>
              <div><dt>${labels.gate}</dt><dd data-gd-gate><code>${initial.gate}</code></dd></div>
              <div><dt>${labels.wake}</dt><dd data-gd-wake>${initial.wake}</dd></div>
            </dl>
            <p class="gate-detail-label">${labels.why}</p>
            <p class="gate-detail-body" data-gd-body>${initial.detail}</p>
          </div>
        </div>
      </div>`;
    }
    if (kind === 'app-showcase') {
      const zh = lang === 'zh';
      return `<div class="calm-focus-preview" lang="${zh ? 'zh-CN' : 'en'}">
        <div class="calm-bar">
          <div class="calm-count"><strong>1</strong><span>${zh ? '项待你拍板 · 其余 3 项已在后台安静消化' : 'needs your call · 3 handled quietly in background'}</span></div>
          <span class="calm-pill">${zh ? '安静运行 · 默认只读' : 'Quiet · Read-only'}</span>
        </div>
        <div class="calm-card">
          <div class="calm-card-main">
            <h4>${zh ? '回复周五发布计划' : 'Reply to Friday release plan'}</h4>
            <p>${zh ? '已核对发布清单与限流修复记录，草稿已备好。' : 'Release checklist and rate-limit fix verified. Draft staged.'}</p>
          </div>
          <div class="calm-card-foot">
            <span class="calm-meta">${zh ? '依据：发布清单 · API 测试记录' : 'Evidence: Release checklist · API test notes'}</span>
            <button type="button" class="calm-btn" data-preview-action="review">${zh ? '展开草稿' : 'Inspect draft'}</button>
          </div>
          <div class="preview-inline-reply" hidden>
            <p>${escape(t.reply).replaceAll('\n', '<br>')}</p>
            <span>${t.unsent}</span>
          </div>
        </div>
        <div class="calm-folded">
          <span>${zh ? '后台静默 · 零打扰' : 'Background · 0 pings'}</span>
          <span>${zh ? '每周通讯（已静音） · Dependabot #27（已略过） · 季度预算（静待回信）' : 'Newsletter (muted) · Dependabot #27 (ignored) · Q4 budget (waiting)'}</span>
        </div>
      </div>`;
    }
    if (kind === 'attention') {
      const signals = lang === 'zh' ? [
        { id: 'sig-1', src: 'Gmail', title: '每周行业资讯摘要', badge: '已过滤 · 0 次模型唤醒', surfaced: false, reason: '发件人为订阅列表，无待办请求，本地规则直接静音，不消耗 Token。' },
        { id: 'sig-2', src: 'GitHub', title: 'Dependabot 依赖更新 #27', badge: '已过滤 · 无需打扰', surfaced: false, reason: '常规自动 PR 且未指派给你，保留在仓库记录中，不弹提醒。' },
        { id: 'sig-3', src: 'Slack', title: '“周五发布有更新吗？”（重复提醒）', badge: '已合并 · 关联到已有任务', surfaced: false, reason: '与邮件线程属于同一件事，直接归并上下文，不重复创建待办。' },
        { id: 'sig-4', src: 'Gmail + Drive', title: '回复发布计划（草稿与依据已备好）', badge: '仅此项呈现 · 等你拍板', surfaced: true, reason: '核对了发布清单与 API 测试记录，起草了回复，绑定单次批准凭证后等你确认。' }
      ] : [
        { id: 'sig-1', src: 'Gmail', title: 'Weekly industry digest', badge: 'Filtered · 0 model wake', surfaced: false, reason: 'Bulk newsletter with no actionable request. Muted locally before waking the model.' },
        { id: 'sig-2', src: 'GitHub', title: 'Dependabot bump #27', badge: 'Filtered · low urgency', surfaced: false, reason: 'Routine bot PR not assigned to you. Logged quietly without interrupting.' },
        { id: 'sig-3', src: 'Slack', title: '“Any update on Friday release?”', badge: 'Merged · already tracked', surfaced: false, reason: 'Matched to the active release-plan thread so you never see duplicate alerts.' },
        { id: 'sig-4', src: 'Gmail + Drive', title: 'Reply to the release plan', badge: 'Surfaced · 1 decision', surfaced: true, reason: 'Checked the release checklist and API test notes, staged the reply, and waited for your approval.' }
      ];
      return `<div class="activation-demo" lang="${lang === 'zh' ? 'zh-CN' : 'en'}">
        <ul class="signal-list" role="list">${signals.map((s, idx) => `
          <li><button type="button" class="signal-row ${s.surfaced ? 'is-surfaced is-selected' : 'is-muted'}" data-signal="${s.id}" aria-pressed="${s.surfaced ? 'true' : 'false'}">
            <span class="signal-src">${s.src}</span>
            <span class="signal-title">${s.title}</span>
            <span class="signal-badge">${s.badge}</span>
          </button></li>`).join('')}
        </ul>
        <div class="signal-inspector" data-signal-inspector>
          <div class="signal-trace" data-signal-trace>${lang === 'zh' ? '14:32:18 · activation.admit · gmail+drive · 核对 3 份证据 → 生成待审草稿' : '14:32:18 · activation.admit · gmail+drive · 3 sources verified → staged draft'}</div>
          <p class="signal-reason" data-signal-reason>${signals[3].reason}</p>
          <div class="signal-draft" data-signal-draft>
            <p>${escape(t.reply).replaceAll('\n', '<br>')}</p>
            <footer><span>${t.unsent}</span><span class="signal-cite">${t.sources}: ${t.sourcesText}</span></footer>
          </div>
        </div>
      </div>`;
    }
    if (['background', 'waiting'].includes(kind)) {
      const type = kind === 'background' ? 'working' : 'waiting';
      return `<article class="preview-task preview-task-${type}" lang="${lang === 'zh' ? 'zh-CN' : 'en'}"><div class="preview-task-mark" aria-hidden="true"></div><div class="preview-task-content"><h3>${t[`${type}Title`]}</h3><p>${t[`${type}Body`]}</p><footer><span>${t[`${type}Status`]}</span></footer></div></article>`;
    }
    let body, footer;
    if (kind === 'reply') {
      body = `<dl class="preview-mail-meta"><dt>${t.to}</dt><dd>${t.recipient}</dd><dt>${t.subject}</dt><dd>${t.subjectText}</dd></dl><label class="preview-editor-label"><span class="preview-sr-only">${t.replyTitle}</span><textarea class="preview-editor" aria-label="${t.replyTitle}">${escape(t.reply)}</textarea></label>`;
      footer = `<span data-preview-receipt>${t.unsent}</span><div class="preview-output-actions"><button type="button" class="preview-reset" data-preview-action="reset" hidden>${t.reset}</button><button type="button" class="preview-primary" data-preview-action="approve">${t.approve}</button></div>`;
    } else if (kind === 'brief') {
      body = `<div class="preview-document"><p>${t.briefIntro}</p><div class="preview-brief-items">${t.briefItems.map(([title, text], i) => `<section><h4>${i + 1}. ${title}</h4><p>${text}</p></section>`).join('')}</div><p class="preview-document-end">${t.briefEnd}</p></div>`;
      footer = `<span>${t.downloadNote}</span><button type="button" data-preview-action="download">${t.download}</button>`;
    } else {
      body = `<div class="preview-document"><p>${t.documentIntro}</p><dl class="preview-themes">${t.themes.map(([title, text]) => `<div><dt>${title}</dt><dd>${text}</dd></div>`).join('')}</dl><details class="preview-verification"><summary>${t.details}</summary><p>${t.evidence}</p></details></div>`;
      footer = `<span class="preview-verified">✓ ${t.verified}</span><span class="preview-result-label">${t.example}</span>`;
    }
    const title = kind === 'reply' ? t.replyTitle : kind === 'brief' ? t.briefTitle : t.documentTitle;
    return `<article class="preview-output" lang="${lang === 'zh' ? 'zh-CN' : 'en'}"><header><h3>${title}</h3>${source}</header>${body}<footer class="preview-output-footer">${footer}</footer><p class="preview-feedback" role="status"></p></article>`;
  }
  function setLanguage(lang) {
    language = lang;
    document.querySelectorAll('[data-component]').forEach(el => { el.innerHTML = render(el.dataset.component); });
    document.querySelectorAll('[data-preview-language]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.previewLanguage === lang)));
    requestAnimationFrame(() => window.ScrollTrigger?.refresh());
  }
  window.unpromptedComponents = { render, setLanguage, get language() { return language; } };
  document.querySelectorAll('[data-preview-language]').forEach(button => button.addEventListener('click', () => setLanguage(button.dataset.previewLanguage)));
  document.addEventListener('click', event => {
    const funnelBtn = event.target.closest('[data-funnel-stage]');
    if (funnelBtn) {
      const wrap = funnelBtn.closest('.gate-inspector');
      if (!wrap) return;
      wrap.querySelectorAll('[data-funnel-stage]').forEach(b => {
        const sel = b === funnelBtn;
        b.classList.toggle('is-selected', sel);
        b.setAttribute('aria-pressed', String(sel));
      });
      const set = (sel, val) => { const el = wrap.querySelector(sel); if (el) el.textContent = val || ''; };
      set('[data-gd-title]', funnelBtn.dataset.gateTitle);
      set('[data-gd-src]', funnelBtn.dataset.gateSrc);
      const gateEl = wrap.querySelector('[data-gd-gate] code');
      if (gateEl) gateEl.textContent = funnelBtn.dataset.gateName || '';
      set('[data-gd-wake]', funnelBtn.dataset.gateWake);
      set('[data-gd-body]', funnelBtn.dataset.gateDetail);
      return;
    }
    const appTab = event.target.closest('[data-app-tab]');
    if (appTab) {
      const wrap = appTab.closest('.app-editorial');
      const target = appTab.dataset.appTab;
      wrap.querySelectorAll('[data-app-tab]').forEach(b => {
        const sel = b === appTab;
        b.classList.toggle('is-active', sel);
        b.setAttribute('aria-selected', String(sel));
      });
      wrap.querySelectorAll('[data-app-shot]').forEach(img => {
        const show = img.dataset.appShot === target;
        img.hidden = !show;
        img.classList.toggle('is-active', show);
      });
      const cap = wrap.querySelector('[data-app-caption]');
      if (cap) cap.textContent = target === 'task' ? cap.dataset.capTask : cap.dataset.capWork;
      return;
    }
    const sigBtn = event.target.closest('[data-signal]');
    if (sigBtn) {
      const demo = sigBtn.closest('.activation-demo');
      const id = sigBtn.dataset.signal;
      const isZh = language === 'zh';
      const reasons = isZh ? {
        'sig-1': '发件人为订阅列表，无待办请求，本地规则直接静音，不消耗 Token。',
        'sig-2': '常规自动 PR 且未指派给你，保留在仓库记录中，不弹提醒。',
        'sig-3': '与邮件线程属于同一件事，直接归并上下文，不重复创建待办。',
        'sig-4': '核对了发布清单与 API 测试记录，起草了回复，绑定单次批准凭证后等你确认。'
      } : {
        'sig-1': 'Bulk newsletter with no actionable request. Muted locally before waking the model.',
        'sig-2': 'Routine bot PR not assigned to you. Logged quietly without interrupting.',
        'sig-3': 'Matched to the active release-plan thread so you never see duplicate alerts.',
        'sig-4': 'Checked the release checklist and API test notes, staged the reply, and waited for your approval.'
      };
      demo.querySelectorAll('[data-signal]').forEach(btn => {
        const sel = btn === sigBtn;
        btn.classList.toggle('is-selected', sel);
        btn.setAttribute('aria-pressed', String(sel));
      });
      const traces = isZh ? {
        'sig-1': '14:28:03 · activation.mute · gmail:newsletter · 规则拦截（0 Token，未唤醒模型）',
        'sig-2': '14:29:41 · activation.mute · github:dependabot · 未指派给你（静默记录）',
        'sig-3': '14:31:12 · activation.merge · slack:dm · 合并至已有任务 #release-plan',
        'sig-4': '14:32:18 · activation.admit · gmail+drive · 核对 3 份证据 → 生成待审草稿'
      } : {
        'sig-1': '14:28:03 · activation.mute · gmail:newsletter · dropped by rule (0 tokens, 0 model wake)',
        'sig-2': '14:29:41 · activation.mute · github:dependabot · unassigned bot PR (logged silently)',
        'sig-3': '14:31:12 · activation.merge · slack:dm · merged into active task #release-plan',
        'sig-4': '14:32:18 · activation.admit · gmail+drive · 3 sources verified → staged draft'
      };
      const traceEl = demo.querySelector('[data-signal-trace]');
      const reasonEl = demo.querySelector('[data-signal-reason]');
      const draftEl = demo.querySelector('[data-signal-draft]');
      if (traceEl) traceEl.textContent = traces[id] || '';
      if (reasonEl) reasonEl.textContent = reasons[id] || '';
      if (draftEl) draftEl.hidden = id !== 'sig-4';
      return;
    }
    const button = event.target.closest('[data-preview-action]');
    if (!button) return;
    const host = button.closest('[data-component]');
    const t = copy[language];
    const action = button.dataset.previewAction;
    if (action === 'review') {
      const content = host.querySelector('.preview-inline-reply');
      content.hidden = !content.hidden;
      button.setAttribute('aria-expanded', String(!content.hidden));
      host.closest('.attention-crop')?.classList.toggle('is-expanded', !content.hidden);
    } else if (action === 'approve') {
      host.querySelector('[data-preview-receipt]').textContent = `✓ ${t.approved}`;
      host.querySelector('.preview-feedback').textContent = t.demoReceipt;
      host.querySelector('.preview-editor').readOnly = true;
      button.disabled = true;
      button.textContent = t.approved;
      const resetButton = host.querySelector('[data-preview-action="reset"]');
      if (resetButton) resetButton.hidden = false;
    } else if (action === 'reset') {
      host.querySelector('[data-preview-receipt]').textContent = t.unsent;
      host.querySelector('.preview-feedback').textContent = '';
      const editor = host.querySelector('.preview-editor');
      editor.readOnly = false;
      editor.value = t.reply;
      const approveButton = host.querySelector('[data-preview-action="approve"]');
      if (approveButton) {
        approveButton.disabled = false;
        approveButton.textContent = `${t.approve}`;
      }
      button.hidden = true;
    } else if (action === 'download') {
      const text = [t.briefTitle, t.briefIntro, ...t.briefItems.map(([title, body]) => `${title}\n${body}`), t.briefEnd].join('\n\n');
      const url = URL.createObjectURL(new Blob([text], { type:'text/plain;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url; link.download = `unprompted-brief-${language}.txt`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    window.ScrollTrigger?.refresh();
  });
})();

