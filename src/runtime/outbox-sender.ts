/**
 * A local outbox for drafts that are "sent" without a mail provider.
 *
 * Sending through a real provider needs credentials and a network, which this
 * Runtime deliberately does not invent. What it can do honestly is hand the
 * message to a directory the user owns: every draft that says `SEND` becomes one
 * JSON file, atomically written, with a stable name.
 *
 * That keeps the tool usable end to end (the draft really leaves the draft
 * table), auditable (the file is the record), and reversible (the user can read
 * or delete it). It never claims the message reached the recipient.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { OutgoingDraft } from './draft-tools.js';

export interface OutboxSenderOptions {
  readonly directory: string;
  readonly now?: () => string;
}

export interface OutboxSender {
  send(draft: OutgoingDraft): Promise<{ readonly messageId: string }>;
}

export function createOutboxSender(options: OutboxSenderOptions): OutboxSender {
  const directory = path.resolve(options.directory);
  const now = options.now ?? (() => new Date().toISOString());
  return Object.freeze({
    async send(draft: OutgoingDraft): Promise<{ readonly messageId: string }> {
      mkdirSync(directory, { recursive: true });
      const createdAt = now();
      const id = `out_${createHash('sha256').update(`${createdAt}\0${draft.channel}\0${draft.recipient}\0${draft.body}`).digest('hex').slice(0, 24)}`;
      const payload = JSON.stringify({
        id,
        createdAt,
        channel: draft.channel,
        recipient: draft.recipient,
        subject: draft.subject,
        body: draft.body,
      }, null, 2);
      // Write then rename: a half-written outbox file would look like a sent
      // message that is actually truncated.
      const temporary = path.join(directory, `.${id}.tmp`);
      writeFileSync(temporary, payload, 'utf8');
      renameSync(temporary, path.join(directory, `${id}.json`));
      return { messageId: id };
    },
  });
}
