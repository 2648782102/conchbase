import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SqliteLocalTimeStore, migrateLocalTimeSchema } from '../src/runtime/local-time-store.js';
import { createLocalTimeDueRunner } from '../src/runtime/local-time-due.js';

function store(): { store: SqliteLocalTimeStore; cleanup: () => void } {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-due-'));
  const database = new DatabaseSync(path.join(directory, 'runtime.sqlite'));
  migrateLocalTimeSchema(database);
  return {
    store: new SqliteLocalTimeStore(database),
    cleanup: () => { database.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('a due reminder is announced once and then marked fired', async () => {
  const { store: local, cleanup } = store();
  try {
    local.createReminder({ title: 'Standup', dueAt: '2026-01-01T09:00:00.000Z', idempotencyKey: 'r1' }, '2025-12-31T00:00:00.000Z');
    const sent: string[] = [];
    const runner = createLocalTimeDueRunner({
      store: local,
      notify: async (body) => { sent.push(body); },
      now: () => '2026-01-01T10:00:00.000Z',
    });
    const first = await runner.runOnce();
    assert.equal(first.length, 1);
    assert.match(sent[0] ?? '', /Standup/);
    const second = await runner.runOnce();
    assert.equal(second.length, 0, 'a fired reminder must not repeat');
  } finally { cleanup(); }
});

test('future reminders and completed reminders are not announced', async () => {
  const { store: local, cleanup } = store();
  try {
    local.createReminder({ title: 'Later', dueAt: '2026-06-01T09:00:00.000Z', idempotencyKey: 'r2' }, '2025-12-31T00:00:00.000Z');
    const done = local.createReminder({ title: 'Done', dueAt: '2026-01-01T09:00:00.000Z', idempotencyKey: 'r3' }, '2025-12-31T00:00:00.000Z');
    local.completeReminder(done.id, '2025-12-31T01:00:00.000Z');
    const runner = createLocalTimeDueRunner({ store: local, notify: async () => {}, now: () => '2026-01-01T10:00:00.000Z' });
    assert.equal((await runner.runOnce()).length, 0);
  } finally { cleanup(); }
});

test('calendar events starting now are announced once', async () => {
  const { store: local, cleanup } = store();
  try {
    local.createCalendarEvent({
      title: 'Review', startAt: '2026-01-01T09:00:00.000Z', endAt: '2026-01-01T09:30:00.000Z',
      idempotencyKey: 'c1',
    }, '2025-12-31T00:00:00.000Z');
    const sent: string[] = [];
    const runner = createLocalTimeDueRunner({
      store: local, notify: async (body) => { sent.push(body); }, now: () => '2026-01-01T09:05:00.000Z',
    });
    assert.equal((await runner.runOnce()).length, 1);
    assert.match(sent[0] ?? '', /Review/);
    assert.equal((await runner.runOnce()).length, 0);
  } finally { cleanup(); }
});

test('a failing announcer does not mark the item fired', async () => {
  const { store: local, cleanup } = store();
  try {
    local.createReminder({ title: 'Retry me', dueAt: '2026-01-01T09:00:00.000Z', idempotencyKey: 'r4' }, '2025-12-31T00:00:00.000Z');
    let attempts = 0;
    const runner = createLocalTimeDueRunner({
      store: local,
      now: () => '2026-01-01T10:00:00.000Z',
      notify: async () => { attempts += 1; if (attempts === 1) throw new Error('down'); },
    });
    assert.equal((await runner.runOnce()).length, 0);
    assert.equal((await runner.runOnce()).length, 1, 'a failed announcement is retried next tick');
  } finally { cleanup(); }
});

test('a failed announcement is not marked fired, so it is retried', async () => {
  const { store: local, cleanup } = store();
  try {
    local.createReminder({ title: 'Retry', dueAt: '2026-01-01T09:00:00.000Z', idempotencyKey: 'r9' }, '2025-12-31T00:00:00.000Z');
    let calls = 0;
    const runner = createLocalTimeDueRunner({
      store: local,
      now: () => '2026-01-01T10:00:00.000Z',
      notify: async () => { calls += 1; if (calls === 1) throw new Error('no sink'); },
    });
    await runner.runOnce();
    assert.equal((await runner.runOnce()).length, 1, 'a dropped sink must not swallow the reminder');
  } finally { cleanup(); }
});
