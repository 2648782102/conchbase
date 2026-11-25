import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  LocalTimeValidationError,
  SqliteLocalTimeStore,
  migrateLocalTimeSchema,
} from '../src/runtime/local-time-store.js';

function store(): { database: DatabaseSync; instance: SqliteLocalTimeStore; cleanup: () => void } {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-local-time-'));
  const database = new DatabaseSync(path.join(directory, 'runtime.sqlite'));
  migrateLocalTimeSchema(database);
  return {
    database,
    instance: new SqliteLocalTimeStore(database),
    cleanup: () => { database.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('calendar events persist across store instances', () => {
  const { database, instance, cleanup } = store();
  try {
    const created = instance.createCalendarEvent({
      title: 'Standup', startAt: '2030-01-01T09:00:00.000Z', endAt: '2030-01-01T09:15:00.000Z',
      note: 'daily', location: 'Room 1', recurrence: '', idempotencyKey: 'evt_1',
    }, '2026-01-01T00:00:00.000Z');
    assert.equal(created.title, 'Standup');
    const reopened = new SqliteLocalTimeStore(database);
    assert.equal(reopened.getCalendarEvent(created.id)?.title, 'Standup');
  } finally {
    cleanup();
  }
});

test('reminders persist and complete idempotently', () => {
  const { instance, cleanup } = store();
  try {
    const created = instance.createReminder({
      title: 'Call mom', dueAt: '2030-01-02T09:00:00.000Z', note: '', idempotencyKey: 'rem_1',
    }, '2026-01-01T00:00:00.000Z');
    const completed = instance.completeReminder(created.id, '2026-01-01T01:00:00.000Z');
    assert.equal(completed.status, 'completed');
    const again = instance.completeReminder(created.id, '2026-01-01T02:00:00.000Z');
    assert.equal(again.revision, completed.revision);
  } finally {
    cleanup();
  }
});

test('duplicate idempotency keys do not create duplicate records', () => {
  const { instance, cleanup } = store();
  try {
    const input = {
      title: 'Standup', startAt: '2030-01-01T09:00:00.000Z', endAt: '2030-01-01T09:15:00.000Z',
      note: '', location: '', recurrence: '', idempotencyKey: 'evt_same',
    };
    const first = instance.createCalendarEvent(input, '2026-01-01T00:00:00.000Z');
    const second = instance.createCalendarEvent(input, '2026-01-01T00:00:00.000Z');
    assert.equal(first.id, second.id);
    assert.equal(instance.listCalendarEvents().length, 1);
  } finally {
    cleanup();
  }
});

test('secret-like fields are rejected', () => {
  const { instance, cleanup } = store();
  try {
    assert.throws(() => instance.createCalendarEvent({
      title: 'sk-abcdefghijklmnopqrst', startAt: '2030-01-01T09:00:00.000Z',
      endAt: '2030-01-01T09:15:00.000Z', note: '', location: '', recurrence: '',
      idempotencyKey: 'evt_secret',
    }, '2026-01-01T00:00:00.000Z'), LocalTimeValidationError);
  } finally {
    cleanup();
  }
});

test('delete writes a durable tombstone', () => {
  const { database, instance, cleanup } = store();
  try {
    const created = instance.createCalendarEvent({
      title: 'Standup', startAt: '2030-01-01T09:00:00.000Z', endAt: '2030-01-01T09:15:00.000Z',
      note: '', location: '', recurrence: '', idempotencyKey: 'evt_delete',
    }, '2026-01-01T00:00:00.000Z');
    instance.deleteCalendarEvent(created.id, 'no longer needed', '2026-01-01T01:00:00.000Z');
    assert.equal(instance.getCalendarEvent(created.id)?.status, 'cancelled');
    const rows = database.prepare("SELECT * FROM local_time_tombstones WHERE record_id = ?").all(created.id) as unknown[];
    assert.equal(rows.length, 1);
  } finally {
    cleanup();
  }
});
