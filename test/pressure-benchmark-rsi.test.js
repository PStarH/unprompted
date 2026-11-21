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
  LlmAuthError
} from '../eval/pressure-benchmark.mjs';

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
