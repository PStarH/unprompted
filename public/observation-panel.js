/** Pure observation settings markup. Source errors are escaped by the caller boundary. */
export function workspaceSearchIcon() {
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
}


export function observationMarkup(monitoring, { nativeCopy, copy, ui, escapeHtml, providerNames, time }) {
  const sourceModes = (monitoring.sources || []).map(source => {
    const label = !monitoring.enabled ? nativeCopy('已暂停', 'Paused')
      : source.mode === 'realtime' ? nativeCopy('本地实时连接', 'Local realtime connection')
        : source.mode === 'event_assisted' ? source.deliveryObserved
          ? nativeCopy('已收到通知；保留未覆盖范围的检查', 'Notifications received; coverage checks retained')
          : nativeCopy('通知通道已连接，等待来源事件验证', 'Notification transport connected; awaiting a source event')
        : source.state === 'connecting' ? nativeCopy('正在连接；暂用定时检查', 'Connecting; periodic checks active')
          : source.state === 'degraded' || source.error ? nativeCopy('实时连接需检查；暂用定时检查', 'Connection needs attention; periodic checks active')
            : nativeCopy('定时检查：当前连接不支持本地推送', 'Periodic checks: no local push for this connection');
    const name = providerNames[source.connector] || ({ local_files: nativeCopy('本地文件夹', 'Local folders'), apple_notes: 'Apple Notes', apple_reminders: 'Apple Reminders' })[source.connector] || source.connector;
    return ui`<p class="setup-note">${escapeHtml(name)} · ${label}</p>`;
  }).join('');
  const labels = { off: '自动观察已暂停', syncing: '正在同步变化', watching: '持续观察中', failed: '最近一次观察失败', expired: '观察状态已过期', starting: '正在进行首次观察' };
  const nextCheck = monitoring.nextRunAt
    ? ui`<span class="next-observation">${copy('下次检查')} <time datetime="${escapeHtml(monitoring.nextRunAt)}">${time(monitoring.nextRunAt, { seconds: true })}</time></span>`
    : '';
  return ui`<h2>${copy('持续观察')}</h2>${sourceModes}<p class="setup-note" role="status">${copy(labels[monitoring.status] || '需要先连接工作来源')}${monitoring.lastSuccessAt ? ' · ' + copy('最近成功观察') + ' ' + time(monitoring.lastSuccessAt) : ''}${nextCheck}</p><form data-monitor-form class="monitoring-config" data-preserve="observation-settings"><label class="setup-toggle"><input name="enabled" type="checkbox" ${monitoring.enabled ? 'checked' : ''}><span><strong>${copy('持续观察变化')}</strong><small>${copy('关闭网页后继续运行；退出本地服务后暂停。')}</small></span></label><label class="setup-field">${nativeCopy('非实时来源的检查间隔', 'Check interval for sources without realtime')}<select name="intervalMs">${[[15000,'15 秒'],[60000,'1 分钟'],[300000,'5 分钟'],[900000,'15 分钟'],[3600000,'1 小时']].map(([value,label]) => ui`<option value="${value}" ${Number(monitoring.intervalMs || 300000) === value ? 'selected' : ''}>${copy(label)}</option>`).join('')}</select></label><button type="submit" class="secondary-button">${copy('保存观察设置')}</button><button type="button" class="text-button" data-sync-now ${monitoring.running ? 'disabled' : ''}>${copy('现在检查')}</button></form>${monitoring.lastError ? ui`<details class="connection-advanced" data-preserve="source-sync-error"><summary>${copy('查看最近一次同步错误')}</summary><p class="setup-error">${escapeHtml(monitoring.lastError)}</p></details>` : ''}`;
}
