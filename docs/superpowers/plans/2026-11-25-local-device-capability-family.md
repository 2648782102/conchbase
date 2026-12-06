# Local Device Capability Family Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a narrow, opt-in local device tool family with coarse diagnostics, local notifications, and explicit clipboard access, without arbitrary host control.

**Architecture:** Add a device provider behind one operator flag. Use injected adapters for OS notification and clipboard operations so tests run headlessly; production adapters remain disabled until explicitly configured. `screenshot` is not registered in this slice because it needs OS screen-recording consent and durable retention policy.

**Tech Stack:** Node.js 24, TypeScript, Node test runner. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-25-personal-assistant-capability-system-design.md`

## Global Constraints

- Use Node.js 24 or newer; add no dependency.
- Tools are additive: `system_info`, `notify`, `clipboard_read`, `clipboard_write`.
- All tools are off unless `CONCHBASE_ENABLE_DEVICE_TOOLS=1`; no preset or default worker grant includes them.
- `system_info` and `clipboard_read` are `read`; `notify` and `clipboard_write` are `write`.
- `system_info` returns only `{platform, arch, nodeVersion, runtimeVersion, workspaceConfigured}`. No env dump, hostname, username, paths, or process list.
- `notify` accepts bounded `title` (120 chars) and `message` (500 chars), checks secret filters, and delegates to an injected local notifier. No external send.
- Clipboard tools require an injected adapter; without an adapter they fail closed with `unavailable`. Content is bounded at 20,000 chars and checked with both secret helpers.
- No screenshot, camera, microphone, shell, or subprocess tool is added in this slice.
- Tool output is capped at 20,000 characters with explicit `truncated` status.
- Catalog family is `device`; bump `TOOL_CATALOG_CONTRACT_VERSION` to 7 and update the OpenAPI enum.
- Register new tests in `package.json` and `scripts/test-suites.mjs`.
- Run focused tests first, then `npm run check`, `npm test`, and `npm run build`.

## Review Focus

- `system_info` must not leak environment variables, paths, hostname, username, or process details.
- Notification and clipboard adapters must be injected; no OS command is spawned by default.
- Secret-like clipboard/notification content must be refused before reaching an adapter.
- Missing adapters must fail closed with bounded errors.
- Existing `no-arbitrary-shell` guardrails must still pass.

---

### Task 1: Provider and tests

**Files:** Create `src/runtime/device-tools.ts`, `tests/device-tools.test.ts`.

- [ ] **Step 1: Write failing tests** — strict schemas/side effects; safe system info; notification bounds/secret refusal; injected clipboard round trip; missing adapter fail-closed.
- [ ] **Step 2: Run focused tests** — `node --import tsx --test tests/device-tools.test.ts tests/no-arbitrary-shell.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement provider** — injected adapter interfaces, strict validation, bounded summaries, no subprocess.
- [ ] **Step 4: Run focused tests** — Expected: PASS.

### Task 2: Wiring, catalog, grants, docs, registration, verification

- [ ] **Step 1: Add failing wiring/catalog/grant tests** — flag required, catalog v7/family `device`, no implicit grants.
- [ ] **Step 2: Implement wiring and docs** — keep adapters absent by default and document macOS consent as future work.
- [ ] **Step 3: Register tests and run full checks** — `npm run check && npm test && npm run build`. Expected: all pass.

## Execution result

Pending.
