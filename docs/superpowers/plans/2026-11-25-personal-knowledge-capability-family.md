# Personal Knowledge Capability Family Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose bounded memory and project lifecycle tools that reuse existing Runtime services and never write private state directly.

**Architecture:** Add a tool provider over the existing `AgentMemoryStore` and organization/project services. Memory proposals go through Runtime validation and the existing reviewer path; project status reads a Runtime-owned projection. No new durable store or external credential is introduced.

**Tech Stack:** Node.js 24, TypeScript, Node test runner. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-25-personal-assistant-capability-system-design.md`

## Global Constraints

- Use Node.js 24 or newer; add no dependency.
- Tools are additive: `memory_list`, `memory_propose`, `memory_retract`, `project_status`, `project_export`.
- All tools are off unless `CONCHBASE_ENABLE_KNOWLEDGE_TOOLS=1`; no preset or default worker grant includes them.
- `memory_list` and `project_status` are `read`; `memory_propose`, `memory_retract`, and `project_export` are `write`.
- The model may propose memory but may not self-authorize: runtime scope still requires explicit Runtime review confirmation, and all proposals use existing `AgentMemoryStore` validation.
- `memory_retract` records a durable tombstone via `AgentMemoryStore.remove`; a silent restore is impossible.
- `project_status` must call `projectLifecycleView` on a Runtime-owned organization snapshot; it must not read SQLite. `project_export` must call `buildProjectExport` on Runtime data.
- Tool output is capped at 50 entries and 20,000 characters with explicit `truncated` status.
- Catalog family is `personal-knowledge`; bump `TOOL_CATALOG_CONTRACT_VERSION` to 5 and update the OpenAPI enum.
- New tests must be registered in `package.json` and `scripts/test-suites.mjs`.
- Run focused tests first, then `npm run check`, `npm test`, and `npm run build`.

## Review Focus

- A memory proposal with secret-like content, oversized fields, or runtime scope without confirmation must fail closed.
- `memory_retract` must leave a tombstone and not be undone by a later proposal.
- Project tools must read only Runtime-owned snapshots; no direct database access, client-owned state, or internal IDs leaked unnecessarily.
- Unknown project/memory ids and malformed arguments must produce bounded errors.
- Approval previews for retract/export must name the target without dumping private memory bodies or file contents.

---

### Task 1: Provider and tests

**Files:**
- Create: `src/runtime/knowledge-tools.ts`
- Create: `tests/knowledge-tools.test.ts`

**Interfaces:**
- Consumes: `AgentMemoryStore`, `projectLifecycleView`, `buildProjectExport`, organization snapshot provider.
- Produces: `createKnowledgeTools(options: { memory: AgentMemoryStore; organization: () => OrganizationSnapshot }): ToolProvider`.

- [ ] **Step 1: Write failing provider tests**
  - strict tool ids/schemas/side effects;
  - memory list bounded by scope;
  - proposal validates scope/secret/runtime confirmation;
  - retract writes tombstone;
  - project status uses a snapshot;
  - project export builds bounded Runtime-owned data.
- [ ] **Step 2: Run focused tests**
  Run: `node --import tsx --test tests/knowledge-tools.test.ts`
  Expected: FAIL because the provider does not exist.
- [ ] **Step 3: Implement the provider**
  Implement exact schemas, validation, bounded summaries, and service delegation. Do not write SQLite directly.
- [ ] **Step 4: Run focused tests**
  Expected: PASS.

### Task 2: Runtime wiring, catalog, previews, docs, and full verification

**Files:**
- Modify: `src/runtime/tool-runtime.ts`, `src/cli.ts`, `src/config/runtime-config.ts`, `src/runtime/tool-catalog.ts`, `src/runtime/tool-request-preview.ts`, docs, test registration, and contract/grant tests.
- [ ] **Step 1: Write failing wiring/contract/preview tests**
  Assert flag/store requirements, catalog version/family, no implicit grants, and bounded previews.
- [ ] **Step 2: Implement wiring and catalog v5**
  Keep defaults off and reuse existing stores/services.
- [ ] **Step 3: Update docs and register tests**
  Describe memory/project tool boundaries and the new catalog version.
- [ ] **Step 4: Run full checks**
  Run: `npm run check && npm test && npm run build`
  Expected: all pass.

## Execution result

Pending.
