import { DatabaseSync } from 'node:sqlite';
import {
  BOOTSTRAP_CONFIGURATION_DOCUMENT,
  configurationRevisionId,
  parseConfigurationDocument,
  revisionSummary,
  type ConfigurationDocument,
  type ConfigurationRevision,
  type ConfigurationRevisionId,
  type ConfigurationRevisionSummary,
} from './configuration-document.js';
import { EventOrderError, type RuntimeEvent } from './event-log.js';
import type { TaskEventType, TaskState } from './task-lifecycle.js';
import {
  ToolRequestConflictError,
  ToolRequestNotFoundError,
  type ToolRequestDecision,
  type ToolRequestRecord,
} from './tool-request.js';
import {
  AgentConflictError,
  AgentNotFoundError,
  newAgentId,
  newAgentRevision,
  parseAgentProfile,
  parseCapabilityGrants,
  type AgentDetail,
  type AgentId,
  type AgentProfileInput,
  type AgentRecord,
  type AgentRevision,
  type AgentRevisionId,
  type ModelReference,
} from './agent-profile.js';
import { SqliteWorkStore, type WorkStore } from './work-store.js';
import { SqlitePlatformStore, migratePlatformSchema, type PlatformStore } from './platform-store.js';
import { SqliteOrganizationStore, migrateOrganizationSchema } from './organization-store.sqlite.js';
import type { OrganizationStore } from './organization-store.js';
import { SqliteAgentChatStore, migrateAgentChatSchema, type AgentChatStore } from './agent-chat-store.js';
import {
  CURRENT_DATABASE_SCHEMA_VERSION,
  migrateAgentSchema,
} from './task-store-migrations.js';
import type {
  AgentRevisionRow,
  AgentRow,
  ConfigurationActiveRow,
  ConfigurationRevisionRow,
  EventRow,
  TaskRow,
  ToolRequestRow,
} from './task-store-rows.js';
import { SqliteAgentMemoryStore, type AgentMemoryStore } from './agent-memory.js';
import { SqliteScheduleStore, type ScheduleStore } from './schedule.js';
import { migrateLocalTimeSchema, SqliteLocalTimeStore, type LocalTimeStore } from './local-time-store.js';
import { migrateDraftSchema, SqliteDraftStore, type DraftStore } from './draft-store.js';

export interface TaskSnapshot {
  readonly id: string;
  readonly prompt: string;
  readonly model: string;
  readonly configurationRevisionId: ConfigurationRevisionId;
  readonly state: TaskState;
  readonly attempt: number;
  readonly output: string | null;
  readonly partialOutput: string | null;
  readonly error: string | null;
  readonly agentId?: AgentId;
  readonly agentRevisionId?: AgentRevisionId;
  readonly providerId?: string;
  readonly modelId?: string;
  /** Cumulative input tokens this attempt has consumed, when the provider reports them. */
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** Cumulative time spent waiting for the model, excluding tool work. */
  readonly modelDurationMs?: number;
}

export interface TaskCreateInput {
  readonly id: string;
  readonly prompt: string;
  readonly model: string;
  readonly configurationRevisionId: ConfigurationRevisionId;
  readonly attempt: number;
  readonly agentId?: AgentId;
  readonly agentRevisionId?: AgentRevisionId;
  readonly providerId?: string;
  readonly modelId?: string;
}

export interface AgentTaskCreateInput {
  readonly id: string;
  readonly prompt: string;
  readonly agentId: string;
  readonly expectedAgentRevisionId: string;
  readonly modelOverride?: ModelReference;
}

export interface TaskEventInput {
  readonly taskId: string;
  readonly type: TaskEventType;
  readonly state: TaskState;
  readonly configurationRevisionId: ConfigurationRevisionId;
  readonly attempt: number;
  readonly data?: Readonly<Record<string, string | number | boolean | null>>;
  readonly agentId?: AgentId;
  readonly agentRevisionId?: AgentRevisionId;
  readonly providerId?: string;
  readonly modelId?: string;
}

export interface ToolRequestCreateInput {
  readonly id: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly configurationRevisionId: ConfigurationRevisionId;
  readonly compositionDocumentId: string;
  readonly compositionNodeId: string;
  readonly toolName: string;
  readonly argumentsDigest: string;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly requestedEvent: TaskEventInput;
  readonly approvalRequiredEvent: TaskEventInput;
}

export interface ToolRequestCreateResult {
  readonly record: ToolRequestRecord;
  readonly created: boolean;
}

export interface ToolRequestDecisionInput {
  readonly approvalId: string;
  readonly decision: ToolRequestDecision;
  readonly reasonDigest: string;
  readonly decidedAt: string;
  readonly event: TaskEventInput;
}

export interface ToolRequestDecisionResult {
  readonly record: ToolRequestRecord;
  readonly changed: boolean;
}

export interface TaskStore {
  createTask(input: TaskCreateInput): TaskSnapshot;
  createAgentTask(input: AgentTaskCreateInput): TaskSnapshot;
  /** Rewrites a queued task's prompt before its first model call. */
  updateQueuedTaskPrompt(taskId: string, prompt: string): void;
  createAgent(profile: AgentProfileInput): AgentDetail;
  updateAgent(agentId: string, expectedRevisionId: string, profile: AgentProfileInput): AgentDetail;
  duplicateAgent(agentId: string, revisionId?: string, profile?: AgentProfileInput): AgentDetail;
  archiveAgent(agentId: string): AgentRecord;
  applyAgentRevision(agentId: string, revisionId: string, expectedRevisionId: string): AgentDetail;
  setDefaultAgent(agentId: string | null): string | null;
  listAgents(): readonly AgentRecord[];
  getAgent(agentId: string): AgentDetail | null;
  getAgentRevision(agentId: string, revisionId: string): AgentRevision | null;
  getTask(taskId: string): TaskSnapshot | null;
  listTasks(): readonly TaskSnapshot[];
  transitionTask(
    taskId: string,
    state: TaskState,
    event: TaskEventInput,
    patch?: { readonly output?: string; readonly error?: string },
  ): TaskSnapshot;
  resetTask(taskId: string, attempt: number, event: TaskEventInput): TaskSnapshot;
  recordOutputDelta(taskId: string, event: TaskEventInput, partialOutput: string): TaskSnapshot;
  recordEvent(taskId: string, event: TaskEventInput): TaskSnapshot;
  createToolRequest(input: ToolRequestCreateInput): ToolRequestCreateResult;
  getToolRequest(requestId: string): ToolRequestRecord | null;
  decideToolRequest(requestId: string, input: ToolRequestDecisionInput): ToolRequestDecisionResult;
  listEvents(afterEventId: string | null): readonly RuntimeEvent[];
  backupTo(target: string): void;
  listTaskEvents(taskId: string): readonly RuntimeEvent[];
  getEvent(eventId: string): RuntimeEvent | null;
  getConfigurationState(): ConfigurationState;
  getConfigurationRevision(id: string): ConfigurationRevision | null;
  applyConfiguration(document: ConfigurationDocument): ApplyConfigurationResult;
  rollbackConfiguration(id: string): ApplyConfigurationResult;
  readonly work: WorkStore;
  readonly platform: PlatformStore;
  readonly organization: OrganizationStore;
  readonly agentChat: AgentChatStore;
  readonly memory: AgentMemoryStore;
  readonly schedules: ScheduleStore;
  readonly localTime: LocalTimeStore;
  /** Adds one model call's usage to the attempt totals. */
  recordTaskUsage(taskId: string, usage: { readonly inputTokens: number; readonly outputTokens: number; readonly durationMs: number }): void;
  readonly drafts: DraftStore;
  saveLoopState(taskId: string, state: string | null): void;
  getLoopState(taskId: string): string | null;
  /**
   * Records the intent to perform a side effect, before it happens.
   *
   * Returns `already-committed` when this exact effect has already succeeded, so
   * a resumed task must not perform it again. This is what makes a crash window
   * decidable: a row that stays at `intent` means the effect may or may not have
   * happened, and that ambiguity must be surfaced rather than guessed.
   */
  beginSideEffect(input: SideEffectIntent): 'new' | 'already-committed' | 'unknown';
  commitSideEffect(input: { readonly idempotencyKey: string; readonly resultDigest: string }): void;
  abandonSideEffect(idempotencyKey: string): void;
  close(): void;
}

export interface SideEffectIntent {
  readonly idempotencyKey: string;
  readonly taskId: string;
  readonly attempt: number;
  readonly toolId: string;
  readonly argumentsDigest: string;
}

export type SideEffectState = 'intent' | 'committed' | 'unknown';

export class TaskNotFoundError extends Error {
  constructor() {
    super('Task not found.');
    this.name = 'TaskNotFoundError';
  }
}

export class TaskConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TaskConflictError';
  }
}

export class DatabaseInstanceError extends Error {
  constructor() {
    super(
      'Runtime database is already owned by another Conchbase process.\n'
      + '\n'
      + 'Conchbase is single-process per database file: the running instance holds '
      + 'live state (task cancellation, execution slots, the conversation queue) '
      + 'that a second process would not share.\n'
      + '\n'
      + '  Check what is running:  conchbase status\n'
      + '  Stop it:                conchbase stop\n'
      + '  Or use another file:    CONCHBASE_DB=/path/to/other.sqlite\n'
      + '\n'
      + 'Running a second parallel session? Give each worktree its own database; '
      + '`npm run dev` derives one from the branch automatically.',
    );
    this.name = 'DatabaseInstanceError';
  }
}

export class ConfigurationRevisionNotFoundError extends Error {
  constructor() {
    super('Configuration revision not found.');
    this.name = 'ConfigurationRevisionNotFoundError';
  }
}

export { ToolRequestConflictError, ToolRequestNotFoundError };

export interface ConfigurationState {
  readonly active: ConfigurationRevision;
  readonly history: readonly ConfigurationRevisionSummary[];
}

export interface ApplyConfigurationResult {
  readonly state: ConfigurationState;
  readonly changed: boolean;
}

function isDatabaseLocked(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null) return false;
  const error = cause as { code?: unknown; errcode?: unknown; message?: unknown };
  return error.code === 'ERR_SQLITE_ERROR'
    && error.errcode === 5
    && typeof error.message === 'string'
    && error.message.toLowerCase().includes('database is locked');
}

function toSnapshot(row: TaskRow): TaskSnapshot {
  return Object.freeze({
    id: row.id,
    prompt: row.prompt,
    model: row.model,
    configurationRevisionId: row.configuration_revision_id as ConfigurationRevisionId,
    state: row.state as TaskState,
    attempt: row.attempt,
    output: row.output,
    partialOutput: row.partial_output,
    error: row.error,
    ...(row.agent_id === null ? {} : { agentId: row.agent_id as AgentId }),
    ...(row.agent_revision_id === null ? {} : { agentRevisionId: row.agent_revision_id as AgentRevisionId }),
    ...(row.provider_id === null ? {} : { providerId: row.provider_id }),
    ...(row.model_id === null ? {} : { modelId: row.model_id }),
    ...(row.input_tokens === null || row.input_tokens === undefined ? {} : { inputTokens: row.input_tokens }),
    ...(row.output_tokens === null || row.output_tokens === undefined ? {} : { outputTokens: row.output_tokens }),
    ...(row.model_duration_ms === null || row.model_duration_ms === undefined ? {} : { modelDurationMs: row.model_duration_ms }),
  });
}

function toEvent(row: EventRow): RuntimeEvent {
  let data: Record<string, string | number | boolean | null> = {};
  try {
    const parsed: unknown = JSON.parse(row.data);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      data = parsed as Record<string, string | number | boolean | null>;
    }
  } catch {
    data = {};
  }

  return Object.freeze({
    sequence: row.sequence,
    id: row.id,
    taskId: row.task_id,
    type: row.type as TaskEventType,
    state: row.state as TaskState,
    configurationRevisionId: row.configuration_revision_id as ConfigurationRevisionId,
    attempt: row.attempt,
    data: Object.freeze(data),
    ...(row.agent_id === null ? {} : { agentId: row.agent_id as AgentId }),
    ...(row.agent_revision_id === null ? {} : { agentRevisionId: row.agent_revision_id as AgentRevisionId }),
    ...(row.provider_id === null ? {} : { providerId: row.provider_id }),
    ...(row.model_id === null ? {} : { modelId: row.model_id }),
  });
}

function formatEventId(sequence: number): string {
  return `evt_${String(sequence).padStart(12, '0')}`;
}

function toConfigurationRevision(row: ConfigurationRevisionRow): ConfigurationRevision {
  return Object.freeze({
    id: row.id as ConfigurationRevisionId,
    document: parseConfigurationDocument(JSON.parse(row.document) as unknown),
    appliedAt: row.applied_at,
  });
}

function toToolRequestRecord(row: ToolRequestRow): ToolRequestRecord {
  const approval = row.approval_id !== null
    && row.approval_decision !== null
    && row.approval_reason_digest !== null
    && row.approval_decided_at !== null
    ? Object.freeze({
      id: row.approval_id,
      decision: row.approval_decision as ToolRequestDecision,
      reasonDigest: row.approval_reason_digest,
      decidedAt: row.approval_decided_at,
    })
    : null;
  return Object.freeze({
    version: 1,
    id: row.id,
    taskId: row.task_id,
    attempt: row.attempt,
    configurationRevisionId: row.configuration_revision_id,
    compositionDocumentId: row.composition_document_id as ToolRequestRecord['compositionDocumentId'],
    compositionNodeId: row.composition_node_id,
    toolName: row.tool_name,
    argumentsDigest: row.arguments_digest,
    idempotencyKey: row.idempotency_key,
    status: row.status as ToolRequestRecord['status'],
    createdAt: row.created_at,
    approval,
  });
}

function toAgentRevision(row: AgentRevisionRow): AgentRevision {
  return Object.freeze({
    id: row.id as AgentRevisionId,
    name: row.name,
    instructions: row.instructions,
    providerId: row.provider_id,
    modelId: row.model_id,
    grantedCapabilities: parseCapabilityGrants(JSON.parse(row.granted_capabilities || '[]')),
    createdAt: row.created_at,
  });
}

export class SqliteTaskStore implements TaskStore {
  readonly work: WorkStore;
  readonly platform: PlatformStore;
  readonly organization: OrganizationStore;
  readonly agentChat: AgentChatStore;
  readonly memory: AgentMemoryStore;
  readonly schedules: ScheduleStore;
  readonly localTime: LocalTimeStore;
  readonly drafts: DraftStore;
  private readonly database: DatabaseSync;
  private readonly clock: () => string;
  private isOrganizationBootstrapTransaction = false;

  constructor(filename: string, options: { readonly clock?: () => string } = {}) {
    this.database = new DatabaseSync(filename);
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.work = new SqliteWorkStore(this.database);
    this.platform = new SqlitePlatformStore(this.database, this.work);
    /*
     * Ask SQLite whether a write transaction is already open rather than
     * tracking a flag. Several layers can hold it (bootstrap, a repository
     * transaction, a store's own write), and a flag kept in one place misses
     * the others — the miss surfaced as "cannot start a transaction within a
     * transaction" and killed the process mid-reply.
     */
    const inTransaction = (): boolean => this.database.isTransaction;
    this.organization = new SqliteOrganizationStore(this.database, inTransaction);
    this.agentChat = new SqliteAgentChatStore(this.database, inTransaction);
    this.memory = new SqliteAgentMemoryStore(this.database);
    this.schedules = new SqliteScheduleStore(this.database);
    this.localTime = new SqliteLocalTimeStore(this.database);
    this.drafts = new SqliteDraftStore(this.database);
    try {
      this.database.exec('PRAGMA busy_timeout = 0;');
      this.database.exec('PRAGMA foreign_keys = ON;');
      this.database.exec('PRAGMA locking_mode = EXCLUSIVE;');
      this.database.exec('PRAGMA journal_mode = WAL;');
      this.isOrganizationBootstrapTransaction = true;
      this.database.exec('BEGIN EXCLUSIVE;');
      migrateDraftSchema(this.database);
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY,
          prompt TEXT NOT NULL,
          model TEXT NOT NULL,
          configuration_revision_id TEXT NOT NULL,
          state TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          output TEXT,
          partial_output TEXT,
          error TEXT,
          agent_id TEXT,
          agent_revision_id TEXT,
          provider_id TEXT,
          model_id TEXT,
          input_tokens INTEGER,
          output_tokens INTEGER,
          model_duration_ms INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS events (
          sequence INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL REFERENCES tasks(id),
          type TEXT NOT NULL,
          state TEXT NOT NULL,
          configuration_revision_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          data TEXT NOT NULL,
          agent_id TEXT,
          agent_revision_id TEXT,
          provider_id TEXT,
          model_id TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS configuration_revisions (
          id TEXT PRIMARY KEY,
          document TEXT NOT NULL,
          applied_at TEXT NOT NULL,
          ordinal INTEGER NOT NULL UNIQUE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS configuration_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          revision_id TEXT NOT NULL REFERENCES configuration_revisions(id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS tool_requests (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id),
          attempt INTEGER NOT NULL,
          configuration_revision_id TEXT NOT NULL,
          composition_document_id TEXT NOT NULL,
          composition_node_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          arguments_digest TEXT NOT NULL,
          idempotency_key TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          approval_id TEXT,
          approval_decision TEXT,
          approval_reason_digest TEXT,
          approval_decided_at TEXT
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agents (
          id TEXT PRIMARY KEY,
          current_revision_id TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agent_revisions (
          id TEXT PRIMARY KEY,
          agent_id TEXT NOT NULL REFERENCES agents(id),
          name TEXT NOT NULL,
          instructions TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          granted_capabilities TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS agent_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          default_agent_id TEXT REFERENCES agents(id)
        ) STRICT;
      `);
      this.migrateAgentSchema();
      migratePlatformSchema(this.database);
      migrateOrganizationSchema(this.database);
      migrateAgentChatSchema(this.database);
      this.memory.initialize();
      migrateLocalTimeSchema(this.database);
      this.database.exec(`
        CREATE TABLE IF NOT EXISTS agent_loop_state (
          task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
          state TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS side_effects (
          idempotency_key TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          attempt INTEGER NOT NULL,
          tool_id TEXT NOT NULL,
          arguments_digest TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('intent', 'committed', 'unknown')),
          result_digest TEXT,
          created_at TEXT NOT NULL,
          settled_at TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS side_effects_task ON side_effects (task_id);
      `);
      this.organization.initialize('primary_conversation');
      this.agentChat.initialize();
      this.schedules.initialize();
      this.database.exec('INSERT OR IGNORE INTO agent_state (singleton, default_agent_id) VALUES (1, NULL)');
      this.database.exec(`PRAGMA user_version = ${CURRENT_DATABASE_SCHEMA_VERSION}; COMMIT;`);
      this.isOrganizationBootstrapTransaction = false;
      this.bootstrapConfiguration();
    } catch (cause) {
      this.isOrganizationBootstrapTransaction = false;
      try { this.database.exec('ROLLBACK;'); } catch { /* No migration transaction is open. */ }
      this.database.close();
      if (isDatabaseLocked(cause)) throw new DatabaseInstanceError();
      throw cause;
    }
  }

  createTask(input: TaskCreateInput): TaskSnapshot {
    const ownsTransaction = !this.database.isTransaction;
    try {
      if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
      this.database.prepare(`
        INSERT INTO tasks (
          id, prompt, model, configuration_revision_id, state, attempt, output, partial_output, error,
          agent_id, agent_revision_id, provider_id, model_id
        ) VALUES (?, ?, ?, ?, 'queued', ?, NULL, NULL, NULL, ?, ?, ?, ?)
      `).run(
        input.id,
        input.prompt,
        input.model,
        input.configurationRevisionId,
        input.attempt,
        input.agentId ?? null,
        input.agentRevisionId ?? null,
        input.providerId ?? null,
        input.modelId ?? null,
      );
      this.insertEvent({
        taskId: input.id,
        type: 'task.queued',
        state: 'queued',
        configurationRevisionId: input.configurationRevisionId,
        attempt: input.attempt,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(input.agentRevisionId ? { agentRevisionId: input.agentRevisionId } : {}),
        ...(input.providerId ? { providerId: input.providerId } : {}),
        ...(input.modelId ? { modelId: input.modelId } : {}),
      });
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      if (String(cause).includes('UNIQUE')) {
        throw new TaskConflictError('Task id already exists.');
      }
      throw cause;
    }
    return this.getTask(input.id)!;
  }

  createAgentTask(input: AgentTaskCreateInput): TaskSnapshot {
    const ownsTransaction = !this.database.isTransaction;
    try {
      if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
      const agent = this.getAgentRow(input.agentId);
      if (!agent) throw new AgentNotFoundError();
      if (agent.archived) throw new AgentConflictError('Archived Agents cannot start new tasks.');
      if (agent.current_revision_id !== input.expectedAgentRevisionId) {
        throw new AgentConflictError(`Agent revision changed; current revision is ${agent.current_revision_id}.`);
      }
      const profile = this.getAgentRevision(input.agentId, agent.current_revision_id);
      if (!profile) throw new AgentNotFoundError();
      const providerId = input.modelOverride?.providerId ?? profile.providerId;
      const modelId = input.modelOverride?.modelId ?? profile.modelId;
      const configuration = this.database.prepare(
        'SELECT revision_id FROM configuration_state WHERE singleton = 1',
      ).get() as ConfigurationActiveRow | undefined;
      if (!configuration) throw new Error('Configuration state is missing.');
      const agentId = input.agentId as AgentId;
      const agentRevisionId = profile.id;
      const configurationRevisionId = configuration.revision_id as ConfigurationRevisionId;
      this.database.prepare(`
        INSERT INTO tasks (
          id, prompt, model, configuration_revision_id, state, attempt,
          output, partial_output, error, agent_id, agent_revision_id, provider_id, model_id
        ) VALUES (?, ?, ?, ?, 'queued', 1, NULL, NULL, NULL, ?, ?, ?, ?)
      `).run(input.id, input.prompt, modelId, configurationRevisionId,
        agentId, agentRevisionId, providerId, modelId);
      this.insertEvent({
        taskId: input.id,
        type: 'task.queued',
        state: 'queued',
        configurationRevisionId,
        attempt: 1,
        agentId,
        agentRevisionId,
        providerId,
        modelId,
      });
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      if (String(cause).includes('UNIQUE')) throw new TaskConflictError('Task id already exists.');
      throw cause;
    }
    return this.getTask(input.id)!;
  }

  updateQueuedTaskPrompt(taskId: string, prompt: string): void {
    this.database.prepare('UPDATE tasks SET prompt = ? WHERE id = ? AND state = ?')
      .run(prompt, taskId, 'queued');
  }

  createAgent(input: AgentProfileInput): AgentDetail {
    const profile = parseAgentProfile(input);
    const id = newAgentId();
    const revision = newAgentRevision(profile, this.clock());
    /*
     * A project resume creates an Agent while the organization transaction is
     * still open. Issuing BEGIN here would fail with "cannot start a
     * transaction within a transaction", so joining the caller's transaction is
     * the correct behaviour: the Agent either commits with it or rolls back
     * with it.
     */
    const ownsTransaction = !this.database.isTransaction;
    if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
    try {
      this.database.prepare('INSERT INTO agents (id, current_revision_id, archived) VALUES (?, ?, 0)')
        .run(id, revision.id);
      this.insertAgentRevision(id, revision);
      const count = this.database.prepare('SELECT COUNT(*) AS count FROM agents').get() as { count: number };
      if (count.count === 1) {
        this.database.prepare('UPDATE agent_state SET default_agent_id = ? WHERE singleton = 1').run(id);
      }
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return this.getAgent(id)!;
  }

  updateAgent(agentId: string, expectedRevisionId: string, input: AgentProfileInput): AgentDetail {
    const profile = parseAgentProfile(input);
    const revision = newAgentRevision(profile, this.clock());
    const ownsTransaction = !this.database.isTransaction;
    if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
    try {
      const agent = this.getAgentRow(agentId);
      if (!agent) throw new AgentNotFoundError();
      if (agent.archived) throw new AgentConflictError('Archived Agents cannot be edited.');
      if (agent.current_revision_id !== expectedRevisionId) {
        throw new AgentConflictError(`Agent revision changed; current revision is ${agent.current_revision_id}.`);
      }
      this.insertAgentRevision(agentId, revision);
      this.database.prepare('UPDATE agents SET current_revision_id = ? WHERE id = ?').run(revision.id, agentId);
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return this.getAgent(agentId)!;
  }

  duplicateAgent(agentId: string, revisionId?: string, input?: AgentProfileInput): AgentDetail {
    const source = this.getAgentRevision(agentId, revisionId ?? this.getAgentRow(agentId)?.current_revision_id ?? '');
    if (!source) throw new AgentNotFoundError();
    return this.createAgent(input ?? {
      name: `${source.name} copy`.slice(0, 120),
      instructions: source.instructions,
      providerId: source.providerId,
      modelId: source.modelId,
      grantedCapabilities: source.grantedCapabilities,
    });
  }

  archiveAgent(agentId: string): AgentRecord {
    // Same nesting rule as `createAgent`: offboarding runs inside a Boss turn
    // that already holds the write transaction.
    const ownsTransaction = !this.database.isTransaction;
    if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
    try {
      const agent = this.getAgentRow(agentId);
      if (!agent) throw new AgentNotFoundError();
      this.database.prepare('UPDATE agents SET archived = 1 WHERE id = ?').run(agentId);
      this.database.prepare(`
        UPDATE agent_state SET default_agent_id = NULL
        WHERE singleton = 1 AND default_agent_id = ?
      `).run(agentId);
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return this.agentRecord(agentId)!;
  }

  applyAgentRevision(agentId: string, revisionId: string, expectedRevisionId: string): AgentDetail {
    const ownsTransaction = !this.database.isTransaction;
    if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
    try {
      const agent = this.getAgentRow(agentId);
      if (!agent) throw new AgentNotFoundError();
      if (agent.archived) throw new AgentConflictError('Archived Agents cannot be changed.');
      if (agent.current_revision_id !== expectedRevisionId) {
        throw new AgentConflictError(`Agent revision changed; current revision is ${agent.current_revision_id}.`);
      }
      const historical = this.getAgentRevision(agentId, revisionId);
      if (!historical) throw new AgentNotFoundError();
      const revision = newAgentRevision({
        name: historical.name,
        instructions: historical.instructions,
        providerId: historical.providerId,
        modelId: historical.modelId,
        grantedCapabilities: historical.grantedCapabilities,
      }, this.clock());
      this.insertAgentRevision(agentId, revision);
      this.database.prepare('UPDATE agents SET current_revision_id = ? WHERE id = ?')
        .run(revision.id, agentId);
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return this.getAgent(agentId)!;
  }

  setDefaultAgent(agentId: string | null): string | null {
    const ownsTransaction = !this.database.isTransaction;
    if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
    try {
      if (agentId !== null) {
        const agent = this.getAgentRow(agentId);
        if (!agent) throw new AgentNotFoundError();
        if (agent.archived) throw new AgentConflictError('Archived Agents cannot be the default.');
      }
      this.database.prepare('UPDATE agent_state SET default_agent_id = ? WHERE singleton = 1').run(agentId);
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return agentId;
  }

  listAgents(): readonly AgentRecord[] {
    const rows = this.database.prepare('SELECT id FROM agents ORDER BY id').all() as unknown as { id: string }[];
    return Object.freeze(rows.map((row) => this.agentRecord(row.id)!).filter(Boolean));
  }

  getAgent(agentId: string): AgentDetail | null {
    const record = this.agentRecord(agentId);
    if (!record) return null;
    const rows = this.database.prepare(`
      SELECT id, agent_id, name, instructions, provider_id, model_id, granted_capabilities, created_at
      FROM agent_revisions WHERE agent_id = ? ORDER BY rowid DESC
    `).all(agentId) as unknown as AgentRevisionRow[];
    return Object.freeze({ ...record, revisions: Object.freeze(rows.map(toAgentRevision)) });
  }

  getAgentRevision(agentId: string, revisionId: string): AgentRevision | null {
    const row = this.database.prepare(`
      SELECT id, agent_id, name, instructions, provider_id, model_id, granted_capabilities, created_at
      FROM agent_revisions WHERE agent_id = ? AND id = ?
    `).get(agentId, revisionId) as AgentRevisionRow | undefined;
    return row ? toAgentRevision(row) : null;
  }

  getTask(taskId: string): TaskSnapshot | null {
    const row = this.database.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId) as
      | TaskRow
      | undefined;
    return row ? toSnapshot(row) : null;
  }

  listTasks(): readonly TaskSnapshot[] {
    const rows = this.database.prepare('SELECT * FROM tasks ORDER BY id').all() as
      unknown as TaskRow[];
    return Object.freeze(rows.map(toSnapshot));
  }

  transitionTask(
    taskId: string,
    state: TaskState,
    event: TaskEventInput,
    patch: { readonly output?: string; readonly error?: string } = {},
  ): TaskSnapshot {
    const ownsTransaction = !this.database.isTransaction;
    try {
      if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
      const current = this.getTask(taskId);
      if (!current) throw new TaskNotFoundError();
      this.database.prepare(`
        UPDATE tasks SET state = ?, output = COALESCE(?, output),
          partial_output = CASE WHEN ? IN ('succeeded', 'failed', 'cancelled', 'interrupted')
            THEN NULL ELSE partial_output END,
          error = COALESCE(?, error)
        WHERE id = ?
      `).run(
        state,
        patch.output ?? null,
        state,
        patch.error ?? null,
        taskId,
      );
      this.insertEvent(event);
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return this.getTask(taskId)!;
  }

  /** Writes a consistent snapshot of this store to a new file at `target`. */
  backupTo(target: string): void {
    this.database.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  }

  listEvents(afterEventId: string | null): readonly RuntimeEvent[] {
    let afterSequence = 0;
    if (afterEventId !== null) {
      const row = this.database.prepare('SELECT sequence FROM events WHERE id = ?')
        .get(afterEventId) as { sequence: number } | undefined;
      if (!row) throw new EventOrderError(`Unknown event cursor: ${afterEventId}`);
      afterSequence = row.sequence;
    }

    const rows = this.database.prepare('SELECT * FROM events WHERE sequence > ? ORDER BY sequence')
      .all(afterSequence) as unknown as EventRow[];
    return Object.freeze(rows.map(toEvent));
  }

  getEvent(eventId: string): RuntimeEvent | null {
    const row = this.database.prepare('SELECT * FROM events WHERE id = ?')
      .get(eventId) as EventRow | undefined;
    return row === undefined ? null : toEvent(row);
  }

  listTaskEvents(taskId: string): readonly RuntimeEvent[] {
    const rows = this.database.prepare(
      'SELECT * FROM events WHERE task_id = ? ORDER BY sequence',
    ).all(taskId) as unknown as EventRow[];
    return Object.freeze(rows.map(toEvent));
  }

  close(): void {
    this.database.close();
  }

  /**
   * Adds one model call's usage to the attempt totals.
   *
   * Additive, not overwrite: a task may call the model many times, and the
   * interesting number is what the whole attempt cost.
   */
  recordTaskUsage(taskId: string, usage: { readonly inputTokens: number; readonly outputTokens: number; readonly durationMs: number }): void {
    const safe = (value: number) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);
    this.database.prepare(`
      UPDATE tasks
      SET input_tokens = COALESCE(input_tokens, 0) + ?,
          output_tokens = COALESCE(output_tokens, 0) + ?,
          model_duration_ms = COALESCE(model_duration_ms, 0) + ?
      WHERE id = ?
    `).run(safe(usage.inputTokens), safe(usage.outputTokens), safe(usage.durationMs), taskId);
  }

  saveLoopState(taskId: string, state: string | null): void {
    if (state === null) {
      this.database.prepare('DELETE FROM agent_loop_state WHERE task_id = ?').run(taskId);
      return;
    }
    this.database.prepare(`
      INSERT INTO agent_loop_state (task_id, state) VALUES (?, ?)
      ON CONFLICT(task_id) DO UPDATE SET state = excluded.state
    `).run(taskId, state);
  }

  getLoopState(taskId: string): string | null {
    const row = this.database.prepare('SELECT state FROM agent_loop_state WHERE task_id = ?')
      .get(taskId) as { readonly state: string } | undefined;
    return row?.state ?? null;
  }

  beginSideEffect(input: SideEffectIntent): 'new' | 'already-committed' | 'unknown' {
    const existing = this.database.prepare(
      'SELECT state FROM side_effects WHERE idempotency_key = ?',
    ).get(input.idempotencyKey) as { readonly state: SideEffectState } | undefined;
    if (existing) {
      if (existing.state === 'committed') return 'already-committed';
      if (existing.state === 'unknown') return 'unknown';
      // A leftover `intent` means a previous attempt died inside the effect.
      // Marking it `unknown` is honest: it is not safe to silently retry, but it
      // is also not proven to have run.
      this.database.prepare(
        "UPDATE side_effects SET state = 'unknown', settled_at = ? WHERE idempotency_key = ?",
      ).run(this.clock(), input.idempotencyKey);
      return 'unknown';
    }
    this.database.prepare(`
      INSERT INTO side_effects (
        idempotency_key, task_id, attempt, tool_id, arguments_digest, state, created_at
      ) VALUES (?, ?, ?, ?, ?, 'intent', ?)
    `).run(
      input.idempotencyKey,
      input.taskId,
      input.attempt,
      input.toolId,
      input.argumentsDigest,
      this.clock(),
    );
    return 'new';
  }

  commitSideEffect(input: { readonly idempotencyKey: string; readonly resultDigest: string }): void {
    this.database.prepare(`
      UPDATE side_effects
        SET state = 'committed', result_digest = ?, settled_at = ?
      WHERE idempotency_key = ?
    `).run(input.resultDigest, this.clock(), input.idempotencyKey);
  }

  abandonSideEffect(idempotencyKey: string): void {
    // An effect that provably did not happen (for example the tool rejected its
    // arguments before touching anything) is removed, so a corrected retry is
    // not blocked by a stale intent.
    this.database.prepare('DELETE FROM side_effects WHERE idempotency_key = ?').run(idempotencyKey);
  }

  getConfigurationState(): ConfigurationState {
    const row = this.database.prepare(
      'SELECT revision_id FROM configuration_state WHERE singleton = 1',
    ).get() as ConfigurationActiveRow | undefined;
    if (!row) throw new Error('Configuration state is missing.');
    const active = this.getConfigurationRevision(row.revision_id);
    if (!active) throw new Error('Active configuration revision is missing.');
    const revisions = this.database.prepare(
      'SELECT id, document, applied_at, ordinal FROM configuration_revisions ORDER BY ordinal DESC',
    ).all() as unknown as ConfigurationRevisionRow[];
    return Object.freeze({
      active,
      history: Object.freeze(revisions.map((revision) => revisionSummary(toConfigurationRevision(revision)))),
    });
  }

  getConfigurationRevision(id: string): ConfigurationRevision | null {
    if (!/^cfg_[0-9a-f]{24}$/.test(id)) return null;
    const row = this.database.prepare(
      'SELECT id, document, applied_at, ordinal FROM configuration_revisions WHERE id = ?',
    ).get(id) as ConfigurationRevisionRow | undefined;
    return row ? toConfigurationRevision(row) : null;
  }

  applyConfiguration(document: ConfigurationDocument): ApplyConfigurationResult {
    const id = configurationRevisionId(document);
    const current = this.getConfigurationState();
    if (current.active.id === id) return Object.freeze({ state: current, changed: false });
    this.runConfigurationTransaction(() => {
      this.insertConfigurationRevisionIfAbsent(document, id);
      this.database.prepare(
        'UPDATE configuration_state SET revision_id = ? WHERE singleton = 1',
      ).run(id);
    });
    return Object.freeze({ state: this.getConfigurationState(), changed: true });
  }

  rollbackConfiguration(id: string): ApplyConfigurationResult {
    if (!this.getConfigurationRevision(id)) throw new ConfigurationRevisionNotFoundError();
    const current = this.getConfigurationState();
    if (current.active.id === id) return Object.freeze({ state: current, changed: false });
    this.runConfigurationTransaction(() => {
      this.database.prepare(
        'UPDATE configuration_state SET revision_id = ? WHERE singleton = 1',
      ).run(id);
    });
    return Object.freeze({ state: this.getConfigurationState(), changed: true });
  }

  resetTask(taskId: string, attempt: number, event: TaskEventInput): TaskSnapshot {
    const ownsTransaction = !this.database.isTransaction;
    try {
      if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
      const current = this.getTask(taskId);
      if (!current) throw new TaskNotFoundError();
      this.database.prepare(`
        UPDATE tasks SET state = 'queued', attempt = ?, output = NULL, partial_output = NULL, error = NULL
        WHERE id = ?
      `).run(attempt, taskId);
      this.insertEvent(event);
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return this.getTask(taskId)!;
  }

  recordOutputDelta(
    taskId: string,
    event: TaskEventInput,
    partialOutput: string,
  ): TaskSnapshot {
    const ownsTransaction = !this.database.isTransaction;
    try {
      if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
      const current = this.getTask(taskId);
      if (!current) throw new TaskNotFoundError();
      this.database.prepare('UPDATE tasks SET partial_output = ? WHERE id = ?')
        .run(partialOutput, taskId);
      this.insertEvent(event);
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return this.getTask(taskId)!;
  }

  recordEvent(taskId: string, event: TaskEventInput): TaskSnapshot {
    const ownsTransaction = !this.database.isTransaction;
    try {
      if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
      const current = this.getTask(taskId);
      if (!current) throw new TaskNotFoundError();
      this.insertEvent(event);
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return this.getTask(taskId)!;
  }

  createToolRequest(input: ToolRequestCreateInput): ToolRequestCreateResult {
    const ownsTransaction = !this.database.isTransaction;
    try {
      if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
      const existing = this.toolRequestByIdempotencyKey(input.idempotencyKey);
      if (existing) {
        if (ownsTransaction) this.database.exec('COMMIT');
        return Object.freeze({ record: existing, created: false });
      }
      this.database.prepare(`
        INSERT INTO tool_requests (
          id, task_id, attempt, configuration_revision_id, composition_document_id,
          composition_node_id, tool_name, arguments_digest, idempotency_key,
          status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(
        input.id,
        input.taskId,
        input.attempt,
        input.configurationRevisionId,
        input.compositionDocumentId,
        input.compositionNodeId,
        input.toolName,
        input.argumentsDigest,
        input.idempotencyKey,
        input.createdAt,
      );
      this.insertEvent(input.requestedEvent);
      this.insertEvent(input.approvalRequiredEvent);
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
    return Object.freeze({ record: this.getToolRequest(input.id)!, created: true });
  }

  getToolRequest(requestId: string): ToolRequestRecord | null {
    const row = this.database.prepare('SELECT * FROM tool_requests WHERE id = ?')
      .get(requestId) as ToolRequestRow | undefined;
    return row ? toToolRequestRecord(row) : null;
  }

  decideToolRequest(requestId: string, input: ToolRequestDecisionInput): ToolRequestDecisionResult {
    let transactionOpen = true;
    const ownsTransaction = !this.database.isTransaction;
    try {
      if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
      const row = this.database.prepare('SELECT * FROM tool_requests WHERE id = ?')
        .get(requestId) as ToolRequestRow | undefined;
      if (!row) {
        if (ownsTransaction) this.database.exec('COMMIT');
        transactionOpen = false;
        throw new ToolRequestNotFoundError();
      }
      if (row.status !== 'pending') {
        if (
          row.approval_decision === input.decision
          && row.approval_reason_digest === input.reasonDigest
        ) {
          if (ownsTransaction) this.database.exec('COMMIT');
          transactionOpen = false;
          return Object.freeze({ record: toToolRequestRecord(row), changed: false });
        }
        const conflict: ToolRequestConflictError = new ToolRequestConflictError(
          'Tool request already has a different decision.',
        );
        if (ownsTransaction) this.database.exec('COMMIT');
        transactionOpen = false;
        throw conflict;
      }
      this.database.prepare(`
        UPDATE tool_requests
        SET status = ?, approval_id = ?, approval_decision = ?,
            approval_reason_digest = ?, approval_decided_at = ?
        WHERE id = ?
      `).run(
        input.decision,
        input.approvalId,
        input.decision,
        input.reasonDigest,
        input.decidedAt,
        requestId,
      );
      this.insertEvent(input.event);
      if (ownsTransaction) this.database.exec('COMMIT');
      transactionOpen = false;
    } catch (cause) {
      if (transactionOpen) this.database.exec('ROLLBACK');
      throw cause;
    }
    return Object.freeze({ record: this.getToolRequest(requestId)!, changed: true });
  }

  private insertEvent(input: TaskEventInput): void {
    const last = this.database.prepare('SELECT MAX(sequence) AS sequence FROM events')
      .get() as { sequence: number | null };
    const sequence = (last.sequence ?? 0) + 1;
    this.database.prepare(`
      INSERT INTO events (
        sequence, id, task_id, type, state, configuration_revision_id, attempt, data,
        agent_id, agent_revision_id, provider_id, model_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sequence,
      formatEventId(sequence),
      input.taskId,
      input.type,
      input.state,
      input.configurationRevisionId,
      input.attempt,
      JSON.stringify(input.data ?? {}),
      input.agentId ?? null,
      input.agentRevisionId ?? null,
      input.providerId ?? null,
      input.modelId ?? null,
    );
  }

  private migrateAgentSchema(): void {
    migrateAgentSchema(this.database);
  }

  private getAgentRow(agentId: string): AgentRow | null {
    const row = this.database.prepare('SELECT id, current_revision_id, archived FROM agents WHERE id = ?')
      .get(agentId) as AgentRow | undefined;
    return row ?? null;
  }

  private agentRecord(agentId: string): AgentRecord | null {
    const row = this.getAgentRow(agentId);
    if (!row) return null;
    const current = this.getAgentRevision(agentId, row.current_revision_id);
    if (!current) return null;
    const state = this.database.prepare('SELECT default_agent_id FROM agent_state WHERE singleton = 1')
      .get() as { default_agent_id: string | null } | undefined;
    return Object.freeze({
      id: row.id as AgentId,
      currentRevisionId: row.current_revision_id as AgentRevisionId,
      archived: row.archived === 1,
      isDefault: state?.default_agent_id === row.id,
      current,
    });
  }

  private insertAgentRevision(agentId: string, revision: AgentRevision): void {
    this.database.prepare(`
      INSERT INTO agent_revisions (
        id, agent_id, name, instructions, provider_id, model_id, granted_capabilities, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(revision.id, agentId, revision.name, revision.instructions,
      revision.providerId, revision.modelId, JSON.stringify(revision.grantedCapabilities), revision.createdAt);
  }

  private toolRequestByIdempotencyKey(key: string): ToolRequestRecord | null {
    const row = this.database.prepare('SELECT * FROM tool_requests WHERE idempotency_key = ?')
      .get(key) as ToolRequestRow | undefined;
    return row ? toToolRequestRecord(row) : null;
  }

  private bootstrapConfiguration(): void {
    const active = this.database.prepare(
      'SELECT revision_id FROM configuration_state WHERE singleton = 1',
    ).get() as ConfigurationActiveRow | undefined;
    if (active) return;
    const document = parseConfigurationDocument(BOOTSTRAP_CONFIGURATION_DOCUMENT);
    const id = configurationRevisionId(document);
    this.runConfigurationTransaction(() => {
      this.insertConfigurationRevisionIfAbsent(document, id);
      this.database.prepare(
        'INSERT INTO configuration_state (singleton, revision_id) VALUES (1, ?)',
      ).run(id);
    });
  }

  private runConfigurationTransaction(action: () => void): void {
    const ownsTransaction = !this.database.isTransaction;
    if (ownsTransaction) this.database.exec('BEGIN IMMEDIATE');
    try {
      action();
      if (ownsTransaction) this.database.exec('COMMIT');
    } catch (cause) {
      if (ownsTransaction) this.database.exec('ROLLBACK');
      throw cause;
    }
  }

  private insertConfigurationRevisionIfAbsent(
    document: ConfigurationDocument,
    id: ConfigurationRevisionId,
  ): void {
    const existing = this.database.prepare(
      'SELECT id FROM configuration_revisions WHERE id = ?',
    ).get(id) as { id: string } | undefined;
    if (existing) return;
    const last = this.database.prepare(
      'SELECT MAX(ordinal) AS ordinal FROM configuration_revisions',
    ).get() as { ordinal: number | null };
    this.database.prepare(`
      INSERT INTO configuration_revisions (id, document, applied_at, ordinal)
      VALUES (?, ?, ?, ?)
    `).run(id, JSON.stringify(document), this.clock(), (last.ordinal ?? 0) + 1);
  }
}
