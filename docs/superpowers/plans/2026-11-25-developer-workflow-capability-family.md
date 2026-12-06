# Developer Workflow Capability Family Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add bounded patch application and fixed, project-declared test commands without introducing an arbitrary shell tool.

**Architecture:** Add a developer-workflow provider over the workspace and a fixed subprocess runner. Patches use a strict unified-diff subset with dry-run preview; test commands are selected from an operator-declared allowlist and executed with bounded argv, timeout, and output.

**Tech Stack:** Node.js 24, TypeScript, Node test runner, `node:child_process`. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-25-personal-assistant-capability-system-design.md`

## Global Constraints

- Use Node.js 24 or newer; add no dependency.
- Tools are additive: `diff_apply`, `test_run`, `repo_search`.
- All tools are off unless `CONCHBASE_ENABLE_DEVELOPER_TOOLS=1`; no preset or default worker grant includes them.
- `diff_apply` is `write`; `test_run` and `repo_search` are `read`, but `test_run` still uses a fixed allowlist and timeout.
- No free-form command string, shell interpolation, arbitrary executable, or model-selected argv is accepted. `test_run` accepts only an id from `CONCHBASE_TEST_COMMANDS`.
- `CONCHBASE_TEST_COMMANDS` is a JSON array of at most 8 entries: `{id, command, args?, cwd?, timeoutMs?}`. `command` must be one of `npm`, `node`, `git`; `args` has at most 16 bounded strings; `cwd` stays inside the workspace; timeout defaults to 30s and is capped at 120s.
- `diff_apply` accepts a bounded unified diff (16 KiB, 50 files, 2,000 changed lines), modifies only regular UTF-8 files inside the workspace, refuses absolute/`..`/symlink paths, and requires a dry-run digest plus `confirm: "APPLY"`.
- `repo_search` delegates to `search_workspace`/`find_files` semantics and never executes a subprocess.
- Tool output is capped at 20,000 characters with explicit `truncated` status.
- Catalog family is `developer`; bump `TOOL_CATALOG_CONTRACT_VERSION` to 6 and update the OpenAPI enum.
- Register all new tests in `package.json` and `scripts/test-suites.mjs`.
- Run focused tests first, then `npm run check`, `npm test`, and `npm run build`.

## Review Focus

- A model-supplied test id must never select an executable or argv not declared by the operator.
- A patch path must not escape through `..`, absolute paths, or symlinks.
- A digest mismatch or `confirm` mismatch must fail before any write.
- Subprocess output, stderr, and errors must be bounded and secret-filtered.
- A timeout must kill the process and report bounded status.
- `no-arbitrary-shell` guardrails must still pass.

---

### Task 1: Configuration and developer tools

**Files:** Create `src/runtime/developer-tools.ts`, `tests/developer-tools.test.ts`; modify `src/config/runtime-config.ts`, `tests/runtime-config.test.ts`.

**Interfaces:** Consumes workspace path validation and `ToolProvider`; produces `TestCommandPolicy`, `parseTestCommands`, `createDeveloperTools({ root, commands? })`.

- [ ] **Step 1: Write failing config tests** — default absence, valid commands, invalid executable/argv/cwd/timeout, secret-like rejection.
- [ ] **Step 2: Write failing tool tests** — strict schemas/side effects; diff dry-run/digest/confirmation/path safety; test id allowlist/timeout/output bounds; repo search delegation.
- [ ] **Step 3: Implement config parser and provider** — strict unified-diff subset, dry-run preview, bounded writes, and fixed-command `spawn` without a shell.
- [ ] **Step 4: Run focused tests** — `node --import tsx --test tests/developer-tools.test.ts tests/runtime-config.test.ts tests/no-arbitrary-shell.test.ts`. Expected: PASS.

### Task 2: Wiring, catalog, grants, docs, registration, verification

**Files:** Modify runtime/CLI wiring, catalog, preview helper, docs, test registration, and contract/grant/openapi tests.

- [ ] **Step 1: Add failing wiring/catalog/grant/preview tests** — flag required, catalog v6/family `developer`, no implicit grants, preview for `diff_apply`.
- [ ] **Step 2: Implement wiring and docs** — keep defaults off and pass parsed policy from config to both CLI assembly sites.
- [ ] **Step 3: Register tests and run full checks** — `npm run check && npm test && npm run build`. Expected: all pass.

## Execution result

Pending.
