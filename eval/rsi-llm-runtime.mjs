// Shared RSI / live-model LLM runtime. No secrets are logged or returned.
import { performance } from 'node:perf_hooks';
import {
  LLM_CHANNEL_POLICY_FAIL_CLOSED,
  LLM_CHANNEL_POLICY_RETRY_BACKOFF,
  resolveChannelPolicy,
  buildLlmConfigFingerprint,
  buildLlmRequestHash,
  createCheckpointStore,
  parseRetryAfterMs,
  channelRetryDelayMs,
  defaultNoProgressMs,
  isProviderThrottleText
} from './rsi-llm-checkpoint.mjs';

export {
  LLM_CHANNEL_POLICY_FAIL_CLOSED,
  LLM_CHANNEL_POLICY_RETRY_BACKOFF,
  resolveChannelPolicy,
  buildLlmConfigFingerprint,
  buildLlmRequestHash,
  createCheckpointStore,
  parseRetryAfterMs,
  channelRetryDelayMs,
  defaultNoProgressMs,
  isProviderThrottleText
};

export const RSI_CLI_FLAGS = Object.freeze([
  '--rsi-mode', '--llm-provider', '--llm-model', '--routing', '--track', '--split',
  '--compare', '--save-baseline', '--import-longmemeval', '--max-external', '--timeout-ms',
  '--checkpoint'
]);

export function isRsiCliArgs(args = []) {
  return args.some((a) => RSI_CLI_FLAGS.includes(a.split('=')[0]));
}

export class LlmAuthError extends Error {
  constructor(message, { status = 0 } = {}) {
    super(message);
    this.name = 'LlmAuthError';
    this.status = status;
    this.failClosed = true;
  }
}

export class LlmChannelError extends Error {
  constructor(message, { status = 0, attempts = 0 } = {}) {
    super(message);
    this.name = 'LlmChannelError';
    this.status = status;
    this.attempts = attempts;
  }
}

export class LlmChannelAbortError extends Error {
  constructor(message, { status = 0, consecutive = 0, limit = 0 } = {}) {
    super(message);
    this.name = 'LlmChannelAbortError';
    this.status = status;
    this.consecutive = consecutive;
    this.limit = limit;
    this.failClosed = true;
  }
}

export class LlmChannelPauseError extends Error {
  constructor(message, { status = 0, consecutive = 0, lastSuccessAt = null, elapsedMs = 0 } = {}) {
    super(message);
    this.name = 'LlmChannelPauseError';
    this.status = status;
    this.consecutive = consecutive;
    this.lastSuccessAt = lastSuccessAt;
    this.elapsedMs = elapsedMs;
    this.resumable = true;
  }
}

export function isLlmChannelFailure(err) {
  if (!err) return false;
  if (err instanceof LlmChannelAbortError || err instanceof LlmChannelError || err instanceof LlmChannelPauseError) return true;
  if (err.reasoningBudgetExhausted) return false;
  if (err instanceof LlmAuthError) return false;
  const status = Number(err.status || 0);
  if (status === 429 || status === 408 || status === 409 || status === 499 || status >= 500) return true;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  const msg = String(err.message || '');
  return /econnreset|socket connection was closed|timed?\s*out|timeout|aborted|empty transport|bad gateway|overloaded|too many requests|unexpected eof/i.test(msg);
}

export function sanitizeErrorMessage(message, secrets = []) {
  let text = String(message || 'llm_error');
  for (const secret of secrets) {
    if (secret && text.includes(secret)) text = text.split(secret).join('[redacted]');
  }
  return text.replace(/(Bearer\s+)[A-Za-z0-9._\-]+/ig, 'Bearer [redacted]');
}

export function resolveLlmApiKey(provider, explicit) {
  if (explicit) return explicit;
  if (provider === 'anthropic') {
    return process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.OPENAI_API_KEY || '';
  }
  return process.env.OPENAI_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY || '';
}

export function resolveLlmEndpoint(provider, baseUrl) {
  const raw = String(baseUrl || '').trim();
  const trimmed = raw.replace(/\/+$/, '');
  if (!trimmed) {
    return provider === 'anthropic'
      ? 'https://api.anthropic.com/v1/messages'
      : 'https://api.openai.com/v1/chat/completions';
  }
  if (/\/v1\/(chat\/completions|messages|responses)$/.test(trimmed)) return trimmed;
  if (trimmed.endsWith('/v1')) {
    return provider === 'anthropic' ? `${trimmed}/messages` : `${trimmed}/chat/completions`;
  }
  return provider === 'anthropic' ? `${trimmed}/v1/messages` : `${trimmed}/v1/chat/completions`;
}

export function senderMayReleaseHold(senderRole) {
  return String(senderRole || '').trim().toLowerCase() === 'owner';
}

function collectDeltaField(delta, keys) {
  if (delta == null) return '';
  if (typeof delta === 'string') return keys.includes('content') ? delta : '';
  const parts = [];
  for (const key of keys) {
    const value = delta[key];
    if (typeof value === 'string') parts.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') parts.push(item);
        else if (item && typeof item.text === 'string') parts.push(item.text);
      }
    }
  }
  return parts.join('');
}

function textFromDelta(delta) {
  // Visible completion only. reasoning_content is not the Layer-1 JSON decision.
  return collectDeltaField(delta, ['content', 'text', 'output_text']);
}

function reasoningFromDelta(delta) {
  return collectDeltaField(delta, ['reasoning_content', 'reasoning', 'thinking']);
}

export function isReasoningBudgetExhausted({ error, finishReason, text } = {}) {
  const visible = String(text || '').trim();
  const msg = String(error || '');
  if (/spent on reasoning|cut at its length/i.test(msg)) return true;
  return String(finishReason || '') === 'length' && !visible;
}

export function nextReasoningBudget(current, cap = 16_384) {
  const n = Number(current) || 0;
  const limit = Math.max(n, Number(cap) || 16_384);
  return Math.min(limit, Math.max(n * 2, 8192));
}

export function consumeSseChunk(buffer, onEvent) {
  const parts = buffer.split(/\r?\n/);
  const rest = parts.pop();
  for (const raw of parts) {
    const line = raw.trim();
    if (!line || line.startsWith(':')) continue;
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') {
      onEvent({ done: true });
      continue;
    }
    try { onEvent({ payload: JSON.parse(data) }); }
    catch { onEvent({ unparsed: true, chars: data.length }); }
  }
  return rest;
}

export function summarizeChatPayload(payload) {
  if (!payload || typeof payload !== 'object') return { text: '', reasoningText: '', usage: null, finishReason: null, error: null };
  const choice = payload.choices?.[0];
  const anthropicText = typeof payload.content?.[0]?.text === 'string' ? payload.content[0].text : '';
  const text = textFromDelta(choice?.delta) || textFromDelta(choice?.message) || anthropicText;
  const reasoningText = reasoningFromDelta(choice?.delta) || reasoningFromDelta(choice?.message) || '';
  const finishReason = choice?.finish_reason || payload.stop_reason || null;
  if (payload.error) {
    const message = payload.error.message || payload.error.type || 'upstream_error';
    return { text, reasoningText, usage: payload.usage || null, finishReason, error: String(message) };
  }
  return { text, reasoningText, usage: payload.usage || null, finishReason, error: null };
}

export async function readSseResponse(res) {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const body = await res.text();
    try { return summarizeChatPayload(JSON.parse(body)); }
    catch { return { text: body, usage: null, finishReason: null, error: null }; }
  }
  const dec = new TextDecoder();
  let buffer = '';
  let text = '';
  let reasoningText = '';
  let usage = null;
  let finishReason = null;
  let error = null;
  const take = (event) => {
    if (!event.payload) return;
    const part = summarizeChatPayload(event.payload);
    if (part.text) text += part.text;
    if (part.reasoningText) reasoningText += part.reasoningText;
    if (part.usage) usage = part.usage;
    if (part.finishReason) finishReason = part.finishReason;
    if (part.error) error = part.error;
  };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += dec.decode(value, { stream: true });
    buffer = consumeSseChunk(buffer, take);
  }
  if (buffer.trim()) consumeSseChunk(buffer + '\n', take);
  return { text, reasoningText, usage, finishReason, error };
}

function addUsage(target, usage) {
  if (!usage || typeof usage !== 'object') return;
  target.inputTokens += usage.prompt_tokens || usage.input_tokens || 0;
  target.outputTokens += usage.completion_tokens || usage.output_tokens || 0;
  const reasoning = usage.completion_tokens_details?.reasoning_tokens || usage.output_tokens_details?.reasoning_tokens;
  if (reasoning) target.reasoningTokens = (target.reasoningTokens || 0) + reasoning;
}

function retryDelayMs(attempt) {
  const base = Math.min(8_000, 500 * (2 ** attempt));
  return base + Math.floor(Math.random() * 250);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createLlmTransport({
  provider = 'openai',
  model = process.env.LLM_MODEL || (provider === 'anthropic' ? 'claude-3-5-sonnet-latest' : 'gpt-4o-mini'),
  apiKey,
  baseUrl = process.env.LLM_BASE_URL,
  timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 180_000),
  maxRetries = Number(process.env.LLM_MAX_RETRIES || 3),
  stream = process.env.LLM_STREAM === '0' ? false : true,
  channelPolicy,
  sleep: sleepFn = sleep,
  now: nowFn = () => Date.now(),
  noProgressMs = defaultNoProgressMs(),
  pauseControl = null,
  backoffSchedule = null
} = {}) {
  const resolvedProvider = provider === 'magpie' ? 'openai' : provider;
  const resolvedKey = resolveLlmApiKey(resolvedProvider, apiKey);
  if (!resolvedKey && resolvedProvider !== 'ollama') {
    throw new Error('Missing API key for provider "' + provider + '". Set OPENAI_API_KEY or ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY.');
  }
  const endpoint = resolveLlmEndpoint(resolvedProvider, baseUrl);
  const usage = { calls: 0, httpAttempts: 0, retries: 0, budgetRetries: 0, transportRetries: 0, cacheHits: 0, liveCalls: 0, errors: 0, authFailures: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalLatencyMs: 0 };
  const policy = resolveChannelPolicy(channelPolicy);
  let lastSuccessAt = null;
  const startedAt = nowFn();
  let jsonObjectUnsupported = false;

  async function once(systemPrompt, userContent, { maxTokens, useJsonObject }) {
    const headers = { 'content-type': 'application/json' };
    let payload;
    const useStream = resolvedProvider !== 'anthropic' && stream !== false;
    if (resolvedProvider === 'anthropic') {
      headers['x-api-key'] = resolvedKey;
      headers['anthropic-version'] = '2023-06-01';
      payload = { model, max_tokens: maxTokens, temperature: 0, system: systemPrompt, messages: [{ role: 'user', content: userContent }] };
    } else {
      if (resolvedKey) headers.authorization = 'Bearer ' + resolvedKey;
      payload = {
        model, temperature: 0, max_tokens: maxTokens, stream: useStream,
        messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userContent }]
      };
      if (useJsonObject) payload.response_format = { type: 'json_object' };
    }
    const res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(timeoutMs) });
    const status = res.status;
    if (status === 401 || status === 403) {
      usage.authFailures++;
      throw new LlmAuthError('LLM authentication failed (HTTP ' + status + ')', { status });
    }
    if (useJsonObject && status === 400) {
      const detail = await res.text();
      if (/response_format|json_object|unknown parameter|invalid/i.test(detail)) {
        jsonObjectUnsupported = true;
        const err = new Error('json_object_unsupported');
        err.status = 400;
        err.retryWithoutJsonObject = true;
        throw err;
      }
      const err = new Error('HTTP 400');
      err.status = 400;
      throw err;
    }
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      let message = 'HTTP ' + status;
      try {
        const parsedErr = JSON.parse(detail);
        const raw = parsedErr?.error?.message || parsedErr?.message || parsedErr?.error;
        if (raw) message = typeof raw === 'string' ? raw : JSON.stringify(raw);
      } catch {
        if (detail && detail.length < 400 && !/<html/i.test(detail)) message = 'HTTP ' + status + ': ' + detail;
      }
      const err = new Error(sanitizeErrorMessage(message, [resolvedKey]));
      err.status = status;
      err.retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
      if (isReasoningBudgetExhausted({ error: message })) err.reasoningBudgetExhausted = true;
      throw err;
    }
    const parsed = useStream ? await readSseResponse(res) : summarizeChatPayload(await res.json());
    addUsage(usage, parsed.usage);
    if (isReasoningBudgetExhausted({ error: parsed.error, finishReason: parsed.finishReason, text: parsed.text })) {
      const err = new Error(sanitizeErrorMessage(parsed.error || 'reasoning_budget_exhausted', [resolvedKey]));
      err.status = parsed.error ? (/econnreset|socket|bad gateway|overloaded/i.test(parsed.error) ? 502 : 500) : status;
      err.reasoningBudgetExhausted = true;
      throw err;
    }
    if (parsed.error) {
      const err = new Error(parsed.error);
      err.status = /econnreset|socket|bad gateway|overloaded/i.test(parsed.error) ? 502 : 500;
      throw err;
    }
    return parsed.text || '';
  }

  function shouldPause(nowTs) {
    if (pauseControl?.pauseRequested) return pauseControl.reason || 'pause_requested';
    const anchor = lastSuccessAt == null ? startedAt : lastSuccessAt;
    if (policy === LLM_CHANNEL_POLICY_RETRY_BACKOFF && (nowTs - anchor) >= noProgressMs) {
      return 'no_progress';
    }
    return null;
  }

  async function invokeOnce(systemPrompt, userContent, { budget, jsonMode }) {
    const useJsonObject = Boolean(jsonMode) && resolvedProvider !== 'anthropic' && !jsonObjectUnsupported;
    try {
      return await once(systemPrompt, userContent, { maxTokens: budget, useJsonObject });
    } catch (err) {
      if (err?.retryWithoutJsonObject) {
        return await once(systemPrompt, userContent, { maxTokens: budget, useJsonObject: false });
      }
      throw err;
    }
  }

  async function callModel(systemPrompt, userContent, { jsonMode = true, maxTokens = 2048 } = {}) {
    const t0 = performance.now();
    usage.calls++;
    usage.liveCalls++;
    let lastErr;
    let budget = Number(maxTokens) || 2048;
    const budgetCap = Number(process.env.LLM_MAX_TOKENS_CAP || 16_384);
    let budgetRetries = 0;
    const maxBudgetRetries = Math.max(0, Number(process.env.LLM_BUDGET_RETRIES || 1));
    const maxAttempts = Math.max(1, Number(maxRetries) + 1);
    let transientAttempt = 0;
    let attemptsThisCall = 0;
    const backoffMode = policy === LLM_CHANNEL_POLICY_RETRY_BACKOFF;
    while (true) {
      const pauseReason = shouldPause(nowFn());
      if (pauseReason) {
        usage.errors++;
        usage.totalLatencyMs += performance.now() - t0;
        const elapsed = nowFn() - (lastSuccessAt == null ? startedAt : lastSuccessAt);
        throw new LlmChannelPauseError(
          'Paused after ' + pauseReason + ' (elapsed ' + elapsed + 'ms since last live success)',
          { status: Number(lastErr?.status || 0), consecutive: transientAttempt, lastSuccessAt, elapsedMs: elapsed }
        );
      }
      usage.httpAttempts++;
      attemptsThisCall++;
      if (attemptsThisCall > 1) usage.retries++;
      try {
        const text = await invokeOnce(systemPrompt, userContent, { budget, jsonMode });
        if (isProviderThrottleText(text) && !/"action"\s*:/.test(String(text || ''))) {
          const err = new Error('provider_throttle: ' + String(text || '').slice(0, 160));
          err.status = 429;
          throw err;
        }
        lastSuccessAt = nowFn();
        usage.totalLatencyMs += performance.now() - t0;
        return text;
      } catch (err) {
        lastErr = err;
        if (err instanceof LlmAuthError) {
          usage.errors++;
          usage.totalLatencyMs += performance.now() - t0;
          throw err;
        }
        if (err instanceof LlmChannelPauseError) {
          usage.errors++;
          usage.totalLatencyMs += performance.now() - t0;
          throw err;
        }
        if (err?.reasoningBudgetExhausted && budgetRetries < maxBudgetRetries) {
          budgetRetries++;
          usage.budgetRetries = (usage.budgetRetries || 0) + 1;
          budget = nextReasoningBudget(budget, budgetCap);
          await sleepFn(250);
          continue;
        }
        const status = Number(err?.status || 0);
        const retryable = isLlmChannelFailure(err) && !err?.reasoningBudgetExhausted;
        if (!retryable) {
          usage.errors++;
          usage.totalLatencyMs += performance.now() - t0;
          const message = sanitizeErrorMessage(err?.message, [resolvedKey]);
          const wrapped = new Error(message);
          wrapped.status = status;
          if (err?.reasoningBudgetExhausted) wrapped.reasoningBudgetExhausted = true;
          throw wrapped;
        }
        if (backoffMode) {
          usage.transportRetries = (usage.transportRetries || 0) + 1;
          const delay = channelRetryDelayMs(transientAttempt, { retryAfterMs: Number(err?.retryAfterMs || 0), schedule: backoffSchedule });
          transientAttempt++;
          await sleepFn(delay);
          continue;
        }
        if (transientAttempt === maxAttempts - 1) {
          usage.errors++;
          usage.totalLatencyMs += performance.now() - t0;
          const message = sanitizeErrorMessage(err?.message, [resolvedKey]);
          throw new LlmChannelError(message, { status, attempts: transientAttempt + 1 });
        }
        transientAttempt++;
        await sleepFn(retryDelayMs(transientAttempt - 1));
      }
    }
  }

  return { provider, model, endpoint, callModel, usage, get jsonObjectUnsupported() { return jsonObjectUnsupported; } };
}

export function createLlmAdapter(options = {}, { systemPrompt, qaPrompt } = {}) {
  if (!systemPrompt || !qaPrompt) throw new Error('createLlmAdapter requires systemPrompt and qaPrompt');
  const pauseControl = options.pauseControl || { pauseRequested: false, reason: null };
  const policy = resolveChannelPolicy(options.channelPolicy);
  const maxTokens = Number(options.maxTokens || process.env.LLM_MAX_TOKENS || 2048);
  const timeoutMs = Number(options.timeoutMs || process.env.LLM_TIMEOUT_MS || 180000);
  const transport = createLlmTransport({ ...options, channelPolicy: policy, pauseControl });

  let consecutiveChannelFailures = 0;
  const channelFailLimit = Math.max(1, Number(process.env.LLM_CHANNEL_FAIL_LIMIT || 3));
  const configHash = buildLlmConfigFingerprint({
    model: transport.model,
    provider: transport.provider,
    routing: options.routing || null,
    rsiMode: options.rsiMode || null,
    systemPrompt,
    maxTokens,
    timeoutMs
  });
  let checkpoint = null;
  if (options.checkpointPath) {
    checkpoint = createCheckpointStore(options.checkpointPath, {
      ...options,
      model: transport.model,
      provider: transport.provider,
      maxTokens,
      timeoutMs,
      systemPrompt,
      configHash
    }, { now: options.now });
    if (!checkpoint.compatible) {
      throw new Error('LLM checkpoint is incompatible with the current model/prompt/config fingerprint; refusing to reuse it. Use a new --checkpoint path.');
    }
  }

  function parseDecision(content, event) {
    const match = String(content || '').match(/\{[\s\S]*\}/);
    let parsed = {};
    try { parsed = match ? JSON.parse(match[0]) : {}; } catch { parsed = {}; }
    return {
      action: parsed.action || 'silent',
      urgent: Boolean(parsed.urgent),
      targetEntity: parsed.targetEntity || event.entityKey || null,
      aliases: Array.isArray(parsed.aliases) ? parsed.aliases.map(a => String(a).trim()).filter(Boolean) : [],
      scopeTag: parsed.scopeTag ? String(parsed.scopeTag).toLowerCase().trim() : null,
      channelScope: parsed.channelScope ? String(parsed.channelScope).toLowerCase().trim() : null,
      expiresAtIso: typeof parsed.expiresAtIso === 'string' && Number.isFinite(Date.parse(parsed.expiresAtIso)) ? parsed.expiresAtIso : null,
      reason: parsed.reason || 'llm_routed'
    };
  }

  async function route({ event, signals, constraints, history = [], meta = {} } = {}) {
    const role = typeof event?.senderRole === 'string' && event.senderRole.trim() ? event.senderRole.trim() : null;
    const userPrompt = JSON.stringify({
      source: event.source,
      context: event.context || 'work',
      entityKey: event.entityKey || null,
      senderRole: role,
      at: event.at ? new Date(event.at).toISOString() : (event.providerAt || null),
      signals,
      recentHistory: history.slice(-4).map(h => ({ at: h.at ? new Date(h.at).toISOString() : null, text: String(h.text || '').slice(0, 240) })),
      activeConstraints: (constraints || []).map(c => ({
        id: c.id, effect: c.effect, entityKey: c.entityKey, scopeTag: c.scopeTag || null,
        channelScope: c.channelScope || null, context: c.context || 'work',
        ruleText: c.ruleText, expiresAt: c.expiresAt || null
      })),
      text: String(event.text || '').slice(0, 2000)
    });
    const requestHash = buildLlmRequestHash({
      configHash,
      systemPrompt,
      userPrompt,
      model: transport.model,
      maxTokens,
      jsonMode: true
    });
    if (checkpoint) {
      const hit = checkpoint.get(requestHash);
      if (hit?.decision) {
        transport.usage.cacheHits = (transport.usage.cacheHits || 0) + 1;
        return { ...hit.decision, cached: true, requestHash };
      }
    }
    try {
      const content = await transport.callModel(systemPrompt, userPrompt, { jsonMode: true, maxTokens });
      consecutiveChannelFailures = 0;
      const decision = parseDecision(content, event);
      if (checkpoint) {
        const delta = {
          inputTokens: transport.usage.inputTokens,
          outputTokens: transport.usage.outputTokens,
          reasoningTokens: transport.usage.reasoningTokens
        };
        checkpoint.put(requestHash, {
          scenarioId: meta.scenarioId || null,
          eventId: event?.id || meta.eventId || null,
          eventIndex: meta.eventIndex,
          decision,
          usage: delta
        });
      }
      return { ...decision, cached: false, requestHash };
    } catch (err) {
      if (err instanceof LlmAuthError || err instanceof LlmChannelAbortError || err instanceof LlmChannelPauseError) throw err;
      if (isLlmChannelFailure(err)) {
        // In retry-backoff mode callModel already retried until success or pause, so a
        // channel error here is unexpected. Fail closed rather than scoring it as silent.
        consecutiveChannelFailures++;
        const message = sanitizeErrorMessage(err.message, []);
        if (policy === LLM_CHANNEL_POLICY_RETRY_BACKOFF) {
          throw new LlmChannelPauseError('Channel failure escaped retry loop: ' + message, { status: Number(err.status || 0), consecutive: consecutiveChannelFailures });
        }
        if (consecutiveChannelFailures >= channelFailLimit) {
          throw new LlmChannelAbortError(
            'Stopped after ' + consecutiveChannelFailures + ' consecutive LLM channel failures (limit ' + channelFailLimit + '): ' + message,
            { status: Number(err.status || 0), consecutive: consecutiveChannelFailures, limit: channelFailLimit }
          );
        }
        return { action: 'silent', urgent: false, targetEntity: null, aliases: [], scopeTag: null, channelScope: null, expiresAtIso: null, reason: 'llm_error:' + message, cached: false, requestHash };
      }
      return { action: 'silent', urgent: false, targetEntity: null, aliases: [], scopeTag: null, channelScope: null, expiresAtIso: null, reason: 'llm_error:' + sanitizeErrorMessage(err.message, []), cached: false, requestHash };
    }
  }

  async function answerQa({ question, excerpts }) {
    try {
      return await transport.callModel(qaPrompt, JSON.stringify({ question, excerpts }), { jsonMode: false, maxTokens: 1024 });
    } catch (err) {
      if (err instanceof LlmAuthError || err instanceof LlmChannelAbortError || err instanceof LlmChannelPauseError) throw err;
      return 'INSUFFICIENT_EVIDENCE';
    }
  }

  return {
    provider: transport.provider,
    model: transport.model,
    endpoint: transport.endpoint,
    route,
    answerQa,
    usage: transport.usage,
    configHash,
    checkpoint,
    pauseControl,
    requestPause(reason) { pauseControl.pauseRequested = true; pauseControl.reason = reason || 'pause_requested'; },
    shouldPause() { return Boolean(pauseControl.pauseRequested); },
    channelPolicy: policy
  };
}
