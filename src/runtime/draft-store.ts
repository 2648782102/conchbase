import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { containsSecretLike, containsSensitiveUrlTarget } from './secret-filter.js';

export interface DraftInput {
  readonly channel: 'mail' | 'message';
  readonly recipient: string;
  readonly subject?: string;
  readonly body: string;
  readonly idempotencyKey: string;
}

export interface LocalDraft {
  readonly id: string;
  readonly channel: 'mail' | 'message';
  readonly recipient: string;
  readonly subject: string;
  readonly body: string;
  readonly status: 'draft' | 'sent' | 'discarded';
  /** Adapter-assigned id once sent, or null. */
  readonly sentMessageId: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class DraftValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DraftValidationError';
  }
}

export interface DraftStore {
  createDraft(input: DraftInput, now: string): LocalDraft;
  getDraft(id: string): LocalDraft | null;
  listDrafts(): readonly LocalDraft[];
  updateDraft(id: string, expectedRevision: number, patch: Partial<Pick<DraftInput, 'recipient' | 'subject' | 'body'>>, now: string): LocalDraft;
  discardDraft(id: string, reason: string, now: string): boolean;
  markSent(id: string, messageId: string, now: string): LocalDraft;
}

export function migrateDraftSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS local_drafts (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL CHECK (channel IN ('mail', 'message')),
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('draft', 'sent', 'discarded')),
      sent_message_id TEXT,
      revision INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS local_draft_tombstones (
      id TEXT PRIMARY KEY,
      record_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      deleted_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS local_drafts_status ON local_drafts (status, updated_at);
  `);
  const columns = database.prepare('PRAGMA table_info(local_drafts)').all() as unknown as { name: string }[];
  if (columns.length > 0 && !columns.some((item) => item.name === 'sent_message_id')) {
    database.exec('ALTER TABLE local_drafts ADD COLUMN sent_message_id TEXT');
  }
}

interface DraftRow {
  id: string; channel: LocalDraft['channel']; recipient: string; subject: string; body: string;
  status: LocalDraft['status']; revision: number; sent_message_id?: string | null; created_at: string; updated_at: string;
}

function toDraft(row: DraftRow): LocalDraft {
  return Object.freeze({
    id: row.id, channel: row.channel, recipient: row.recipient, subject: row.subject,
    body: row.body, status: row.status, revision: row.revision, sentMessageId: row.sent_message_id ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  });
}

function bounded(value: unknown, label: string, max: number, required = true): string {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || (required && value.trim().length === 0) || value.length > max) {
    throw new DraftValidationError(`${label} must be ${required ? 'a non-empty ' : 'a '}string of at most ${max} characters.`);
  }
  const trimmed = value.trim();
  if (containsSecretLike(trimmed) || containsSensitiveUrlTarget(trimmed)) {
    throw new DraftValidationError(`${label} contains secret-like content.`);
  }
  return trimmed;
}

export class SqliteDraftStore implements DraftStore {
  constructor(readonly database: DatabaseSync) {}

  createDraft(input: DraftInput, now: string): LocalDraft {
    if (input.channel !== 'mail' && input.channel !== 'message') {
      throw new DraftValidationError('channel must be mail or message.');
    }
    const recipient = bounded(input.recipient, 'recipient', 500);
    const subject = input.channel === 'mail'
      ? bounded(input.subject, 'subject', 300)
      : bounded(input.subject, 'subject', 300, false);
    const body = bounded(input.body, 'body', 20_000);
    const idempotencyKey = bounded(input.idempotencyKey, 'idempotencyKey', 200);
    const existing = this.database.prepare('SELECT id FROM local_drafts WHERE idempotency_key = ?')
      .get(idempotencyKey) as { id: string } | undefined;
    if (existing) return this.getDraft(existing.id)!;
    const id = `dra_${randomUUID()}`;
    this.database.prepare(`
      INSERT INTO local_drafts
        (id, channel, recipient, subject, body, status, revision, idempotency_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'draft', 1, ?, ?, ?)
    `).run(id, input.channel, recipient, subject, body, idempotencyKey, now, now);
    return this.getDraft(id)!;
  }

  getDraft(id: string): LocalDraft | null {
    const row = this.database.prepare('SELECT * FROM local_drafts WHERE id = ?').get(id) as DraftRow | undefined;
    return row ? toDraft(row) : null;
  }

  listDrafts(): readonly LocalDraft[] {
    const rows = this.database.prepare('SELECT * FROM local_drafts ORDER BY updated_at DESC').all() as unknown as DraftRow[];
    return Object.freeze(rows.map(toDraft));
  }

  markSent(id: string, messageId: string, now: string): LocalDraft {
    this.database.prepare("UPDATE local_drafts SET status = 'sent', sent_message_id = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(messageId.slice(0, 200), now, id);
    return this.getDraft(id)!;
  }

  updateDraft(id: string, expectedRevision: number, patch: Partial<Pick<DraftInput, 'recipient' | 'subject' | 'body'>>, now: string): LocalDraft {
    const current = this.getDraft(id);
    if (!current || current.status !== 'draft') throw new DraftValidationError('Draft not found.');
    if (current.revision !== expectedRevision) throw new DraftValidationError('Draft revision changed.');
    this.database.prepare(`
      UPDATE local_drafts
      SET recipient = ?, subject = ?, body = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ?
    `).run(
      patch.recipient === undefined ? current.recipient : bounded(patch.recipient, 'recipient', 500),
      patch.subject === undefined ? current.subject : bounded(patch.subject, 'subject', 300, false),
      patch.body === undefined ? current.body : bounded(patch.body, 'body', 20_000),
      now, id, expectedRevision,
    );
    return this.getDraft(id)!;
  }

  discardDraft(id: string, reason: string, now: string): boolean {
    const current = this.getDraft(id);
    if (!current) return false;
    if (current.status !== 'discarded') {
      this.database.prepare("UPDATE local_drafts SET status = 'discarded', revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(now, id);
    }
    this.database.prepare('INSERT INTO local_draft_tombstones (id, record_id, reason, deleted_at) VALUES (?, ?, ?, ?)')
      .run(`tom_${randomUUID()}`, id, bounded(reason, 'reason', 240, false), now);
    return true;
  }
}
