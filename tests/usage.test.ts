import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenAiChatCompletionsProvider } from '../src/runtime/magpie-provider.js';

function sse(frames: readonly string[]): typeof globalThis.fetch {
  return (async () => new Response(`${frames.map((f) => `data: ${f}\n\n`).join('')}data: [DONE]\n\n`, {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })) as typeof globalThis.fetch;
}

test('a streaming turn reports token usage from the final frame', async () => {
  const provider = new OpenAiChatCompletionsProvider({
    baseUrl: 'http://127.0.0.1:3425',
    model: 'fixture/model',
    fetch: sse([
      JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }),
      JSON.stringify({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }),
    ]),
  });
  const turn = await provider.streamTurn({ taskId: 't1', prompt: 'x', turnIndex: 0, onOutputDelta: () => {} });
  assert.equal(turn.kind, 'final');
  assert.deepEqual(turn.kind === 'final' ? turn.usage : undefined, { inputTokens: 11, outputTokens: 7 });
});

test('a provider that omits usage yields no usage, not zeros', async () => {
  const provider = new OpenAiChatCompletionsProvider({
    baseUrl: 'http://127.0.0.1:3425',
    model: 'fixture/model',
    fetch: sse([JSON.stringify({ choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] })]),
  });
  const turn = await provider.streamTurn({ taskId: 't1', prompt: 'x', turnIndex: 0, onOutputDelta: () => {} });
  assert.equal(turn.kind === 'final' ? turn.usage : undefined, undefined, 'absent usage must stay absent');
});

test('malformed usage is ignored rather than trusted', async () => {
  const provider = new OpenAiChatCompletionsProvider({
    baseUrl: 'http://127.0.0.1:3425',
    model: 'fixture/model',
    fetch: sse([
      JSON.stringify({ choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 'lots' } }),
    ]),
  });
  const turn = await provider.streamTurn({ taskId: 't1', prompt: 'x', turnIndex: 0, onOutputDelta: () => {} });
  assert.equal(turn.kind === 'final' ? turn.usage : undefined, undefined);
});

test('a completed agent task keeps token totals and records a usage event', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');

  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-usage-'));
  const fetchImpl = (async () => new Response(
    'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":21,"completion_tokens":5}}\n\ndata: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )) as typeof globalThis.fetch;
  const { TaskService } = await import('../src/runtime/task-service.js');
  const { SqliteTaskStore } = await import('../src/runtime/task-store.js');
  const service = new TaskService(
    new SqliteTaskStore(path.join(directory, 'runtime.sqlite')),
    { magpieBaseUrl: 'http://127.0.0.1:3425', defaultModel: 'fixture/model', fetch: fetchImpl },
    { async listModels() { return Object.freeze([{ id: 'fixture/model', displayName: 'Fixture Model' }]); } } as never,
  );
  try {
    const agent = service.store.createAgent({
      name: 'Usage fixture', instructions: 'Reply.', providerId: 'magpie', modelId: 'fixture/model',
    });
    const task = await service.createAgentTask({ prompt: 'say done', agentId: agent.id });
    service.startTask(task.id);
    const finished = await service.waitForTask(task.id);
    assert.equal(finished.state, 'succeeded');
    assert.equal(finished.inputTokens, 21);
    assert.equal(finished.outputTokens, 5);
    assert.ok((finished.modelDurationMs ?? -1) >= 0);
    const usageEvents = service.store.listTaskEvents(task.id)
      .filter((event) => event.type === 'agent_loop.provider_usage');
    assert.equal(usageEvents.length >= 1, true);
    assert.equal(usageEvents.at(-1)?.data.inputTokens, 21);
  } finally {
    service.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
