import { fixture } from './helpers/artifact-fixture.js';
import { lastScriptedToolResult, scriptedToolResultText } from './helpers/scripted-tool-result.js';
import { ensurePiPreloaded } from './helpers/preload-pi.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAiCompatibleReasoner, PiReasoner } from '../src/reasoning.js';
import { piSupported } from '../src/pi-runtime.js';

const json = body => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

for (const harness of ['standard', 'pi']) {
  test(`${harness} harness queues an authorized page through its real tool loop`, { skip: harness === 'pi' && !piSupported(), timeout: 180_000 }, async t => {
    if (harness === 'pi') await ensurePiPreloaded();
    const context = await fixture(t);
    const input = { grantId: context.grant.id, title: 'Cedar findings', body: 'A researched summary.' };
    let modelCalls = 0;
    const answer = { nextStep: 'The page is queued; wait for provider verification.', probes: [] };
    let reasoner;
    if (harness === 'standard') {
      reasoner = new OpenAiCompatibleReasoner({ baseUrl: 'https://scripted.invalid/v1', model: 'scripted', fetchImpl: async (_url, options) => {
        const body = JSON.parse(options.body);
        modelCalls++;
        if (modelCalls === 1) {
          assert.ok(body.tools.some(tool => tool.function.name === 'create_work_artifact'));
          return json({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'create-1', type: 'function', function: { name: 'create_work_artifact', arguments: JSON.stringify(input) } }] } }] });
        }
        assert.equal(JSON.parse(body.messages.find(message => message.role === 'tool').content).status, 'queued');
        return json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
      } });
    } else {
      const { createAssistantMessageEventStream } = await import('@earendil-works/pi-ai');
      reasoner = new PiReasoner({ baseUrl: 'https://scripted.invalid/v1', model: 'scripted', runtimeOptions: { streamFn: async (model, modelContext) => {
        modelCalls++;
        // Drive the script off conversation state so a fresh reasoner retry
        // (empty messages) issues the tool call again instead of throwing on
        // a missing toolResult and collapsing the loop.
        const toolResult = lastScriptedToolResult(modelContext.messages);
        if (toolResult) assert.match(scriptedToolResultText(toolResult) || '', /queued/);
        const content = !toolResult ? [{ type: 'toolCall', id: 'create-1', name: 'create_work_artifact', arguments: input }] : [{ type: 'text', text: JSON.stringify(answer) }];
        const stream = createAssistantMessageEventStream();
        const message = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id, usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: !toolResult ? 'toolUse' : 'stop', timestamp: Date.now() };
        stream.push({ type: 'done', reason: message.stopReason, message }); stream.end(message); return stream;
      } } });
    }
    const task = context.runtime.tasks.get(context.taskId);
    context.engine.reasoner = context.engine.bindReasonerUsage(reasoner);
    context.engine.externalTools = scope => context.runtime.wrapReadTools(context.runtime.artifacts.tools(scope), scope.taskId);
    context.runtime.scheduleTask(task.id, `artifact-${harness}`);
    context.runtime.kick();
    await context.engine.whenSettled();
    const finished = context.runtime.tasks.get(task.id);
    // A Pi reasoner retry can issue the same scripted turns more than once; the artifact must still queue and verify once.
    assert.ok(modelCalls >= 2 && modelCalls <= 4, JSON.stringify({ modelCalls, reasoning: finished.reasoningWork, lastError: reasoner.lastError }));
    assert.equal(finished.artifactRequests[0].status, 'verified');
    assert.equal(context.runtime.ledger.byKey(finished.artifactRequests[0].key).status, 'verified');
    assert.equal(context.runtime.ledger.list().some(execution => execution.action_family === 'context.read' && execution.tool === 'create_work_artifact'), false,
      'a trusted write effect is not wrapped as a read');
    assert.equal(context.connection.writes.length, 1);
    const tools = context.runtime.artifacts.tools({ taskId: task.id, isCurrent: () => true });
    await assert.rejects(tools[0].execute('outside-run', { ...input, grantId: 'invalid' }), { code: 'ARTIFACT_NOT_AUTHORIZED' });
  });
}
