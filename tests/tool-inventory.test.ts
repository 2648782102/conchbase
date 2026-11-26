import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createToolInventoryProvider } from '../src/runtime/tool-inventory.js';
import { createToolRuntime } from '../src/runtime/tool-runtime.js';
import { SqliteTaskStore } from '../src/runtime/task-store.js';

test('the diagnostic inventory matches what a fully-enabled runtime registers', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-inventory-'));
  const store = new SqliteTaskStore(path.join(directory, 'runtime.sqlite'));
  const runtime = await createToolRuntime({
    root: directory,
    permissionLevel: 'trusted',
    allowWrites: true,
    enableGit: true,
    enableHttp: true,
    enableSearchTools: true,
    searchUrl: 'http://127.0.0.1:4319/search?q={query}',
    enableDocuments: true,
    enableImageTools: true,
    vision: async () => 'described',
    enableLocalTimeTools: true,
    localTimeStore: store.localTime,
    enableLocalDraftsTools: true,
    draftStore: store.drafts,
    enableKnowledgeTools: true,
    memoryStore: store.memory,
    organizationSnapshot: () => store.organization.get(),
    enableDeveloperTools: true,
    enableDeviceTools: true,
    deviceAdapters: {
      clipboardRead: async () => 'x',
      clipboardWrite: async () => { /* no-op */ },
      notify: async () => { /* no-op */ },
    },
  });
  try {
    const registered = runtime.tools.list().map((definition) => `${definition.id}:${definition.sideEffect}`).sort();
    const inventory = createToolInventoryProvider().list().map((definition) => `${definition.id}:${definition.sideEffect}`).sort();
    assert.deepEqual(inventory, registered);
  } finally {
    await runtime.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
