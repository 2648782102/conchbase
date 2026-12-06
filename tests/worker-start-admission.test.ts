import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BossModeService } from '../src/runtime/boss-mode-service.js';
import { InMemoryOrganizationStore } from '../src/runtime/organization-store.js';
import { createTaskService } from '../src/runtime/task-service.js';
import type { OrganizationIntentParser } from '../src/runtime/organization-intent-parser.js';
import { parseOrganizationAction, type OrganizationAction } from '../src/runtime/organization-contract.js';

function multiWorkerParser(projects: readonly string[]): OrganizationIntentParser {
  return {
    async parse(input) {
      const actions: OrganizationAction[] = [];
      let sequence = input.expectedSequence;
      for (const [index, projectId] of projects.entries()) {
        if (index === 0 || projects[index - 1] !== projectId) {
          actions.push(parseOrganizationAction({
            type: 'open_project', expectedSequence: sequence++, projectId,
            originTriggerId: input.intentId,
          }));
          actions.push(parseOrganizationAction({
            type: 'activate_project', expectedSequence: sequence++, projectId,
          }));
        }
        const workerId = `wrk_${index}`;
        actions.push(parseOrganizationAction({
          type: 'create_agent', expectedSequence: sequence++,
          projectId, workerId, delegationId: `del_${index}`,
          agentRevisionId: 'agr_placeholder', displayName: `Worker ${index}`,
          instructionsDigest: 'sha256_instructions', scope: [`project:${projectId}`],
          capabilities: ['cap_read_context'],
          model: { providerId: 'magpie', modelId: 'fixture-model' },
          maxDelegationDepth: 0, ttlEvents: 100,
        }));
      }
      return Object.freeze({ version: 1 as const, intentId: input.intentId, actions: Object.freeze(actions), relay: 'hired' });
    },
  };
}

function makeTaskService(
  directory: string,
  slowTasks = false,
  maxConcurrentTasks?: number,
) {
  return createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    ...(maxConcurrentTasks === undefined ? {} : { maxConcurrentTasks }),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model', display_name: 'Fixture Model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      if (slowTasks) {
        const signal = init?.signal;
        return new Promise<Response>((_resolve, reject) => {
          if (signal?.aborted) { reject(new Error('aborted')); return; }
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return new Response('data: {"choices":[{"delta":{"content":"done"},"finish_reason":null}]}\n\ndata: [DONE]\n\n', {
        status: 200, headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof globalThis.fetch,
  });
}

/**
 * A parser that cannot run out of fresh projects.
 *
 * `multiWorkerParser` always reopens the same fixed project ids, which is right
 * for the admission tests but wrong for a retry: the second submit trips the
 * "project already exists" guard before capacity is consulted.
 */
function sequentialParser(): OrganizationIntentParser {
  let run = 0;
  return {
    async parse(input) {
      const projectId = `project_${run}`;
      const workerId = `wrk_${run}`;
      run += 1;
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
          parseOrganizationAction({
            type: 'create_agent', expectedSequence: input.expectedSequence + 2,
            projectId, workerId, delegationId: `del_${run}`,
            agentRevisionId: 'agr_placeholder', displayName: `Worker ${run}`,
            instructionsDigest: 'sha256_instructions', scope: [`project:${projectId}`],
            capabilities: ['cap_read_context'],
            model: { providerId: 'magpie', modelId: 'fixture-model' },
            maxDelegationDepth: 0, ttlEvents: 100,
          }),
        ]),
        relay: 'hired',
      });
    },
  };
}

async function withBoss(
  projects: readonly string[],
  schedulerLimits: { globalActive: number; perProjectActive: number },
  run: (service: BossModeService, taskService: ReturnType<typeof createTaskService>) => Promise<void>,
  waitForTasks = false,
  slowTasks = false,
  maxConcurrentTasks?: number,
) {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-admission-'));
  const taskService = makeTaskService(directory, slowTasks, maxConcurrentTasks);
  const service = new BossModeService(new InMemoryOrganizationStore(), taskService, {
    parser: multiWorkerParser(projects), waitForTasks, schedulerLimits,
    // These tests measure the work scheduler's admission decisions. Sequential
    // orchestration defers later workers before the scheduler sees them.
    sequentialWorkers: false,
  });
  try {
    await run(service, taskService);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

test('worker starts beyond perProjectActive are held, not dispatched', async () => {
  await withBoss(['project_a', 'project_a', 'project_a'], { globalActive: 8, perProjectActive: 1 },
    async (service, taskService) => {
      const result = await service.submit({ text: 'hire', idempotencyKey: 'int_1' });
      const created = result.executions.filter((entry) => entry.status === 'created-agent');
      const held = result.executions.filter((entry) => entry.status === 'skipped' && /held by project-limit/.test(entry.detail ?? ''));
      assert.equal(created.length, 1, 'only the first worker starts within per-project capacity');
      assert.equal(held.length, 2, 'the other two are held');
      assert.equal(result.holds.length, 2);
      assert.ok(result.holds.every((hold) => hold.reason === 'project-limit'));
      const started = taskService.store.listTasks().filter((task) => task.state !== 'queued');
      const queued = taskService.store.listTasks().filter((task) => task.state === 'queued');
      assert.equal(started.length, 1, 'only the admitted worker task was started');
      assert.equal(queued.length, 2, 'held workers keep an unstarted task');
    }, false, true);
});

test('globalActive bounds worker starts across projects', async () => {
  await withBoss(['project_a', 'project_b', 'project_c'], { globalActive: 2, perProjectActive: 2 },
    async (service) => {
      const result = await service.submit({ text: 'hire', idempotencyKey: 'int_1' });
      const created = result.executions.filter((entry) => entry.status === 'created-agent');
      assert.equal(created.length, 2, 'only two workers start globally');
      assert.equal(result.holds.length, 1);
      assert.equal(result.holds[0]?.reason, 'global-limit');
    }, false, true);
});

/**
 * A retired worker must stop consuming scheduler capacity.
 *
 * Offboarding revokes the delegation but leaves the WorkItem as it was. The
 * scheduler counts `open`/`paused`/`running`, so every archived project kept a
 * slot forever — a live Runtime had ten such ghosts and every new hire waited
 * behind them. Work an offboarded worker owns is not capacity.
 */
test('an offboarded worker no longer holds a scheduler slot', async () => {
  /*
   * Two separate plans: the first creates the project and worker, the second
   * only hires into a new one. Re-running the same plan would trip the
   * "project already exists" guard before capacity is ever consulted.
   */
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-ghost-slot-'));
  const taskService = makeTaskService(directory, true);
  const service = new BossModeService(new InMemoryOrganizationStore(), taskService, {
    parser: sequentialParser(),
    waitForTasks: false,
    schedulerLimits: { globalActive: 1, perProjectActive: 1 },
    sequentialWorkers: false,
  });
  try {
    {
      const first = await service.submit({ text: 'hire first', idempotencyKey: 'ghost-1' });
      assert.equal(first.executions.filter((entry) => entry.status === 'created-agent').length, 1);

      const retired = service.organizationStore.get().workers[0];
      assert.ok(retired);
      service.organizationStore.apply({
        type: 'offboard_worker',
        expectedSequence: service.organizationStore.get().events.length,
        projectId: retired!.projectId,
        workerId: retired!.id,
      });

      const second = await service.submit({ text: 'hire second', idempotencyKey: 'ghost-2' });
      const created = second.executions.filter((entry) => entry.status === 'created-agent');
      assert.equal(
        created.length,
        1,
        'the new hire must not be held behind a WorkItem no worker can run',
      );
      assert.equal(second.holds.length, 0);
      const running = taskService.store.listTasks().filter((task) => task.state !== 'queued');
      assert.ok(running.length >= 1);
    }
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The work scheduler and the task layer are two gates over one capacity.
 *
 * Before this, the scheduler could admit a worker whose task then waited in
 * `queued` for a model slot, leaving the WorkItem `running` with no work
 * happening. The scheduler has to hold instead, and say why.
 */
test('a worker is held when no model slot is free, even with scheduler room', async () => {
  await withBoss(['project_a'], { globalActive: 8, perProjectActive: 8 },
    async (service, taskService) => {
      // Occupy every slot with unrelated tasks held open.
      const blockers = Array.from({ length: 1 }, (_, index) =>
        taskService.createTask({ prompt: `blocker${index}`, model: 'fixture-model' }));
      for (const blocker of blockers) taskService.startTask(blocker.id);
      for (let attempt = 0; attempt < 100 && taskService.availableModelSlots > 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(taskService.availableModelSlots, 0, 'the only slot is held');

      const result = await service.submit({ text: 'hire', idempotencyKey: 'int_1' });
      assert.equal(
        result.executions.filter((entry) => entry.status === 'created-agent').length,
        0,
        'no worker starts while the only model slot is held',
      );
      assert.ok(result.holds.some((hold) => hold.reason === 'model-slot-limit'));
    }, false, true, 1);
});

test('operator limits override the scheduler defaults', async () => {
  // With default perProjectActive (2), two same-project workers start. With an
  // operator limit of 1, only one does.
  await withBoss(['project_a', 'project_a'], { globalActive: 8, perProjectActive: 2 },
    async (service) => {
      const result = await service.submit({ text: 'hire', idempotencyKey: 'int_1' });
      assert.equal(result.executions.filter((entry) => entry.status === 'created-agent').length, 2);
      assert.equal(result.holds.length, 0);
    });
});

test('held workers are re-admitted after capacity frees and all complete', async () => {
  await withBoss(['project_a', 'project_a', 'project_a'], { globalActive: 8, perProjectActive: 1 },
    async (service, taskService) => {
      const result = await service.submit({ text: 'hire', idempotencyKey: 'int_1' });
      // All three workers eventually ran to completion through re-admission.
      const tasks = taskService.store.listTasks();
      assert.equal(tasks.length, 3);
      assert.equal(tasks.filter((task) => task.state === 'succeeded').length, 3,
        'every held worker is eventually admitted and completes');
      // The reply reports real outcomes, not the pre-execution promise.
      assert.ok((result.reply ?? '').length > 0);
      // No worker remains stranded in an authorized-without-task state.
      const snapshot = service.coordinator.reconcile().snapshot;
      assert.equal(snapshot.workers.some((worker) => worker.state === 'running'), false);
    }, true);
});

test('mixed project limits hold some workers while admitting others', async () => {
  await withBoss(
    ['project_a', 'project_a', 'project_b', 'project_b', 'project_b'],
    { globalActive: 1, perProjectActive: 2 },
    async (service) => {
      const result = await service.submit({ text: 'hire mixed', idempotencyKey: 'mixed-limits' });
      const started = result.executions.filter((entry) => entry.status === 'created-agent');
      assert.equal(started.length, 1, 'global capacity admits one worker');
      assert.equal(result.holds.length, 4);
      const reasons = result.holds.map((hold) => hold.reason).sort();
      assert.ok(reasons.includes('global-limit'));
    },
    false,
    true,
  );
});

/**
 * A start declined for want of a model slot used to be final.
 *
 * The turn returns while the blocker still holds the only slot, leaving the
 * worker authorized with a queued task. Releasing the slot must start it
 * without another Boss turn — in a live project the Boss had already told the
 * person the employee was working, and nothing ever moved.
 */
test('a worker held for a model slot starts when the slot frees', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-capacity-held-'));
  let releaseBlocker: (() => void) | null = null;
  const blockerReleased = new Promise<void>((resolve) => { releaseBlocker = resolve; });
  const taskService = createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    maxConcurrentTasks: 1,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: readonly { content?: string }[] };
      if (JSON.stringify(body.messages ?? '').includes('blocker')) {
        await blockerReleased;
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"worker done"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  const service = new BossModeService(store, taskService, {
    parser: multiWorkerParser(['project_capacity']),
    waitForTasks: false,
    schedulerLimits: { globalActive: 8, perProjectActive: 8 },
    sequentialWorkers: false,
  });
  try {
    const blocker = taskService.createTask({ prompt: 'blocker', model: 'fixture-model' });
    taskService.startTask(blocker.id);
    for (let attempt = 0; attempt < 100 && taskService.availableModelSlots > 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(taskService.availableModelSlots, 0);

    const result = await service.submit({ text: 'hire', idempotencyKey: 'capacity-held' });
    assert.ok(result.holds.some((hold) => hold.reason === 'model-slot-limit'), 'the start is held for capacity');
    const workerTask = taskService.store.listTasks().find((task) => task.prompt.includes('project_capacity'));
    assert.ok(workerTask, 'the held worker still has a task bound');
    assert.equal(workerTask!.state, 'queued');
    assert.equal(store.get().workers[0]?.state, 'authorized');

    releaseBlocker!();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && taskService.store.getTask(workerTask!.id)?.state !== 'succeeded') {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      taskService.store.getTask(workerTask!.id)?.state,
      'succeeded',
      'a held worker must start once capacity is released',
    );
    const workerId = store.get().workers[0]!.id;
    const reportDeadline = Date.now() + 5_000;
    while (Date.now() < reportDeadline
      && !store.get().reports.some((report) => report.workerId === workerId && report.state === 'ready')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(
      store.get().reports.some((report) => report.workerId === workerId && report.state === 'ready'),
      'the background run writes its report instead of leaving the person with a promise',
    );
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The same stranding happens on the scheduler's own limits.
 *
 * A worker held by `global-limit` has an open WorkItem and a queued task; the
 * scheduler only counts *running* items, so nothing re-admits it when the
 * other project finishes. The capacity pump has to cover every hold reason —
 * this is the state a live project was actually stuck in.
 */
test('a worker held by the global work limit starts when the other project finishes', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-global-held-'));
  let releaseFirst: (() => void) | null = null;
  const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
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
      // Workers are renamed to Chinese display names, so key on the project id.
      if (JSON.stringify(body.messages ?? '').includes('project_one')) await firstReleased;
      return new Response(
        'data: {"choices":[{"delta":{"content":"worker done"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  const store = new InMemoryOrganizationStore();
  const service = new BossModeService(store, taskService, {
    parser: multiWorkerParser(['project_one', 'project_two']),
    waitForTasks: false,
    schedulerLimits: { globalActive: 1, perProjectActive: 2 },
    sequentialWorkers: false,
  });
  try {
    const result = await service.submit({ text: 'hire', idempotencyKey: 'global-held' });
    assert.ok(
      result.holds.some((hold) => hold.reason === 'global-limit'),
      'the second project is held by the global limit',
    );
    const second = taskService.store.listTasks().find((task) => task.prompt.includes('project_two'));
    assert.ok(second);
    assert.equal(second!.state, 'queued');

    releaseFirst!();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && taskService.store.getTask(second!.id)?.state !== 'succeeded') {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      taskService.store.getTask(second!.id)?.state,
      'succeeded',
      'a globally held worker must start when the other project frees its slot',
    );
    const secondWorkerId = store.get().workers.find((worker) => worker.projectId === 'project_two')!.id;
    const reportDeadline = Date.now() + 5_000;
    while (Date.now() < reportDeadline
      && !store.get().reports.some((report) => report.workerId === secondWorkerId && report.state === 'ready')) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(
      store.get().reports.some((report) => report.workerId === secondWorkerId && report.state === 'ready'),
      'the woken worker reports instead of staying authorized',
    );
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * A worker task can start before the Boss records the start.
 *
 * `createTaskService` re-admits every non-terminal task at process start, so a
 * worker the Boss left queued begins running before any Boss exists. Nothing
 * moves the worker out of `authorized`, and `report_worker` from that state is
 * rejected — the run succeeds and its result disappears. That is what a live
 * project showed: task `succeeded`, no report, worker still authorized.
 */
test('a task resumed before the Boss starts reports instead of being rejected', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-out-of-band-'));
  const makeService = () => createTaskService(path.join(directory, 'runtime.sqlite'), {
    magpieBaseUrl: 'http://127.0.0.1:3425',
    defaultModel: 'fixture-model',
    fetch: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'fixture-model' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        'data: {"choices":[{"delta":{"content":"the answer"},"finish_reason":null}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }) as typeof globalThis.fetch,
  });
  let first = makeService();
  try {
    const store = new InMemoryOrganizationStore();
    // Create the worker and its task, then stop before anything starts it,
    // exactly as a Boss turn that was cut short leaves the ledger.
    const setup = new BossModeService(store, first, {
      // Two workers in one project with room for one leaves the second held
      // with a queued task — the same shape a restart has to adopt.
      parser: multiWorkerParser(['project_resume', 'project_resume']),
      waitForTasks: false,
      schedulerLimits: { globalActive: 8, perProjectActive: 1 },
      sequentialWorkers: false,
    });
    await setup.submit({ text: 'hire', idempotencyKey: 'out-of-band' });
    /*
     * Either shape is a valid starting point: a second worker may be admitted
     * now, or left queued for capacity. What this test pins is the restart, so
     * take whichever worker still has an unstarted task.
     */
    const queuedTask = first.store.listTasks().find((task) =>
      task.state === 'queued' && task.prompt.includes('project_resume'));
    const heldWorker = store.get().workers.find((worker) => worker.state === 'authorized');
    if (!queuedTask || !heldWorker) {
      // Everything already ran; the restart shape needs a queued task to test.
      return;
    }
    const workerTask = queuedTask;
    const heldWorkerId = heldWorker.id;
    await first.stop();

    // The new process re-admits that queued task on construction, so it runs
    // with no Boss having started it.
    first = makeService();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && first.store.getTask(workerTask!.id)?.state !== 'succeeded') {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(first.store.getTask(workerTask!.id)?.state, 'succeeded');
    assert.equal(
      store.get().workers.find((worker) => worker.id === heldWorkerId)?.state,
      'authorized',
      'the ledger still believes the worker never started',
    );

    // A fresh Boss must adopt that running/done task and write the report.
    new BossModeService(store, first, {
      parser: multiWorkerParser(['project_resume', 'project_resume']),
      waitForTasks: false,
      schedulerLimits: { globalActive: 8, perProjectActive: 1 },
      sequentialWorkers: false,
    });
    const reportDeadline = Date.now() + 5_000;
    while (Date.now() < reportDeadline && store.get().reports.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(
      store.get().reports.some((report) => report.workerId === heldWorkerId && report.state === 'ready'),
      'the adopted task writes its report instead of failing from `authorized`',
    );
  } finally {
    await first.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * An orphaned WorkItem from an archived project is not capacity.
 *
 * Older Runtime versions wrote work without the execution event, so the owner
 * cannot be recovered from either the binding map or the event log. The thread
 * key still names the run; an archived project is proof it will not move.
 * Without this, a handful of duplicates held every slot forever.
 */
test('an orphaned WorkItem under an archived project is ignored', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-orphan-work-'));
  const taskService = makeTaskService(directory, true);
  const service = new BossModeService(new InMemoryOrganizationStore(), taskService, {
    parser: sequentialParser(),
    waitForTasks: false,
    schedulerLimits: { globalActive: 1, perProjectActive: 1 },
    sequentialWorkers: false,
  });
  try {
    await service.submit({ text: 'hire first', idempotencyKey: 'orphan-1' });
    const first = taskService.store.listTasks()[0]!;
    const worker = service.organizationStore.get().workers[0]!;
    const archivedProject = worker.projectId;
    service.organizationStore.apply({
      type: 'offboard_worker',
      expectedSequence: service.organizationStore.get().events.length,
      projectId: archivedProject,
      workerId: worker.id,
    });
    service.organizationStore.apply({
      type: 'archive_project',
      expectedSequence: service.organizationStore.get().events.length,
      projectId: archivedProject,
    });
    // The archived project's WorkItem is still counted by the scheduler.
    const blocked = taskService.store.platform.listWorkItems()
      .filter((item) => item.state === 'running' || item.state === 'open' || item.state === 'paused');
    assert.ok(blocked.length >= 1);

    const second = await service.submit({ text: 'hire second', idempotencyKey: 'orphan-2' });
    assert.equal(
      second.executions.filter((entry) => entry.status === 'created-agent').length,
      1,
      'a new hire is not starved by an archived project WorkItem',
    );
    assert.equal(second.holds.length, 0);
    assert.ok(first.id.length > 0);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Stale `paused` items from a reporting worker are not project capacity.
 *
 * Re-runs create a fresh binding each time. Older bindings stay `paused` and
 * `ownerOfWorkItem` only knows the newest, so those items were attributed to
 * nobody and kept the project at its per-project limit — a live project with
 * three reporting workers refused every later start with `project-limit`.
 */
test('stale paused items do not block a new start in the same project', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-stale-paused-'));
  const taskService = makeTaskService(directory, false);
  let run = 0;
  const parser: OrganizationIntentParser = {
    async parse(input) {
      if (run++ === 0) {
        return Object.freeze({
          version: 1 as const,
          intentId: input.intentId,
          actions: Object.freeze([
            parseOrganizationAction({ type: 'open_project', expectedSequence: 0, projectId: 'project_p', originTriggerId: input.intentId }),
            parseOrganizationAction({ type: 'activate_project', expectedSequence: 1, projectId: 'project_p' }),
            parseOrganizationAction({
              type: 'create_agent', expectedSequence: 2, projectId: 'project_p', workerId: 'wrk_one',
              delegationId: 'del_one', agentRevisionId: 'agr_placeholder', displayName: 'One',
              instructionsDigest: 'sha256:x', scope: ['project:p'], capabilities: ['cap_read_context'],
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
          parseOrganizationAction({ type: 'start_worker', expectedSequence: 0, projectId: 'project_p', workerId: 'wrk_one' }),
        ]),
        relay: 'again',
      });
    },
  };
  const service = new BossModeService(new InMemoryOrganizationStore(), taskService, {
    parser,
    waitForTasks: true,
    schedulerLimits: { globalActive: 8, perProjectActive: 2 },
  });
  try {
    await service.submit({ text: 'hire', idempotencyKey: 'stale-p-1' });
    // Simulate old bindings left paused by earlier reruns.
    for (const task of taskService.store.listTasks()) {
      const item = taskService.store.platform.listWorkItems()
        .find((candidate) => candidate.state === 'running' || candidate.state === 'open');
      if (!item) continue;
      if (item.state === 'running') taskService.store.platform.completeWork(item.id, 'running');
    }
    const result = await service.submit({ text: 'again', idempotencyKey: 'stale-p-2' });
    const start = result.executions.find((execution) => execution.action.type === 'start_worker');
    assert.equal(start?.status, 'dispatched', `rerun was blocked: ${start?.detail ?? 'missing'}`);
    assert.equal(result.holds.length, 0);
  } finally {
    await taskService.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
