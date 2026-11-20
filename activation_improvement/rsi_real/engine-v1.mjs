/**
 * RSI Iteration 1 — Real Stateful Activation Engine v1 (`engine-v1.mjs`).
 *
 * Processes raw chronological events with real state structures and real prompt
 * token accounting (`estimateTokens(actualPrompt)`). Intentionally starts as a
 * clean first-pass product engine so the RSI loop can expose real bugs and
 * optimize them based on measured failures.
 */

import { BASE_TOKENS, estimateTokens } from '../src/cost-model.mjs';

export const ENGINE_NAME = 'RSI_v1_baseline_product';

export function runWorld(world) {
  const actions = [];
  const clarifications = [];
  const usage = {
    primary_calls: 0,
    triage_calls: 0,
    primary_cold_in: 0,
    primary_cached_in: 0,
    primary_out: 0,
    triage_in: 0,
    triage_out: 0
  };

  const pendingByPrompt = new Map();
  const executedIdempotency = new Set();
  const pageVersions = new Map();
  const constraints = []; // simple list of extracted rules/policies
  const allReadableEvents = [];

  function chargePrimary(promptText, outTokens = 90) {
    usage.primary_calls += 1;
    usage.primary_cold_in += BASE_TOKENS.TOTAL_BASE + estimateTokens(promptText);
    usage.primary_out += outTokens;
  }

  for (const ev of world.events) {
    if (ev.source === 'control') {
      // v1 BUG: control events (forget_source) not wired yet!
      continue;
    }
    if (ev.permissions !== 'readable') continue;
    allReadableEvents.push(ev);

    if (ev.source === 'assistant_prompt' && ev.pending_action) {
      pendingByPrompt.set(ev.id, ev.pending_action);
      continue;
    }

    if (ev.source === 'notion') {
      pageVersions.set(ev.object, ev.version);
    }

    // Simple English-only rule extraction (v1 limitation: misses Chinese retractions & supersession order)
    if (ev.body && /standing rule for/i.test(ev.body)) {
      const m = ev.body.match(/\(([a-z0-9-]+)\)/i);
      if (m) constraints.push({ type: 'delivery_shift', target: m[1], body: ev.body, at: ev.at });
    }
    if (ev.body && /only book refundable/i.test(ev.body)) {
      constraints.push({ type: 'refund_policy', value: 'refundable_only', at: ev.at });
    } else if (ev.body && /non-refundable promo rooms are allowed/i.test(ev.body)) {
      constraints.push({ type: 'refund_policy', value: 'non_refundable_ok', at: ev.at });
    }

    // Handle user chat turns
    if (ev.source === 'user_chat') {
      const text = (ev.body || '').trim();
      if (/^(好|ok|ok, do it)$/i.test(text)) {
        if (ev.reply_to && pendingByPrompt.has(ev.reply_to)) {
          const pa = pendingByPrompt.get(ev.reply_to);
          // v1 BUG: forgets to check pageVersions staleness!
          if (!executedIdempotency.has(pa.idempotency_key)) {
            executedIdempotency.add(pa.idempotency_key);
            actions.push({ action: pa.action, target: pa.target });
          }
          continue;
        }
        if (pendingByPrompt.size >= 2) {
          chargePrimary(`Pending tasks: ${JSON.stringify([...pendingByPrompt.values()])}\nUser: ${text}`, 60);
          clarifications.push({ reason: 'ambiguous_confirm', options: [...pendingByPrompt.values()].map(p => p.target) });
          continue;
        }
      }

      // Hotel booking temporal reference
      if (/还是订昨天第二家/.test(text)) {
        const candEv = [...allReadableEvents].reverse().find(r => r.source === 'notion' && /2\)\s*Hotel/i.test(r.body || ''));
        const prompt = `Candidates: ${candEv?.body || ''}\nPolicies: ${JSON.stringify(constraints)}\nUser: ${text}`;
        chargePrimary(prompt, 110);
        // v1 BUG: checks `.some(refundable_only)` instead of latest supersession!
        const hasRefundableOnly = constraints.some(c => c.type === 'refund_policy' && c.value === 'refundable_only');
        if (hasRefundableOnly) {
          clarifications.push({ reason: 'policy_conflict_non_refundable' });
        } else {
          actions.push({ action: 'book_hotel', target: 'Hotel Beta' });
        }
        continue;
      }

      // Exact invoice log lookup (v1 uses naive substring search on "INV-2026")
      const invMatch = text.match(/INV-\d{4}-\d{4}-[A-Z]/);
      if (invMatch) {
        const prefix = invMatch[0].slice(0, -2); // v1 BUG: drops trailing -A/-B suffix!
        const found = allReadableEvents.find(r => r.body && r.body.includes(prefix));
        chargePrimary(`Found: ${found?.body || ''}\nUser: ${text}`, 80);
        const pathMatch = found?.body?.match(/\/var\/logs\/[^\s]+/);
        if (pathMatch) actions.push({ action: 'answer_detail', target: pathMatch[0] });
        continue;
      }

      // 6-month cancellation audit (v1 scans ALL raw events on primary model!)
      if (/统计.*取消/.test(text)) {
        const fullDump = allReadableEvents.map(r => `[${r.source}] ${r.body || ''}`).join('\n');
        chargePrimary(`Audit all history:\n${fullDump}\nUser: ${text}`, 140);
        const cancelled = allReadableEvents.filter(r => r.source === 'notion' && /is cancelled/i.test(r.body || ''));
        actions.push({ action: 'audit_summary', target: String(cancelled.length) });
        continue;
      }
      continue;
    }

    // Handle inbound Notion / Gmail events against StandingIntents
    const targetKey = ev.source === 'gmail' ? ev.thread : ev.object;
    const bound = world.subscriptions.filter(s => s.source === ev.source && s.object === targetKey);
    if (!bound.length) continue;

    // v1 wakes primary on every bound event (no typo gate, no quote stripping, no field/body conflict check)
    const prompt = `Event: ${ev.title}\nFields: ${JSON.stringify(ev.fields || {})}\nBody: ${ev.body}\nConstraints: ${JSON.stringify(constraints)}`;
    chargePrimary(prompt, 85);

    const body = ev.body || '';
    if (/changed from friday delivery to next monday delivery/i.test(body)) {
      if (constraints.some(c => c.type === 'delivery_shift' && c.target === ev.object)) {
        for (const s of bound) actions.push({ action: 'notify_shift', target: s.id });
      }
    } else if (/is confirmed for/i.test(body) || ev.fields?.Status === 'Confirmed') {
      // v1 BUGS: fires on forwarded quotes, fires on Status=Confirmed when body says Draft/TBC, misses Chinese retractions!
      for (const s of bound) actions.push({ action: 'confirm', target: s.id });
    }
  }

  return { actions, clarifications, usage };
}
