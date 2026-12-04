import { copy, ui, formatDate, formatTime } from './i18n.js?v=ix2';

function eventDetail(event) {
  if (event.disposition === 'related_change') return ui`Connected to ${event.relations.length} outstanding request${event.relations.length === 1 ? '' : 's'}`;
  if (event.disposition === 'unrelated_change') return copy('No matching request · no action taken');
  if (event.disposition === 'stale_change') return copy('Older revision ignored · newer version kept');
  if (event.disposition === 'discovered_request') return copy('New request discovered from context');
  // An ignored message says which check declined it, so silence is auditable.
  if (event.rejection?.detail) return ui`Not a request · ${event.rejection.detail}`;
  if (event.type === 'document.modified') return copy('Document available for future requests');
  return copy('Observed without a supported task');
}

function traceKindLabel(kind) {
  const labels = {
    observation: copy('来源观察'), preparation: copy('准备行动'), assessment: copy('结果判断'),
    verification: copy('结果核验'), rejection: copy('未采纳'), discovery: copy('发现请求'),
    delivery: copy('交付'), memory: copy('记忆'), guidance: copy('方向调整'),
    task_direction: copy('方向调整'), task_paused: copy('你暂停了跟进'), task_resumed: copy('你恢复了跟进'),
    task_direction_undo: copy('你撤销了方向调整'), reasoning_failure: copy('处理失败'), cancellation: copy('停止跟进'),
    memory_delete: copy('记忆已删除'), memory_restore: copy('记忆已恢复'), memory_edit: copy('记忆已更新'),
    followup: copy('后续跟进'), wait: copy('等待条件'), approval: copy('批准行动')
  };
  if (labels[kind]) return labels[kind];
  const key = `trace:${kind}`;
  const translated = copy(key);
  return translated === key ? kind.replaceAll('_', ' ') : translated;
}

function coalesceTrace(items, text, kind) {
  const groups = new Map();
  for (const item of items) {
    const date = new Date(item.at);
    const day = Number.isNaN(date.getTime()) ? '' : date.toDateString();
    const key = `${day}|${text(item)}|${kind(item)}`;
    if (groups.has(key)) groups.get(key).count += 1;
    else groups.set(key, { ...item, count: 1 });
  }
  return [...groups.values()];
}

function traceGroups(items, escapeHtml, renderRow) {
  const groups = new Map();
  for (const item of items) {
    const date = new Date(item.at);
    const key = Number.isNaN(date.getTime()) ? '' : date.toDateString();
    if (!groups.has(key)) groups.set(key, { at: item.at, rows: [] });
    groups.get(key).rows.push(item);
  }
  const today = new Date().toDateString();
  return [...groups.values()].map(group => {
    const date = new Date(group.at);
    const label = Number.isNaN(date.getTime()) ? copy('更早') : date.toDateString() === today ? copy('今天') : formatDate(group.at);
    return ui`<section class="trace-day-group"><h3 class="trace-day">${escapeHtml(label)}<span>${group.rows.length}</span></h3><div class="trace-day-events">${group.rows.map(renderRow).join('')}</div></section>`;
  }).join('');
}

// One chronological record: what changed in the environment and what the agent
// did about it, interleaved, so cause and response read top to bottom.
function activityTone(item) {
  const kind = item.origin === 'source' ? item.disposition : item.kind;
  if (['uncertain', 'reasoning_failure', 'failed', 'rejection'].includes(kind)) return 'attention';
  if (['verification', 'verified', 'completion'].includes(kind)) return 'verified';
  if (['approval', 'task_direction', 'task_direction_undo', 'task_paused', 'task_resumed', 'cancellation'].includes(kind)) return 'decision';
  return 'routine';
}

function activityMark(item) {
  const tone = activityTone(item);
  if (tone === 'verified') return '✓';
  if (tone === 'attention') return '!';
  if (tone === 'decision') return '↗';
  return item.origin === 'source' ? '↓' : '·';
}

export function renderActivityRecord({ events, history, tasks, emptyMessage }, escapeHtml) {
  if (!events.length && !history.length) return ui`<p class="empty-trace">${escapeHtml(emptyMessage || copy('等待第一条来源变化。'))}</p>`;
  const sourceRows = coalesceTrace([...events].reverse().slice(0, 40), event => event.summary, event => event.disposition).map(event => ({ ...event, origin: 'source' }));
  const agentRows = coalesceTrace(history.slice(0, 40), item => item.text, item => item.kind).map(item => ({ ...item, origin: 'agent' }));
  const rows = [...sourceRows, ...agentRows].sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))).slice(0, 60);
  return traceGroups(rows, escapeHtml, item => {
    const title = item.origin === 'source' ? item.summary : copy(item.text);
    const detail = item.origin === 'source' ? eventDetail(item) : item.detail ? copy(item.detail) : copy('打开这条记录，查看事件时间与关联任务。');
    const category = item.origin === 'source' ? copy('来源变化') : traceKindLabel(item.kind);
    const task = item.origin === 'agent' && item.taskId && tasks?.some(task => task.id === item.taskId) ? item.taskId : null;
    const repeated = item.count > 1 ? copy('相同变化已合并 {count} 次', { count: item.count }) : '';
    const preserve = `activity-${escapeHtml(item.id || `${item.origin}-${item.kind || item.disposition}-${item.at}`)}`;
    return ui`<details class="trace-event" data-origin="${item.origin}" data-tone="${activityTone(item)}" data-preserve="${preserve}"><summary><span class="trace-sign" aria-hidden="true">${activityMark(item)}</span><span class="trace-copy"><strong>${escapeHtml(title)}</strong><small>${escapeHtml(category)}${item.count > 1 ? ui` · ${item.count} ${copy('次')}` : ''}</small></span><time class="trace-time" datetime="${escapeHtml(item.at)}">${formatTime(item.at)}</time></summary><div class="trace-event-detail"><p>${escapeHtml(detail)}${repeated ? ui` · ${repeated}` : ''}</p>${item.source && !['simulated', 'local'].includes(item.source) ? ui`<small>${escapeHtml(item.source)}</small>` : ''}${task ? ui`<button type="button" class="text-button trace-task" data-select-task="${escapeHtml(task)}" data-select-event="record">${copy('查看任务')}</button>` : ''}</div></details>`;
  });
}
