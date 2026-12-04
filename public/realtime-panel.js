import { requestHeaders } from './request-headers.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const names = { google: 'Google Workspace', microsoft: 'Outlook', slack: 'Slack', github: 'GitHub', notion: 'Notion', todoist: 'Todoist', local_files: 'Local files', apple_notes: 'Apple Notes', apple_reminders: 'Apple Reminders' };

export function createRealtimePanel({ state, update, refresh, text }) {
  let busy = false, notice = '', failed = false;
  const errors = {
    REALTIME_URL_INVALID: ['填写 HTTPS 服务器地址，例如 https://events.example.com。', 'Enter an HTTPS server address, such as https://events.example.com.'],
    REALTIME_TOKEN_REQUIRED: ['填写服务器提供的连接密钥；更换地址时需要重新填写。', 'Enter the server connection key. A new address needs its own key.'],
    REALTIME_UNAUTHORIZED: ['服务器拒绝了连接密钥。请检查密钥后重试，原连接未被替换。', 'The server rejected the key. Check it and retry; the previous connection is unchanged.'],
    REALTIME_UNREACHABLE: ['8 秒内未能完成检测。请检查服务器是否在线，以及地址和 HTTPS 证书。', 'The check could not finish within 8 seconds. Check the server, address and HTTPS certificate.'],
    REALTIME_NO_MATCH: ['服务器已连通，但没有匹配当前账号的通知。请导出下方账号绑定信息，交给服务器管理员添加来源。', 'The server is reachable, but no notification route matches your accounts. Export the account bindings below for the server owner.'],
    REALTIME_CONNECT_SOURCE_FIRST: ['请先在「账号」中连接一个工作来源，再配置通知。', 'Connect a source under Accounts before configuring notifications.'],
    REALTIME_ACCOUNT_CHANGED: ['检测期间账号发生变化，请重新检测。', 'The connected account changed during the check. Try again.'],
    REALTIME_ENV_MANAGED: ['此连接由启动配置管理，请先移除对应环境变量后在此配置。', 'This connection is managed by launch settings. Remove its environment override to edit it here.'],
    REALTIME_CONNECT_SLACK_FIRST: ['请先连接 Slack 账号。', 'Connect your Slack account first.'],
    REALTIME_SLACK_TOKEN_INVALID: ['需要以 xapp- 开头的 App Token，不是普通账号 token。', 'Use an app-level token starting with xapp-, not a user token.'],
    REALTIME_SLACK_REJECTED: ['Slack 未接受此 token。检查 connections:write 权限与 Socket Mode 是否开启。', 'Slack rejected this token. Check connections:write and whether Socket Mode is enabled.'],
    REALTIME_NO_VERIFICATION: ['尚未收到验证码。请先在 Notion 创建订阅或重新发送验证。', 'No pending token. Create the Notion subscription or request verification again.'],
    REALTIME_INVALID_RESPONSE: ['服务器返回的内容不是有效的通知服务响应。', 'The server did not return a valid notification service response.'],
    REALTIME_DEMO: ['请在正式工作区配置，演示不会保存账号连接。', 'Configure this in your persistent workspace, not the demo.']
  };
  function render() {
    const setup = state() || {}, config = setup.realtime || {}, relay = config.relay || {}, slack = config.slack || {};
    const sources = setup.monitoring?.sources || [];
    const rows = sources.map(source => {
      const label = !setup.monitoring?.enabled ? text('已暂停', 'Paused')
        : source.mode === 'realtime' ? text('本地监听已开启', 'Local watcher active')
          : source.mode === 'event_assisted' ? source.deliveryObserved ? text('已收到来源通知', 'Source notification received') : text('通道已连接，等待首条通知', 'Transport connected; awaiting first notification')
            : source.state === 'connecting' ? text('正在连接', 'Connecting') : source.error ? text('连接需检查，定时检查继续', 'Needs attention; periodic checks continue') : text('使用定时检查', 'Using periodic checks');
      const subscription = source.subscriptionManagement === 'local' ? '' : source.subscriptionState === 'active'
        ? text('平台订阅已创建，自动续期', 'Provider subscription active; automatic renewal') : source.subscriptionState === 'failed' ? text('订阅失败，定时检查继续', 'Subscription failed; periodic checks continue') : source.subscriptionState === 'expired'
        ? text('平台订阅已到期，请在平台续期', 'Provider subscription expired; renew with the provider')
        : text('平台订阅由你管理；创建和续期未验证', 'Provider subscription is operator-managed; creation and renewal unverified');
      const delivery = source.lastDeliveryAt ? text('最近通知：', 'Last notification: ') + source.lastDeliveryAt : '';
      const scopes = source.scopes?.map(s => `${s.kind}: ${s.state}`).join(' / ') || '';
      const synced = source.lastSuccessAt ? text('最近读取成功：', 'Last successful read: ') + source.lastSuccessAt : '';
      const fallback = source.pollingFallback ? text('定时检查保持开启', 'Periodic checks remain active') : '';
      return `<li><strong>${escape(names[source.connector] || source.connector)}</strong><span>${escape([label, subscription, scopes, delivery, synced, fallback].filter(Boolean).join(' · '))}</span></li>`;
    }).join('');
    const providerForms = Object.entries(config.guides || {}).map(([connector, guide]) => {
      const account = config.accounts?.find(a => a.connector === connector);
      const saved = config.providers?.find(p => p.connector === connector) || {};
      const subscriptionRows = sources.find(s => s.connector === connector)?.subscriptions || [];
      const steps = `<ol>${guide.steps.map(step => `<li>${escape(step)}</li>`).join('')}</ol>`;
      const callbacks = subscriptionRows.map(s => `<p class="setup-note">${escape(s.kind)} · ${escape(s.state)}<br><code>${escape(s.callback)}</code>${s.expiresAt ? `<br>${text('到期：', 'Expires: ')}${escape(s.expiresAt)}` : ''}${s.error ? `<br><span class="setup-error">${text('修复建议：', 'Repair: ')}${escape(s.error)}</span>` : ''}</p>${connector === 'notion' && s.state === 'unverified' ? `<button type="button" class="text-button" data-realtime-verification="${escape(s.callback.split('/').at(-1))}">${text('读取待确认验证码', 'Retrieve pending verification token')}</button>` : ''}`).join('');
      const form = !['google', 'microsoft', 'github', 'slack', 'notion', 'todoist'].includes(connector) ? '' : !account
        ? `<p class="setup-note">${text('请先在账号中连接此来源。', 'Connect this source under Accounts first.')}</p>`
        : `<form data-realtime-form="provider" data-connector="${escape(connector)}" data-preserve="realtime-provider-${escape(connector)}" class="realtime-form">
          <label><input type="checkbox" name="enabled" ${saved.enabled ? 'checked' : ''}>${text('启用事件订阅与恢复', 'Enable event subscriptions and recovery')}</label>
          ${connector === 'github' ? `<label>${text('仓库（用逗号分隔）', 'Repositories (comma separated)')}<input name="repositories" value="${escape((saved.repositories || []).join(', '))}" placeholder="owner/repository"></label>` : ''}
          ${connector === 'google' ? `<label><input type="checkbox" name="gmailPush" ${saved.gmailPush ? 'checked' : ''}>${text('可选：Gmail Pub/Sub 推送（Google 要求 Cloud Billing 账号，免费额度不等于无需计费账号）', 'Optional Gmail Pub/Sub push (Google requires a Cloud Billing account even for the free tier)')}</label><label>Google Cloud project ID<input name="projectId" value="${escape(saved.projectId || '')}"></label><label>Pub/Sub service-account email<input name="serviceAccount" value="${escape(saved.serviceAccount || '')}"></label>` : ''}
          ${connector === 'microsoft' ? `<label>Tenant ID (${text('可选', 'optional')})<input name="tenantId" value="${escape(saved.tenantId || '')}"></label>` : ''}
          ${['github', 'slack', 'notion', 'todoist'].includes(connector) ? `<label>${text('平台签名密钥（本地保存）', 'Provider signing secret (stored locally)')}<input name="signingSecret" type="password" autocomplete="off" placeholder="${saved.signingSecretConfigured ? text('已保存；留空沿用', 'Saved; blank to keep') : ''}"></label>` : ''}
          ${connector === 'slack' ? `<label>Slack App ID (${text('自动配置可选', 'optional automation')})<input name="appId" value="${escape(saved.appId || '')}"></label><label>App configuration access token<input type="password" name="configAccessToken" autocomplete="off"></label><label>App configuration refresh token<input type="password" name="configRefreshToken" autocomplete="off"></label>` : ''}
          <button class="secondary-button" type="submit" ${busy ? 'disabled' : ''}>${text('保存订阅设置', 'Save subscription settings')}</button></form>`;
      return `<details class="connection-advanced" data-preserve="event-guide-${escape(connector)}"><summary>${escape(guide.title)}</summary><p class="setup-note">${escape(guide.automation)}</p>${steps}<p class="setup-note">${text('通知范围：', 'Event coverage: ')}${escape((guide.events || []).join(', ') || text('无推送', 'No push API'))}</p>${callbacks}${form}<p class="setup-note">${escape(guide.limitation)}</p><a href="${escape(guide.url)}" target="_blank" rel="noopener">${text('平台文档', 'Provider documentation')}</a></details>`;
    }).join('');
    update('realtimeContent', `<header class="realtime-heading"><div><p class="realtime-eyebrow">${text('连接设置', 'Connection settings')}</p><h2>${text('实时通知', 'Realtime notifications')}</h2><p>${text('收到变化后立即读取。已有通知服务器时，填写两项信息即可连接。', 'Read changes when notifications arrive. Connect an existing notification server with two details.')}</p></div><span class="state-badge ${relay.configured ? 'done' : 'waiting'}">${relay.configured ? text('服务器已保存', 'Server saved') : text('本地优先', 'Local first')}</span></header>
      <ol class="realtime-steps" aria-label="${text('连接步骤', 'Connection steps')}"><li><b>1</b>${text('填写连接信息', 'Enter connection details')}</li><li><b>2</b>${text('自动检测与匹配', 'Check and match accounts')}</li><li><b>3</b>${text('立即开始接收', 'Start receiving')}</li></ol>
      <form data-realtime-form="relay" data-preserve="realtime-relay" class="realtime-form">
        <label>${text('通知服务器地址', 'Notification server address')}<input name="url" type="url" required placeholder="https://events.example.com" value="${escape(relay.url || '')}" autocomplete="off" ${busy || relay.managed ? 'disabled' : ''}></label>
        <label>${text('连接密钥', 'Connection key')}<input name="token" type="password" autocomplete="off" placeholder="${relay.configured ? text('已安全保存；留空沿用', 'Saved securely; leave blank to keep') : text('粘贴服务器提供的密钥', 'Paste the key from your server')}" ${busy || relay.managed ? 'disabled' : ''}></label>
        <label>${text('管理密钥（自动创建与续期需要）', 'Management key (for automatic subscriptions)')}<input name="managementToken" type="password" autocomplete="off" placeholder="${relay.managementConfigured ? text('已保存；留空沿用', 'Saved; blank to keep') : ''}"></label>
        <div class="realtime-actions"><button type="submit" class="secondary-button" ${busy || relay.managed ? 'disabled' : ''} ${busy ? 'aria-busy="true"' : ''}>${busy ? text('正在检测…', 'Checking…') : relay.configured ? text('检测并更新', 'Check and update') : text('检测并连接', 'Check and connect')}</button><label class="text-button realtime-import">${text('导入连接文件', 'Import connection file')}<input data-realtime-import type="file" accept="application/json,.json" ${busy || relay.managed ? 'disabled' : ''}></label>${relay.configured ? `<button type="button" class="text-button" data-realtime-disconnect="relay" ${busy || relay.managed ? 'disabled' : ''}>${text('断开通知服务器', 'Disconnect notification server')}</button>` : ''}</div>
        <p class="setup-note">${relay.managed ? text('此连接由启动环境管理。', 'This connection is managed by launch settings.') : text('检测成功后保存在这台电脑，自动开启观察，无需重启。密钥不会回显。', 'A successful check saves the connection on this computer and enables observation immediately. Keys are never shown again.')}</p>
      </form>
      <p class="realtime-feedback ${failed ? 'setup-error' : 'setup-note'}" role="status" aria-live="polite">${escape(busy ? text('正在检查地址、密钥和账号匹配，最长约 8 秒…', 'Checking address, key and account matching; allow up to 8 seconds…') : notice)}</p>
      ${rows ? `<ul class="realtime-sources" aria-label="${text('来源通知状态', 'Source notification status')}">${rows}</ul>` : `<p class="setup-note">${text('先连接一个工作来源，我们会自动匹配它的通知。', 'Connect a source first; its notifications will be matched automatically.')}</p>`}
      <details class="connection-advanced" data-preserve="realtime-slack"><summary>${text('Slack：无需服务器的本地连接', 'Slack: connect locally without a server')}</summary><p class="setup-note">${text('已有自己的 Slack 应用时，粘贴 App Token 即可检测。普通 Slack 登录不会自动创建应用或订阅事件。', 'If you already own a Slack app, paste its app-level token to connect. Signing in to Slack does not create an app or subscribe to events.')}</p><form data-realtime-form="slack" data-preserve="realtime-slack-form" class="realtime-form"><label>Slack App Token<input name="token" type="password" placeholder="xapp-…" autocomplete="off" required ${busy || slack.managed ? 'disabled' : ''}></label><div class="realtime-actions"><button type="submit" class="secondary-button" ${busy || slack.managed ? 'disabled' : ''}>${text('检测并连接 Slack', 'Check and connect Slack')}</button>${slack.configured ? `<button type="button" class="text-button" data-realtime-disconnect="slack" ${busy || slack.managed ? 'disabled' : ''}>${text('断开本地通知', 'Disconnect local notifications')}</button>` : ''}<a href="https://api.slack.com/apps" target="_blank" rel="noopener">${text('打开 Slack 应用设置', 'Open Slack app settings')} ↗</a></div></form></details>
      <details class="connection-advanced" data-preserve="realtime-server-help"><summary>${text('还没有部署服务器，或检测没有匹配账号？', 'No server deployed, or no matching accounts?')}</summary><p class="setup-note">${text('先由服务器所有者部署接收服务并配置平台订阅，再把地址和密钥填到上方。首次部署、域名生效和平台审批时间不包含在软件内快速连接中。', 'The server owner first deploys the receiver and configures provider subscriptions, then supplies the address and key. First deployment, DNS and provider approvals take additional time.')}</p><div class="realtime-actions"><button class="text-button" type="button" data-realtime-bindings>${text('导出当前账号绑定', 'Export account bindings')}</button><a href="/api/setup/realtime/guide?lang=${text('zh', 'en')}" download="realtime-setup.md">${text('下载服务器配置指南', 'Download server setup guide')}</a></div></details>
      ${providerForms}
      <p class="setup-note">${text('仅连接通道不会创建或续期平台订阅，也不等于全部事件覆盖；支持的来源可在上方启用自动订阅。收到首条来源通知后会更新状态；未覆盖的范围继续定时检查。', 'Connecting a transport alone does not create subscriptions or prove full event coverage. Enable provider lifecycle management above when supported. Status updates after the first source notification; periodic checks cover gaps.')}</p>`);
  }
  async function request(endpoint, input) {
    if (busy) return;
    busy = true; notice = ''; failed = false; render();
    try {
      const response = await fetch(`/api/setup/realtime/${endpoint}`, { method: 'POST', headers: requestHeaders({ 'content-type': 'application/json' }), body: JSON.stringify(input) });
      const result = await response.json();
      if (!response.ok) throw Object.assign(new Error(), { code: result.code });
      document.querySelectorAll('#realtimeContent input[type="password"], #realtimeContent input[type="file"]').forEach(input => { input.value = ''; });
      const address = document.querySelector('#realtimeContent [name="url"]');
      if (address) { address.value = result.realtime?.relay?.url || ''; address.defaultValue = address.value; }
      await refresh();
      notice = endpoint === 'verification' ? text('待确认验证码（仅在平台验证成功后保存）：', 'Pending verification token (save only after the provider accepts it): ') + result.verificationToken
        : endpoint === 'provider' ? text('订阅设置已保存，请查看各来源状态与配置步骤。', 'Subscription settings saved. Check per-source status and setup instructions.')
        : endpoint === 'disconnect' ? text('通知连接已断开，来源账号和工作记录已保留。', 'Notifications disconnected. Source accounts and work records are retained.')
        : text('已连接并立即生效。在来源中做一次修改，即可验证通知是否送达。', 'Connected and active. Make a change in the source to verify delivery.');
    } catch (error) { failed = true; notice = text(...(errors[error.code] || ['配置未完成，请检查连接后重试。', 'Setup did not complete. Check the connection and retry.'])); }
    finally { busy = false; render(); }
  }
  document.addEventListener('submit', event => {
    const form = event.target.closest('[data-realtime-form]'); if (!form) return;
    event.preventDefault();
    const data = new FormData(form);
    if (form.dataset.realtimeForm === 'provider') {
      const input = { connector: form.dataset.connector, enabled: data.get('enabled') === 'on' };
      for (const key of ['projectId', 'serviceAccount', 'signingSecret', 'tenantId', 'appId', 'configAccessToken', 'configRefreshToken']) if (data.has(key)) input[key] = String(data.get(key) || '').trim();
      if (input.connector === 'google') input.gmailPush = data.get('gmailPush') === 'on';
      if (data.has('repositories')) input.repositories = String(data.get('repositories') || '').split(',').map(s => s.trim()).filter(Boolean);
      void request('provider', input); return;
    }
    void request(form.dataset.realtimeForm === 'slack' ? 'slack' : 'connect', { url: data.get('url'), token: data.get('token'), managementToken: data.get('managementToken') });
  });
  document.addEventListener('change', async event => {
    if (!event.target.matches('[data-realtime-import]') || busy) return;
    const file = event.target.files?.[0]; if (!file) return;
    try {
      if (file.size > 128 * 1024) throw new Error();
      const data = JSON.parse(await file.text());
      if (typeof data.url !== 'string' || typeof data.token !== 'string') throw new Error();
      await request('connect', { url: data.url, token: data.token, managementToken: data.managementToken });
    } catch { failed = true; notice = text('文件不是有效的连接配置。请使用服务器生成的 client.json。', 'This is not a valid connection file. Use client.json from your server.'); render(); }
  });
  document.addEventListener('click', event => {
    const verification = event.target.closest('[data-realtime-verification]');
    if (verification) { void request('verification', { route: verification.dataset.realtimeVerification }); return; }
    const disconnect = event.target.closest('[data-realtime-disconnect]');
    if (disconnect) { void request('disconnect', { kind: disconnect.dataset.realtimeDisconnect }); return; }
    if (!event.target.closest('[data-realtime-bindings]')) return;
    const blob = new Blob([JSON.stringify({ accounts: state()?.realtime?.accounts || [] }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = 'unprompted-account-bindings.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  return { render };
}
