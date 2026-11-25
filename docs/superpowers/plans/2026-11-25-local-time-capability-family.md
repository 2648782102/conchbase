# Local Time Capability Family Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add bounded local calendar and reminder tools with durable state, explicit approval for writes, restart-safe persistence, and no external credentials.

**Architecture:** Add a dedicated SQLite-backed store following the existing `ScheduleStore` pattern, then expose it through `ToolProvider`. Reads are `read`; creates, updates, and deletes are `write` and use the existing approval/side-effect ledger. No external provider adapter is added in this slice; the tool ids are stable so a later adapter can reuse them.

**Tech Stack:** Node.js 24, TypeScript, `node:sqlite`, Fastify only for existing discovery, Node test runner. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-25-personal-assistant-capability-system-design.md`

## Global Constraints

- Use Node.js 24 or newer; add no dependency.
- Tools are additive: `calendar_list`, `calendar_create`, `calendar_update`, `calendar_delete`, `reminder_list`, `reminder_create`, `reminder_snooze`, `reminder_complete`.
- All tools are off unless `CONCHBASE_ENABLE_LOCAL_TIME_TOOLS=1`; no capability preset or default worker grant includes them.
- Reads are `sideEffect: 'read'`; writes are `sideEffect: 'write'` and flow through Runtime approval and the side-effect ledger.
- No external account, credential, network call, OS notification, or email is touched in this slice.
- Event titles, notes, and locations are bounded: title 200 chars, note 2,000 chars, location 200 chars. All are checked with `containsSecretLike` and `containsSensitiveUrlTarget`; secrets are rejected at the boundary.
- Timestamps are ISO strings in the future for create/update; no cron dialect. Recurrence is an opaque bounded string of at most 200 chars with no interpretation yet.
- Delete requires `confirm: "DELETE"` and records a durable tombstone rather than hard deletion.
- Tool output is capped at 50 items and 20,000 characters with explicit `truncated` status.
- Catalog family is `local-time`; bump `TOOL_CATALOG_CONTRACT_VERSION` to 3 and update the OpenAPI enum.
- New tests must be registered in `package.json` and `scripts/test-suites.mjs`.
- Run focused tests first, then `npm run check`, `npm test`, and `npm run build`.

## Review Focus

- Invalid or past timestamps must be refused before any durable write.
- Secret-like or sensitive-URL content in title/note/location must never reach storage, evidence, logs, or model output.
- Duplicate `idempotencyKey` must never create a second event/reminder.
- A crash between intent and completion must leave `unknown` in the side-effect ledger, not a silent duplicate.
- Restart must preserve created events/reminders and tombstones; old databases must migrate in place.
- A delete without exact confirmation must fail before any state change.

---

### Task 1: Durable local time store and migration

**Files:**
- Create: `src/runtime/local-time-store.ts`
- Create: `tests/local-time-store.test.ts`
- Modify: `src/runtime/task-store-migrations.ts`
- Modify: `tests/task-store-migrations.test.ts`

**Interfaces:**
- Consumes: `DatabaseSync`, migration conventions from `schedule.ts`, secret filtering.
- Produces: `LocalTimeEvent`, `LocalTimeReminder`, `LocalTimeStore`, `SqliteLocalTimeStore`, `migrateLocalTimeSchema`, and validators `parseCalendarInput`, `parseReminderInput`.

- [ ] **Step 1: Write failing store tests**

Create `tests/local-time-store.test.ts` with tests named `calendar events persist across store instances`, `reminders persist and complete idempotently`, `duplicate idempotency keys do not create duplicate records`, `secret-like fields are rejected`, and `delete writes a durable tombstone`. Use a temp SQLite file and the real store class.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/local-time-store.test.ts`

Expected: FAIL because the store does not exist.

- [ ] **Step 3: Implement the store and migration**

Create `src/runtime/local-time-store.ts`. Tables: `local_calendar_events` and `local_reminders`, plus `local_time_tombstones`; all `STRICT`. Store ISO timestamps, bounded fields, status, idempotency key unique, and revision integers. Implement list/create/update/delete/list reminders/snooze/complete with optimistic `expectedRevision` on updates. Add `migrateLocalTimeSchema` to the shared migration path and bump `CURRENT_DATABASE_SCHEMA_VERSION`.

- [ ] **Step 4: Run focused tests**

Run: `node --import tsx --test tests/local-time-store.test.ts tests/task-store-migrations.test.ts`

Expected: PASS.

### Task 2: Tool provider and approval metadata

**Files:**
- Create: `src/runtime/local-time-tools.ts`
- Create: `tests/local-time-tools.test.ts`
- Modify: `src/runtime/tool-runtime.ts`
- Modify: `src/cli.ts`

**Interfaces:**
- Consumes: `LocalTimeStore`, `ToolProvider`, `withToolStatus`, `ToolRejectedError`.
- Produces: `createLocalTimeTools(options: { store: LocalTimeStore; now?: () => string }): ToolProvider`; tool registry option `localTimeStore?: LocalTimeStore`.

- [ ] **Step 1: Write failing tool tests**

Create `tests/local-time-tools.test.ts`. Add tests for each tool family: bounded lists, future-time validation, exact delete confirmation, secret rejection, bounded output, and correct side effect (`read` vs `write`). Assert that write calls include an `idempotencyKey` in evidence.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/local-time-tools.test.ts`

Expected: FAIL because the provider does not exist.

- [ ] **Step 3: Implement provider**

Implement all eight tools on the store. For writes, validate strict schemas, reject unknown fields, call store methods with idempotency, and return evidence with record id, revision, and idempotencyKey. For delete, require `confirm: "DELETE"` and a reason bounded to 240 chars. Do not send notifications.

- [ ] **Step 4: Wire runtime and CLI**

Add `localTimeStore?: LocalTimeStore` to `createToolRuntime`; expose the provider only when both the store and `enableLocalTimeTools` are present. Pass the store from `cli.ts` for both assembly sites.

- [ ] **Step 5: Run focused tests**

Run: `node --import tsx --test tests/local-time-tools.test.ts tests/tool-runtime.test.ts`

Expected: PASS.

### Task 3: Catalog, grants, docs, and full verification

**Files:**
- Modify: `src/runtime/tool-catalog.ts`
- Modify: `tests/tool-catalog.test.ts`
- Modify: `tests/capability-presets.test.ts`
- Modify: `tests/capability-grants-worker.test.ts`
- Modify: `docs/openapi.yaml`
- Modify: `docs/API.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/CURRENT_STATE.md`
- Modify: `docs/PROJECT_PLAN.md`
- Modify: `package.json`
- Modify: `scripts/test-suites.mjs`

**Interfaces:**
- Consumes: local-time tools and store.
- Produces: catalog family `local-time`, contract version 3, no implicit grants, registered tests.

- [ ] **Step 1: Write failing contract and grant tests**

Update catalog tests for version 3 and the `local-time` family. Add preset and default-worker tests that reject all eight ids. Add OpenAPI enum assertion.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/tool-catalog.test.ts tests/capability-presets.test.ts tests/capability-grants-worker.test.ts tests/openapi-contract.test.ts`

Expected: FAIL for version/family/grants.

- [ ] **Step 3: Update catalog, docs, and test registration**

Bump catalog version to 3, add the new ids/family, update OpenAPI/API docs, document the local-only boundary and approval requirements, and register all new test files.

- [ ] **Step 4: Run full checks**

Run: `npm run check && npm test && npm run build`

Expected: all pass.

## Execution result

Pending.
