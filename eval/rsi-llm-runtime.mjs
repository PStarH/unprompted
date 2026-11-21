// Shared RSI / live-model LLM runtime. No secrets are logged or returned.
import { performance } from 'node:perf_hooks';

export const RSI_CLI_FLAGS = Object.freeze([
  '--rsi-mode', '--llm-provider', '--llm-model', '--routing', '--track', '--split',
  '--compare', '--save-baseline', '--import-longmemeval', '--max-external', '--timeout-ms'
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

function textFromDelta(delta) {
  if (delta == null) return '';
  if (typeof delta === 'string') return delta;
  const parts = [];
  for (const key of ['content', 'text', 'output_text', 'reasoning_content']) {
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
  if (!payload || typeof payload !== 'object') return { text: '', usage: null, finishReason: null, error: null };
  if (payload.error) {
    const message = payload.error.message || payload.error.type || 'upstream_error';
    return { text: '', usage: payload.usage || null, finishReason: null, error: String(message) };
  }
  const choice = payload.choices?.[0];
  const anthropicText = typeof payload.content?.[0]?.text === 'string' ? payload.content[0].text : '';
  const text = textFromDelta(choice?.delta) || textFromDelta(choice?.message) || anthropicText;
  return { text, usage: payload.usage || null, finishReason: choice?.finish_reason || payload.stop_reason || null, error: null };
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
  let usage = null;
  let finishReason = null;
  let error = null;
  const take = (event) => {
    if (!event.payload) return;
    const part = summarizeChatPayload(event.payload);
    if (part.text) text += part.text;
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
  return { text, usage, finishReason, error };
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
  stream = process.env.LLM_STREAM === '0' ? false : true
} = {}) {
  const resolvedProvider = provider === 'magpie' ? 'openai' : provider;
  const resolvedKey = resolveLlmApiKey(resolvedProvider, apiKey);
  if (!resolvedKey && resolvedProvider !== 'ollama') {
    throw new Error('Missing API key for provider "' + provider + '". Set OPENAI_API_KEY or ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY.');
  }
  const endpoint = resolveLlmEndpoint(resolvedProvider, baseUrl);
  const usage = { calls: 0, httpAttempts: 0, retries: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, errors: 0, authFailures: 0, totalLatencyMs: 0 };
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
      const err = new Error('HTTP ' + status);
      err.status = status;
      throw err;
    }
    const parsed = useStream ? await readSseResponse(res) : summarizeChatPayload(await res.json());
    if (parsed.error) {
      const err = new Error(parsed.error);
      err.status = /econnreset|socket|bad gateway|overloaded/i.test(parsed.error) ? 502 : 500;
      throw err;
    }
    addUsage(usage, parsed.usage);
    return parsed.text || '';
  }

  async function callModel(systemPrompt, userContent, { jsonMode = true, maxTokens = 2048 } = {}) {
    const t0 = performance.now();
    usage.calls++;
    let lastErr;
    const maxAttempts = Math.max(1, Number(maxRetries) + 1);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      usage.httpAttempts++;
      if (attempt > 0) usage.retries++;
      try {
        const useJsonObject = Boolean(jsonMode) && resolvedProvider !== 'anthropic' && !jsonObjectUnsupported;
        try {
          const text = await once(systemPrompt, userContent, { maxTokens, useJsonObject });
          usage.totalLatencyMs += performance.now() - t0;
          return text;
        } catch (err) {
          if (err?.retryWithoutJsonObject) {
            const text = await once(systemPrompt, userContent, { maxTokens, useJsonObject: false });
            usage.totalLatencyMs += performance.now() - t0;
            return text;
          }
          throw err;
        }
      } catch (err) {
        lastErr = err;
        if (err instanceof LlmAuthError) {
          usage.errors++;
          usage.totalLatencyMs += performance.now() - t0;
          throw err;
        }
        const status = Number(err?.status || 0);
        const retryable = status === 429 || status === 408 || status === 409 || status >= 500 || err?.name === 'TimeoutError' || err?.name === 'AbortError';
        if (!retryable || attempt === maxAttempts - 1) {
          usage.errors++;
          usage.totalLatencyMs += performance.now() - t0;
          const message = sanitizeErrorMessage(err?.message, [resolvedKey]);
          if (retryable) throw new LlmChannelError(message, { status, attempts: attempt + 1 });
          const wrapped = new Error(message);
          wrapped.status = status;
          throw wrapped;
        }
        await sleep(retryDelayMs(attempt));
      }
    }
    usage.errors++;
    usage.totalLatencyMs += performance.now() - t0;
    throw lastErr;
  }

  return { provider, model, endpoint, callModel, usage, get jsonObjectUnsupported() { return jsonObjectUnsupported; } };
}

export function createLlmAdapter(options = {}, { systemPrompt, qaPrompt } = {}) {
  if (!systemPrompt || !qaPrompt) throw new Error('createLlmAdapter requires systemPrompt and qaPrompt');
  const transport = createLlmTransport(options);

  async function route({ event, signals, constraints, history = [] }) {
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
    try {
      const content = await transport.callModel(systemPrompt, userPrompt, { jsonMode: true, maxTokens: Number(process.env.LLM_MAX_TOKENS || 2048) });
      const match = content.match(/\{[\s\S]*\}/);
      const parsed = match ? JSON.parse(match[0]) : {};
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
    } catch (err) {
      if (err instanceof LlmAuthError) throw err;
      return { action: 'silent', urgent: false, targetEntity: null, aliases: [], scopeTag: null, channelScope: null, expiresAtIso: null, reason: 'llm_error:' + sanitizeErrorMessage(err.message, []) };
    }
  }

  async function answerQa({ question, excerpts }) {
    try {
      return await transport.callModel(qaPrompt, JSON.stringify({ question, excerpts }), { jsonMode: false, maxTokens: 1024 });
    } catch (err) {
      if (err instanceof LlmAuthError) throw err;
      return 'INSUFFICIENT_EVIDENCE';
    }
  }

  return { provider: transport.provider, model: transport.model, endpoint: transport.endpoint, route, answerQa, usage: transport.usage };
}
