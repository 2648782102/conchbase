import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createOutboxSender } from '../src/runtime/outbox-sender.js';

test('a sent draft lands as one readable outbox file', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-outbox-'));
  try {
    const sender = createOutboxSender({ directory: path.join(directory, 'outbox'), now: () => '2026-01-01T00:00:00.000Z' });
    const first = await sender.send({ channel: 'mail', recipient: 'a@example.com', subject: 'Hi', body: 'Body' });
    await sender.send({ channel: 'message', recipient: 'u1', subject: '', body: 'Ping' });
    const files = readdirSync(path.join(directory, 'outbox')).filter((name) => name.endsWith('.json'));
    assert.equal(files.length, 2, 'one file per send, no temp files left behind');
    const payload = JSON.parse(readFileSync(path.join(directory, 'outbox', `${first.messageId}.json`), 'utf8'));
    assert.equal(payload.recipient, 'a@example.com');
    assert.equal(payload.subject, 'Hi');
    assert.equal(payload.body, 'Body');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
