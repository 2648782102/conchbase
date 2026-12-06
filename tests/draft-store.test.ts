import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DraftValidationError, SqliteDraftStore, migrateDraftSchema } from '../src/runtime/draft-store.js';

function store() {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-drafts-'));
  const database = new DatabaseSync(path.join(directory, 'runtime.sqlite'));
  migrateDraftSchema(database);
  return {
    database,
    instance: new SqliteDraftStore(database),
    cleanup: () => { database.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('drafts persist across store instances', () => {
  const { database, instance, cleanup } = store();
  try {
    const created = instance.createDraft({
      channel: 'mail', recipient: 'friend@example.com', subject: 'Hi',
      body: 'Hello there', idempotencyKey: 'draft_1',
    }, '2026-01-01T00:00:00.000Z');
    assert.equal(created.subject, 'Hi');
    assert.equal(new SqliteDraftStore(database).getDraft(created.id)?.body, 'Hello there');
  } finally { cleanup(); }
});

test('idempotency keys deduplicate drafts', () => {
  const { instance, cleanup } = store();
  try {
    const input = {
      channel: 'message' as const, recipient: '+15550001', body: 'Ping', idempotencyKey: 'draft_same',
    };
    const first = instance.createDraft(input, '2026-01-01T00:00:00.000Z');
    const second = instance.createDraft(input, '2026-01-01T00:00:00.000Z');
    assert.equal(first.id, second.id);
    assert.equal(instance.listDrafts().length, 1);
  } finally { cleanup(); }
});

test('updates require the expected revision', () => {
  const { instance, cleanup } = store();
  try {
    const created = instance.createDraft({
      channel: 'mail', recipient: 'a@example.com', subject: 'Subject', body: 'Body',
      idempotencyKey: 'draft_update',
    }, '2026-01-01T00:00:00.000Z');
    const updated = instance.updateDraft(created.id, 1, { body: 'New body' }, '2026-01-01T01:00:00.000Z');
    assert.equal(updated.body, 'New body');
    assert.equal(updated.revision, 2);
    assert.throws(() => instance.updateDraft(created.id, 1, { body: 'stale' }, '2026-01-01T02:00:00.000Z'), DraftValidationError);
  } finally { cleanup(); }
});

test('discard writes a durable tombstone', () => {
  const { database, instance, cleanup } = store();
  try {
    const created = instance.createDraft({
      channel: 'mail', recipient: 'a@example.com', subject: 'Subject', body: 'Body',
      idempotencyKey: 'draft_delete',
    }, '2026-01-01T00:00:00.000Z');
    instance.discardDraft(created.id, 'not needed', '2026-01-01T01:00:00.000Z');
    assert.equal(instance.getDraft(created.id)?.status, 'discarded');
    const rows = database.prepare('SELECT * FROM local_draft_tombstones WHERE record_id = ?').all(created.id) as unknown[];
    assert.equal(rows.length, 1);
  } finally { cleanup(); }
});

test('secret-like fields are rejected', () => {
  const { instance, cleanup } = store();
  try {
    assert.throws(() => instance.createDraft({
      channel: 'mail', recipient: 'a@example.com', subject: 'api_key=sk-live-abcdefghijklmnopqrstuvwxyz',
      body: 'Body', idempotencyKey: 'draft_secret',
    }, '2026-01-01T00:00:00.000Z'), DraftValidationError);
  } finally { cleanup(); }
});
