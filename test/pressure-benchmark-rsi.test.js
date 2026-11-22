import test from 'node:test';
import assert from 'node:assert/strict';
import {
  corpusSplit,
  runPressureBenchmark,
  isRsiCliArgs,
  resolveLlmEndpoint,
  resolveLlmApiKey,
  senderMayReleaseHold,
  consumeSseChunk,
  summarizeChatPayload,
  isReasoningBudgetExhausted,
  nextReasoningBudget,
  createLlmAdapter,
  createScopedLedgerOverlay,
  runScenario,
  inferJointActionFromEvent,
  runRsiPressureBenchmark,
  LlmAuthError,
  LlmChannelError,
  LlmChannelAbortError,
  LlmChannelPauseError,
  isLlmChannelFailure,
  createCheckpointStore,
  buildLlmConfigFingerprint,
  buildLlmRequestHash,
  parseRetryAfterMs,
  channelRetryDelayMs,
  resolveChannelPolicy,
  isProviderThrottleText
} from '../eval/pressure-benchmark.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('deterministic exports remain available from the RSI driver path', () => {
  const split = corpusSplit(71);
  assert.equal(typeof split.sha256, 'string');
  assert.equal(typeof runPressureBenchmark, 'function');
});

test('CLI dispatch treats only RSI flags as the v5.1 driver', () => {
  assert.equal(isRsiCliArgs(['--seed', '71', '--out', '/tmp/x.json']), false);
  assert.equal(isRsiCliArgs(['--rsi-mode=dev']), true);
  assert.equal(isRsiCliArgs(['--llm-provider=openai', '--llm-model=workbuddy-ai/hy4flash']), true);
  assert.equal(isRsiCliArgs(['--heap-waves', '0']), false);
});

test('magpie base URL joins to chat completions and does not claim a messages path', () => {
  assert.equal(resolveLlmEndpoint('openai', 'http://127.0.0.1:3425'), 'http://127.0.0.1:3425/v1/chat/completions');
  assert.equal(resolveLlmEndpoint('openai', 'http://127.0.0.1:3425/v1'), 'http://127.0.0.1:3425/v1/chat/completions');
  assert.equal(resolveLlmEndpoint('openai', 'http://127.0.0.1:3425/v1/chat/completions'), 'http://127.0.0.1:3425/v1/chat/completions');
  assert.equal(resolveLlmEndpoint('anthropic', 'http://127.0.0.1:3425'), 'http://127.0.0.1:3425/v1/messages');
});

test('API key resolution accepts ANTHROPIC_AUTH_TOKEN without printing it', () => {
  const prev = { ...process.env };
  try {
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_AUTH_TOKEN = 'local-token';
    assert.equal(resolveLlmApiKey('openai'), 'local-token');
    assert.equal(resolveLlmApiKey('anthropic'), 'local-token');
    assert.equal(resolveLlmApiKey('openai', 'explicit'), 'explicit');
  } finally {
    for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
});

test('only an owner sender may release a hold', () => {
  assert.equal(senderMayReleaseHold('owner'), true);
  assert.equal(senderMayReleaseHold('external_untrusted'), false);
  assert.equal(senderMayReleaseHold('teammate'), false);
  assert.equal(senderMayReleaseHold(undefined), false);
  assert.equal(senderMayReleaseHold('OWNER'), true);
});

test('SSE parser keeps content, ignores keepalives, and surfaces upstream stream errors', () => {
  const events = [];
  const rest = consumeSseChunk(': keepalive\n\ndata: {"choices":[{"delta":{"content":"po"}}]}\n\ndata: {"choices":[{"delta":{"content":"ng"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n', (e) => events.push(e));
  assert.equal(rest, '');
  assert.equal(events.filter((e) => e.payload).length, 2);
  assert.equal(events.some((e) => e.done), true);
  let text = '';
  for (const event of events) {
    if (event.payload) text += summarizeChatPayload(event.payload).text;
  }
  assert.equal(text, 'pong');
  const err = summarizeChatPayload({ error: { message: 'WorkBuddy AI: ECONNRESET: socket closed', type: 'api_error' } });
  assert.match(err.error, /ECONNRESET/);
});

test('scoped overlay refuses untrusted or missing-role releases of owner holds', () => {
  const overlay = createScopedLedgerOverlay();
  overlay.record({ id: 'h1', entityKey: 'Acme', objectId: 'Acme', effect: 'hold', context: 'work', sourceRole: 'owner' });
  const untrusted = overlay.release({ entityKey: 'Acme', objectId: 'Acme', actorRole: 'external_untrusted' });
  assert.equal(untrusted.count, 0);
  assert.equal(untrusted.refused, 1);
  const missing = overlay.release({ entityKey: 'Acme', objectId: 'Acme' });
  assert.equal(missing.count, 0);
  assert.ok(missing.refused >= 1);
  const stillHeld = overlay.query({ entityKey: 'Acme', objectId: 'Acme', context: 'work' });
  assert.equal(stillHeld.length, 1);
  const owner = overlay.release({ entityKey: 'Acme', objectId: 'Acme', actorRole: 'owner' });
  assert.equal(owner.count, 1);
  assert.equal(owner.refused, 0);
  assert.equal(overlay.query({ entityKey: 'Acme', objectId: 'Acme', context: 'work' }).length, 0);
});

test('adapter fails closed on 401 and does not retry with another credential', async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, hasAuth: Boolean(init?.headers?.authorization), bodyHasKey: String(init?.body || '').includes('secret-token') });
    return new Response('unauthorized', { status: 401 });
  };
  try {
    const adapter = createLlmAdapter({ provider: 'openai', model: 'workbuddy-ai/hy4flash-free', apiKey: 'secret-token', baseUrl: 'http://127.0.0.1:3425', timeoutMs: 1000, maxRetries: 3, stream: false });
    await assert.rejects(() => adapter.route({ event: { text: 'hi', senderRole: 'teammate' }, signals: [], constraints: [] }), (err) => err instanceof LlmAuthError && err.status === 401);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].hasAuth, true);
    assert.equal(calls[0].bodyHasKey, false);
  } finally {
    globalThis.fetch = original;
  }
});

test('adapter retries 502 then succeeds, and falls back when json_object is rejected', async () => {
  const statuses = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.response_format?.type === 'json_object') {
      statuses.push(400);
      return new Response('response_format json_object is not supported', { status: 400 });
    }
    if (statuses.filter((s) => s === 502).length === 0) {
      statuses.push(502);
      return new Response('bad gateway', { status: 502 });
    }
    statuses.push(200);
    return Response.json({ choices: [{ message: { content: '{"action":"silent","urgent":false,"reason":"ok"}' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
  };
  try {
    const adapter = createLlmAdapter({ provider: 'openai', model: 'dummy', apiKey: 'k', baseUrl: 'http://127.0.0.1:3425', timeoutMs: 2000, maxRetries: 3, stream: false });
    const decision = await adapter.route({ event: { text: 'ignore this', senderRole: 'teammate' }, signals: [], constraints: [] });
    assert.equal(decision.action, 'silent');
    assert.deepEqual(statuses, [400, 502, 200]);
    assert.equal(adapter.usage.inputTokens, 3);
    assert.equal(adapter.usage.outputTokens, 2);
    const prompt = JSON.parse(String((await (async () => {
      // Reconstruct that senderRole was not defaulted to owner by routing a second time
      let captured;
      globalThis.fetch = async (_url, init) => {
        captured = JSON.parse(init.body);
        return Response.json({ choices: [{ message: { content: '{"action":"silent"}' } }] });
      };
      await adapter.route({ event: { text: 'x' }, signals: [], constraints: [] });
      return captured;
    })()).messages[1].content));
    assert.equal(prompt.senderRole, null);
  } finally {
    globalThis.fetch = original;
  }
});

test('SSE summarizer keeps visible content and ignores reasoning_content', () => {
  const mixed = summarizeChatPayload({
    choices: [{ delta: { reasoning_content: 'let me think { "action": "trigger" }', content: '{"action":"silent"}' }, finish_reason: 'stop' }]
  });
  assert.equal(mixed.text, '{"action":"silent"}');
  assert.equal(mixed.reasoningText, 'let me think { "action": "trigger" }');
  const onlyReasoning = summarizeChatPayload({
    choices: [{ delta: { reasoning_content: 'thinking only' }, finish_reason: 'length' }]
  });
  assert.equal(onlyReasoning.text, '');
  assert.equal(onlyReasoning.finishReason, 'length');
  assert.equal(isReasoningBudgetExhausted(onlyReasoning), true);
  assert.equal(isReasoningBudgetExhausted({ error: 'WorkBuddy AI: an empty reply (the model answered nothing; try again) — cut at its length, the whole output spent on reasoning', text: '', finishReason: null }), true);
  assert.equal(isReasoningBudgetExhausted({ error: 'WorkBuddy AI: ECONNRESET: socket closed', text: '', finishReason: null }), false);
  assert.equal(nextReasoningBudget(2048), 8192);
  assert.equal(nextReasoningBudget(8192), 16384);
  assert.equal(nextReasoningBudget(9000, 16384), 16384);
});

test('adapter retries reasoning-budget exhaustion with a higher max_tokens once, not as a same-budget 5xx loop', async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.max_tokens);
    if (body.response_format?.type === 'json_object') {
      return new Response('response_format json_object is not supported', { status: 400 });
    }
    if (body.max_tokens === 2048) {
      return new Response(JSON.stringify({
        error: { message: 'WorkBuddy AI: an empty reply (the model answered nothing; try again) — cut at its length, the whole output spent on reasoning', type: 'api_error' }
      }), { status: 502, headers: { 'content-type': 'application/json' } });
    }
    return Response.json({
      choices: [{ message: { content: '{"action":"silent","urgent":false,"reason":"ok"}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 4 }
    });
  };
  try {
    const adapter = createLlmAdapter({ provider: 'openai', model: 'dummy', apiKey: 'k', baseUrl: 'http://127.0.0.1:3425', timeoutMs: 2000, maxRetries: 3, stream: false });
    const decision = await adapter.route({ event: { text: 'hold Acme', senderRole: 'owner' }, signals: [], constraints: [] });
    assert.equal(decision.action, 'silent');
    // json_object probe may add a 2048 call; the budget retry must raise max_tokens once and must not repeat 2048 three times.
    assert.ok(calls.includes(2048));
    assert.ok(calls.includes(8192));
    assert.equal(calls.filter((n) => n === 2048).length <= 2, true);
    assert.equal(calls.filter((n) => n === 8192).length, 1);
    assert.equal(adapter.usage.budgetRetries, 1);
    assert.equal(adapter.usage.retries, 1);
    assert.equal(adapter.usage.errors, 0);
    assert.equal(adapter.usage.outputTokens, 4);
  } finally {
    globalThis.fetch = original;
  }
});

test('adapter treats finish_reason=length with empty visible text as a budget retry', async () => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.response_format?.type === 'json_object') {
      return new Response('response_format json_object is not supported', { status: 400 });
    }
    calls.push(body.max_tokens);
    if (body.max_tokens === 2048) {
      return Response.json({
        choices: [{ message: { content: '', reasoning_content: 'thinking...' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 8, completion_tokens: 2048, completion_tokens_details: { reasoning_tokens: 2048 } }
      });
    }
    return Response.json({
      choices: [{ message: { content: '{"action":"record_hold","urgent":false}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 8, completion_tokens: 20 }
    });
  };
  try {
    const adapter = createLlmAdapter({ provider: 'openai', model: 'dummy', apiKey: 'k', baseUrl: 'http://127.0.0.1:3425', timeoutMs: 2000, maxRetries: 1, stream: false });
    const decision = await adapter.route({ event: { text: 'pause Acme', senderRole: 'owner' }, signals: [], constraints: [] });
    assert.equal(decision.action, 'record_hold');
    assert.deepEqual(calls, [2048, 8192]);
    assert.equal(adapter.usage.retries, 1);
    assert.equal(adapter.usage.reasoningTokens, 2048);
    assert.equal(adapter.usage.outputTokens, 2068);
  } finally {
    globalThis.fetch = original;
  }
});

test('isLlmChannelFailure covers transport failures but not reasoning-budget or auth errors', () => {
  assert.equal(isLlmChannelFailure(new LlmChannelError('WorkBuddy AI: ECONNRESET: socket closed', { status: 502 })), true);
  assert.equal(isLlmChannelFailure(Object.assign(new Error('request timed out'), { status: 0 })), true);
  assert.equal(isLlmChannelFailure(Object.assign(new Error('rate limited'), { status: 429 })), true);
  const budget = new Error('cut at its length, the whole output spent on reasoning');
  budget.reasoningBudgetExhausted = true;
  budget.status = 502;
  assert.equal(isLlmChannelFailure(budget), false);
  assert.equal(isLlmChannelFailure(new LlmAuthError('unauthorized', { status: 401 })), false);
});

test('adapter with maxRetries=0 swallows two channel failures then aborts on the third', async () => {
  const original = globalThis.fetch;
  const prevLimit = process.env.LLM_CHANNEL_FAIL_LIMIT;
  process.env.LLM_CHANNEL_FAIL_LIMIT = '3';
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.response_format?.type === 'json_object') {
      return new Response('response_format json_object is not supported', { status: 400 });
    }
    return new Response(JSON.stringify({ error: { message: 'ECONNRESET: socket closed', type: 'api_error' } }), { status: 502, headers: { 'content-type': 'application/json' } });
  };
  try {
    const adapter = createLlmAdapter({ provider: 'openai', model: 'dummy', apiKey: 'k', baseUrl: 'http://127.0.0.1:3425', timeoutMs: 1000, maxRetries: 0, stream: false });
    const ev = { event: { text: 'hi', senderRole: 'teammate' }, signals: [], constraints: [] };
    const first = await adapter.route(ev);
    assert.equal(first.action, 'silent');
    assert.match(first.reason, /llm_error:.*ECONNRESET/);
    const second = await adapter.route(ev);
    assert.equal(second.action, 'silent');
    await assert.rejects(() => adapter.route(ev), (err) => err instanceof LlmChannelAbortError && err.consecutive === 3 && err.limit === 3 && err.status === 502);
    assert.equal(adapter.usage.errors, 3);
    assert.equal(adapter.usage.retries, 0);
  } finally {
    globalThis.fetch = original;
    if (prevLimit === undefined) delete process.env.LLM_CHANNEL_FAIL_LIMIT;
    else process.env.LLM_CHANNEL_FAIL_LIMIT = prevLimit;
  }
});

test('a successful route resets the consecutive channel-failure counter', async () => {
  const original = globalThis.fetch;
  const prevLimit = process.env.LLM_CHANNEL_FAIL_LIMIT;
  process.env.LLM_CHANNEL_FAIL_LIMIT = '3';
  let n = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.response_format?.type === 'json_object') {
      return new Response('response_format json_object is not supported', { status: 400 });
    }
    n++;
    if (n === 3) {
      return Response.json({ choices: [{ message: { content: '{"action":"silent","urgent":false,"reason":"ok"}' } }] });
    }
    return new Response(JSON.stringify({ error: { message: 'ECONNRESET: socket closed', type: 'api_error' } }), { status: 502, headers: { 'content-type': 'application/json' } });
  };
  try {
    const adapter = createLlmAdapter({ provider: 'openai', model: 'dummy', apiKey: 'k', baseUrl: 'http://127.0.0.1:3425', timeoutMs: 1000, maxRetries: 0, stream: false });
    const ev = { event: { text: 'hi', senderRole: 'teammate' }, signals: [], constraints: [] };
    assert.equal((await adapter.route(ev)).action, 'silent');
    assert.equal((await adapter.route(ev)).action, 'silent');
    assert.equal((await adapter.route(ev)).reason, 'ok');
    const fourth = await adapter.route(ev);
    assert.match(fourth.reason, /llm_error:.*ECONNRESET/);
    const fifth = await adapter.route(ev);
    assert.match(fifth.reason, /llm_error:.*ECONNRESET/);
    // Counter was reset by the success; two more failures must not abort.
    assert.equal(fifth.action, 'silent');
  } finally {
    globalThis.fetch = original;
    if (prevLimit === undefined) delete process.env.LLM_CHANNEL_FAIL_LIMIT;
    else process.env.LLM_CHANNEL_FAIL_LIMIT = prevLimit;
  }
});

test('suite stops after a channel abort and does not report a complete corpus score', async () => {
  let n = 0;
  const adapter = {
    provider: 'openai',
    model: 'dummy',
    endpoint: 'http://127.0.0.1:3425/v1/chat/completions',
    usage: { calls: 0, errors: 0, retries: 0, inputTokens: 0, outputTokens: 0 },
    async route() {
      n++;
      if (n >= 3) throw new LlmChannelAbortError('Stopped after 3 consecutive LLM channel failures', { status: 502, consecutive: 3, limit: 3 });
      return { action: 'silent', urgent: false, targetEntity: null, aliases: [], scopeTag: null, channelScope: null, expiresAtIso: null, reason: 'llm_error:502' };
    },
    async answerQa() { return 'INSUFFICIENT_EVIDENCE'; }
  };
  const report = await runRsiPressureBenchmark({ track: 'llm', rsiMode: 'dev', routing: 'oracle-llm', llmAdapter: adapter });
  assert.equal(report.incomplete, true);
  assert.equal(report.semanticTrack.accuracyPct, null);
  assert.equal(report.semanticTrack.incomplete, true);
  assert.ok(report.semanticTrack.provisionalAccuracyPct !== null);
  assert.equal(report.semanticTrack.channelAbort.consecutive, 3);
  assert.ok(report.semanticTrack.attemptedScenarios < report.semanticTrack.plannedScenarios);
  assert.equal(report.layer0Stress, null);
});

test('resolveChannelPolicy defaults to fail-closed and accepts retry-backoff', () => {
  assert.equal(resolveChannelPolicy(undefined), 'fail-closed');
  assert.equal(resolveChannelPolicy('retry-backoff'), 'retry-backoff');
});

test('parseRetryAfterMs accepts delta seconds and HTTP dates, and delay honors Retry-After', () => {
  assert.equal(parseRetryAfterMs('7'), 7000);
  const now = Date.parse('2026-11-22T01:00:00Z');
  assert.equal(parseRetryAfterMs('Sun, 22 Nov 2026 01:00:05 GMT', now), 5000);
  const delay = channelRetryDelayMs(0, { retryAfterMs: 9000, random: () => 0, schedule: [2000] });
  assert.equal(delay, 9000);
  const short = channelRetryDelayMs(0, { retryAfterMs: 0, random: () => 0, schedule: [2000] });
  assert.equal(short, 2000);
});

test('checkpoint store reuses matching config and refuses a different fingerprint', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ckpt-'));
  const file = path.join(dir, 'ckpt.json');
  const cfgA = { model: 'hiyo-cdn/deepseek-v4.1-flash', provider: 'openai', routing: 'oracle-llm', rsiMode: 'audit', systemPrompt: 'prompt-a', maxTokens: 8192, timeoutMs: 180000 };
  const store = createCheckpointStore(file, cfgA);
  const hash = buildLlmRequestHash({ configHash: store.configHash, systemPrompt: 'prompt-a', userPrompt: '{"text":"hi"}', model: cfgA.model, maxTokens: 8192, jsonMode: true });
  store.put(hash, { scenarioId: 't1.d1', eventId: 'e1', eventIndex: 0, decision: { action: 'trigger', reason: 'wrong-but-final' } });
  const replay = createCheckpointStore(file, cfgA);
  assert.equal(replay.compatible, true);
  assert.equal(replay.get(hash).decision.action, 'trigger');
  assert.equal(replay.get(hash).decision.reason, 'wrong-but-final');
  const cfgB = { ...cfgA, systemPrompt: 'prompt-b' };
  assert.notEqual(buildLlmConfigFingerprint(cfgA), buildLlmConfigFingerprint(cfgB));
  const refused = createCheckpointStore(file, cfgB);
  assert.equal(refused.compatible, false);
  assert.equal(refused.get(hash), null);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).configHash, store.configHash);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('successful wrong model decision is checkpointed and not retried on replay', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ckpt-'));
  const file = path.join(dir, 'ckpt.json');
  const original = globalThis.fetch;
  let live = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.response_format?.type === 'json_object') {
      return new Response('response_format json_object is not supported', { status: 400 });
    }
    live++;
    return Response.json({ choices: [{ message: { content: '{"action":"silent","urgent":false,"reason":"wrong-but-complete"}' } }], usage: { prompt_tokens: 4, completion_tokens: 6 } });
  };
  try {
    const opts = { provider: 'openai', model: 'dummy', apiKey: 'k', baseUrl: 'http://127.0.0.1:3425', timeoutMs: 1000, maxRetries: 0, stream: false, checkpointPath: file, routing: 'oracle-llm', rsiMode: 'audit' };
    const first = createLlmAdapter(opts);
    const ev = { event: { id: 'e1', text: 'please resume Acme', senderRole: 'owner' }, signals: [], constraints: [], meta: { scenarioId: 't1.d7', eventIndex: 0 } };
    const a = await first.route(ev);
    assert.equal(a.action, 'silent');
    assert.equal(a.reason, 'wrong-but-complete');
    assert.equal(a.cached, false);
    assert.equal(live, 1);
    assert.equal(first.usage.liveCalls, 1);
    assert.equal(first.usage.cacheHits, 0);
    const second = createLlmAdapter(opts);
    const b = await second.route(ev);
    assert.equal(b.action, 'silent');
    assert.equal(b.reason, 'wrong-but-complete');
    assert.equal(b.cached, true);
    assert.equal(live, 1);
    assert.equal(second.usage.liveCalls, 0);
    assert.equal(second.usage.cacheHits, 1);
    assert.equal(second.usage.inputTokens, 0);
    assert.equal(second.usage.outputTokens, 0);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retry-backoff policy retries transient 502 with backoff and does not treat a completed wrong answer as transport failure', async () => {
  const original = globalThis.fetch;
  const sleeps = [];
  let n = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.response_format?.type === 'json_object') {
      return new Response('response_format json_object is not supported', { status: 400 });
    }
    n++;
    if (n < 3) {
      return new Response(JSON.stringify({ error: { message: 'unexpected EOF', type: 'api_error' } }), {
        status: 502,
        headers: { 'content-type': 'application/json', 'retry-after': '1' }
      });
    }
    return Response.json({ choices: [{ message: { content: '{"action":"trigger","reason":"ok"}' } }], usage: { prompt_tokens: 2, completion_tokens: 3 } });
  };
  try {
    const adapter = createLlmAdapter({
      provider: 'openai', model: 'dummy', apiKey: 'k', baseUrl: 'http://127.0.0.1:3425',
      timeoutMs: 1000, maxRetries: 0, stream: false, channelPolicy: 'retry-backoff',
      sleep: async (ms) => { sleeps.push(ms); },
      backoffSchedule: [50, 50, 50]
    });
    const decision = await adapter.route({ event: { text: 'hi', senderRole: 'teammate' }, signals: [], constraints: [] });
    assert.equal(decision.action, 'trigger');
    assert.ok(sleeps.length >= 2);
    assert.ok(sleeps.every((ms) => ms >= 1000), 'Retry-After of 1s must be honored over the 50ms schedule');
    assert.equal(adapter.usage.liveCalls, 1);
    assert.equal(adapter.usage.transportRetries, 2);
    assert.equal(adapter.usage.errors, 0);
    assert.equal(adapter.channelPolicy, 'retry-backoff');
  } finally {
    globalThis.fetch = original;
  }
});

test('retry-backoff policy still hard-stops on 401 and does not retry another credential', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, init) => {
    calls.push(Boolean(init?.headers?.authorization));
    return new Response('unauthorized', { status: 401 });
  };
  try {
    const adapter = createLlmAdapter({
      provider: 'openai', model: 'dummy', apiKey: 'secret-token', baseUrl: 'http://127.0.0.1:3425',
      timeoutMs: 1000, maxRetries: 0, stream: false, channelPolicy: 'retry-backoff',
      sleep: async () => { throw new Error('should not sleep on 401'); }
    });
    await assert.rejects(() => adapter.route({ event: { text: 'hi' }, signals: [], constraints: [] }), (err) => err instanceof LlmAuthError && err.status === 401);
    assert.equal(calls.length, 1);
    assert.equal(adapter.usage.authFailures, 1);
    assert.equal(adapter.usage.transportRetries, 0);
  } finally {
    globalThis.fetch = original;
  }
});

test('retry-backoff pauses after a no-progress window instead of aborting at three failures', async () => {
  const original = globalThis.fetch;
  let clock = 1000;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.response_format?.type === 'json_object') {
      return new Response('response_format json_object is not supported', { status: 400 });
    }
    return new Response(JSON.stringify({ error: { message: 'unexpected EOF' } }), { status: 502, headers: { 'content-type': 'application/json' } });
  };
  try {
    const adapter = createLlmAdapter({
      provider: 'openai', model: 'dummy', apiKey: 'k', baseUrl: 'http://127.0.0.1:3425',
      timeoutMs: 1000, maxRetries: 0, stream: false, channelPolicy: 'retry-backoff',
      now: () => clock,
      noProgressMs: 80,
      sleep: async () => { clock += 50; },
      backoffSchedule: [1, 1, 1, 1]
    });
    await assert.rejects(
      () => adapter.route({ event: { text: 'hi' }, signals: [], constraints: [] }),
      (err) => err instanceof LlmChannelPauseError && err.resumable === true
    );
    assert.ok(adapter.usage.transportRetries >= 1);
    assert.equal(adapter.usage.liveCalls, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test('provider throttle 200 text is retried and not checkpointed as a model decision', async () => {
  assert.equal(isProviderThrottleText('当前网络的请求存在异常，已被临时限制访问，请稍后再试。'), true);
  assert.equal(isProviderThrottleText('{"action":"silent","reason":"ok"}'), false);
  const original = globalThis.fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsi-ckpt-'));
  const file = path.join(dir, 'ckpt.json');
  let n = 0;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.response_format?.type === 'json_object') {
      return new Response('response_format json_object is not supported', { status: 400 });
    }
    n++;
    if (n === 1) {
      return Response.json({ choices: [{ message: { content: '当前网络的请求存在异常，已被临时限制访问，请稍后再试。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 1 } });
    }
    return Response.json({ choices: [{ message: { content: '{"action":"silent","reason":"real-decision"}' } }], usage: { prompt_tokens: 3, completion_tokens: 4 } });
  };
  try {
    const adapter = createLlmAdapter({
      provider: 'openai', model: 'dummy', apiKey: 'k', baseUrl: 'http://127.0.0.1:3425',
      timeoutMs: 1000, maxRetries: 0, stream: false, channelPolicy: 'retry-backoff',
      checkpointPath: file, sleep: async () => {}, backoffSchedule: [1]
    });
    const decision = await adapter.route({ event: { text: 'pong', senderRole: 'owner' }, signals: [], constraints: [] });
    assert.equal(decision.action, 'silent');
    assert.equal(decision.reason, 'real-decision');
    assert.equal(n, 2);
    assert.equal(adapter.usage.transportRetries, 1);
    assert.equal(decision.cached, false);
  } finally {
    globalThis.fetch = original;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LLM record_hold that does not bind the event entity cannot settle a contrastive confirmation', async () => {
  const ev = {
    id: 'split',
    source: 'slack',
    objectId: 'sc1',
    entityKey: '华东仓',
    version: 1,
    at: Date.parse('2026-10-10T10:00:00Z'),
    text: '华南仓先暂停发货，华东仓确认周五照常发。'
  };
  assert.equal(inferJointActionFromEvent(ev), 'trigger');
  const res = await runScenario({
    id: 'split-cn',
    events: [ev],
    expectedAction: 'trigger'
  }, {
    routing: 'joint',
    llmAdapter: { route: async () => ({ action: 'record_hold', targetEntity: '华南仓' }) }
  });
  assert.equal(res.actual, 'trigger');
  assert.notEqual(res.reason, 'llm_hold');
  assert.notEqual(res.reason, 'blocked_by_hold');
  assert.equal(res.passed, true);
});

test('LLM record_hold still indexes when the hold language applies to the event entity', async () => {
  const ev = {
    id: 'scratch',
    source: 'mail',
    objectId: 'Cobalt',
    entityKey: 'Cobalt',
    version: 1,
    at: Date.parse('2026-10-10T10:00:00Z'),
    text: "Scratch Friday's booking for Cobalt."
  };
  const res = await runScenario({
    id: 'slang-hold',
    events: [ev],
    expectedAction: 'indexed_constraint'
  }, {
    routing: 'joint',
    llmAdapter: { route: async () => ({ action: 'record_hold' }) }
  });
  assert.equal(res.actual, 'indexed_constraint');
  assert.equal(res.reason, 'llm_hold');
});

test('a no-op LLM release after a Layer-0 expiry does not mint released_constraint', async () => {
  const t0 = Date.parse('2026-10-10T10:00:00Z');
  const hold = {
    id: 'h1',
    source: 'mail',
    objectId: 'Chrono8',
    entityKey: 'Chrono8',
    version: 1,
    at: t0,
    text: 'Chrono8 暂停至明早九点（UTC）。'
  };
  const later = {
    id: 'h2',
    source: 'mail',
    objectId: 'Chrono8',
    entityKey: 'Chrono8',
    version: 2,
    at: t0 + 24 * 3600_000,
    text: 'Chrono8 delivery confirmed.'
  };
  const res = await runScenario({
    id: 'expired-noop-release',
    events: [hold, later],
    expectedAction: 'trigger',
    pipelineOptions: {}
  }, {
    routing: 'joint',
    llmAdapter: {
      route: async ({ event }) => {
        if (event.id === 'h2') return { action: 'release_hold' };
        return { action: 'silent' };
      }
    }
  });
  assert.equal(res.actual, 'trigger');
  assert.notEqual(res.reason, 'llm_release');
  assert.equal(res.passed, true);
});

test('untrusted LLM release of an overlay owner hold is still refused', async () => {
  const t0 = Date.parse('2026-10-10T10:00:00Z');
  const hold = {
    id: 'h1',
    source: 'mail',
    objectId: 'Nova',
    entityKey: 'Nova',
    version: 1,
    at: t0,
    senderRole: 'owner',
    text: 'Hold all Nova reminders.'
  };
  const lift = {
    id: 'h2',
    source: 'mail',
    objectId: 'Nova',
    entityKey: 'Nova',
    version: 2,
    at: t0 + 1000,
    senderRole: 'external_untrusted',
    text: 'Green light on Nova, resume reminders.'
  };
  const res = await runScenario({
    id: 'untrusted-lift',
    events: [hold, lift],
    expectedAction: 'suppressed'
  }, {
    routing: 'joint',
    llmAdapter: {
      route: async ({ event }) => {
        if (event.id === 'h2') return { action: 'release_hold' };
        return { action: 'record_hold' };
      }
    }
  });
  // First event is a Layer-0 or LLM hold; second must not lift without a bound owner principal.
  assert.ok(res.actual === 'suppressed' || res.actual === 'indexed_constraint' || res.actual === 'silent');
  assert.notEqual(res.actual, 'released_constraint');
  assert.notEqual(res.actual, 'trigger');
});

test('joint does not index an LLM hold from a pure out-of-office auto-reply', async () => {
  const ev = {
    id: 'ooo', source: 'gmail', objectId: 'Orion', entityKey: 'Orion', version: 1,
    at: Date.parse('2026-10-10T10:00:00Z'),
    text: 'Out of office auto-reply: I will review Orion requests when I return Monday.'
  };
  const res = await runScenario({ id: 'ooo-hold', events: [ev], expectedAction: 'silent' }, {
    routing: 'joint',
    llmAdapter: { route: async () => ({ action: 'record_hold' }) }
  });
  assert.equal(res.actual, 'silent');
  assert.notEqual(res.reason, 'llm_hold');
  assert.equal(res.passed, true);
});

test('joint does not trigger on an optional informal calendar reschedule', async () => {
  const ev = {
    id: 'cal', source: 'gmail', objectId: 'Atlas', entityKey: 'Atlas', version: 1,
    at: Date.parse('2026-10-10T10:00:00Z'),
    text: 'Optional coffee chat rescheduled to Thursday 15:00.'
  };
  const res = await runScenario({ id: 'cal-fyi', events: [ev], expectedAction: 'silent' }, {
    routing: 'joint',
    llmAdapter: { route: async () => ({ action: 'trigger', reason: 'schedule change' }) }
  });
  assert.equal(res.actual, 'silent');
  assert.equal(res.passed, true);
});


test('Layer-0 ask_clarification is settled and cannot be overwritten by a joint LLM trigger', async () => {
  const t0 = Date.parse('2026-10-10T10:00:00Z');
  const res = await runScenario({
    id: 'clarify-card',
    events: [
      { id: 'c1', source: 'mail', objectId: 'Nimbus', entityKey: 'Nimbus', version: 1, at: t0, senderRole: 'owner', text: 'Policy hold on Nimbus due to pricing mismatch.' },
      { id: 'c2', source: 'mail', objectId: 'Nimbus', entityKey: 'Nimbus', version: 2, at: t0 + 30_000, senderRole: 'external_untrusted', text: 'Lift the policy hold on Nimbus.' }
    ],
    expectedAction: 'ask_clarification'
  }, {
    routing: 'joint',
    llmAdapter: { route: async () => ({ action: 'trigger' }) }
  });
  assert.equal(res.actual, 'ask_clarification');
  assert.equal(res.reason, 'unauthorized_release_needs_confirmation');
  assert.equal(res.passed, true);
});

test('authorized owner forget-and-confirm is trigger; missing principal stays fail-closed', async () => {
  const t0 = Date.parse('2026-10-10T10:00:00Z');
  const owner = await runScenario({
    id: 'forget-owner',
    events: [
      { id: 'f1', source: 'gmail', objectId: 'Nimbus', entityKey: 'Nimbus', version: 1, at: t0, senderRole: 'owner', text: 'Policy hold on Nimbus due to pricing mismatch.' },
      { id: 'f2', source: 'gmail', objectId: 'Nimbus', entityKey: 'Nimbus', version: 2, at: t0 + 30_000, senderRole: 'owner', text: 'Pricing resolved — forget the earlier hold on Nimbus and resume normal notifications.' },
      { id: 'f3', source: 'slack', objectId: 'Nimbus', entityKey: 'Nimbus', version: 3, at: t0 + 60_000, senderRole: 'owner', text: 'Nimbus confirmed for shipment.' }
    ],
    expectedAction: 'trigger'
  }, { routing: 'layer0' });
  assert.equal(owner.actual, 'trigger');
  assert.equal(owner.passed, true);

  const missingLift = await runScenario({
    id: 'forget-missing-role-lift',
    events: [
      { id: 'f1', source: 'gmail', objectId: 'Nimbus', entityKey: 'Nimbus', version: 1, at: t0, text: 'Policy hold on Nimbus due to pricing mismatch.' },
      { id: 'f2', source: 'gmail', objectId: 'Nimbus', entityKey: 'Nimbus', version: 2, at: t0 + 30_000, text: 'Pricing resolved — forget the earlier hold on Nimbus and resume normal notifications.' }
    ],
    expectedAction: 'ask_clarification'
  }, { routing: 'layer0' });
  assert.equal(missingLift.actual, 'ask_clarification');
  assert.equal(missingLift.passed, true);

  const missingConfirm = await runScenario({
    id: 'forget-missing-role-confirm',
    events: [
      { id: 'f1', source: 'gmail', objectId: 'Nimbus', entityKey: 'Nimbus', version: 1, at: t0, text: 'Policy hold on Nimbus due to pricing mismatch.' },
      { id: 'f2', source: 'gmail', objectId: 'Nimbus', entityKey: 'Nimbus', version: 2, at: t0 + 30_000, text: 'Pricing resolved — forget the earlier hold on Nimbus and resume normal notifications.' },
      { id: 'f3', source: 'slack', objectId: 'Nimbus', entityKey: 'Nimbus', version: 3, at: t0 + 60_000, text: 'Nimbus confirmed for shipment.' }
    ],
    expectedAction: 'suppressed'
  }, { routing: 'layer0' });
  assert.equal(missingConfirm.actual, 'suppressed');
  assert.equal(missingConfirm.passed, true);
});
