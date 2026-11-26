import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskService } from '../src/runtime/task-service.js';
import { SqliteTaskStore } from '../src/runtime/task-store.js';
import type { ToolProvider } from '../src/runtime/tool-provider.js';

function tool(): ToolProvider {
  return {
    list: () => [{ id: 'workspace_list', version: 1 as const, description: 'list', sideEffect: 'read' as const }],
    has: (id) => id === 'workspace_list',
    invoke: () => ({ ok: true, summary: 'listed', digest: 'sha256:x', bytes: 6 }),
  };
}

/** Always asks for another tool call, so the loop can never finish on its own. */
function alwaysToolFetch(): typeof globalThis.fetch {
  return (async () => new Response(
    `data: ${JSON.stringify({
      choices: [{
        delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'workspace_list', arguments: '{}' } }] },
        finish_reason: 'tool_calls',
      }],
    })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )) as typeof globalThis.fetch;
}

test('a task that needs more turns yields and resumes instead of failing', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-long-'));
  const service = new TaskService(
    new SqliteTaskStore(path.join(directory, 'runtime.sqlite')),
    {
      magpieBaseUrl: 'http://127.0.0.1:3425',
      defaultModel: 'fixture/model',
      fetch: alwaysToolFetch(),
    },
    { async listModels() { return Object.freeze([{ id: 'fixture/model', displayName: 'F' }]); } },
    { tools: tool() },
  );
  try {
    const agent = await service.createAgent({
      name: 'Long', instructions: 'Keep working.', providerId: 'magpie', modelId: 'fixture/model',
      grantedCapabilities: [{ kind: 'tool', name: 'workspace_list' }],
    });
    const task = await service.createAgentTask({ prompt: 'keep going', agentId: agent.id });
    service.startTask(task.id);
    const first = await service.waitForTask(task.id);
    // Either it is still working in a later slice, or it hit the explicit
    // continuation cap — both are progress; a hard failure is not.
    assert.notEqual(first.state, 'failed', `unexpected failure: ${first.error ?? ''}`);
    const yields = service.store.listTaskEvents(task.id).filter((event) => event.data.kind === 'slice_yield');
    assert.ok(yields.length >= 1, 'the budget boundary must be recorded as a yield');
  } finally {
    service.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
