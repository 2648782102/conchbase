import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createToolRuntime } from '../src/runtime/tool-runtime.js';
import { SqliteTaskStore } from '../src/runtime/task-store.js';
import { createMacOsDeviceAdapters } from '../src/runtime/device-tools.js';

function workspace(): { root: string; store: SqliteTaskStore; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'conchbase-availability-'));
  writeFileSync(path.join(root, 'note.txt'), 'hello availability\n');
  const store = new SqliteTaskStore(path.join(root, 'runtime.sqlite'));
  return { root, store, cleanup: () => { store.close(); rmSync(root, { recursive: true, force: true }); } };
}

async function runtimeFor(root: string, store: SqliteTaskStore) {
  return createToolRuntime({
    root,
    allowWrites: true,
    enableGit: true,
    enableDocuments: true,
    enableLocalTimeTools: true, localTimeStore: store.localTime,
    enableLocalDraftsTools: true, draftStore: store.drafts,
    enableKnowledgeTools: true, memoryStore: store.memory,
    organizationSnapshot: () => store.organization.get(),
    enableDeveloperTools: true,
    testCommands: [],
    enableDeviceTools: true,
    deviceAdapters: createMacOsDeviceAdapters({
      run: async () => ({ code: 0, stdout: '', stderr: '' }),
    }),
  });
}

test('every registered capability family can be invoked through the real runtime', async () => {
  const { root, store, cleanup } = workspace();
  const runtime = await runtimeFor(root, store);
  try {
    const ids = runtime.tools.list().map((tool) => tool.id);
    for (const id of ids) {
      assert.equal(runtime.tools.has(id), true, `${id} must be callable`);
    }
    const calls: readonly [string, Record<string, string>][] = [
      ['workspace_list', {}],
      ['workspace_read', { path: 'note.txt' }],
      ['text_search', { pattern: 'hello' }],
      ['search_workspace', { pattern: 'hello' }],
      ['find_files', { pattern: '*.txt' }],
      ['workspace_write', { path: 'written.txt', content: 'x' }],
      ['workspace_copy', { from: 'written.txt', to: 'copied.txt' }],
      ['workspace_move', { from: 'copied.txt', to: 'moved.txt' }],
      ['workspace_delete', { path: 'moved.txt' }],
      ['document_info', { path: 'note.txt' }],
      ['document_read', { path: 'note.txt' }],
      ['calendar_create', {
        title: 'Review', startAt: '2031-01-01T09:00:00.000Z', endAt: '2031-01-01T10:00:00.000Z',
        idempotencyKey: 'availability-cal',
      }],
      ['calendar_list', {}],
      ['mail_draft_create', { recipient: 'a@example.com', subject: 'Hi', body: 'Body', idempotencyKey: 'availability-mail' }],
      ['mail_draft_list', {}],
      ['memory_propose', { scope: 'project', scopeId: 'p1', key: 'k', title: 'T', body: 'B' }],
      ['memory_list', {}],
      ['repo_search', { pattern: 'hello' }],
      ['system_info', {}],
      ['notify', { title: 'Availability', message: 'ok' }],
      ['clipboard_write', { text: 'availability' }],
      ['clipboard_read', {}],
      ['test_run', { id: 'declared-only' }],
    ];
    for (const [id, args] of calls) {
      if (id === 'test_run') {
        await assert.rejects(
          async () => await runtime.tools.invoke(id, args),
          (cause: unknown) => (cause as { code?: string }).code === 'unknown_test_command',
          'test_run must reject undeclared ids',
        );
        continue;
      }
      const result = await runtime.tools.invoke(id, args);
      assert.equal(typeof result.summary, 'string', `${id} must return a summary`);
    }
    assert.equal(readFileSync(path.join(root, 'written.txt'), 'utf8'), 'x');
  } finally {
    await runtime.close();
    cleanup();
  }
});

test('CLI wires device tools when the operator enables them', () => {
  const source = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  const sites = [...source.matchAll(/createToolRuntime\(\{[\s\S]*?\n\s*\}\)/g)].map((match) => match[0]);
  assert.equal(sites.length, 2);
  for (const site of sites) {
    assert.match(site, /enableDeviceTools: true/);
    assert.match(site, /deviceAdapters: createMacOsDeviceAdapters\(\)/);
  }
});
