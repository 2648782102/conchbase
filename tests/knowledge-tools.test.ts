import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SqliteAgentMemoryStore } from '../src/runtime/agent-memory.js';
import type { OrganizationSnapshot } from '../src/runtime/organization-contract.js';
import { createKnowledgeTools } from '../src/runtime/knowledge-tools.js';
import { ToolRejectedError } from '../src/runtime/tool-provider.js';

function snapshot(): OrganizationSnapshot {
  return {
    version: 1,
    bossSession: { version: 1, id: 'boss_1', state: 'active', projectIds: ['p1'] },
    projects: [{ version: 1, id: 'p1', bossSessionId: 'boss_1', originTriggerId: 'trg_1', state: 'active' }],
    delegations: [], workers: [], reports: [], attentionRequests: [], events: [],
  };
}

function tools() {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-knowledge-'));
  const database = new DatabaseSync(path.join(directory, 'runtime.sqlite'));
  const memory = new SqliteAgentMemoryStore(database);
  memory.initialize();
  return {
    provider: createKnowledgeTools({ memory, organization: () => snapshot() }),
    memory,
    cleanup: () => { database.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('knowledge tools advertise strict read/write schemas', () => {
  const { provider, cleanup } = tools();
  try {
    assert.deepEqual(provider.list().map((tool) => tool.id), [
      'memory_list', 'memory_propose', 'memory_retract', 'project_status', 'project_export',
    ]);
    for (const tool of provider.list()) {
      assert.equal(tool.version, 1);
      assert.equal((tool.parameters as { additionalProperties?: unknown }).additionalProperties, false);
      assert.equal(tool.sideEffect, ['memory_list', 'project_status'].includes(tool.id) ? 'read' : 'write');
    }
  } finally { cleanup(); }
});

test('memory proposal, list, and retract preserve Runtime authority', async () => {
  const { provider, memory, cleanup } = tools();
  try {
    const proposed = await provider.invoke('memory_propose', {
      scope: 'project', scopeId: 'p1', key: 'style', title: 'Style', body: 'Reply briefly',
      sourceIntentId: 'intent_1',
    });
    assert.equal(proposed.evidence?.facts.status, 'ok');
    const listed = await provider.invoke('memory_list', { scope: 'project', scopeId: 'p1' });
    assert.match(String(listed.summary), /Style/);
    const id = String(proposed.evidence?.facts.id);
    const retracted = await provider.invoke('memory_retract', { id });
    assert.equal(retracted.evidence?.facts.status, 'ok');
    assert.equal(memory.get(id), null);
    assert.equal(memory.isRetracted('project', 'p1', 'style'), true);
  } finally { cleanup(); }
});

test('runtime scope proposals require explicit confirmation', async () => {
  const { provider, cleanup } = tools();
  try {
    await assert.rejects(
      async () => await provider.invoke('memory_propose', {
        scope: 'runtime', key: 'global_style', title: 'Global', body: 'Always reply briefly',
      }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'confirmation_required',
    );
  } finally { cleanup(); }
});

test('project tools read Runtime-owned snapshots and fail closed', async () => {
  const { provider, cleanup } = tools();
  try {
    const status = await provider.invoke('project_status', { projectId: 'p1' });
    assert.equal(status.evidence?.facts.status, 'ok');
    assert.match(String(status.summary), /active/);
    const exported = await provider.invoke('project_export', { projectId: 'p1' });
    assert.equal(exported.evidence?.facts.status, 'ok');
    assert.equal(exported.evidence?.facts.projectId, 'p1');
    assert.equal(String(exported.summary).length > 0, true);
    await assert.rejects(
      async () => await provider.invoke('project_status', { projectId: 'missing' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'not_found',
    );
  } finally { cleanup(); }
});
