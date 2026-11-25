# Local Drafts Capability Family Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add bounded, durable local mail/message draft tools that never contact a provider, send a message, or read an external account.

**Architecture:** Add a SQLite-backed draft store following the local-time store pattern, expose it through `ToolProvider`, and use existing write approval and preview paths. Sending and provider synchronization are explicitly out of scope; stable draft ids leave room for later adapters.

**Tech Stack:** Node.js 24, TypeScript, `node:sqlite`, Node test runner. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-25-personal-assistant-capability-system-design.md`

## Global Constraints

- Use Node.js 24 or newer; add no dependency.
- Tools are additive: `mail_draft_create`, `mail_draft_update`, `mail_draft_list`, `mail_draft_delete`, `message_draft_create`, `message_draft_update`, `message_draft_list`, `message_draft_delete`.
- All tools are off unless `CONCHBASE_ENABLE_LOCAL_DRAFTS_TOOLS=1`; no preset or default worker grant includes them.
- Reads (`*_draft_list`) are `read`; creates, updates, and deletes are `write` and use Runtime approval and the side-effect ledger.
- No tool may contact a mail/messaging provider, accept credentials, send, publish, or open a remote URL.
- Drafts are personal local artifacts. Recipient strings, subject, and body are bounded: recipient 500 chars, subject 300 chars, body 20,000 chars, note 500 chars. All are checked with `containsSecretLike` and `containsSensitiveUrlTarget`; secret-like content is rejected at the boundary.
- A draft has `status: 'draft' | 'discarded'`, `revision`, `idempotencyKey`, and timestamps. Delete is a durable discard with a tombstone, not a hard delete.
- Tool output is capped at 50 drafts and 20,000 characters with explicit `truncated` status.
- This slice treats tool results and approval previews as the user-visible display; a dedicated HTTP resource and Pagurus panel are a later vertical slice. The design's "user-visible draft artifact" requirement is satisfied by Runtime-owned durable state plus bounded, readable tool summaries, not by a client-owned draft model.
- Drafts are not linked to conversations in this slice because `ToolProvider.invoke` has no trusted conversation id and there is no conversation-delete hook. Explicit user discard is the retention boundary. A later slice may add trusted linkage and cleanup without changing tool ids.
- Draft tables are additive and created by an idempotent `migrateDraftSchema` called from `SqliteTaskStore`. Do not bump `CURRENT_DATABASE_SCHEMA_VERSION`: other subsystems enforce independent version ceilings, and a bump caused broad migration-fixture failures in the local-time slice.
- Exact argument shape: `recipient` is one bounded string; `subject` is required for mail drafts and absent for message drafts; list tools are unfiltered with a 50-item cap; updates are partial patches requiring `expectedRevision`; `idempotencyKey` is required for creates; discard requires `confirm: "DISCARD"` and accepts an optional bounded `reason`.
- Catalog family is `local-drafts`; bump `TOOL_CATALOG_CONTRACT_VERSION` to 4 and update the OpenAPI enum.
- Every new test file is registered in `package.json` and `scripts/test-suites.mjs`.
- Run focused tests first, then `npm run check`, `npm test`, and `npm run build`.

## Review Focus

- A model-supplied recipient or body must never become a URL, process command, or network destination.
- Secret-like content must not reach storage, evidence, logs, errors, previews, or model-visible summaries.
- Duplicate idempotency keys must not create duplicate drafts.
- Delete without exact `confirm: "DISCARD"` must fail before any state change.
- Restart must preserve drafts and tombstones; the local-time additive schema pattern must be reused without breaking older fixtures.
- Approval previews must show recipient/subject/body length without exposing secret-like bodies.

---

### Task 1: Draft store and migration

**Files:**
- Create: `src/runtime/draft-store.ts`
- Create: `tests/draft-store.test.ts`

**Interfaces:**
- Consumes: `DatabaseSync`, secret filters, local-time store conventions.
- Produces: `LocalDraft`, `DraftInput`, `DraftStore`, `SqliteDraftStore`, `migrateDraftSchema`, `DraftValidationError`.

- [ ] **Step 1: Write failing store tests**

Create `tests/draft-store.test.ts`: drafts persist across store instances, idempotency keys deduplicate, updates use expectedRevision, discard writes tombstone, and secret-like fields are rejected.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/draft-store.test.ts`

Expected: FAIL because the store does not exist.

- [ ] **Step 3: Implement the store**

Create `src/runtime/draft-store.ts` with `local_drafts` and `local_draft_tombstones` STRICT tables, offsets/indices, bounded validators, revision checks, discard semantics, and an idempotent `migrateDraftSchema`.

- [ ] **Step 4: Run focused tests**

Run: `node --import tsx --test tests/draft-store.test.ts`

Expected: PASS.

### Task 2: Draft tools, previews, and wiring

**Files:**
- Create: `src/runtime/draft-tools.ts`
- Create: `tests/draft-tools.test.ts`
- Modify: `src/runtime/task-store.ts`
- Modify: `src/runtime/tool-runtime.ts`
- Modify: `src/config/runtime-config.ts`
- Modify: `src/cli.ts`
- Modify: `src/runtime/tool-request-preview.ts`
- Modify: `tests/tool-request-preview.test.ts`

**Interfaces:**
- Consumes: `DraftStore`, `ToolProvider`, shared result status and preview helpers.
- Produces: `createDraftTools({ store, now? }): ToolProvider`; runtime option `draftStore?: DraftStore`; config flag `enableLocalDraftsTools`.

- [ ] **Step 1: Write failing tool and preview tests**

Add tests for strict schemas, read/write side effects, bounded list output, future-free drafts (drafts do not require due dates), exact discard confirmation, secret rejection, and previews for create/update/discard.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/draft-tools.test.ts tests/tool-request-preview.test.ts`

Expected: FAIL for missing provider/preview behavior.

- [ ] **Step 3: Implement tools and previews**

Create the provider with explicit schemas. Extend `buildToolRequestPreview` for the eight ids, showing only recipient/subject/body length and withholding secret-like bodies.

- [ ] **Step 4: Wire store/runtime/CLI**

Add `draftStore` to `TaskStore`, initialize it in `SqliteTaskStore`, add `draftStore` and `enableLocalDraftsTools` to `createToolRuntime`, and pass the shared store from both CLI assembly sites.

- [ ] **Step 5: Run focused tests**

Run: `node --import tsx --test tests/draft-tools.test.ts tests/tool-request-preview.test.ts tests/tool-runtime.test.ts`

Expected: PASS.

### Task 3: Catalog, grants, docs, registration, and full verification

**Files:**
- Modify: `src/runtime/tool-catalog.ts`, `docs/openapi.yaml`, `docs/API.md`, `docs/ARCHITECTURE.md`, `docs/CURRENT_STATE.md`, `docs/PROJECT_PLAN.md`, `package.json`, `scripts/test-suites.mjs`
- Modify: `tests/tool-catalog.test.ts`, `tests/capability-presets.test.ts`, `tests/capability-grants-worker.test.ts`, `tests/openapi-contract.test.ts`, `tests/http-api.test.ts`

**Interfaces:**
- Consumes: draft tools and store.
- Produces: catalog family `local-drafts`, contract version 4, no implicit grants, registered tests.

- [ ] **Step 1: Write failing contract tests**

Update catalog version/family and OpenAPI enum assertions. Add preset and worker-grant exclusions for all eight draft ids.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/tool-catalog.test.ts tests/capability-presets.test.ts tests/capability-grants-worker.test.ts tests/openapi-contract.test.ts tests/http-api.test.ts`

Expected: FAIL for version/family/grants.

- [ ] **Step 3: Update implementation, docs, and registration**

Bump catalog version, add family and ids, update docs, and register `tests/draft-store.test.ts` and `tests/draft-tools.test.ts`.

- [ ] **Step 4: Run full checks**

Run: `npm run check && npm test && npm run build`

Expected: all pass.

## Execution result

Pending.
