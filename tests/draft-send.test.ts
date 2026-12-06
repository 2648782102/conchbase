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

function make(sender?: (draft: { recipient: string; subject: string; body: string }) => Promise<{ messageId: string }>) {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-send-'));
  const database = new DatabaseSync(path.join(directory, 'runtime.sqlite'));
  migrateDraftSchema(database);
  const store = new SqliteDraftStore(database);
  return {
    tools: createDraftTools({ store, now: () => NOW, ...(sender ? { send: sender } : {}) }),
    cleanup: () => { database.close(); rmSync(directory, { recursive: true, force: true }); },
  };
}

test('sending requires an adapter, an exact confirmation, and sends once', async () => {
  const attempts: string[] = [];
  const { tools, cleanup } = make(async (draft) => { attempts.push(draft.recipient); return { messageId: 'm-1' }; });
  try {
    const created = await tools.invoke('mail_draft_create', {
      recipient: 'a@example.com', subject: 'Hi', body: 'Body', idempotencyKey: 'send-1',
    });
    const id = String(created.evidence?.facts.id);

    await assert.rejects(
      async () => await tools.invoke('mail_send', { id }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'confirmation_required',
    );
    const sent = await tools.invoke('mail_send', { id, confirm: 'SEND' });
    assert.equal(sent.evidence?.facts.status, 'ok');
    assert.equal(attempts.length, 1, 'one adapter call');

    const again = await tools.invoke('mail_send', { id, confirm: 'SEND' });
    assert.equal(again.evidence?.facts.status, 'ok');
    assert.equal(attempts.length, 1, 'a sent draft is never sent twice');
  } finally { cleanup(); }
});

test('without an adapter sending fails closed but the draft remains', async () => {
  const { tools, cleanup } = make();
  try {
    const created = await tools.invoke('message_draft_create', { recipient: 'u1', body: 'Hi', idempotencyKey: 'send-2' });
    const id = String(created.evidence?.facts.id);
    await assert.rejects(
      async () => await tools.invoke('message_send', { id, confirm: 'SEND' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unavailable',
    );
    const listed = await tools.invoke('message_draft_list', {});
    assert.match(String(listed.summary), /draft/, 'the draft is still there to retry later');
  } finally { cleanup(); }
});

test('a sender failure does not mark the draft sent', async () => {
  let calls = 0;
  const { tools, cleanup } = make(async () => { calls += 1; throw new Error('smtp down'); });
  try {
    const created = await tools.invoke('mail_draft_create', {
      recipient: 'a@example.com', subject: 'S', body: 'B', idempotencyKey: 'send-3',
    });
    const id = String(created.evidence?.facts.id);
    await assert.rejects(async () => { await tools.invoke('mail_send', { id, confirm: 'SEND' }); });
    assert.equal(calls, 1);
    const listed = await tools.invoke('mail_draft_list', {});
    assert.match(String(listed.summary), /draft/, 'a failed send leaves the draft retryable');
  } finally { cleanup(); }
});
