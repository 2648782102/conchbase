import type { DatabaseSync } from 'node:sqlite';
import {
  OrganizationConflictError,
  OrganizationValidationError,
  applyOrganizationAction,
  createOrganization,
  parseOrganizationAction,
  type OrganizationAction,
  type OrganizationEvent,
  type OrganizationSnapshot,
} from './organization-contract.js';
import {
  parseOrganizationLimit,
  type OrganizationStore,
} from './organization-store.js';

interface OrganizationStateRow {
  readonly singleton: number;
  readonly conversation_id: string;
}

interface OrganizationActionRow {
  readonly sequence: number;
  readonly action: string;
}

const MAX_PERSISTED_ACTION_LENGTH = 8192;

function replay(database: DatabaseSync, conversationId: string): OrganizationSnapshot {
  let snapshot = createOrganization(conversationId);
  const rows = database.prepare('SELECT sequence, action FROM organization_actions ORDER BY sequence')
    .all() as unknown as OrganizationActionRow[];
  rows.forEach((row, index) => {
    if (row.sequence !== index + 1) {
      throw new OrganizationConflictError('Organization action sequence is not contiguous.');
    }
    if (typeof row.action !== 'string' || row.action.length > MAX_PERSISTED_ACTION_LENGTH) {
      throw new OrganizationConflictError('Persisted organization action is invalid.');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.action);
    } catch {
      throw new OrganizationConflictError('Persisted organization action is not valid JSON.');
    }
    snapshot = applyOrganizationAction(snapshot, parsed, { skipNewPolicyChecks: true });
  });
  return snapshot;
}

export class SqliteOrganizationStore implements OrganizationStore {
  constructor(private readonly database: DatabaseSync, private readonly inTransaction: () => boolean = () => false) {}

  initialize(conversationId: string): OrganizationSnapshot {
    const trimmed = conversationId.trim();
    if (trimmed.length === 0 || trimmed.length > 240) {
      throw new OrganizationValidationError('Conversation id must be a bounded non-empty string.');
    }
    const existing = this.database.prepare('SELECT singleton, conversation_id FROM organization_state WHERE singleton = 1')
      .get() as OrganizationStateRow | undefined;
    if (existing) return this.get();
    this.database.prepare('INSERT OR IGNORE INTO organization_state (singleton, conversation_id) VALUES (1, ?)')
      .run(trimmed);
    return replay(this.database, trimmed);
  }

  get(): OrganizationSnapshot {
    const row = this.database.prepare('SELECT singleton, conversation_id FROM organization_state WHERE singleton = 1')
      .get() as OrganizationStateRow | undefined;
    if (!row) throw new OrganizationConflictError('Organization state is not initialized.');
    return replay(this.database, row.conversation_id);
  }

  apply(input: unknown): OrganizationSnapshot {
    const action = parseOrganizationAction(input);
    if (JSON.stringify(action).length > MAX_PERSISTED_ACTION_LENGTH) {
      throw new OrganizationValidationError('Organization action is too large to persist.');
    }
    /*
     * Read the snapshot inside the same exclusive transaction that writes it.
     *
     * Two writers used to run this sequence separately: each read the current
     * length, both derived the same next number, and the second insert failed
     * on the primary key. A Boss turn and its background settle can overlap
     * exactly like that, and the reply then reported a spurious failure for an
     * action that had already been recorded.
     */
    const ownsTransaction = !this.inTransaction();
    if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
    try {
      const snapshot = this.get();
      const next = applyOrganizationAction(snapshot, action);
      /*
       * Some actions are idempotent: activating a delegation that is already
       * active returns the snapshot unchanged. Taking `events.at(-1)` then
       * picked the *previous* event and tried to insert its sequence again,
       * which surfaced as `UNIQUE constraint failed` on a legal no-op.
       * No new event means nothing to persist.
       */
      if (next.events.length <= snapshot.events.length) return next;
      const event = next.events.at(-1);
      if (!event) throw new Error('Organization action did not produce an event.');
      this.database.prepare('INSERT INTO organization_actions (sequence, action) VALUES (?, ?)')
        .run(event.sequence, JSON.stringify(action));
      if (ownsTransaction) this.database.exec('COMMIT');
      return next;
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
  }

  events(limit?: number): readonly OrganizationEvent[] {
    const bounded = parseOrganizationLimit(limit);
    return Object.freeze(this.get().events.slice(-bounded));
  }

  recordIntentText(intentId: string, text: string): void {
    this.database.prepare(`
      INSERT INTO organization_intent_texts (intent_id, body, recorded_at)
      VALUES (?, ?, ?)
      ON CONFLICT(intent_id) DO UPDATE SET body = excluded.body
    `).run(intentId, text, new Date().toISOString());
  }

  intentTexts(): ReadonlyMap<string, string> {
    const rows = this.database.prepare(
      'SELECT intent_id, body FROM organization_intent_texts',
    ).all() as unknown as { intent_id: string; body: string }[];
    return new Map(rows.map((row) => [row.intent_id, row.body] as const));
  }

  recordReportText(reportId: string, text: string): void {
    this.database.prepare(`
      INSERT INTO organization_report_texts (report_id, body, recorded_at)
      VALUES (?, ?, ?)
      ON CONFLICT(report_id) DO UPDATE SET body = excluded.body
    `).run(reportId, text, new Date().toISOString());
  }

  reportTexts(): ReadonlyMap<string, string> {
    const rows = this.database.prepare(
      'SELECT report_id, body FROM organization_report_texts',
    ).all() as unknown as { report_id: string; body: string }[];
    return new Map(rows.map((row) => [row.report_id, row.body] as const));
  }

  recordAttentionText(attentionId: string, text: string): void {
    this.database.prepare(`
      INSERT INTO organization_attention_texts (attention_id, body, recorded_at)
      VALUES (?, ?, ?)
      ON CONFLICT(attention_id) DO UPDATE SET body = excluded.body
    `).run(attentionId, text, new Date().toISOString());
  }

  attentionTexts(): ReadonlyMap<string, string> {
    const rows = this.database.prepare(
      'SELECT attention_id, body FROM organization_attention_texts',
    ).all() as unknown as { attention_id: string; body: string }[];
    return new Map(rows.map((row) => [row.attention_id, row.body] as const));
  }

  recordAttentionAnswer(attentionId: string, text: string): void {
    this.database.prepare(`
      INSERT INTO organization_attention_answers (attention_id, body, recorded_at)
      VALUES (?, ?, ?)
      ON CONFLICT(attention_id) DO UPDATE SET body = excluded.body
    `).run(attentionId, text, new Date().toISOString());
  }

  attentionAnswers(): ReadonlyMap<string, string> {
    const rows = this.database.prepare(
      'SELECT attention_id, body FROM organization_attention_answers',
    ).all() as unknown as { attention_id: string; body: string }[];
    return new Map(rows.map((row) => [row.attention_id, row.body] as const));
  }

  recordProjectSummary(projectId: string, document: string): void {
    this.database.prepare(`
      INSERT INTO organization_project_summaries (project_id, document, recorded_at)
      VALUES (?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        document = excluded.document,
        recorded_at = excluded.recorded_at
    `).run(projectId, document, new Date().toISOString());
  }

  projectSummaries(): ReadonlyMap<string, string> {
    const rows = this.database.prepare(
      'SELECT project_id, document FROM organization_project_summaries',
    ).all() as unknown as { project_id: string; document: string }[];
    return new Map(rows.map((row) => [row.project_id, row.document] as const));
  }
}

export function migrateOrganizationSchema(database: DatabaseSync): void {
  const version = (database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version > 9) throw new Error(`Database schema version ${version} is newer than this runtime supports.`);
  if (version < 4) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS organization_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        conversation_id TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS organization_actions (
        sequence INTEGER PRIMARY KEY,
        action TEXT NOT NULL
      ) STRICT;
    `);
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS organization_intent_texts (
      intent_id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS organization_report_texts (
      report_id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS organization_project_summaries (
      project_id TEXT PRIMARY KEY,
      document TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS organization_attention_texts (
      attention_id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS organization_attention_answers (
      attention_id TEXT PRIMARY KEY,
      body TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
  `);
}

