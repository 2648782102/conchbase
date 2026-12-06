import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { containsSecretLike, containsSensitiveUrlTarget } from './secret-filter.js';

export interface CalendarEventInput {
  readonly title: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly note?: string;
  readonly location?: string;
  readonly recurrence?: string;
  readonly idempotencyKey: string;
}

export interface CalendarEvent {
  readonly id: string;
  readonly title: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly note: string;
  readonly location: string;
  readonly recurrence: string;
  readonly status: 'scheduled' | 'cancelled';
  /** When the Runtime announced this item, or null. */
  readonly firedAt: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReminderInput {
  readonly title: string;
  readonly dueAt: string;
  readonly note?: string;
  readonly idempotencyKey: string;
}

export interface Reminder {
  readonly id: string;
  readonly title: string;
  readonly dueAt: string;
  readonly note: string;
  readonly status: 'active' | 'snoozed' | 'completed';
  readonly firedAt: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class LocalTimeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LocalTimeValidationError';
  }
}

export interface LocalTimeStore {
  createCalendarEvent(input: CalendarEventInput, now: string): CalendarEvent;
  getCalendarEvent(id: string): CalendarEvent | null;
  listCalendarEvents(): readonly CalendarEvent[];
  updateCalendarEvent(id: string, expectedRevision: number, patch: Partial<Pick<CalendarEventInput, 'title' | 'startAt' | 'endAt' | 'note' | 'location' | 'recurrence'>>, now: string): CalendarEvent;
  deleteCalendarEvent(id: string, reason: string, now: string): boolean;
  createReminder(input: ReminderInput, now: string): Reminder;
  getReminder(id: string): Reminder | null;
  listReminders(): readonly Reminder[];
  snoozeReminder(id: string, dueAt: string, now: string): Reminder;
  completeReminder(id: string, now: string): Reminder;
  deleteReminder(id: string, reason: string, now: string): boolean;
  /** Marks a due item as announced, so a later tick does not repeat it. */
  markFired(kind: 'calendar' | 'reminder', id: string, at: string): void;
}

export function migrateLocalTimeSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS local_calendar_events (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      start_at TEXT NOT NULL,
      end_at TEXT NOT NULL,
      note TEXT NOT NULL,
      location TEXT NOT NULL,
      recurrence TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('scheduled', 'cancelled')),
      revision INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS local_reminders (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      due_at TEXT NOT NULL,
      note TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'snoozed', 'completed')),
      revision INTEGER NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS local_time_tombstones (
      id TEXT PRIMARY KEY,
      record_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('calendar', 'reminder')),
      reason TEXT NOT NULL,
      deleted_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS local_calendar_events_start ON local_calendar_events (start_at);
    CREATE INDEX IF NOT EXISTS local_reminders_due ON local_reminders (due_at);
  `);
  // Older files predate the "already announced" columns; add them in place.
  for (const [table, column] of [
    ['local_calendar_events', 'fired_at'],
    ['local_reminders', 'fired_at'],
  ] as const) {
    const columns = database.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
    if (columns.length > 0 && !columns.some((item) => item.name === column)) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    }
  }
}

interface EventRow {
  id: string; title: string; start_at: string; end_at: string; note: string; location: string;
  recurrence: string; status: CalendarEvent['status']; revision: number; fired_at?: string | null;
  created_at: string; updated_at: string;
}

interface ReminderRow {
  id: string; title: string; due_at: string; note: string; status: Reminder['status'];
  revision: number; fired_at?: string | null; created_at: string; updated_at: string;
}

function toEvent(row: EventRow): CalendarEvent {
  return Object.freeze({
    id: row.id, title: row.title, startAt: row.start_at, endAt: row.end_at,
    note: row.note, location: row.location, recurrence: row.recurrence,
    status: row.status, revision: row.revision, firedAt: row.fired_at ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  });
}

function toReminder(row: ReminderRow): Reminder {
  return Object.freeze({
    id: row.id, title: row.title, dueAt: row.due_at, note: row.note, status: row.status,
    revision: row.revision, firedAt: row.fired_at ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  });
}

function text(value: unknown, label: string, max: number, required = true): string {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || (required && value.trim().length === 0) || value.length > max) {
    throw new LocalTimeValidationError(`${label} must be ${required ? 'a non-empty ' : 'a '}string of at most ${max} characters.`);
  }
  const trimmed = value.trim();
  if (containsSecretLike(trimmed) || containsSensitiveUrlTarget(trimmed)) {
    throw new LocalTimeValidationError(`${label} contains secret-like content.`);
  }
  return trimmed;
}

function isoInstant(value: unknown, label: string, now: string): string {
  const raw = text(value, label, 40);
  const timestamp = Date.parse(raw);
  if (!Number.isFinite(timestamp) || timestamp <= Date.parse(now)) {
    throw new LocalTimeValidationError(`${label} must be a future ISO timestamp.`);
  }
  return new Date(timestamp).toISOString();
}

export class SqliteLocalTimeStore implements LocalTimeStore {
  constructor(readonly database: DatabaseSync) {}

  createCalendarEvent(input: CalendarEventInput, now: string): CalendarEvent {
    const title = text(input.title, 'title', 200);
    const startAt = isoInstant(input.startAt, 'startAt', now);
    const endAt = isoInstant(input.endAt, 'endAt', startAt);
    const note = text(input.note, 'note', 2_000, false);
    const location = text(input.location, 'location', 200, false);
    const recurrence = text(input.recurrence, 'recurrence', 200, false);
    const idempotencyKey = text(input.idempotencyKey, 'idempotencyKey', 200);
    const existing = this.database.prepare('SELECT id FROM local_calendar_events WHERE idempotency_key = ?')
      .get(idempotencyKey) as { id: string } | undefined;
    if (existing) return this.getCalendarEvent(existing.id)!;
    const id = `cale_${randomUUID()}`;
    this.database.prepare(`
      INSERT INTO local_calendar_events
        (id, title, start_at, end_at, note, location, recurrence, status, revision, idempotency_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', 1, ?, ?, ?)
    `).run(id, title, startAt, endAt, note, location, recurrence, idempotencyKey, now, now);
    return this.getCalendarEvent(id)!;
  }

  getCalendarEvent(id: string): CalendarEvent | null {
    const row = this.database.prepare('SELECT * FROM local_calendar_events WHERE id = ?').get(id) as EventRow | undefined;
    return row ? toEvent(row) : null;
  }

  listCalendarEvents(): readonly CalendarEvent[] {
    const rows = this.database.prepare('SELECT * FROM local_calendar_events ORDER BY start_at').all() as unknown as EventRow[];
    return Object.freeze(rows.map(toEvent));
  }

  updateCalendarEvent(id: string, expectedRevision: number, patch: Partial<Pick<CalendarEventInput, 'title' | 'startAt' | 'endAt' | 'note' | 'location' | 'recurrence'>>, now: string): CalendarEvent {
    const current = this.getCalendarEvent(id);
    if (!current) throw new LocalTimeValidationError('Calendar event not found.');
    if (current.revision !== expectedRevision) throw new LocalTimeValidationError('Calendar event revision changed.');
    this.database.prepare(`
      UPDATE local_calendar_events
      SET title = ?, start_at = ?, end_at = ?, note = ?, location = ?, recurrence = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND revision = ?
    `).run(
      patch.title === undefined ? current.title : text(patch.title, 'title', 200),
      patch.startAt === undefined ? current.startAt : isoInstant(patch.startAt, 'startAt', now),
      patch.endAt === undefined ? current.endAt : isoInstant(patch.endAt, 'endAt', now),
      patch.note === undefined ? current.note : text(patch.note, 'note', 2_000, false),
      patch.location === undefined ? current.location : text(patch.location, 'location', 200, false),
      patch.recurrence === undefined ? current.recurrence : text(patch.recurrence, 'recurrence', 200, false),
      now, id, expectedRevision,
    );
    return this.getCalendarEvent(id)!;
  }

  deleteCalendarEvent(id: string, reason: string, now: string): boolean {
    const current = this.getCalendarEvent(id);
    if (!current) return false;
    this.database.prepare("UPDATE local_calendar_events SET status = 'cancelled', revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(now, id);
    this.database.prepare('INSERT INTO local_time_tombstones (id, record_id, kind, reason, deleted_at) VALUES (?, ?, ?, ?, ?)')
      .run(`tom_${randomUUID()}`, id, 'calendar', text(reason, 'reason', 240, false), now);
    return true;
  }

  createReminder(input: ReminderInput, now: string): Reminder {
    const title = text(input.title, 'title', 200);
    const dueAt = isoInstant(input.dueAt, 'dueAt', now);
    const note = text(input.note, 'note', 2_000, false);
    const idempotencyKey = text(input.idempotencyKey, 'idempotencyKey', 200);
    const existing = this.database.prepare('SELECT id FROM local_reminders WHERE idempotency_key = ?')
      .get(idempotencyKey) as { id: string } | undefined;
    if (existing) return this.getReminder(existing.id)!;
    const id = `rem_${randomUUID()}`;
    this.database.prepare(`
      INSERT INTO local_reminders (id, title, due_at, note, status, revision, idempotency_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', 1, ?, ?, ?)
    `).run(id, title, dueAt, note, idempotencyKey, now, now);
    return this.getReminder(id)!;
  }

  getReminder(id: string): Reminder | null {
    const row = this.database.prepare('SELECT * FROM local_reminders WHERE id = ?').get(id) as ReminderRow | undefined;
    return row ? toReminder(row) : null;
  }

  listReminders(): readonly Reminder[] {
    const rows = this.database.prepare('SELECT * FROM local_reminders ORDER BY due_at').all() as unknown as ReminderRow[];
    return Object.freeze(rows.map(toReminder));
  }

  snoozeReminder(id: string, dueAt: string, now: string): Reminder {
    const current = this.getReminder(id);
    if (!current) throw new LocalTimeValidationError('Reminder not found.');
    const nextDue = isoInstant(dueAt, 'dueAt', now);
    this.database.prepare("UPDATE local_reminders SET due_at = ?, status = 'snoozed', revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(nextDue, now, id);
    return this.getReminder(id)!;
  }

  completeReminder(id: string, now: string): Reminder {
    const current = this.getReminder(id);
    if (!current) throw new LocalTimeValidationError('Reminder not found.');
    if (current.status === 'completed') return current;
    this.database.prepare("UPDATE local_reminders SET status = 'completed', revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(now, id);
    return this.getReminder(id)!;
  }

  markFired(kind: 'calendar' | 'reminder', id: string, at: string): void {
    const table = kind === 'calendar' ? 'local_calendar_events' : 'local_reminders';
    this.database.prepare(`UPDATE ${table} SET fired_at = ? WHERE id = ?`).run(at, id);
  }

  deleteReminder(id: string, reason: string, now: string): boolean {
    const current = this.getReminder(id);
    if (!current) return false;
    if (current.status !== 'completed') {
      this.database.prepare("UPDATE local_reminders SET status = 'completed', revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(now, id);
    }
    this.database.prepare('INSERT INTO local_time_tombstones (id, record_id, kind, reason, deleted_at) VALUES (?, ?, ?, ?, ?)')
      .run(`tom_${randomUUID()}`, id, 'reminder', text(reason, 'reason', 240, false), now);
    return true;
  }
}
