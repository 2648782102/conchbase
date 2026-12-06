import { createHash } from 'node:crypto';
import { containsSecretLike } from './secret-filter.js';
import { cosineSimilarity, embedText } from './memory-embedding.js';

export const AGENT_MEMORY_VERSION = 1;

/**
 * Where a memory entry applies.
 *
 * Mirrors the scopes the product actually has: the whole Runtime, one project,
 * or one Agent. They are not interchangeable — recalling a project's detail as
 * a runtime-wide fact is how an assistant ends up confidently wrong about a
 * different project.
 */
export type MemoryScope = 'runtime' | 'project' | 'agent';

export const MEMORY_SCOPES: readonly MemoryScope[] = Object.freeze(['runtime', 'project', 'agent']);

/**
 * What kind of fact an entry is. The type drives retention and how it is
 * presented to the user; it does not change trust or permissions.
 */
export type MemoryType = 'preference' | 'project-fact' | 'instruction' | 'decision' | 'temporary';

export const MEMORY_TYPES: readonly MemoryType[] = Object.freeze([
  'preference', 'project-fact', 'instruction', 'decision', 'temporary',
]);

export function isMemoryType(value: unknown): value is MemoryType {
  return typeof value === 'string' && (MEMORY_TYPES as readonly string[]).includes(value);
}

export interface AgentMemoryEntry {
  readonly id: string;
  readonly type: MemoryType;
  readonly scope: MemoryScope;
  /** Empty for runtime scope; the project or agent id otherwise. */
  readonly scopeId: string;
  /** Stable key used for deduplication, e.g. `project_summary:<projectId>`. */
  readonly key: string;
  readonly title: string;
  readonly body: string;
  /**
   * Which turn produced this entry. Every memory must be traceable back to the
   * conversation that created it; a fact with no provenance cannot be audited
   * or meaningfully retracted.
   */
  readonly sourceIntentId: string;
  /**
   * `convergence` is Runtime-derived, `reviewer` means an independent review
   * Agent agreed, `proposal` means it was written without review.
   */
  readonly reviewedBy: MemoryReviewOutcome;
  readonly createdAt: string;
  /** Lazily computed recall vector; never persisted. */
  readonly embedding?: Float64Array;
}

export interface AgentMemoryInput {
  /** Defaults to `preference`; unknown values are rejected by validation. */
  readonly type?: MemoryType;
  readonly scope: MemoryScope;
  readonly scopeId?: string;
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly sourceIntentId?: string;
  readonly reviewedBy?: MemoryReviewOutcome;
  /**
   * Who is asking for this write.
   *
   * `automatic` means the Runtime derived it (project convergence). It must
   * never restore a retracted fact: the user deleted it, and a background sweep
   * silently putting it back is the worst possible outcome.
   * `conversational` means a reviewed proposal in a live conversation, which is
   * a deliberate act and may restore a retracted key.
   */
  readonly origin?: MemoryWriteOrigin;
}

export type MemoryWriteOrigin = 'automatic' | 'conversational';

/**
 * How an entry earned its place.
 *
 * `accepted` — an independent reviewer judged it a durable preference.
 * `unreviewed` — written by a Runtime-derivable path (project convergence).
 * `rejected` — a reviewer declined it; kept only as an audit record.
 */
export type MemoryReviewOutcome = 'accepted' | 'unreviewed';

export interface AgentMemoryStore {
  initialize(): void;
  /** Writes one entry, replacing an identical (scope, scopeId, key) entry. */
  write(input: AgentMemoryInput, now?: string): AgentMemoryEntry;
  list(options?: { readonly scope?: MemoryScope; readonly scopeId?: string; readonly limit?: number }): readonly AgentMemoryEntry[];
  get(id: string): AgentMemoryEntry | null;
  /** Deletes the entry and records a tombstone so it cannot be silently restored. */
  remove(id: string): boolean;
  /** True when this exact key was retracted by a user. */
  isRetracted(scope: MemoryScope, scopeId: string, key: string): boolean;
}

export const MEMORY_LIMITS = Object.freeze({
  title: 120,
  body: 2_000,
  key: 120,
  /** Entries injected into one prompt. */
  injected: 12,
  /** Entries retained per scope target. */
  perScope: 24,
});

export class AgentMemoryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentMemoryValidationError';
  }
}

function bounded(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string') throw new AgentMemoryValidationError(`${label} must be a string.`);
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (text.length === 0) throw new AgentMemoryValidationError(`${label} must not be empty.`);
  if (text.length > max) throw new AgentMemoryValidationError(`${label} must be at most ${max} characters.`);
  if (containsSecretLike(text)) throw new AgentMemoryValidationError(`${label} contains secret-like content.`);
  return text;
}

function memoryId(scope: MemoryScope, scopeId: string, key: string): string {
  return `mem_${createHash('sha256').update(`${scope}\u0000${scopeId}\u0000${key}`).digest('hex').slice(0, 24)}`;
}

/**
 * Validates one write.
 *
 * The scope determines whether a target id is required, and an unknown scope is
 * rejected rather than defaulted: silently widening a project fact into
 * runtime-wide memory would leak one project into every other conversation.
 */
export function parseAgentMemoryInput(value: unknown): AgentMemoryInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AgentMemoryValidationError('Memory input must be an object.');
  }
  const record = value as Record<string, unknown>;
  const allowed = new Set(['type', 'scope', 'scopeId', 'key', 'title', 'body', 'sourceIntentId', 'reviewedBy', 'origin']);
  const unknown = Object.keys(record).filter((field) => !allowed.has(field));
  if (unknown.length > 0) throw new AgentMemoryValidationError(`Unknown memory fields: ${unknown.sort().join(', ')}.`);
  const scope = record.scope;
  if (typeof scope !== 'string' || !MEMORY_SCOPES.includes(scope as MemoryScope)) {
    throw new AgentMemoryValidationError('memory.scope must be runtime, project, or agent.');
  }
  const resolvedScope = scope as MemoryScope;
  const scopeId = resolvedScope === 'runtime'
    ? ''
    : bounded(record.scopeId, 'memory.scopeId', 200);
  if (record.type !== undefined && !isMemoryType(record.type)) {
    throw new AgentMemoryValidationError(`memory.type must be one of: ${MEMORY_TYPES.join(', ')}.`);
  }
  return Object.freeze({
    ...(record.type === undefined ? {} : { type: record.type as MemoryType }),
    scope: resolvedScope,
    ...(resolvedScope === 'runtime' ? {} : { scopeId }),
    key: bounded(record.key, 'memory.key', MEMORY_LIMITS.key),
    title: bounded(record.title, 'memory.title', MEMORY_LIMITS.title),
    body: bounded(record.body, 'memory.body', MEMORY_LIMITS.body),
    ...(record.sourceIntentId === undefined || record.sourceIntentId === ''
      ? {}
      : { sourceIntentId: bounded(record.sourceIntentId, 'memory.sourceIntentId', 200) }),
    reviewedBy: record.reviewedBy === 'accepted' ? 'accepted' as const : 'unreviewed' as const,
    origin: record.origin === 'conversational' ? 'conversational' as const : 'automatic' as const,
  });
}

export function agentMemoryId(input: AgentMemoryInput): string {
  return memoryId(input.scope, input.scopeId ?? '', input.key);
}

/**
 * Renders the compact index injected into a prompt.
 *
 * Only titles are included, newest-first, capped at `MEMORY_LIMITS.injected`.
 * Bodies stay out of the prompt: they are retrievable detail, and inlining them
 * is how a "small memory" quietly becomes the largest part of the context.
 */
/** Character budget for the whole injected index, not just a count. */
export const MEMORY_PROMPT_BUDGET = 800;

const TYPE_RANK: Record<MemoryType, number> = {
  preference: 0,
  instruction: 1,
  'project-fact': 2,
  decision: 3,
  temporary: 4,
};

/**
 * Renders the compact index injected into a prompt.
 *
 * Ranked by type (durable preferences before temporary context), newest first
 * within a type, capped by both entry count and a total character budget so a
 * handful of long titles cannot crowd out the conversation itself.
 */
/**
 * Recall score for one memory against this turn.
 *
 * Vector similarity over local character n-grams (see `memory-embedding.ts`)
 * plus an exact-term bonus. The bonus keeps a named project or key ranked first
 * — the case keyword matching got right — while the vector handles paraphrase
 * and Chinese text that exact matching misses.
 */
function relevance(entry: AgentMemoryEntry, query: string, queryVector: Float64Array): number {
  if (query.trim().length === 0) return 0;
  const entryVector = entry.embedding ?? embedText(`${entry.title} ${entry.body} ${entry.key}`);
  const similarity = cosineSimilarity(queryVector, entryVector);
  const terms = query.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter((term) => term.length >= 2);
  const haystack = `${entry.title} ${entry.body} ${entry.key} ${entry.scopeId}`.toLowerCase();
  const exact = terms.filter((term) => haystack.includes(term)).length;
  return similarity + exact * 0.05;
}

export function renderMemoryIndex(
  entries: readonly AgentMemoryEntry[],
  limit: number = MEMORY_LIMITS.injected,
  budget: number = MEMORY_PROMPT_BUDGET,
  query = '',
): string {
  if (entries.length === 0) return '';
  const queryVector = embedText(query);
  const scored = entries.map((entry) => ({ entry, score: relevance(entry, query, queryVector) }));
  const ranked = scored.sort((a, b) => {
    // When the turn names something, matching memories come first; type and
    // recency only break ties. With no query this is the previous behaviour.
    if (a.score !== b.score) return b.score - a.score;
    const byType = (TYPE_RANK[a.entry.type] ?? 9) - (TYPE_RANK[b.entry.type] ?? 9);
    if (byType !== 0) return byType;
    return b.entry.createdAt.localeCompare(a.entry.createdAt);
  }).map((item) => item.entry);
  const bounded = ranked.slice(0, Math.max(0, Math.min(limit, MEMORY_LIMITS.injected)));
  const lines: string[] = [];
  let used = 0;
  for (const entry of bounded) {
    const scope = entry.scope === 'runtime' ? '全局' : entry.scope === 'project' ? `项目 ${entry.scopeId}` : `员工 ${entry.scopeId}`;
    const line = `- [${scope}] ${entry.title}`;
    if (used + line.length + 1 > budget) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

export class InMemoryAgentMemoryStore implements AgentMemoryStore {
  private readonly entries = new Map<string, AgentMemoryEntry>();
  private readonly tombstoneKeys = new Set<string>();

  initialize(): void {}

  write(input: AgentMemoryInput, now = new Date().toISOString()): AgentMemoryEntry {
    const parsed = parseAgentMemoryInput(input);
    const id = agentMemoryId(parsed);
    const tombstone = `${parsed.scope}\u0000${parsed.scopeId ?? ''}\u0000${parsed.key}`;
    // An automatic write must never undo a user's retraction. A reviewed
    // conversational proposal may, because it is a new deliberate request.
    if (parsed.origin !== 'conversational' && this.tombstoneKeys.has(tombstone)) {
      throw new AgentMemoryValidationError('Memory entry was retracted; automatic writes cannot restore it.');
    }
    this.tombstoneKeys.delete(tombstone);
    const entry = Object.freeze({
      version: AGENT_MEMORY_VERSION,
      id,
      type: parsed.type ?? 'preference',
      scope: parsed.scope,
      scopeId: parsed.scopeId ?? '',
      key: parsed.key,
      title: parsed.title,
      body: parsed.body,
      sourceIntentId: parsed.sourceIntentId ?? '',
      reviewedBy: parsed.reviewedBy ?? 'unreviewed',
      createdAt: now,
    });
    this.entries.set(id, entry);
    this.prune(parsed.scope, parsed.scopeId ?? '');
    return entry;
  }

  list(options: { readonly scope?: MemoryScope; readonly scopeId?: string; readonly limit?: number } = {}): readonly AgentMemoryEntry[] {
    const all = [...this.entries.values()]
      .filter((entry) => options.scope === undefined || entry.scope === options.scope)
      .filter((entry) => options.scopeId === undefined || entry.scopeId === options.scopeId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
    return Object.freeze(options.limit === undefined ? all : all.slice(0, options.limit));
  }

  get(id: string): AgentMemoryEntry | null {
    return this.entries.get(id) ?? null;
  }

  remove(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    this.entries.delete(id);
    this.tombstoneKeys.add(`${entry.scope}\u0000${entry.scopeId}\u0000${entry.key}`);
    return true;
  }

  isRetracted(scope: MemoryScope, scopeId: string, key: string): boolean {
    return this.tombstoneKeys.has(`${scope}\u0000${scopeId}\u0000${key}`);
  }

  private prune(scope: MemoryScope, scopeId: string): void {
    const same = [...this.entries.values()]
      .filter((entry) => entry.scope === scope && entry.scopeId === scopeId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id));
    for (const stale of same.slice(MEMORY_LIMITS.perScope)) this.entries.delete(stale.id);
  }
}

interface MemoryRow {
  readonly id: string;
  readonly scope: string;
  readonly type: string;
  readonly scope_id: string;
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly source_intent_id: string;
  readonly reviewed_by: string;
  readonly created_at: string;
}

function fromRow(row: MemoryRow): AgentMemoryEntry {
  return Object.freeze({
    version: AGENT_MEMORY_VERSION,
    id: row.id,
    type: (row.type ?? 'preference') as MemoryType,
    scope: row.scope as MemoryScope,
    scopeId: row.scope_id,
    key: row.key,
    title: row.title,
    body: row.body,
    sourceIntentId: row.source_intent_id,
    reviewedBy: row.reviewed_by === 'accepted' ? 'accepted' : 'unreviewed',
    createdAt: row.created_at,
  });
}

export class SqliteAgentMemoryStore implements AgentMemoryStore {
  constructor(private readonly database: import('node:sqlite').DatabaseSync) {}

  initialize(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS agent_memory (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL DEFAULT 'preference' CHECK (type IN ('preference', 'project-fact', 'instruction', 'decision', 'temporary')),
        scope TEXT NOT NULL CHECK (scope IN ('runtime', 'project', 'agent')),
        scope_id TEXT NOT NULL,
        key TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source_intent_id TEXT NOT NULL DEFAULT '',
        reviewed_by TEXT NOT NULL DEFAULT 'unreviewed',
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS agent_memory_identity ON agent_memory (scope, scope_id, key);
      CREATE INDEX IF NOT EXISTS agent_memory_scope ON agent_memory (scope, scope_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS agent_memory_tombstones (
        scope TEXT NOT NULL,
        scope_id TEXT NOT NULL,
        key TEXT NOT NULL,
        retracted_at TEXT NOT NULL,
        PRIMARY KEY (scope, scope_id, key)
      ) STRICT;
    `);
    // Older databases predate the `type` column. CREATE TABLE IF NOT EXISTS does
    // not add columns, so upgrade them in place before any read or write.
    const columns = this.database.prepare('PRAGMA table_info(agent_memory)').all() as unknown as { name: string }[];
    if (!columns.some((column) => column.name === 'type')) {
      this.database.exec("ALTER TABLE agent_memory ADD COLUMN type TEXT NOT NULL DEFAULT 'preference'");
    }
  }

  write(input: AgentMemoryInput, now = new Date().toISOString()): AgentMemoryEntry {
    const parsed = parseAgentMemoryInput(input);
    const id = agentMemoryId(parsed);
    const scopeId = parsed.scopeId ?? '';
    // An automatic write must never undo a user's retraction; a reviewed
    // conversational proposal is a new deliberate request and may restore it.
    if (parsed.origin !== 'conversational'
      && this.isRetracted(parsed.scope, scopeId, parsed.key)) {
      throw new AgentMemoryValidationError('Memory entry was retracted; automatic writes cannot restore it.');
    }
    if (parsed.origin === 'conversational') {
      this.database.prepare(
        'DELETE FROM agent_memory_tombstones WHERE scope = ? AND scope_id = ? AND key = ?',
      ).run(parsed.scope, scopeId, parsed.key);
    }
    this.database.prepare(`
      INSERT INTO agent_memory (
        id, type, scope, scope_id, key, title, body, source_intent_id, reviewed_by, created_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(scope, scope_id, key) DO UPDATE SET
        type = excluded.type,
        title = excluded.title,
        body = excluded.body,
        source_intent_id = excluded.source_intent_id,
        reviewed_by = excluded.reviewed_by,
        created_at = excluded.created_at
    `).run(id, parsed.type ?? 'preference', parsed.scope, scopeId, parsed.key, parsed.title, parsed.body,
      parsed.sourceIntentId ?? '', parsed.reviewedBy ?? 'unreviewed', now);
    this.prune(parsed.scope, scopeId);
    return Object.freeze({
      version: AGENT_MEMORY_VERSION,
      id,
      type: parsed.type ?? 'preference',
      scope: parsed.scope,
      scopeId,
      key: parsed.key,
      title: parsed.title,
      body: parsed.body,
      sourceIntentId: parsed.sourceIntentId ?? '',
      reviewedBy: parsed.reviewedBy ?? 'unreviewed',
      createdAt: now,
    });
  }

  list(options: { readonly scope?: MemoryScope; readonly scopeId?: string; readonly limit?: number } = {}): readonly AgentMemoryEntry[] {
    const clauses: string[] = [];
    const parameters: string[] = [];
    if (options.scope !== undefined) {
      clauses.push('scope = ?');
      parameters.push(options.scope);
    }
    if (options.scopeId !== undefined) {
      clauses.push('scope_id = ?');
      parameters.push(options.scopeId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = options.limit === undefined
      ? -1
      : Math.max(1, Math.min(Math.trunc(options.limit), 500));
    const rows = this.database.prepare(`
      SELECT id, type, scope, scope_id, key, title, body, source_intent_id, reviewed_by, created_at
      FROM agent_memory
      ${where}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(...parameters, limit) as unknown as MemoryRow[];
    return Object.freeze(rows.map(fromRow));
  }

  get(id: string): AgentMemoryEntry | null {
    const row = this.database.prepare(`
      SELECT id, type, scope, scope_id, key, title, body, source_intent_id, reviewed_by, created_at
      FROM agent_memory WHERE id = ?
    `).get(id) as MemoryRow | undefined;
    return row ? fromRow(row) : null;
  }

  remove(id: string): boolean {
    const entry = this.get(id);
    if (!entry) return false;
    this.database.prepare('DELETE FROM agent_memory WHERE id = ?').run(id);
    this.database.prepare(`
      INSERT INTO agent_memory_tombstones (scope, scope_id, key, retracted_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(scope, scope_id, key) DO UPDATE SET retracted_at = excluded.retracted_at
    `).run(entry.scope, entry.scopeId, entry.key, new Date().toISOString());
    return true;
  }

  isRetracted(scope: MemoryScope, scopeId: string, key: string): boolean {
    const row = this.database.prepare(`
      SELECT 1 FROM agent_memory_tombstones WHERE scope = ? AND scope_id = ? AND key = ?
    `).get(scope, scopeId, key);
    return row !== undefined;
  }

  private prune(scope: MemoryScope, scopeId: string): void {
    this.database.prepare(`
      DELETE FROM agent_memory
      WHERE scope = ? AND scope_id = ? AND id NOT IN (
        SELECT id FROM agent_memory
        WHERE scope = ? AND scope_id = ?
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      )
    `).run(scope, scopeId, scope, scopeId, MEMORY_LIMITS.perScope);
  }
}
