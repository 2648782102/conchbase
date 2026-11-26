import assert from 'node:assert/strict';
import test from 'node:test';
import { createToolRuntime } from '../src/runtime/tool-runtime.js';
import { filterToolProvider, minimumLevelFor, toolVisibleAt } from '../src/runtime/tool-availability.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('risk levels map to the permission ladder', () => {
  assert.equal(minimumLevelFor({ id: 'workspace_read', sideEffect: 'read' }), 'strict');
  assert.equal(minimumLevelFor({ id: 'workspace_write', sideEffect: 'write' }), 'standard');
  assert.equal(minimumLevelFor({ id: 'workspace_delete', sideEffect: 'write' }), 'trusted');
  assert.equal(minimumLevelFor({ id: 'git_push', sideEffect: 'external' }), 'trusted');
  assert.equal(minimumLevelFor({ id: 'clipboard_read', sideEffect: 'read' }), 'standard');
  assert.equal(minimumLevelFor({ id: 'test_run', sideEffect: 'read' }), 'trusted');
});

test('strict sees only read-only local tools', () => {
  assert.equal(toolVisibleAt('strict', { id: 'workspace_read', sideEffect: 'read' }), true);
  assert.equal(toolVisibleAt('strict', { id: 'workspace_write', sideEffect: 'write' }), false);
  assert.equal(toolVisibleAt('strict', { id: 'http_fetch', sideEffect: 'external' }), false);
});

test('trusted exposes every family when its prerequisites are present', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-trust-'));
  const runtime = await createToolRuntime({
    root: directory,
    permissionLevel: 'trusted',
    allowWrites: true,
    enableGit: true,
    enableDocuments: true,
    enableDeveloperTools: true,
    enableDeviceTools: true,
    deviceAdapters: {
      clipboardRead: async () => 'x',
      clipboardWrite: async () => { /* no-op */ },
      notify: async () => { /* no-op */ },
    },
  });
  try {
    const ids = runtime.tools.list().map((tool) => tool.id);
    for (const id of ['workspace_write', 'git_status', 'document_read', 'diff_apply', 'clipboard_read', 'system_info']) {
      assert.equal(ids.includes(id), true, `${id} should be visible at trusted`);
    }
  } finally {
    await runtime.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('filter hides tools above the level and refuses to invoke them', async () => {
  const provider = {
    list: () => [
      { id: 'workspace_read', version: 1 as const, description: 'r', sideEffect: 'read' as const },
      { id: 'workspace_write', version: 1 as const, description: 'w', sideEffect: 'write' as const },
    ],
    has: () => true,
    invoke: () => ({ ok: true, summary: 'x', digest: 'd', bytes: 1 }),
  };
  const strict = filterToolProvider(provider, 'strict');
  assert.deepEqual(strict.list().map((tool) => tool.id), ['workspace_read']);
  assert.equal(strict.has('workspace_write'), false);
});
