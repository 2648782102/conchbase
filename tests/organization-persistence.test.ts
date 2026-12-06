import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseInstanceError, SqliteTaskStore } from '../src/runtime/task-store.js';
import { OrganizationConflictError } from '../src/runtime/organization-contract.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));

function withTemporaryDirectory(action: (directory: string) => void): void {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-organization-'));
  try {
    action(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function createV3Database(filename: string): void {
  const document = JSON.stringify({
    schemaVersion: 1,
    name: 'legacy config',
    skills: [],
    policies: [],
    mcpServers: [],
    plugins: [],
    secretRefs: [],
    metadata: {},
  });
  const database = new DatabaseSync(filename);
  try {
    database.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, prompt TEXT NOT NULL, model TEXT NOT NULL,
        configuration_revision_id TEXT NOT NULL, state TEXT NOT NULL, attempt INTEGER NOT NULL,
        output TEXT, partial_output TEXT, error TEXT
      ) STRICT;
      CREATE TABLE events (
        sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, task_id TEXT NOT NULL REFERENCES tasks(id),
        type TEXT NOT NULL, state TEXT NOT NULL, configuration_revision_id TEXT NOT NULL,
        attempt INTEGER NOT NULL, data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE configuration_revisions (
        id TEXT PRIMARY KEY, document TEXT NOT NULL, applied_at TEXT NOT NULL, ordinal INTEGER NOT NULL UNIQUE
      ) STRICT;
      CREATE TABLE configuration_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision_id TEXT NOT NULL REFERENCES configuration_revisions(id)
      ) STRICT;
      CREATE TABLE tool_requests (
        id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id), attempt INTEGER NOT NULL,
        configuration_revision_id TEXT NOT NULL, composition_document_id TEXT NOT NULL,
        composition_node_id TEXT NOT NULL, tool_name TEXT NOT NULL, arguments_digest TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL, created_at TEXT NOT NULL,
        approval_id TEXT, approval_decision TEXT, approval_reason_digest TEXT, approval_decided_at TEXT
      ) STRICT;
      PRAGMA user_version = 3;
    `);
    database.prepare('INSERT INTO configuration_revisions (id, document, applied_at, ordinal) VALUES (?, ?, ?, 1)')
      .run('cfg_000000000000000000000001', document, '2026-11-13T00:00:00.000Z');
    database.prepare('INSERT INTO configuration_state (singleton, revision_id) VALUES (1, ?)')
      .run('cfg_000000000000000000000001');
    database.prepare(`
      INSERT INTO tasks (id, prompt, model, configuration_revision_id, state, attempt, output, partial_output, error)
      VALUES ('task_legacy', 'keep prompt', 'legacy/model', 'cfg_000000000000000000000001', 'succeeded', 1, 'keep output', NULL, NULL)
    `).run();
  } finally {
    database.close();
  }
}

test('organization actions migrate from user_version 3 and replay after reopen', () => {
  withTemporaryDirectory((directory) => {
    const filename = path.join(directory, 'runtime.sqlite');
    createV3Database(filename);

    const store = new SqliteTaskStore(filename);
    try {
      store.organization.initialize('primary_conversation');
      assert.equal(store.organization.get().events.length, 0);
      store.organization.apply({
        type: 'open_project',
        expectedSequence: 0,
        projectId: 'project_alpha',
        originTriggerId: 'trigger_one',
      });
      store.organization.apply({
        type: 'activate_project',
        expectedSequence: 1,
        projectId: 'project_alpha',
      });
      assert.throws(
        () => store.organization.apply({
          type: 'activate_project',
          expectedSequence: 0,
          projectId: 'project_alpha',
        }),
        OrganizationConflictError,
      );
      assert.throws(() => new SqliteTaskStore(filename), DatabaseInstanceError);
      assert.equal(store.getTask('task_legacy')?.output, 'keep output');
    } finally {
      store.close();
    }

    const migrated = new DatabaseSync(filename);
    try {
      assert.equal(
        (migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
        9,
      );
      assert.deepEqual(
        (migrated.prepare('SELECT sequence FROM organization_actions ORDER BY sequence').all() as unknown[]).map(
          (row) => ({ ...(row as Record<string, unknown>) }),
        ),
        [{ sequence: 1 }, { sequence: 2 }],
      );
      const persisted = migrated.prepare('SELECT action FROM organization_actions').all() as unknown as { action: string }[];
      assert.equal(persisted.some((row) => /sk-|Bearer|password|api[_-]?key/i.test(row.action)), false);
      assert.ok(persisted.every((row) => row.action.length <= 8192));
    } finally {
      migrated.close();
    }

    const reopened = new SqliteTaskStore(filename);
    try {
      const snapshot = reopened.organization.get();
      assert.equal(snapshot.events.length, 2);
      assert.equal(snapshot.projects[0]?.state, 'active');
      assert.deepEqual(snapshot.bossSession.projectIds, ['project_alpha']);
      assert.equal(reopened.organization.events(1).length, 1);
      assert.equal(reopened.getTask('task_legacy')?.output, 'keep output');
    } finally {
      reopened.close();
    }
  });
});

test('project intent text survives reopen so the Boss can still explain a project', () => {
  withTemporaryDirectory((directory) => {
    const filename = path.join(directory, 'runtime.sqlite');
    const store = new SqliteTaskStore(filename);
    try {
      store.organization.initialize('primary_conversation');
      store.organization.recordIntentText?.('int_alpha', '做一个本地验证项目');
      store.organization.apply({
        type: 'open_project',
        expectedSequence: 0,
        projectId: 'project_alpha',
        originTriggerId: 'int_alpha',
      });
    } finally {
      store.close();
    }

    const reopened = new SqliteTaskStore(filename);
    try {
      assert.equal(reopened.organization.intentTexts?.().get('int_alpha'), '做一个本地验证项目');
    } finally {
      reopened.close();
    }
  });
});

test('report text survives reopen and projects into Boss facts', () => {
  withTemporaryDirectory((directory) => {
    const filename = path.join(directory, 'runtime.sqlite');
    const store = new SqliteTaskStore(filename);
    try {
      store.organization.initialize('primary_conversation');
      store.organization.recordReportText?.('rpt_alpha', '项目目标已记录，当前没有员工。');
    } finally {
      store.close();
    }

    const reopened = new SqliteTaskStore(filename);
    try {
      assert.equal(
        reopened.organization.reportTexts?.().get('rpt_alpha'),
        '项目目标已记录，当前没有员工。',
      );
    } finally {
      reopened.close();
    }
  });
});

test('organization persistence keeps the published contract frozen', () => {
  const spec = readFileSync(path.join(repositoryRoot, 'docs/openapi.yaml'), 'utf8');
  assert.equal([...spec.matchAll(/^  (\/v1\/[^:]+):$/gm)].length, 102);
  assert.match(spec, /^  version: 1\.1\.0$/m);
  assert.match(spec, /\/v1\/organization\/session/);
});

test('replaying history is not blocked by the new worker limit', () => {
  withTemporaryDirectory((directory) => {
    const filename = path.join(directory, 'runtime.sqlite');
    const seed = new SqliteTaskStore(filename);
    try {
      seed.organization.initialize('primary_conversation');
      seed.organization.apply({
        type: 'open_project', expectedSequence: 0,
        projectId: 'project_replay', originTriggerId: 'int_replay',
      });
      seed.organization.apply({
        type: 'activate_project', expectedSequence: 1, projectId: 'project_replay',
      });
    } finally {
      seed.close();
    }

    const database = new DatabaseSync(filename);
    try {
      const insert = database.prepare('INSERT INTO organization_actions (sequence, action) VALUES (?, ?)');
      for (let index = 0; index < 6; index += 1) {
        insert.run(3 + index, JSON.stringify({
          type: 'create_agent',
          expectedSequence: 2 + index,
          projectId: 'project_replay',
          workerId: `wrk_replay_${index}`,
          delegationId: `del_replay_${index}`,
          agentRevisionId: `agr_replay_${index}`,
          displayName: `Replay Worker ${index}`,
          instructionsDigest: 'sha256:instructions',
          scope: ['project:replay'],
          capabilities: ['cap_read_context'],
          model: { providerId: 'magpie', modelId: 'fixture-model' },
          maxDelegationDepth: 0,
          ttlEvents: 10,
        }));
      }
    } finally {
      database.close();
    }

    const reopened = new SqliteTaskStore(filename);
    try {
      assert.equal(reopened.organization.get().workers.length, 6);
    } finally {
      reopened.close();
    }
  });
});

/**
 * Two writers in the same process must not derive the same sequence.
 *
 * A Boss turn and its background settle overlap: both read the current event
 * count before either inserted, produced the same number, and the second
 * insert failed on the primary key — a spurious "execution failed" for an
 * action that really landed.
 */
test('interleaved applies do not collide on the event sequence', () => {
  withTemporaryDirectory((directory) => {
    const store = new SqliteTaskStore(path.join(directory, 'runtime.sqlite'));
    try {
      const organization = store.organization;
      const projectId = organization.get().projects.at(-1)?.id ?? 'project_probe';
      const pending = Array.from({ length: 8 }, (_, index) => ({
        type: 'record_intent' as const,
        expectedSequence: 0,
        projectId,
        intentId: `int_race_${index}`,
        bodyDigest: 'sha256:race',
        actionCount: 0,
      }));
      /*
       * Two callers each read the count, then both write. `apply` must re-read
       * inside its own transaction, or the second insert reuses the first's
       * sequence and the primary key rejects it.
       */
      const snapshotA = organization.get();
      const snapshotB = organization.get();
      assert.equal(snapshotA.events.length, snapshotB.events.length);
      organization.apply({ ...pending[0]!, expectedSequence: snapshotA.events.length });
      /*
       * The stale `expectedSequence` may legitimately be rejected — that is a
       * clean conflict. What must never happen is the primary-key failure a
       * caller cannot diagnose, so that specific error is the assertion.
       */
      try {
        organization.apply({ ...pending[1]!, expectedSequence: snapshotB.events.length });
      } catch (cause) {
        assert.doesNotMatch(String((cause as Error).message), /UNIQUE constraint failed/);
      }
      for (const action of pending.slice(2)) {
        organization.apply({
          ...action,
          expectedSequence: organization.get().events.length,
        });
      }
      const sequences = organization.get().events.map((event) => event.sequence);
      assert.equal(new Set(sequences).size, sequences.length, 'event sequences must be unique');
    } finally {
      store.close();
    }
  });
});

/**
 * A no-op action must not replay the previous event's sequence.
 *
 * Activating a delegation that is already active returns the snapshot
 * unchanged. Persistence used to take `events.at(-1)` anyway, so it inserted
 * the previous sequence and failed with `UNIQUE constraint failed` on a legal
 * idempotent call — which a project resume makes every time.
 */
test('an idempotent no-op action persists nothing and does not clash', () => {
  withTemporaryDirectory((directory) => {
    const store = new SqliteTaskStore(path.join(directory, 'runtime.sqlite'));
    try {
      const organization = store.organization;
      const projectId = 'project_noop';
      organization.apply({ type: 'open_project', expectedSequence: organization.get().events.length, projectId, originTriggerId: 'int_noop' });
      organization.apply({ type: 'activate_project', expectedSequence: organization.get().events.length, projectId });
      organization.apply({
        type: 'create_agent', expectedSequence: organization.get().events.length,
        projectId, workerId: 'wrk_noop', delegationId: 'del_noop', agentRevisionId: 'agr_noop',
        displayName: 'Noop', instructionsDigest: 'sha256:x', scope: ['project:noop'],
        capabilities: ['cap_read_context'], model: { providerId: 'magpie', modelId: 'fixture-model' },
        maxDelegationDepth: 0, ttlEvents: 10,
      });
      // Activating a delegation that is already active is a no-op.
      const delegation = organization.get().delegations[0]!;
      assert.equal(delegation.state, 'active');
      const before = organization.get().events.length;
      const after = organization.apply({
        type: 'activate_delegation',
        expectedSequence: before,
        projectId: delegation.projectId,
        delegationId: delegation.id,
      });
      assert.equal(after.events.length, before, 'a no-op must not add an event');
      assert.equal(
        new Set(organization.get().events.map((event) => event.sequence)).size,
        after.events.length,
      );
    } finally {
      store.close();
    }
  });
});
