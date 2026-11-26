import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SqliteDraftStore, migrateDraftSchema } from '../src/runtime/draft-store.js';
import { createDraftTools } from '../src/runtime/draft-tools.js';
import { ToolRejectedError } from '../src/runtime/tool-provider.js';

const NOW = '2026-01-01T00:00:00.000Z';

function tools() {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-draft-tools-'));
  const database = new DatabaseSync(path.join(directory, 'runtime.sqlite'));
  migrateDraftSchema(database);
  return {
    provider: createDraftTools({ store: new SqliteDraftStore(database), now: () => NOW }),
    cleanup: () => { database.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('draft tools advertise eight strict read/write tools', () => {
  const { provider, cleanup } = tools();
  try {
    const ids = provider.list().map((tool) => tool.id);
    assert.deepEqual(ids, [
      'mail_draft_create', 'mail_draft_update', 'mail_draft_list', 'mail_draft_delete', 'mail_send',
      'message_draft_create', 'message_draft_update', 'message_draft_list', 'message_draft_delete', 'message_send',
    ]);
    for (const tool of provider.list()) {
      assert.equal(tool.version, 1);
      assert.equal((tool.parameters as { additionalProperties?: unknown }).additionalProperties, false);
      assert.equal(tool.sideEffect, tool.id.endsWith('list') ? 'read' : tool.id.endsWith('_send') ? 'external' : 'write');
    }
  } finally { cleanup(); }
});

test('mail and message drafts can be created and listed', async () => {
  const { provider, cleanup } = tools();
  try {
    const mail = await provider.invoke('mail_draft_create', {
      recipient: 'friend@example.com', subject: 'Hi', body: 'Hello', idempotencyKey: 'mail_1',
    });
    assert.equal(mail.evidence?.facts.status, 'ok');
    assert.equal(mail.evidence?.facts.idempotencyKey, 'mail_1');
    const message = await provider.invoke('message_draft_create', {
      recipient: '+15550001', body: 'Ping', idempotencyKey: 'msg_1',
    });
    assert.equal(message.evidence?.facts.status, 'ok');
    const listed = await provider.invoke('mail_draft_list', {});
    assert.match(String(listed.summary), /Hi/);
    assert.doesNotMatch(String(listed.summary), /Ping/);
  } finally { cleanup(); }
});

test('draft updates require expectedRevision and discard requires exact confirmation', async () => {
  const { provider, cleanup } = tools();
  try {
    const created = await provider.invoke('mail_draft_create', {
      recipient: 'a@example.com', subject: 'S', body: 'B', idempotencyKey: 'mail_2',
    });
    const id = String(created.evidence?.facts.id);
    const updated = await provider.invoke('mail_draft_update', { id, expectedRevision: 1, body: 'New' });
    assert.equal(updated.evidence?.facts.revision, 2);
    await assert.rejects(
      async () => await provider.invoke('mail_draft_delete', { id, reason: 'no' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'confirmation_required',
    );
    const discarded = await provider.invoke('mail_draft_delete', { id, reason: 'no', confirm: 'DISCARD' });
    assert.equal(discarded.evidence?.facts.status, 'ok');
  } finally { cleanup(); }
});

test('draft tools reject secret-like content', async () => {
  const { provider, cleanup } = tools();
  try {
    await assert.rejects(
      async () => await provider.invoke('message_draft_create', {
        recipient: '+15550001', body: 'api_key=sk-live-abcdefghijklmnopqrstuvwxyz', idempotencyKey: 'msg_bad',
      }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'invalid_arguments',
    );
  } finally { cleanup(); }
});
