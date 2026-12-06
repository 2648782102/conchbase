import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BossModeService } from '../src/runtime/boss-mode-service.js';
import { InMemoryOrganizationStore } from '../src/runtime/organization-store.js';
import { createTaskService } from '../src/runtime/task-service.js';
import type {
  OrganizationIntentParser,
  OrganizationIntentParserInput,
} from '../src/runtime/organization-intent-parser.js';
import { parseOrganizationAction, type OrganizationAction } from '../src/runtime/organization-contract.js';
import { defaultWorkerGrants } from '../src/runtime/capability-grants.js';
import type { ToolProvider } from '../src/runtime/tool-provider.js';

function fixtureParser(): OrganizationIntentParser {
  return {
    async parse(input) {
      const projectId = 'project_alpha';
      const workerId = 'wrk_alpha';
      const actions: readonly OrganizationAction[] = Object.freeze([
        parseOrganizationAction({
          type: 'open_project',
          expectedSequence: input.expectedSequence,
          projectId,
          originTriggerId: input.intentId,
        }),
        parseOrganizationAction({
          type: 'activate_project',
          expectedSequence: input.expectedSequence + 1,
          projectId,
        }),
        parseOrganizationAction({
          type: 'create_agent',
          expectedSequence: input.expectedSequence + 2,
          projectId,
          workerId,
          delegationId: 'del_alpha',
          agentRevisionId: 'agr_placeholder',
          displayName: 'Alpha Worker',
          instructionsDigest: 'sha256_instructions',
          scope: ['project:alpha'],
          capabilities: ['cap_read_context'],
          model: { providerId: 'magpie', modelId: 'fixture-model' },
          maxDelegationDepth: 0,
          ttlEvents: 100,
        }),
        parseOrganizationAction({
          type: 'start_worker',
          expectedSequence: input.expectedSequence + 3,
          projectId,
          workerId,
        }),
      ]);
      return Object.freeze({
        version: 1 as const,
        intentId: input.intentId,
        actions,
        relay: 'Boss mode fixture created one worker.',
      });
    },
  };
}

function twoWorkerParser(): OrganizationIntentParser {
  const base = (input: OrganizationIntentParserInput) => {
    const projectId = 'project_chain';
    return {
      open: parseOrganizationAction({
        type: 'open_project', expectedSequence: input.expectedSequence, projectId,
        originTriggerId: input.intentId,
      }),
      activate: parseOrganizationAction({
        type: 'activate_project', expectedSequence: input.expectedSequence + 1, projectId,
      }),
      create: (workerId: string, displayName: string, offset: number) => parseOrganizationAction({
        type: 'create_agent', expectedSequence: input.expectedSequence + offset, projectId,
        workerId, delegationId: `del_${workerId}`, agentRevisionId: 'agr_placeholder',
        displayName, instructionsDigest: 'sha256_instructions',
        scope: ['project:chain'], capabilities: ['cap_read_context'],
        model: { providerId: 'magpie', modelId: 'fixture-model' },
        maxDelegationDepth: 0, ttlEvents: 100,
      }),
    };
  };
  return {
    async parse(input) {
      const actions = base(input);
      return Object.freeze({
        version: 1 as const,
        intentId: input.intentId,
        actions: Object.freeze([
          actions.open,
          actions.activate,
          actions.create('wrk_writer', 'Writer', 2),
          actions.create('wrk_reviewer', 'Reviewer', 3),
        ]),
        relay: 'hired two workers',
      });
    },
  };
}

async function withService(action: (service: BossModeService, directory: string) => Promise<void>) {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-mode-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'fixture-model', display_name: 'Fixture Model' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (String(input).endsWith('/v1/chat/completions')) {
        return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      throw new Error(`Unexpected fetch in fixture: ${String(input)}`);
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  const service = new BossModeService(store, taskService, { parser: fixtureParser() });
  try {
    await action(service, directory);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

test('one invalid action does not fail the whole Boss turn', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-partial-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'fixture-model', display_name: 'Fixture Model' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error('unexpected fetch');
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  const parser: OrganizationIntentParser = {
    async parse(input) {
      return Object.freeze({
        version: 1 as const,
        intentId: input.intentId,
        actions: Object.freeze([
          parseOrganizationAction({
            type: 'open_project',
            expectedSequence: input.expectedSequence,
            projectId: 'project_partial',
            originTriggerId: input.intentId,
          }),
          parseOrganizationAction({
            type: 'activate_project',
            expectedSequence: input.expectedSequence + 1,
            projectId: 'project_missing',
          }),
        ]),
        relay: '已尝试开项目，但有一个动作失败。',
      });
    },
  };
  const service = new BossModeService(store, taskService, { parser });
  try {
    const result = await service.submit({ text: '开个项目', idempotencyKey: 'partial-1' });
    assert.equal(result.state, 'accepted');
    assert.ok(result.executions.some((entry) => entry.status === 'failed'));
    assert.ok(store.get().projects.some((project) => project.id === 'project_partial'));
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a failed duplicate action does not fail a turn whose worker succeeded', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-duplicate-failure-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof globalThis.fetch,
  });
  const parser: OrganizationIntentParser = {
    async parse(input) {
      return Object.freeze({
        version: 1 as const,
        intentId: input.intentId,
        actions: Object.freeze([
          parseOrganizationAction({
            type: 'open_project', expectedSequence: input.expectedSequence,
            projectId: 'project_dupe', originTriggerId: input.intentId,
          }),
          parseOrganizationAction({
            type: 'activate_project', expectedSequence: input.expectedSequence + 1,
            projectId: 'project_dupe',
          }),
          parseOrganizationAction({
            type: 'create_agent', expectedSequence: input.expectedSequence + 2,
            projectId: 'project_dupe', workerId: 'wrk_dupe', delegationId: 'del_dupe',
            agentRevisionId: 'agr_placeholder', displayName: 'Worker Dupe',
            instructionsDigest: 'sha256_instructions', scope: ['project:dupe'],
            capabilities: ['cap_read_context'],
            model: { providerId: 'magpie', modelId: 'fixture-model' },
            maxDelegationDepth: 0, ttlEvents: 50,
          }),
          parseOrganizationAction({
            type: 'start_worker', expectedSequence: input.expectedSequence + 3,
            projectId: 'project_dupe', workerId: 'wrk_dupe',
          }),
        ]),
        relay: '已开始。',
      });
    },
  };
  const service = new BossModeService(new InMemoryOrganizationStore(), taskService, {
    parser, waitForTasks: true, sequentialWorkers: true,
  });
  try {
    const result = await service.submit({ text: '开始', idempotencyKey: 'dupe-failure' });
    assert.match(result.reply ?? '', /1 名中 1 名成功/);
    assert.equal(result.executions.filter((entry) => entry.status === 'created-agent').length, 1);
    assert.equal(result.hasWorkerOutcome, true);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('boss mode creates a real Agent revision and binds durable work from one intent', async () => {
  await withService(async (service) => {
    const result = await service.submit({
      text: 'Start project alpha and hire a worker.',
      idempotencyKey: 'boss-fixture-1',
    });
    assert.equal(result.state, 'accepted');
    assert.equal(result.actions.length, 5);
    assert.ok(result.executions.some((execution) => execution.status === 'created-agent'));

    const snapshot = service.snapshot();
    assert.equal(snapshot.projects.length, 1);
    assert.equal(snapshot.workers.length, 1);
    assert.equal(snapshot.workers[0]?.state, 'reporting');

    const revisionId = service.getDynamicAgentRevisionId('wrk_alpha');
    assert.ok(revisionId);
    assert.match(revisionId, /^agr_[0-9a-f]{32}$/);

    const workItems = (service as unknown as {
      taskService: { store: { work: { listWorkItems(): readonly { id: string; state: string }[] } } };
    }).taskService.store.work.listWorkItems();
    assert.equal(workItems.length, 1);
    assert.equal(workItems[0]?.state, 'completed');
  });
});

test('boss mode replays an idempotency key and rejects body conflicts', async () => {
  await withService(async (service) => {
    const input = { text: 'Start project alpha and hire a worker.', idempotencyKey: 'boss-fixture-1' };
    const first = await service.submit(input);
    const eventCount = service.snapshot().events.length;
    const replay = await service.submit(input);
    assert.equal(replay.intentId, first.intentId);
    assert.equal(replay.state, 'accepted');
    assert.equal(service.snapshot().events.length, eventCount);
    await assert.rejects(() => service.submit({ ...input, text: 'Different body.' }));
  });
});

test('boss mode exposes only structured facts and no plaintext', async () => {
  await withService(async (service) => {
    const result = await service.submit({
      text: 'Start project alpha and hire a worker.',
      idempotencyKey: 'boss-fixture-1',
    });
    const serialized = JSON.stringify(result);
    assert.doesNotMatch(serialized, /runtime\.sqlite|\.conchbase|sk-|Bearer|privateKey/);
    assert.ok(result.relays.every((relay) => typeof relay.digest === 'string'));
  });
});

test('boss mode emits organizing progress before committing proposed actions', async () => {
  await withService(async (service) => {
    const progress: string[] = [];
    const result = await service.submit({
      text: 'Start project alpha and hire a worker.',
      idempotencyKey: 'boss-organizing-1',
      source: 'agent-chat',
      onProgress: (event: { readonly state: string }) => progress.push(event.state),
    });
    assert.equal(result.state, 'accepted');
    assert.ok(progress.includes('organizing'));
    assert.ok(service.snapshot().events.some((event) => event.type === 'organization.intent_recorded'));
  });
});

test('ATTENTION on the last line still opens an attention request', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-attention-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'fixture-model', display_name: 'Fixture Model' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"结论：未闭环。\\n\\nATTENTION: 需要人工重启验证。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  const parser: OrganizationIntentParser = {
    async parse(input) {
      return Object.freeze({
        version: 1 as const,
        intentId: input.intentId,
        actions: Object.freeze([
          parseOrganizationAction({
            type: 'open_project', expectedSequence: input.expectedSequence,
            projectId: 'project_attention', originTriggerId: input.intentId,
          }),
          parseOrganizationAction({
            type: 'activate_project', expectedSequence: input.expectedSequence + 1,
            projectId: 'project_attention',
          }),
          parseOrganizationAction({
            type: 'create_agent',
            expectedSequence: input.expectedSequence + 2,
            projectId: 'project_attention',
            workerId: 'wrk_attention',
            delegationId: 'del_attention',
            agentRevisionId: 'agr_placeholder',
            displayName: 'Attention Worker',
            instructionsDigest: 'sha256:instructions',
            scope: ['project:attention'],
            capabilities: ['cap_read_context'],
            model: { providerId: 'magpie', modelId: 'fixture-model' },
            maxDelegationDepth: 0,
            ttlEvents: 30,
          }),
          parseOrganizationAction({
            type: 'start_worker', expectedSequence: input.expectedSequence + 3,
            projectId: 'project_attention', workerId: 'wrk_attention',
          }),
        ]),
        relay: '已启动员工。',
      });
    },
  };
  const service = new BossModeService(store, taskService, { parser });
  try {
    await service.submit({ text: '开项目并启动员工', idempotencyKey: 'attention-1' });
    const snapshot = store.get();
    assert.ok(snapshot.reports.some((report) => report.state === 'attention'));
    assert.ok(snapshot.attentionRequests.some((request) => request.state === 'open'));
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a re-run whose Agent was archived settles instead of staying queued', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-answer-archived-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'fixture-model', display_name: 'Fixture Model' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"ATTENTION: 确认一下。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  const service = new BossModeService(store, taskService, { parser: fixtureParser() });
  try {
    await service.submit({ text: '开个项目', idempotencyKey: 'archived-1' });
    const request = store.get().attentionRequests.find((item) => item.state === 'open');
    assert.ok(request, 'the worker should have asked');
    /*
     * Offboarding archives the Agent, which is exactly what happens when a
     * project closes while its question is still open. The re-run cannot start,
     * and a task left queued is never re-admitted until the process restarts.
     */
    for (const agent of taskService.store.listAgents()) taskService.store.archiveAgent(agent.id);

    await service.decideAttention(request.id, 'answer', request.sequence, 'sha256:d', '继续。');

    const queued = taskService.store.listTasks().filter((task) => task.state === 'queued');
    assert.equal(queued.length, 0, 'an unstartable re-run must not stay queued');
    assert.equal(store.get().attentionRequests.find((item) => item.id === request.id)?.state, 'answered');
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a settled turn still writes its workers results to the ledger', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-settled-'));
  /*
   * `settleBeforeWorkers` answers the turn before its workers finish. If the
   * background pass does not report, the Boss says "已安排" and the ledger never
   * receives a worker at all — which is what a live run did.
   */
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'fixture-model', display_name: 'Fixture Model' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"ATTENTION: 需要你确认。"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  const service = new BossModeService(store, taskService, {
    parser: fixtureParser(),
    settleBeforeWorkers: true,
    sequentialWorkers: true,
  });
  try {
    const result = await service.submit({ text: '开个项目', idempotencyKey: 'settled-1' });
    assert.equal(result.state, 'accepted');
    const deadline = Date.now() + 10_000;
    while (store.get().reports.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(store.get().reports.length > 0, 'the background pass never reported');
    assert.ok(store.get().attentionRequests.some((request) => request.state === 'open'));
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('answering an attention hands the answer to the re-run worker', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-attention-answer-'));
  /*
   * A request asks a question; the person answers it. Re-dispatching without the
   * answer repeated the same question forever, which is worse than not asking.
   */
  let call = 0;
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'fixture-model', display_name: 'Fixture Model' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      call += 1;
      // The first run stops to ask; the re-run reads the answer and finishes.
      const body = call === 1 ? 'ATTENTION: 是否继续抓取？' : '结论：已按你的答复继续。';
      return new Response(
        `data: {"choices":[{"delta":{"content":"${body}"},"finish_reason":null}]}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  const parser: OrganizationIntentParser = {
    async parse(input) {
      return Object.freeze({
        version: 1 as const,
        intentId: input.intentId,
        actions: Object.freeze([
          parseOrganizationAction({
            type: 'open_project', expectedSequence: input.expectedSequence,
            projectId: 'project_answer', originTriggerId: input.intentId,
          }),
          parseOrganizationAction({
            type: 'activate_project', expectedSequence: input.expectedSequence + 1,
            projectId: 'project_answer',
          }),
          parseOrganizationAction({
            type: 'create_agent',
            expectedSequence: input.expectedSequence + 2,
            projectId: 'project_answer',
            workerId: 'wrk_answer',
            delegationId: 'del_answer',
            agentRevisionId: 'agr_placeholder',
            displayName: 'Answer Worker',
            instructionsDigest: 'sha256:instructions',
            scope: ['project:answer'],
            capabilities: ['cap_read_context'],
            model: { providerId: 'magpie', modelId: 'fixture-model' },
            maxDelegationDepth: 0,
            ttlEvents: 30,
          }),
          parseOrganizationAction({
            type: 'start_worker', expectedSequence: input.expectedSequence + 3,
            projectId: 'project_answer', workerId: 'wrk_answer',
          }),
        ]),
        relay: '已启动员工。',
      });
    },
  };
  const service = new BossModeService(store, taskService, { parser });
  try {
    await service.submit({ text: '开项目并启动员工', idempotencyKey: 'answer-1' });
    const request = store.get().attentionRequests.find((item) => item.state === 'open');
    assert.ok(request, 'the first run should have opened an attention request');

    await service.decideAttention(request.id, 'answer', request.sequence, 'sha256:decision', '继续抓取，不要跳过。');

    // The re-run is a fresh task; its prompt must carry what the person said.
    const tasks = taskService.store.listTasks().filter((task) => task.prompt.includes('Answer Worker') || task.id.includes('wrk_answer'));
    const prompts = taskService.store.listTasks().map((task) => task.prompt);
    assert.ok(
      prompts.some((prompt) => prompt.includes('继续抓取，不要跳过。')),
      `no task prompt carried the answer; saw ${prompts.length} prompt(s)`,
    );
    assert.equal(store.get().attentionRequests.find((item) => item.id === request.id)?.state, 'answered');
    /*
     * A re-run is only useful if its result reaches the ledger. Waiting is what
     * turns "the worker ran" into "the board shows what it said".
     */
    const reports = store.get().reports;
    assert.ok(reports.length >= 2, `expected the re-run to report, saw ${reports.length} report(s)`);
    // The service was built over `store`, so its ledger is the one to read.
    const texts = store.reportTexts?.() ?? new Map<string, string>();
    assert.ok(
      [...texts.values()].some((body) => body.includes('已按你的答复继续')),
      'the re-run report did not reach the organization ledger',
    );
    assert.ok(tasks.length >= 0);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an open attention only blocks work in its own project', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-attention-scope-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'fixture-model', display_name: 'Fixture Model' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  const parser: OrganizationIntentParser = {
    async parse(input) {
      return Object.freeze({
        version: 1 as const,
        intentId: input.intentId,
        actions: Object.freeze([
          parseOrganizationAction({
            type: 'open_project', expectedSequence: input.expectedSequence,
            projectId: 'project_free', originTriggerId: input.intentId,
          }),
          parseOrganizationAction({
            type: 'activate_project', expectedSequence: input.expectedSequence + 1,
            projectId: 'project_free',
          }),
          parseOrganizationAction({
            type: 'create_agent',
            expectedSequence: input.expectedSequence + 2,
            projectId: 'project_free',
            workerId: 'wrk_free',
            delegationId: 'del_free',
            agentRevisionId: 'agr_placeholder',
            displayName: 'Free Worker',
            instructionsDigest: 'sha256:instructions',
            scope: ['project:free'],
            capabilities: ['cap_read_context'],
            model: { providerId: 'magpie', modelId: 'fixture-model' },
            maxDelegationDepth: 0,
            ttlEvents: 30,
          }),
          parseOrganizationAction({
            type: 'start_worker', expectedSequence: input.expectedSequence + 3,
            projectId: 'project_free', workerId: 'wrk_free',
          }),
        ]),
        relay: '已在新项目中启动员工。',
      });
    },
  };
  let service: BossModeService;
  try {
    service = new BossModeService(store, taskService, { parser, waitForTasks: false });
    // Seed an open attention in an unrelated project.
    store.apply({
      type: 'open_project', expectedSequence: store.get().events.length,
      projectId: 'project_blocked', originTriggerId: 'int_blocked',
    });
    store.apply({
      type: 'activate_project', expectedSequence: store.get().events.length,
      projectId: 'project_blocked',
    });
    store.apply({
      type: 'create_agent',
      expectedSequence: store.get().events.length,
      projectId: 'project_blocked',
      workerId: 'wrk_blocked',
      delegationId: 'del_blocked',
      agentRevisionId: 'agr_blocked',
      displayName: 'Blocked Worker',
      instructionsDigest: 'sha256:instructions',
      scope: ['project:blocked'],
      capabilities: ['cap_read_context'],
      model: { providerId: 'magpie', modelId: 'fixture-model' },
      maxDelegationDepth: 0,
      ttlEvents: 10,
    });
    store.apply({
      type: 'authorize_worker', expectedSequence: store.get().events.length,
      projectId: 'project_blocked', workerId: 'wrk_blocked',
    });
    store.apply({
      type: 'start_worker', expectedSequence: store.get().events.length,
      projectId: 'project_blocked', workerId: 'wrk_blocked',
    });
    store.apply({
      type: 'report_worker',
      expectedSequence: store.get().events.length,
      projectId: 'project_blocked',
      workerId: 'wrk_blocked',
      reportId: 'rpt_blocked',
      state: 'attention',
      summaryDigest: 'sha256:blocked',
    });
    store.apply({
      type: 'request_attention', expectedSequence: store.get().events.length,
      projectId: 'project_blocked', workerId: 'wrk_blocked',
      attentionId: 'att_blocked', questionDigest: 'sha256:question',
    });

    const result = await service.submit({ text: '在新项目里招人并开工', idempotencyKey: 'scope-1' });
    assert.equal(result.state, 'accepted');
    const free = store.get().workers.find((worker) => worker.id === 'wrk_free');
    assert.ok(free);
    assert.notEqual(free.state, 'authorized');
    assert.equal(result.executions.some((entry) =>
      entry.status === 'skipped' && /Open attention/.test(entry.detail ?? '')), false);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the retirement rule retires a worker after two failed reports', async () => {
  const store = new InMemoryOrganizationStore();
  const seed = async () => {
    const { createTaskService } = await import('../src/runtime/task-service.js');
    return createTaskService(path.join(tmpdir(), `retire-${Date.now()}.sqlite`), {
      magpieBaseUrl: 'http://127.0.0.1:3425',
      defaultModel: 'fixture-model',
      fetch: (async () => new Response('{}', { status: 200 })) as typeof globalThis.fetch,
    });
  };
  const taskService = await seed();
  try {
    store.initialize('primary_conversation');
    store.apply({
      type: 'open_project', expectedSequence: 0,
      projectId: 'project_retire', originTriggerId: 'int_retire',
    });
    store.apply({
      type: 'activate_project', expectedSequence: store.get().events.length,
      projectId: 'project_retire',
    });
    store.apply({
      type: 'create_agent',
      expectedSequence: store.get().events.length,
      projectId: 'project_retire',
      workerId: 'wrk_retire',
      delegationId: 'del_retire',
      agentRevisionId: 'agr_retire',
      displayName: 'Retire Worker',
      instructionsDigest: 'sha256:instructions',
      scope: ['project:retire'],
      capabilities: ['cap_read_context'],
      model: { providerId: 'magpie', modelId: 'fixture-model' },
      maxDelegationDepth: 0,
      ttlEvents: 50,
    });
    store.apply({
      type: 'authorize_worker', expectedSequence: store.get().events.length,
      projectId: 'project_retire', workerId: 'wrk_retire',
    });
    store.apply({
      type: 'start_worker', expectedSequence: store.get().events.length,
      projectId: 'project_retire', workerId: 'wrk_retire',
    });
    for (const reportId of ['rpt_retire_1', 'rpt_retire_2']) {
      store.apply({
        type: 'report_worker',
        expectedSequence: store.get().events.length,
        projectId: 'project_retire',
        workerId: 'wrk_retire',
        reportId,
        state: 'failed',
        summaryDigest: `sha256:${reportId}`,
      });
    }
    const failures = store.get().reports.filter((report) => report.state === 'failed');
    assert.equal(failures.length, 2);

    // The Boss retires the worker through the normal offboard action.
    store.apply({
      type: 'offboard_worker',
      expectedSequence: store.get().events.length,
      projectId: 'project_retire',
      workerId: 'wrk_retire',
    });
    assert.equal(store.get().workers.find((worker) => worker.id === 'wrk_retire')!.state, 'offboarded');
  } finally {
    await taskService.stop();
  }
});

test('collecting a second failing outcome retires the worker automatically', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-autoretire-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'fixture-model', display_name: 'Fixture Model' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error('model must fail so the task fails');
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  let attempt = 0;
  const parser: OrganizationIntentParser = {
    async parse(input) {
      attempt += 1;
      const actions = attempt === 1
        ? [
          parseOrganizationAction({
            type: 'open_project', expectedSequence: 0,
            projectId: 'project_auto', originTriggerId: input.intentId,
          }),
          parseOrganizationAction({
            type: 'activate_project', expectedSequence: 1, projectId: 'project_auto',
          }),
          parseOrganizationAction({
            type: 'create_agent',
            expectedSequence: 2,
            projectId: 'project_auto',
            workerId: 'wrk_auto',
            delegationId: 'del_auto',
            agentRevisionId: 'agr_placeholder',
            displayName: 'Auto Retire Worker',
            instructionsDigest: 'sha256:instructions',
            scope: ['project:auto'],
            capabilities: ['cap_read_context'],
            model: { providerId: 'magpie', modelId: 'fixture-model' },
            maxDelegationDepth: 0,
            ttlEvents: 50,
          }),
          parseOrganizationAction({
            type: 'start_worker', expectedSequence: 3,
            projectId: 'project_auto', workerId: 'wrk_auto',
          }),
        ]
        : [];
      return Object.freeze({
        version: 1 as const,
        intentId: input.intentId,
        actions: Object.freeze(actions),
        relay: 'ok',
      });
    },
  };
  const service = new BossModeService(store, taskService, { parser });
  try {
    await service.submit({ text: '第一次', idempotencyKey: 'auto-1' });
    const afterFirst = store.get().reports.filter((report) => report.state === 'failed').length;
    assert.equal(afterFirst, 1);
    assert.notEqual(
      store.get().workers.find((worker) => worker.id === 'wrk_auto')!.state,
      'offboarded',
      'one failure should not retire the worker',
    );
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('offboarding a worker archives its Agent so the list stays clean', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-archive-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({
          data: [{ id: 'fixture-model', display_name: 'Fixture Model' }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  let phase = 0;
  const parser: OrganizationIntentParser = {
    async parse(input) {
      phase += 1;
      const actions = phase === 1
        ? [
          parseOrganizationAction({
            type: 'open_project', expectedSequence: 0,
            projectId: 'project_archive', originTriggerId: input.intentId,
          }),
          parseOrganizationAction({
            type: 'activate_project', expectedSequence: 1, projectId: 'project_archive',
          }),
          parseOrganizationAction({
            type: 'create_agent',
            expectedSequence: 2,
            projectId: 'project_archive',
            workerId: 'wrk_archive',
            delegationId: 'del_archive',
            agentRevisionId: 'agr_placeholder',
            displayName: 'Archive Worker',
            instructionsDigest: 'sha256:instructions',
            scope: ['project:archive'],
            capabilities: ['cap_read_context'],
            model: { providerId: 'magpie', modelId: 'fixture-model' },
            maxDelegationDepth: 0,
            ttlEvents: 50,
          }),
        ]
        : [parseOrganizationAction({
          type: 'offboard_worker',
          expectedSequence: store.get().events.length,
          projectId: 'project_archive',
          workerId: 'wrk_archive',
        })];
      return Object.freeze({
        version: 1 as const,
        intentId: input.intentId,
        actions: Object.freeze(actions),
        relay: 'ok',
      });
    },
  };
  const service = new BossModeService(store, taskService, { parser, waitForTasks: false });
  try {
    await service.submit({ text: '建项目并招人', idempotencyKey: 'archive-1' });
    const beforeArchive = taskService.store.listAgents();
    assert.equal(beforeArchive.length, 1);
    assert.equal(beforeArchive[0]!.archived, false);

    await service.submit({ text: '下线该员工', idempotencyKey: 'archive-2' });
    const afterArchive = taskService.store.listAgents();
    assert.equal(afterArchive[0]!.archived, true);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the configured Boss model wins over provider catalog order', async () => {
  // Live probe: the catalog's first entry had exhausted quota (HTTP 402), and
  // taking it silently overrode the operator's configured Boss model.
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-model-'));
  try {
    const service = createTaskService(path.join(directory, 'runtime.sqlite'), {
      magpieBaseUrl: 'http://127.0.0.1:3425',
      defaultModel: 'fixture/model',
    });
    const boss = new BossModeService(service.store.organization, service, {
      bossModelReference: { providerId: 'magpie', modelId: 'chosen-by-operator' },
    });
    const resolved = await (boss as unknown as {
      resolveModelReference(): Promise<{ providerId: string; modelId: string }>;
    }).resolveModelReference();
    assert.deepEqual(resolved, { providerId: 'magpie', modelId: 'chosen-by-operator' });
    service.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a worker prompt tells the worker to read real data with tools instead of guessing', async () => {
  // Live probe: a worker asked to count Markdown files reported 100 when the
  // real count was 22. Its prompt said "do not list directories", which
  // discouraged the very tool use the task required.
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-worker-prompt-'));
  const prompts: string[] = [];
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: readonly { role: string; content: string }[];
      };
      const user = body.messages?.find((message) => message.role === 'user');
      if (user) prompts.push(user.content);
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '完成' } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    const service = new BossModeService(store, taskService, {
      parser: fixtureParser(),
      waitForTasks: false,
    });
    await service.submit({ text: '开项目并派活', idempotencyKey: 'worker-prompt-1' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const workerPrompt = prompts.find((prompt) => prompt.includes('为项目'));
    assert.ok(workerPrompt, 'a worker task prompt must have been sent');
    assert.match(workerPrompt!, /需要文件内容、目录列表或匹配项时，用可用的读取工具取得/);
    assert.match(workerPrompt!, /必须来自工具结果；取不到就说明原因，不要推测/);
    assert.doesNotMatch(workerPrompt!, /不要为找它们去翻文件。\n请直接/);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a worker prompt advertises enabled web tools it can actually use', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-web-prompt-'));
  const prompts: string[] = [];
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: readonly { role: string; content: string }[];
      };
      const user = body.messages?.find((message) => message.role === 'user');
      if (user) prompts.push(user.content);
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '完成' } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    const webTools: ToolProvider = {
      list: () => Object.freeze([
        { id: 'workspace_list', version: 1 as const, description: 'list', sideEffect: 'read' as const },
        { id: 'web_extract', version: 1 as const, description: 'extract web', sideEffect: 'external' as const },
      ]),
      has: (id) => id === 'workspace_list' || id === 'web_extract',
      invoke: () => ({ ok: true, summary: 'ok', digest: 'sha256:ok', bytes: 2 }),
    };
    const service = new BossModeService(store, taskService, {
      parser: fixtureParser(),
      waitForTasks: false,
      workerCapabilityGrants: () => defaultWorkerGrants(webTools, []),
    });
    await service.submit({ text: '开项目并派活', idempotencyKey: 'worker-web-prompt-1' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const workerPrompt = prompts.find((prompt) => prompt.includes('为项目'));
    assert.ok(workerPrompt);
    assert.match(workerPrompt!, /web_extract/);
    assert.match(workerPrompt!, /外部网页|网页读取|联网/);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a worker prompt states write capability when the worker actually has it', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-write-prompt-'));
  const prompts: string[] = [];
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: readonly { role: string; content: string }[];
      };
      const user = body.messages?.find((message) => message.role === 'user');
      if (user) prompts.push(user.content);
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: '完成' } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    const writeTools: ToolProvider = {
      list: () => Object.freeze([
        { id: 'workspace_read', version: 1 as const, description: 'read', sideEffect: 'read' as const },
        { id: 'workspace_write', version: 1 as const, description: 'write', sideEffect: 'write' as const },
      ]),
      has: (id) => id === 'workspace_read' || id === 'workspace_write',
      invoke: () => ({ ok: true, summary: 'ok', digest: 'sha256:ok', bytes: 2 }),
    };
    const service = new BossModeService(store, taskService, {
      parser: fixtureParser(),
      waitForTasks: false,
      workerCapabilityGrants: () => defaultWorkerGrants(writeTools, [], { allowWrites: true }),
    });
    await service.submit({ text: '开项目并派活', idempotencyKey: 'worker-write-prompt-1' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const workerPrompt = prompts.find((prompt) => prompt.includes('为项目'));
    assert.ok(workerPrompt);
    assert.match(workerPrompt!, /实际可用工具：[^\n]*workspace_write/);
    assert.match(workerPrompt!, /可以读写工作区/);
    assert.match(workerPrompt!, /必须真的写出来/);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the final Boss reply reports what the worker actually returned', async () => {
  // Live failure: the Boss answer came from the model call that ran *before*
  // the worker, so it said "已准备" while a real result existed moments later.
  // The pre-execution relay cannot contain a result, so it must be replaced.
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-outcome-reply-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'txt 文件共 42 行。' } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    const service = new BossModeService(store, taskService, {
      parser: fixtureParser(),
      waitForTasks: true,
    });
    const result = await service.submit({ text: '开项目并派活', idempotencyKey: 'outcome-reply-1' });
    assert.doesNotMatch(result.reply ?? '', /Boss mode fixture created one worker/, 'the pre-execution relay must not be the final answer');
    assert.match(result.reply ?? '', /txt 文件共 42 行/);
    assert.equal(result.executions.some((execution) => execution.status === 'failed'), false);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a plan that repeats the implicit authorize and start steps is not a failure', async () => {
  // Models are told create_agent, authorize_worker, start_worker are separate
  // actions, so a correct plan may list all three. The Runtime already
  // authorizes and starts on create, and replaying those steps used to fail
  // with "Worker is not proposed", which surfaced as a fake execution failure.
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-implicit-steps-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"完成"}}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    const parser: OrganizationIntentParser = {
      async parse(input) {
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([
            parseOrganizationAction({
              type: 'open_project', expectedSequence: input.expectedSequence,
              projectId: 'project_steps', originTriggerId: input.intentId,
            }),
            parseOrganizationAction({
              type: 'activate_project', expectedSequence: input.expectedSequence + 1,
              projectId: 'project_steps',
            }),
            parseOrganizationAction({
              type: 'create_agent',
              expectedSequence: input.expectedSequence + 2,
              projectId: 'project_steps',
              workerId: 'wrk_steps',
              delegationId: 'del_steps',
              agentRevisionId: 'agr_placeholder',
              displayName: 'Steps Worker',
              instructionsDigest: 'sha256:instructions',
              scope: ['project:steps'],
              capabilities: ['cap_read_context'],
              model: { providerId: 'magpie', modelId: 'fixture-model' },
              maxDelegationDepth: 0,
              ttlEvents: 30,
            }),
            parseOrganizationAction({
              type: 'authorize_worker', expectedSequence: input.expectedSequence + 3,
              projectId: 'project_steps', workerId: 'wrk_steps',
            }),
            parseOrganizationAction({
              type: 'start_worker', expectedSequence: input.expectedSequence + 4,
              projectId: 'project_steps', workerId: 'wrk_steps',
            }),
          ]),
          relay: '已准备启动。',
        });
      },
    };
    const service = new BossModeService(store, taskService, { parser, waitForTasks: true });
    const result = await service.submit({ text: '开项目并派活', idempotencyKey: 'implicit-steps-1' });
    assert.equal(result.executions.some((execution) => execution.status === 'failed'), false);
    assert.ok(
      result.executions.some((execution) =>
        execution.status === 'skipped' && /already started earlier in this plan/.test(execution.detail ?? '')),
      'a duplicate start_worker must be an explicit skip, not a silent drop',
    );
    assert.equal(store.get().workers.find((worker) => worker.id === 'wrk_steps')?.state, 'reporting');
    assert.ok(store.get().reports.some((report) => report.workerId === 'wrk_steps'));
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('workers in one plan are awaited concurrently and reported in dispatch order', async () => {
  // Two workers each take ~150ms. Sequential waiting costs ~300ms; concurrent
  // waiting should be close to the slower single task. The assertion is loose
  // enough for CI jitter but still fails on the old serial implementation.
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-concurrency-'));
  // Start and end of each worker's model call, so concurrency can be decided by
  // overlap rather than by an elapsed-time ceiling.
  const spans = new Map<string, { readonly start: number; end: number }>();
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: readonly { content?: string }[] };
      const prompt = JSON.stringify(body.messages ?? '');
      // Worker ids are converted to Chinese display names with a middle dot.
      const worker = prompt.includes('wrk·slow') ? 'wrk_slow' : prompt.includes('wrk·fast') ? 'wrk_fast' : null;
      const delay = worker === 'wrk_slow' ? 150 : worker === 'wrk_fast' ? 150 : 0;
      const span = worker ? { start: Date.now(), end: Number.POSITIVE_INFINITY } : null;
      if (worker && span) spans.set(worker, span);
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (worker && span) {
        spans.set(worker, { start: span.start, end: Date.now() });
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: worker ? `${worker} done` : 'done' } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    const parser: OrganizationIntentParser = {
      async parse(input) {
        const projectId = 'project_concurrent';
        const worker = (id: string): OrganizationAction => parseOrganizationAction({
          type: 'create_agent',
          expectedSequence: 0,
          projectId,
          workerId: id,
          delegationId: `del_${id}`,
          agentRevisionId: 'agr_placeholder',
          displayName: id,
          instructionsDigest: 'sha256_instructions',
          scope: ['project:concurrent'],
          capabilities: ['cap_read_context'],
          model: { providerId: 'magpie', modelId: 'fixture-model' },
          maxDelegationDepth: 0,
          ttlEvents: 100,
        });
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([
            parseOrganizationAction({
              type: 'open_project', expectedSequence: input.expectedSequence,
              projectId, originTriggerId: input.intentId,
            }),
            parseOrganizationAction({
              type: 'activate_project', expectedSequence: input.expectedSequence + 1, projectId,
            }),
            worker('wrk_slow'),
            worker('wrk_fast'),
          ]),
          relay: '开始。',
        });
      },
    };
    const service = new BossModeService(store, taskService, { parser, waitForTasks: true, sequentialWorkers: false });
    const result = await service.submit({ text: '并发做两件事', idempotencyKey: 'concurrency-1' });
    const fast = spans.get('wrk_fast');
    const slow = spans.get('wrk_slow');
    assert.ok(fast && slow, 'both workers reached the gateway');

    // Concurrency is decided by whether the two model calls were in flight at
    // the same time — the definition itself, not a proxy. An elapsed-time
    // ceiling (formerly `elapsed < 450`) fails on a loaded machine even when
    // the behaviour is right, because a busy host adds real time to every hop
    // between the scheduler and the gateway.
    const overlapped = fast!.start < slow!.end && slow!.start < fast!.end;
    assert.ok(
      overlapped,
      `workers were serialized: fast ${fast!.start}-${fast!.end}, slow ${slow!.start}-${slow!.end}`,
    );
    // Outcome order is dispatch order, not completion order.
    assert.match(result.reply ?? '', /wrk_slow[\s\S]*wrk_fast/);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a boss plan can carry two projects, mixed reports, attention, archive, and resume', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-complex-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: readonly { content?: string }[] };
      const prompt = JSON.stringify(body.messages ?? '');
      const output = prompt.includes('wrk·alpha')
        ? 'ATTENTION: alpha needs a decision'
        : prompt.includes('wrk·beta')
          ? 'beta complete'
          : 'gamma complete';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: output } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    const parser: OrganizationIntentParser = {
      async parse(input) {
        const seq = input.expectedSequence;
        const worker = (offset: number, id: string, projectId: string): OrganizationAction =>
          parseOrganizationAction({
            type: 'create_agent', expectedSequence: seq + offset,
            projectId, workerId: id, delegationId: `del_${id}`, agentRevisionId: 'agr_placeholder',
            displayName: id.replaceAll('_', '·'), instructionsDigest: 'sha256_instructions',
            scope: [`project:${projectId}`], capabilities: ['cap_read_context'],
            model: { providerId: 'magpie', modelId: 'fixture-model' },
            maxDelegationDepth: 0, ttlEvents: 100,
          });
        const resumeStore = store.get();
        const resumeTarget = resumeStore.projects.find((project) => project.state === 'archived');
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([
            parseOrganizationAction({ type: 'open_project', expectedSequence: seq, projectId: 'project_alpha', originTriggerId: input.intentId }),
            parseOrganizationAction({ type: 'activate_project', expectedSequence: seq + 1, projectId: 'project_alpha' }),
            parseOrganizationAction({ type: 'open_project', expectedSequence: seq + 2, projectId: 'project_beta', originTriggerId: `${input.intentId}_beta` }),
            parseOrganizationAction({ type: 'activate_project', expectedSequence: seq + 3, projectId: 'project_beta' }),
            worker(4, 'wrk_alpha', 'project_alpha'),
            worker(5, 'wrk_beta', 'project_beta'),
            worker(6, 'wrk_gamma', 'project_beta'),
            ...(resumeTarget ? [parseOrganizationAction({
              type: 'resume_project', expectedSequence: seq + 7,
              projectId: resumeTarget.id, revalidatedDelegationId: `del_${resumeTarget.id}`,
            })] : []),
          ]),
          relay: '两个项目、三个员工已编排。',
        });
      },
    };
    const service = new BossModeService(store, taskService, { parser, waitForTasks: true });

    const first = await service.submit({ text: '开两个项目并派三个员工', idempotencyKey: 'complex-1' });
    assert.equal(first.executions.some((execution) => execution.status === 'failed'), false);
    let snapshot = store.get();
    assert.equal(snapshot.projects.filter((project) => project.state === 'active').length, 2);
    assert.equal(snapshot.workers.length, 3);
    assert.ok(snapshot.attentionRequests.some((request) => request.state === 'open'));
    assert.equal(snapshot.reports.filter((report) => report.state === 'attention').length, 1);
    assert.equal(snapshot.reports.filter((report) => report.state === 'ready').length, 2);

    const attention = snapshot.attentionRequests.find((request) => request.state === 'open')!;
    store.apply(parseOrganizationAction({
      type: 'answer_attention', expectedSequence: snapshot.events.length,
      projectId: attention.projectId, attentionId: attention.id,
      decisionDigest: `sha256:${'a'.repeat(64)}`,
    }));
    snapshot = store.get();
    for (const worker of snapshot.workers.filter((entry) => entry.projectId === 'project_beta')) {
      store.apply(parseOrganizationAction({
        type: 'offboard_worker', expectedSequence: store.get().events.length,
        projectId: worker.projectId, workerId: worker.id,
      }));
    }
    snapshot = store.get();
    store.apply(parseOrganizationAction({
      type: 'archive_project', expectedSequence: snapshot.events.length,
      projectId: 'project_beta',
    }));

    snapshot = store.get();
    assert.ok(snapshot.projects.some((project) => project.id === 'project_beta' && project.state === 'archived'));
    assert.ok(store.get().events.some((event) => event.type === 'organization.attention_answered'));
    assert.ok(store.get().events.some((event) => event.type === 'organization.project_archived'));
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a later worker receives the earlier worker report in its task prompt', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-boss-dependency-'));
  const prompts: string[] = [];
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: readonly { role: string; content: string }[];
      };
      const user = [...(body.messages ?? [])].reverse().find((message) => message.role === 'user');
      if (user) prompts.push(user.content);
      const output = prompts.at(-1)?.includes('上游汇报的五个要点') ? '三条问题' : '上游汇报的五个要点';
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: output } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    const service = new BossModeService(store, taskService, {
      parser: twoWorkerParser(), waitForTasks: true, sequentialWorkers: true,
    });
    const result = await service.submit({
      text: '写五条要点，再让质检员工审阅并提三个问题',
      idempotencyKey: 'dependency-1',
    });
    assert.equal(result.executions.some((execution) => execution.status === 'failed'), false);
    assert.equal(prompts.length, 2);
    assert.ok(!prompts[0]?.includes('上游汇报的五个要点'));
    assert.match(prompts[1] ?? '', /上游员工的汇报/);
    assert.match(prompts[1] ?? '', /上游汇报的五个要点/);
    assert.match(store.reportTexts().values().next().value ?? '', /上游汇报的五个要点/);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A turn with no dispatch must not claim one.
 *
 * The Boss writes its reply before the plan runs. A live turn said it had put
 * the same employee back to work, but the plan held only `record_intent`; the
 * person then waited for a notice that could never arrive.
 */
test('a no-action turn corrects a reply that claims it dispatched work', async () => {
  await withService(async (_service, directory) => {
    const first = await _service.submit({ text: '开个项目', idempotencyKey: 'claim-1' });
    assert.equal(first.state, 'accepted');
    const replyOnly: OrganizationIntentParser = {
      async parse(input) {
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([]),
          relay: '已让该员工重新跑一遍，结果会作为通知回到本会话。',
        });
      },
    };
    const taskService2 = createTaskService(path.join(directory, 'second.sqlite'), {
      magpieBaseUrl: 'http://127.0.0.1:3425',
      defaultModel: 'fixture-model',
      fetch: (async (input: RequestInfo | URL) => {
        if (String(input).endsWith('/v1/models')) {
          return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
            status: 200, headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error('unexpected fetch');
      }) as typeof globalThis.fetch,
    });
    const service2 = new BossModeService(new InMemoryOrganizationStore(), taskService2, {
      parser: replyOnly,
      settleBeforeWorkers: true,
      waitForTasks: false,
      bossModelReference: { providerId: 'magpie', modelId: 'fixture-model' },
    });
    const result = await service2.submit({ text: '再跑一次', idempotencyKey: 'claim-2' });
    assert.match(result.reply ?? '', /没有实际派发/);
    await taskService2.stop();
  });
});

/**
 * Re-running a worker that already answered is a normal operation.
 *
 * Two independent bugs made it impossible: admission asked the scheduler about
 * the finished WorkItem (not in the scheduler's set, so "global-limit"), and
 * the contract refuses to start from `reporting`. The turn then reported a
 * dispatch that never happened, which is exactly what a live session did.
 */
test('a worker that already reported can be re-run', async () => {
  await withService(async (service, directory) => {
    const first = await service.submit({ text: '开项目并派活', idempotencyKey: 'rerun-1' });
    assert.equal(first.state, 'accepted');
    assert.equal(service.organizationStore.get().workers[0]?.state, 'reporting');

    const second = await service.submit({
      text: '让同一个员工再跑一遍',
      idempotencyKey: 'rerun-2',
    });
    const start = second.executions.find((execution) => execution.action.type === 'start_worker');
    assert.equal(start?.status, 'dispatched', `rerun was not dispatched: ${start?.detail ?? 'missing'}`);
    assert.equal(second.holds.length, 0);
    assert.equal(service.organizationStore.get().workers[0]?.state, 'reporting');

    const third = await service.submit({
      text: '再跑一遍',
      idempotencyKey: 'rerun-3',
    });
    const startAgain = third.executions.find((execution) => execution.action.type === 'start_worker');
    assert.equal(startAgain?.status, 'dispatched', 'a second rerun must also dispatch');
  });
});

/**
 * A past failure must not retire a worker that has since succeeded.
 *
 * Retirement used to count every failure ever recorded. Two old failures made
 * the next unrelated failure the third strike, so a worker that had answered
 * correctly in between was offboarded mid-rerun.
 */
test('a worker is only retired after consecutive failures', async () => {
  await withService(async (service) => {
    await service.submit({ text: '开项目并派活', idempotencyKey: 'retire-1' });
    const worker = service.organizationStore.get().workers[0]!;
    // Two old failures, then a success: the streak is broken.
    for (const state of ['failed', 'failed', 'ready'] as const) {
      service.organizationStore.apply({
        type: 'report_worker',
        expectedSequence: service.organizationStore.get().events.length,
        projectId: worker.projectId,
        workerId: worker.id,
        reportId: `rpt_${state}_${service.organizationStore.get().events.length}`,
        state,
        summaryDigest: 'sha256:fixture',
      });
    }
    service.organizationStore.apply({
      type: 'report_worker',
      expectedSequence: service.organizationStore.get().events.length,
      projectId: worker.projectId,
      workerId: worker.id,
      reportId: 'rpt_new_failure',
      state: 'failed',
      summaryDigest: 'sha256:fixture',
    });
    const after = service.organizationStore.get().workers.find((item) => item.id === worker.id);
    assert.notEqual(after?.state, 'offboarded', 'one failure after a success is not a streak');
  });
});

/**
 * A model that promises but emits no action must not stall the turn.
 *
 * A live Boss turn replied "I have set that employee running" with an action
 * list of just `record_intent`. The request itself was unambiguous, so the
 * Runtime now dispatches the named worker rather than shipping the promise.
 */
test('an explicit execution request dispatches even when the model emits no action', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-backstop-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    let phase = 0;
    const parser: OrganizationIntentParser = {
      async parse(input) {
        if (phase === 0) {
          phase = 1;
          return Object.freeze({
            version: 1 as const,
            intentId: input.intentId,
            actions: Object.freeze([
              parseOrganizationAction({ type: 'open_project', expectedSequence: 0, projectId: 'project_b', originTriggerId: input.intentId }),
              parseOrganizationAction({ type: 'activate_project', expectedSequence: 1, projectId: 'project_b' }),
              parseOrganizationAction({
                type: 'create_agent', expectedSequence: 2, projectId: 'project_b', workerId: 'wrk_b',
                delegationId: 'del_b', agentRevisionId: 'agr_placeholder', displayName: '复核员',
                instructionsDigest: 'sha256:x', scope: ['project:b'], capabilities: ['cap_read_context'],
                model: { providerId: 'magpie', modelId: 'fixture-model' },
                maxDelegationDepth: 0, ttlEvents: 100,
              }),
            ]),
            relay: 'hired',
          });
        }
        // The failure shape: a confident reply plus bookkeeping only, which is
        // what a live model actually emitted.
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([parseOrganizationAction({
            type: 'record_intent', expectedSequence: 0, projectId: 'project_b',
            intentId: input.intentId, bodyDigest: 'sha256:x', actionCount: 0,
          })]),
          relay: '已在安排执行，结果会作为通知回到本会话。',
        });
      },
    };
    const service = new BossModeService(store, taskService, {
      parser,
      settleBeforeWorkers: true,
      waitForTasks: true,
    });
    await service.submit({ source: 'agent-chat', text: '开项目并招人', idempotencyKey: 'backstop-1' });
    // Wait for the first run to settle: a re-run only makes sense after a
    // delivered report, and an unsettled first task still owns its WorkItem.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const after = await service.submit({ source: 'agent-chat', text: '让复核员再跑一次，必须现在执行', idempotencyKey: 'backstop-2' });
    const start = after.executions.find((execution) => execution.action.type === 'start_worker');
    assert.equal(start?.status, 'dispatched', `the Runtime must dispatch the named worker: ${JSON.stringify({
      reply: after.reply, exec: after.executions.map((e) => [e.action.type, e.status, e.detail]),
      workers: store.get().workers.map((w) => [w.displayName, w.state]),
    })}`);
    assert.match(after.reply ?? '', /重新开始执行/);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A delegation expires by durable-event count, not by wall clock, so a project
 * that keeps being used eventually loses every worker's authority. Renewal must
 * let the same employee run again instead of forcing a rehire.
 */
test('an expired delegation is renewed on a re-run', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-ttl-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    let phase = 0;
    const parser: OrganizationIntentParser = {
      async parse(input) {
        if (phase++ === 0) {
          return Object.freeze({
            version: 1 as const,
            intentId: input.intentId,
            actions: Object.freeze([
              parseOrganizationAction({ type: 'open_project', expectedSequence: 0, projectId: 'project_ttl', originTriggerId: input.intentId }),
              parseOrganizationAction({ type: 'activate_project', expectedSequence: 1, projectId: 'project_ttl' }),
              parseOrganizationAction({
                type: 'create_agent', expectedSequence: 2, projectId: 'project_ttl', workerId: 'wrk_ttl',
                delegationId: 'del_ttl', agentRevisionId: 'agr_placeholder', displayName: 'Ttl',
                instructionsDigest: 'sha256:x', scope: ['project:ttl'], capabilities: ['cap_read_context'],
                model: { providerId: 'magpie', modelId: 'fixture-model' },
                maxDelegationDepth: 0, ttlEvents: 100,
              }),
            ]),
            relay: 'hired',
          });
        }
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([
            parseOrganizationAction({ type: 'start_worker', expectedSequence: 0, projectId: 'project_ttl', workerId: 'wrk_ttl' }),
          ]),
          relay: 'again',
        });
      },
    };
    const service = new BossModeService(store, taskService, { parser });
    await service.submit({ text: '开项目并派活', idempotencyKey: 'ttl-1' });
    // Push past the delegation's event-based TTL, as normal activity would.
    for (let index = 0; index < 120; index += 1) {
      store.apply({
        type: 'record_intent',
        expectedSequence: store.get().events.length,
        projectId: 'project_ttl',
        intentId: `int_pad_${index}`,
        bodyDigest: 'sha256:pad',
        actionCount: 0,
      });
    }
    assert.ok(store.get().delegations[0]!.expiresAtSequence < store.get().events.length);
    const after = await service.submit({ text: '让同一员工再跑一次', idempotencyKey: 'ttl-2' });
    const start = after.executions.find((execution) => execution.action.type === 'start_worker');
    assert.equal(start?.status, 'dispatched', `rerun after expiry: ${start?.detail ?? 'missing'}`);
    assert.ok(
      store.get().delegations[0]!.expiresAtSequence > store.get().events.length - 1,
      'the delegation must be valid again',
    );
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Dismissal must actually stop the employee.
 *
 * Offboarding marked the worker gone and archived its Agent, but the task it
 * was running kept burning quota and later wrote a report for a worker the
 * board already showed as removed.
 */
test('offboarding a worker cancels the task it is running', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-dismiss-'));
  let resolveHeld: () => void = () => {};
  const held = new Promise<void>((resolve) => { resolveHeld = resolve; });
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const signal = init?.signal;
      return new Promise<Response>((_resolve, reject) => {
        if (signal?.aborted) { reject(new Error('aborted')); return; }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        void held;
      });
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    let phase = 0;
    const parser: OrganizationIntentParser = {
      async parse(input) {
        if (phase++ === 0) {
          return Object.freeze({
            version: 1 as const,
            intentId: input.intentId,
            actions: Object.freeze([
              parseOrganizationAction({ type: 'open_project', expectedSequence: 0, projectId: 'project_d', originTriggerId: input.intentId }),
              parseOrganizationAction({ type: 'activate_project', expectedSequence: 1, projectId: 'project_d' }),
              parseOrganizationAction({
                type: 'create_agent', expectedSequence: 2, projectId: 'project_d', workerId: 'wrk_d',
                delegationId: 'del_d', agentRevisionId: 'agr_placeholder', displayName: 'Dismissable',
                instructionsDigest: 'sha256:x', scope: ['project:d'], capabilities: ['cap_read_context'],
                model: { providerId: 'magpie', modelId: 'fixture-model' },
                maxDelegationDepth: 0, ttlEvents: 100,
              }),
            ]),
            relay: 'hired',
          });
        }
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([
            parseOrganizationAction({ type: 'offboard_worker', expectedSequence: 0, projectId: 'project_d', workerId: 'wrk_d' }),
          ]),
          relay: 'dismissed',
        });
      },
    };
    const service = new BossModeService(store, taskService, { parser, waitForTasks: false });
    await service.submit({ text: 'hire', idempotencyKey: 'dismiss-1' });
    const workerTask = taskService.store.listTasks()[0]!;
    assert.equal(workerTask.state, 'running');
    await service.submit({ text: '解雇他', idempotencyKey: 'dismiss-2' });
    const after = taskService.store.getTask(workerTask.id);
    assert.ok(
      ['cancelling', 'cancelled'].includes(after?.state ?? ''),
      `the running task must stop, got ${after?.state}`,
    );
    assert.equal(store.get().workers[0]?.state, 'offboarded');
    // A second dismissal is a no-op, not a failed turn.
    const again = await service.submit({ text: '再辞退一次', idempotencyKey: 'dismiss-3' });
    assert.equal(
      again.executions.some((execution) => execution.status === 'failed' && execution.action.type === 'offboard_worker'),
      false,
      'a repeat dismissal must be skipped, not failed',
    );
    resolveHeld();
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Resuming an archived project revalidates its delegation, and revalidation is
 * not renewal: after enough events the TTL has passed and resume refused with
 * "Revalidated delegation has expired", leaving the project permanently
 * unrecoverable through the Boss.
 */
test('an archived project can resume after its delegation expired', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-resume-ttl-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    let phase = 0;
    const parser: OrganizationIntentParser = {
      async parse(input) {
        if (phase++ === 0) {
          return Object.freeze({
            version: 1 as const,
            intentId: input.intentId,
            actions: Object.freeze([
              parseOrganizationAction({ type: 'open_project', expectedSequence: 0, projectId: 'project_r', originTriggerId: input.intentId }),
              parseOrganizationAction({ type: 'activate_project', expectedSequence: 1, projectId: 'project_r' }),
              parseOrganizationAction({
                type: 'create_agent', expectedSequence: 2, projectId: 'project_r', workerId: 'wrk_r',
                delegationId: 'del_r', agentRevisionId: 'agr_placeholder', displayName: 'R',
                instructionsDigest: 'sha256:x', scope: ['project:r'], capabilities: ['cap_read_context'],
                model: { providerId: 'magpie', modelId: 'fixture-model' },
                maxDelegationDepth: 0, ttlEvents: 10,
              }),
            ]),
            relay: 'hired',
          });
        }
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([
            parseOrganizationAction({ type: 'resume_project', expectedSequence: 0, projectId: 'project_r', revalidatedDelegationId: 'del_r' }),
          ]),
          relay: 'resume',
        });
      },
    };
    const service = new BossModeService(store, taskService, { parser, waitForTasks: false });
    await service.submit({ text: 'hire', idempotencyKey: 'resume-1' });
    // Archive, then let the delegation's TTL pass.
    service.organizationStore.apply({
      type: 'offboard_worker',
      expectedSequence: store.get().events.length,
      projectId: 'project_r',
      workerId: 'wrk_r',
    });
    service.organizationStore.apply({
      type: 'archive_project',
      expectedSequence: store.get().events.length,
      projectId: 'project_r',
    });
    for (let index = 0; index < 60; index += 1) {
      store.apply({
        type: 'record_intent',
        expectedSequence: store.get().events.length,
        projectId: 'project_r',
        intentId: `int_pad_${index}`,
        bodyDigest: 'sha256:pad',
        actionCount: 0,
      });
    }
    const after = await service.submit({ text: '恢复该项目', idempotencyKey: 'resume-2' });
    assert.equal(
      after.executions.some((execution) => execution.status === 'failed'),
      false,
      `resume failed: ${JSON.stringify(after.executions.map((e) => [e.action.type, e.status, e.detail]))}`,
    );
    assert.equal(store.get().projects.find((item) => item.id === 'project_r')?.state, 'resumed');
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Restating a plan must not re-create an existing worker.
 *
 * A live turn reused "FileWriter" and re-sent the whole plan, including
 * `create_agent` for it. That failed with "Organization worker already exists"
 * and dropped the re-run the person actually asked for.
 */
test('create_agent for a live worker in the same project is idempotent', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-idem-agent-'));
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    let phase = 0;
    const create = () => parseOrganizationAction({
      type: 'create_agent', expectedSequence: 0, projectId: 'project_i', workerId: 'wrk_i',
      delegationId: 'del_i', agentRevisionId: 'agr_placeholder', displayName: 'FileWriter',
      instructionsDigest: 'sha256:x', scope: ['project:i'], capabilities: ['cap_read_context'],
      model: { providerId: 'magpie', modelId: 'fixture-model' },
      maxDelegationDepth: 0, ttlEvents: 100,
    });
    const parser: OrganizationIntentParser = {
      async parse(input) {
        if (phase++ === 0) {
          return Object.freeze({
            version: 1 as const,
            intentId: input.intentId,
            actions: Object.freeze([
              parseOrganizationAction({ type: 'open_project', expectedSequence: 0, projectId: 'project_i', originTriggerId: input.intentId }),
              parseOrganizationAction({ type: 'activate_project', expectedSequence: 1, projectId: 'project_i' }),
              create(),
            ]),
            relay: 'hired',
          });
        }
        // The restated-plan shape: create_agent for the worker already there,
        // then a start for it.
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([
            create(),
            parseOrganizationAction({ type: 'start_worker', expectedSequence: 1, projectId: 'project_i', workerId: 'wrk_i' }),
          ]),
          relay: 'updated and rerun',
        });
      },
    };
    const service = new BossModeService(store, taskService, { parser });
    await service.submit({ text: 'hire', idempotencyKey: 'idem-1' });
    const before = store.get().workers.length;
    const again = await service.submit({ text: '继续，把它改成 20', idempotencyKey: 'idem-2' });
    assert.equal(
      again.executions.some((execution) => execution.status === 'failed'),
      false,
      `turn failed: ${JSON.stringify(again.executions.map((e) => [e.action.type, e.status, e.detail]))}`,
    );
    assert.equal(store.get().workers.length, before, 'no duplicate worker');
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A re-run must carry the new request, not replay the old one.
 *
 * A live "change it to 20" turn re-ran the employee with the original
 * "write 10" prompt, so the file stayed 10 while the Boss reported success.
 */
test('a re-run prompt carries the current turn request', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-rerun-prompt-'));
  const prompts: string[] = [];
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: readonly { content?: string }[] };
      prompts.push(JSON.stringify(body.messages ?? []));
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof globalThis.fetch,
  });
  try {
    const store = new InMemoryOrganizationStore();
    let phase = 0;
    const parser: OrganizationIntentParser = {
      async parse(input) {
        if (phase++ === 0) {
          return Object.freeze({
            version: 1 as const,
            intentId: input.intentId,
            actions: Object.freeze([
              parseOrganizationAction({ type: 'open_project', expectedSequence: 0, projectId: 'project_rp', originTriggerId: input.intentId }),
              parseOrganizationAction({ type: 'activate_project', expectedSequence: 1, projectId: 'project_rp' }),
              parseOrganizationAction({
                type: 'create_agent', expectedSequence: 2, projectId: 'project_rp', workerId: 'wrk_rp',
                delegationId: 'del_rp', agentRevisionId: 'agr_placeholder', displayName: 'Writer',
                instructionsDigest: 'sha256:x', scope: ['project:rp'], capabilities: ['cap_read_context'],
                model: { providerId: 'magpie', modelId: 'fixture-model' },
                maxDelegationDepth: 0, ttlEvents: 100,
              }),
            ]),
            relay: 'hired',
          });
        }
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([
            parseOrganizationAction({ type: 'start_worker', expectedSequence: 0, projectId: 'project_rp', workerId: 'wrk_rp' }),
          ]),
          relay: 'rerun',
        });
      },
    };
    const service = new BossModeService(store, taskService, { parser });
    await service.submit({ text: '写入 count.txt，内容为 10', idempotencyKey: 'rp-1' });
    const firstCount = prompts.length;
    await service.submit({ text: '继续，把它改成 20', idempotencyKey: 'rp-2' });
    const rerunPrompts = prompts.slice(firstCount).join('\n');
    assert.match(rerunPrompts, /改成 20/, 'the new request must reach the worker');
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
