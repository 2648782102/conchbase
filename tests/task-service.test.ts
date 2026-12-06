import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  ModelCatalogClient,
  ModelCatalogEntry,
} from '../src/runtime/model-catalog.js';
import { TaskService } from '../src/runtime/task-service.js';
import { AgentConflictError } from '../src/runtime/agent-profile.js';
import { DatabaseInstanceError, SqliteTaskStore } from '../src/runtime/task-store.js';
import { ProviderError } from '../src/runtime/model-provider.js';

function fixtureFetch(): typeof globalThis.fetch {
  const frames = ['data: ', JSON.stringify({
    choices: [{ delta: { content: 'fake ' }, finish_reason: null }],
  }), '\n\ndata: ', JSON.stringify({
    choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }],
  }), '\n\ndata: [DONE]\n\n'].join('');
  return async () => new Response(frames, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const modelCatalog: ModelCatalogClient = {
  async listModels(): Promise<readonly ModelCatalogEntry[]> {
    return Object.freeze([
      Object.freeze({ id: 'fixture/model', displayName: 'Fixture Model' }),
    ]);
  },
};

function createService(filename: string): TaskService {
  const store = new SqliteTaskStore(filename);
  return new TaskService(store, {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture/model',
    fetch: fixtureFetch(),
  }, modelCatalog);
}

function observationFetch(): typeof globalThis.fetch {
  const frames = ['data: ', JSON.stringify({
    choices: [{
      message: {
        content: null,
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: {
            name: 'fixture_read',
            arguments: JSON.stringify({ value: 'bounded' }),
          },
        }],
      },
    }],
  }), '\n\ndata: [DONE]\n\n'].join('');
  return async () => new Response(frames, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

test('a task completes with durable ordered events and pinned configuration', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-service-'));
  const filename = path.join(directory, 'runtime.sqlite');
  const service = createService(filename);

  try {
    const task = await service.createTaskAndWait({ prompt: 'hello' });
    assert.equal(task.state, 'succeeded');
    assert.equal(task.output, 'fake answer');
    assert.equal(task.error, null);
    assert.equal(task.attempt, 1);

    const events = service.store.listEvents(null);
    assert.deepEqual(
      events.map((event) => event.type).filter((type) => type !== 'agent_loop.provider_usage'),
      ['task.queued', 'task.started', 'task.output_delta', 'task.output_delta', 'task.completed'],
    );
    assert.ok(events.every((event) => event.taskId === task.id));
    assert.ok(events.every((event) => event.configurationRevisionId === task.configurationRevisionId));
    assert.equal(task.partialOutput, null);
    const deltas = events.filter((event) => event.type === 'task.output_delta');
    assert.deepEqual(deltas.map((event) => event.data.delta), ['fake ', 'answer']);
    assert.deepEqual(deltas.map((event) => event.data.index), [0, 1]);
    assert.deepEqual(deltas.map((event) => event.data.outputLength), [5, 11]);
    assert.ok(deltas.every((event) => event.state === 'running'));
    assert.deepEqual(service.store.listEvents(events[0]!.id), events.slice(1));
  } finally {
    service.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('Agent task creation rejects an Agent revision changed during async model validation', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-agent-pin-race-'));
  const store = new SqliteTaskStore(path.join(directory, 'runtime.sqlite'));
  let catalogCalls = 0;
  let agentId = '';
  let initialRevisionId = '';
  const service = new TaskService(store, {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture/model',
    fetch: fixtureFetch(),
  }, {
    async listModels() {
      catalogCalls += 1;
      if (catalogCalls === 2) {
        store.updateAgent(agentId, initialRevisionId, {
          name: 'Changed during catalog lookup',
          instructions: 'new revision',
          providerId: 'magpie',
          modelId: 'fixture/model',
        });
      }
      return [{ id: 'fixture/model', displayName: 'Fixture Model' }];
    },
  });

  try {
    const agent = await service.createAgent({
      name: 'Original', instructions: 'old revision', providerId: 'magpie', modelId: 'fixture/model',
    });
    agentId = agent.id;
    initialRevisionId = agent.currentRevisionId;
    await assert.rejects(
      service.createAgentTask({ prompt: 'test race', agentId }),
      AgentConflictError,
    );
    assert.deepEqual(store.listTasks(), []);
    assert.equal(store.listEvents(null).length, 0);
    assert.notEqual(store.getAgent(agentId)?.currentRevisionId, initialRevisionId);
  } finally {
    service.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('restart re-queues unstarted work and explicit retry creates a new attempt', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-recovery-'));
  const filename = path.join(directory, 'runtime.sqlite');
  const first = createService(filename);
  let taskId = '';

  try {
    const task = first.store.createTask({
      id: 'task_pending',
      prompt: 'hello',
      model: 'fixture/model',
      configurationRevisionId: first.activeConfigurationRevisionId as never,
      attempt: 1,
    });
    taskId = task.id;
  } finally {
    first.close();
  }

  const second = createService(filename);
  try {
    // The task was accepted but never ran, so a restart re-admits it instead
    // of stranding it as interrupted. It finishes without a retry.
    const restarted = await second.waitForTask(taskId);
    assert.equal(restarted.state, 'succeeded');
    assert.equal(second.store.listEvents(null).some((event) => event.type === 'task.interrupted'), false);

    const retriedTask = second.retryTask(taskId);
    assert.equal(retriedTask.state, 'queued');
    assert.equal(retriedTask.attempt, 2);
    second.startTask(taskId);
    const finished = await second.waitForTask(taskId);
    assert.equal(finished.state, 'succeeded');
    assert.equal(finished.attempt, 2);
    assert.equal(finished.output, 'fake answer');
    // The retry is a fresh attempt, not a replay of the earlier run.
    assert.equal(second.store.listEvents(null).filter(
      (event) => event.taskId === taskId && event.type === 'task.queued',
    ).length, 2);
  } finally {
    second.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('one runtime database rejects a second simultaneous owner', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-instance-lock-'));
  const filename = path.join(directory, 'runtime.sqlite');
  const first = new SqliteTaskStore(filename);

  try {
    assert.throws(
      () => new SqliteTaskStore(filename),
      DatabaseInstanceError,
    );
  } finally {
    first.close();
  }

  const reopened = new SqliteTaskStore(filename);
  reopened.close();
  rmSync(directory, { recursive: true, force: true });
});

test('streamed progress is visible while active and cleared on cancellation', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-streaming-'));
  const filename = path.join(directory, 'runtime.sqlite');
  let unblock: (() => void) | undefined;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(
        'data: ' + JSON.stringify({
          choices: [{ delta: { content: 'partial' }, finish_reason: null }],
        }) + '\n\n',
      ));
      await blocked;
      controller.close();
    },
  });
  const service = new TaskService(
    new SqliteTaskStore(filename),
    {
      magpieBaseUrl: 'http://127.0.0.1:3425',
      defaultModel: 'fixture/model',
      fetch: async () => new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    },
    modelCatalog,
  );

  try {
    const queued = service.createTask({ prompt: 'hello' });
    service.startTask(queued.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const active = service.store.getTask(queued.id);
    assert.equal(active?.state, 'running');
    assert.equal(active?.partialOutput, 'partial');
    assert.equal(
      service.store.listEvents(null).filter((event) => event.type === 'task.output_delta').length,
      1,
    );

    service.cancelTask(queued.id);
    unblock?.();
    const cancelled = await service.waitForTask(queued.id);
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.partialOutput, null);
    assert.equal(cancelled.output, null);
    assert.equal(
      service.store.listEvents(null).filter((event) => event.type === 'task.output_delta').length,
      1,
    );
  } finally {
    service.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a v1 streaming tool-call observation fails visibly without executing or persisting a ledger request', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-observation-task-'));
  const filename = path.join(directory, 'runtime.sqlite');
  const service = new TaskService(
    new SqliteTaskStore(filename),
    {
      magpieBaseUrl: 'http://127.0.0.1:3425',
      defaultModel: 'fixture/model',
      fetch: observationFetch(),
    },
    modelCatalog,
  );

  try {
    const finished = await service.createTaskAndWait({ prompt: 'hello' });
    assert.equal(finished.state, 'failed');
    assert.equal(finished.output, null);
    assert.equal(finished.partialOutput, null);
    assert.match(finished.error ?? '', /observation is not actionable/);
    const events = service.store.listEvents(null);
    // A provider call that reports usage records `agent_loop.provider_usage`;
    // the point of this test is that no output delta reaches a failed task.
    assert.deepEqual(
      events.map((event) => event.type).filter((type) => type !== 'agent_loop.provider_usage'),
      ['task.queued', 'task.started', 'task.failed'],
    );
    assert.deepEqual(events.filter((event) => event.type.startsWith('tool.')), []);
    assert.equal(events.at(-1)?.type, 'task.failed');
  } finally {
    service.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a failed task does not persist secret-like error text', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-secret-error-'));
  const filename = path.join(directory, 'runtime.sqlite');
  const fetchImpl = (async () => {
    throw new Error('credential sk-abcdefghijklmnop was rejected');
  }) as typeof globalThis.fetch;
  const service = new TaskService(
    new SqliteTaskStore(filename),
    {
      magpieBaseUrl: 'http://127.0.0.1:3425',
      defaultModel: 'fixture/model',
      fetch: fetchImpl,
    },
    modelCatalog,
  );
  try {
    const failed = await service.createTaskAndWait({ prompt: 'hello' });
    assert.equal(failed.state, 'failed');
    assert.doesNotMatch(failed.error ?? '', /sk-abcdefghijklmnop/);
    assert.doesNotMatch(JSON.stringify(service.store.listEvents(null)), /sk-abcdefghijklmnop/);
  } finally {
    service.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
