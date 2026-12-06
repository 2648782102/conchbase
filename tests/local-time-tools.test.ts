import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SqliteLocalTimeStore, migrateLocalTimeSchema } from '../src/runtime/local-time-store.js';
import { createLocalTimeTools } from '../src/runtime/local-time-tools.js';
import { ToolRejectedError } from '../src/runtime/tool-provider.js';

const NOW = '2026-01-01T00:00:00.000Z';

function tools() {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-local-time-tools-'));
  const database = new DatabaseSync(path.join(directory, 'runtime.sqlite'));
  migrateLocalTimeSchema(database);
  const store = new SqliteLocalTimeStore(database);
  return {
    tools: createLocalTimeTools({ store, now: () => NOW }),
    store,
    cleanup: () => { database.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('local time tools advertise eight bounded read/write tools', () => {
  const { tools: provider, cleanup } = tools();
  try {
    assert.deepEqual(provider.list().map((tool) => tool.id), [
      'calendar_list', 'calendar_create', 'calendar_update', 'calendar_delete',
      'reminder_list', 'reminder_create', 'reminder_snooze', 'reminder_complete',
    ]);
    for (const tool of provider.list()) {
      assert.equal(tool.version, 1);
      assert.equal((tool.parameters as { additionalProperties?: unknown }).additionalProperties, false);
      const properties = Object.keys((tool.parameters as { properties: Record<string, unknown> }).properties);
      if (tool.id.endsWith('list')) {
        assert.deepEqual(properties, []);
      } else {
        assert.ok(properties.length > 0, `${tool.id} must publish callable parameters`);
        assert.ok(properties.includes('idempotencyKey') || ['calendar_update', 'calendar_delete', 'reminder_snooze', 'reminder_complete'].includes(tool.id));
      }
      assert.equal(tool.sideEffect, tool.id.includes('list') ? 'read' : 'write');
    }
  } finally {
    cleanup();
  }
});

test('calendar create and list keep bounded evidence', async () => {
  const { tools: provider, cleanup } = tools();
  try {
    const created = await provider.invoke('calendar_create', {
      title: 'Standup', startAt: '2030-01-01T09:00:00.000Z', endAt: '2030-01-01T09:15:00.000Z',
      idempotencyKey: 'evt_1',
    });
    assert.equal(created.evidence?.facts.status, 'ok');
    assert.equal(created.evidence?.facts.idempotencyKey, 'evt_1');
    const listed = await provider.invoke('calendar_list', {});
    assert.equal(listed.evidence?.facts.status, 'ok');
    assert.match(String(listed.summary), /Standup/);
  } finally {
    cleanup();
  }
});

test('calendar delete requires exact confirmation', async () => {
  const { tools: provider, cleanup } = tools();
  try {
    const created = await provider.invoke('calendar_create', {
      title: 'Standup', startAt: '2030-01-01T09:00:00.000Z', endAt: '2030-01-01T09:15:00.000Z',
      idempotencyKey: 'evt_del',
    });
    const id = String(created.evidence?.facts.id);
    await assert.rejects(
      async () => await provider.invoke('calendar_delete', { id, reason: 'oops' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'confirmation_required',
    );
    const deleted = await provider.invoke('calendar_delete', { id, reason: 'oops', confirm: 'DELETE' });
    assert.equal(deleted.evidence?.facts.status, 'ok');
  } finally {
    cleanup();
  }
});

test('reminder create, snooze, and complete stay bounded', async () => {
  const { tools: provider, cleanup } = tools();
  try {
    const created = await provider.invoke('reminder_create', {
      title: 'Call', dueAt: '2030-01-01T09:00:00.000Z', idempotencyKey: 'rem_1',
    });
    const id = String(created.evidence?.facts.id);
    const snoozed = await provider.invoke('reminder_snooze', {
      id, dueAt: '2030-01-02T09:00:00.000Z', idempotencyKey: 'rem_snooze',
    });
    assert.equal(snoozed.evidence?.facts.status, 'ok');
    const completed = await provider.invoke('reminder_complete', { id, idempotencyKey: 'rem_done' });
    assert.equal(completed.evidence?.facts.status, 'ok');
  } finally {
    cleanup();
  }
});

test('local time tools reject secret content and invalid timestamps', async () => {
  const { tools: provider, cleanup } = tools();
  try {
    await assert.rejects(
      async () => await provider.invoke('calendar_create', {
        title: 'sk-abcdefghijklmnopqrst', startAt: '2030-01-01T09:00:00.000Z',
        endAt: '2030-01-01T09:15:00.000Z', idempotencyKey: 'evt_bad',
      }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'invalid_arguments',
    );
    await assert.rejects(
      async () => await provider.invoke('reminder_create', {
        title: 'Call', dueAt: '2020-01-01T00:00:00.000Z', idempotencyKey: 'rem_bad',
      }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'invalid_arguments',
    );
  } finally {
    cleanup();
  }
});
