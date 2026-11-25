# Document Capability Family Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add bounded document inspection tools that read workspace files safely, expose format metadata, and enumerate archive contents without extraction.

**Architecture:** Introduce a document provider on the existing `ToolProvider` seam. Use only Node.js standard-library parsing for containers whose format is safe to inspect structurally (ZIP-based Office, plain text, simple ZIP archives), and report unsupported or encrypted formats explicitly. Register tools behind one operator flag and keep all output within existing evidence/status boundaries.

**Tech Stack:** Node.js 24, TypeScript, Node test runner. No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-11-25-personal-assistant-capability-system-design.md`

## Global Constraints

- Use Node.js 24 or newer and add no dependency.
- Tools are additive: `document_read`, `document_info`, and `archive_list`. Never change `workspace_read`, attachment validation, or text-attachment behavior.
- All tools are `sideEffect: 'read'`, bounded to the workspace root, and registered only when `CONCHBASE_ENABLE_DOCUMENT_TOOLS=1`.
- No capability preset grants the document tools automatically; an Agent revision must name them.
- Supported structured formats: UTF-8 text-like files already accepted as text attachments (`.txt`, `.md`, `.json`, `.csv`), ZIP containers including `.docx`/`.xlsx`/`.pptx` text-bearing members, and PKZIP archive listings.
- PDF text extraction is not implemented in this slice without an approved parser dependency or a checked local binary. `document_info` may identify PDF and `document_read` returns `unsupported_format` with an actionable status.
- Encrypted ZIP members, path traversal (`..`, absolute paths, backslashes), symlink members, compression-bomb ratios, and member sizes beyond the cap fail closed.
- Hard limits: input file 16 MiB; total decompressed text 2 MiB; extracted summary 20,000 characters; member count 500; per-member text 512 KiB; time budget 2 seconds.
- Model-visible text is labelled as untrusted extracted data. It is checked with both `containsSecretLike` and `containsSensitiveUrlTarget`; any match withholds the whole result.
- `evidence.facts.status` uses the shared vocabulary; status values may be `ok`, `empty`, `truncated`, `partial`, `unavailable`, `blocked`, `secret_withheld`.
- Error classification is fixed: invalid arguments/path/symlink escape use `ToolRejectedError` with `invalid_arguments`/`path_escapes_root`; encrypted, corrupt, malicious member metadata, zip bombs, member-count overruns, and deadline expiry are tool errors with `unsupported_format`, `encrypted_document`, `corrupt_document`, `unsafe_archive_member`, `archive_limit_exceeded`, and `deadline_exceeded`. Oversized-but-readable files and successful partial extraction are bounded successful results with `status: 'truncated'` or `'partial'`. Unsupported formats are errors, not a new success status.
- `defaultWorkerGrants` never includes document tools. Boss-created workers must receive them by explicit Agent revision grants only; add a regression test in `capability-grants-worker.test.ts`.
- Adding the `documents` catalog family is a public additive contract change: add `documents` to the OpenAPI enum and bump `TOOL_CATALOG_CONTRACT_VERSION` from 1 to 2. Existing fields stay unchanged.
- Every new test file is registered in `package.json` and `scripts/test-suites.mjs` in the same task.
- Run focused tests first, then `npm run check`, `npm test`, and `npm run build`.

## Review Focus

- A file path that escapes the workspace through `..` or a symlink must be refused before reading.
- A ZIP member with `../`, `/`, drive-letter, backslash, or symlink metadata must not be read or listed as a safe member.
- A zip bomb (large declared uncompressed size or high ratio) must fail before unbounded decompression.
- Encrypted or unsupported documents must produce bounded status and an actionable message, not a stack trace or stack of binary data.
- Secret-like or sensitive-URL text in extracted content must not reach the model, evidence, logs, or errors.
- Oversized documents and long text must be truncated with explicit status; the tool must not silently return a partial document as complete.

---

### Task 1: Configuration and provider skeleton

**Files:**
- Modify: `src/config/runtime-config.ts`
- Modify: `tests/runtime-config.test.ts`
- Create: `src/runtime/document-tools.ts`
- Create: `tests/document-tools.test.ts`

**Interfaces:**
- Consumes: `RuntimeConfig`, `ToolProvider`, `ToolExecutionResult`, `withToolStatus`, `ToolRejectedError`, `containsSecretLike`, `containsSensitiveUrlTarget`.
- Produces: `RuntimeConfig.enableDocumentTools?: boolean`; `createDocumentTools(options: { root: string }): ToolProvider` with `document_read`, `document_info`, and `archive_list` definitions.

- [ ] **Step 1: Write failing configuration tests**

In `tests/runtime-config.test.ts`, add `document tools are disabled unless explicitly enabled`. Assert the option is absent by default and true when `CONCHBASE_ENABLE_DOCUMENT_TOOLS=1`.

- [ ] **Step 2: Run focused config tests**

Run: `node --import tsx --test tests/runtime-config.test.ts`

Expected: FAIL for the new assertions.

- [ ] **Step 3: Implement the config flag**

Add `enableDocumentTools?: boolean` to `RuntimeConfig`, parse the environment flag, and include it in the returned config only when set.

- [ ] **Step 4: Write failing provider skeleton tests**

In `tests/document-tools.test.ts`, add `document tools are read-only and advertise strict schemas`. Assert exact tool ids, `sideEffect: 'read'`, required fields, and `additionalProperties: false` on all parameter schemas.

- [ ] **Step 5: Run focused provider tests**

Run: `node --import tsx --test tests/document-tools.test.ts`

Expected: FAIL because `src/runtime/document-tools.ts` does not exist.

- [ ] **Step 6: Implement the provider skeleton**

Create `src/runtime/document-tools.ts` with definitions and a dispatch table. Return `ToolRejectedError('unknown_tool')` for unknown ids. Do not implement parsing behavior yet.

- [ ] **Step 7: Run focused tests**

Run: `node --import tsx --test tests/runtime-config.test.ts tests/document-tools.test.ts`

Expected: PASS.

### Task 2: Safe text and ZIP inspection

**Files:**
- Modify: `src/runtime/document-tools.ts`
- Modify: `tests/document-tools.test.ts`

**Interfaces:**
- Consumes: Node `fs`/`path`/`zlib`, shared path resolution equivalent to `tool-provider.ts`, shared result status.
- Produces: internal `readDocument(relative: string, maxChars?: number)` and `inspectDocument(relative: string)` helpers; results for text-like files and ZIP containers.

- [ ] **Step 1: Write failing text-document tests**

In `tests/document-tools.test.ts`, add:
  - `document_read returns bounded UTF-8 text with untrusted markers`
  - `document_info reports format and size for text files`
  - `document_read refuses secret-like and sensitive URL content`
  - `document tools refuse path escapes and symlink files`
  - `document_read reports empty, unsupported, and truncated states`

Use a temporary workspace with plain text examples, a symlink to an outside file, a binary file, and a 2 MiB text file. Assert exact statuses and that no outside content or secret appears.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/document-tools.test.ts`

Expected: FAIL for text/document behavior.

- [ ] **Step 3: Implement safe text reading and metadata**

Resolve paths lexically and by realpath; refuse symlinks with `O_NOFOLLOW`; reject NUL/binary content; cap file size and output; label text as untrusted; run both secret checks; return evidence facts for path, size, format, and status. Identify PDF by magic bytes but return `unsupported_format` for `document_read`.

- [ ] **Step 4: Run focused tests**

Run: `node --import tsx --test tests/document-tools.test.ts`

Expected: PASS for text-document tests.

- [ ] **Step 5: Write failing ZIP tests**

Add tests:
  - `document_read extracts text-bearing members from docx-like ZIP files`
  - `document_info lists ZIP container metadata without extracting text`
  - `document tools refuse unsafe ZIP member paths and symlinks`
  - `document tools refuse encrypted ZIP members and compression bombs`
  - `archive_list returns bounded safe member metadata`

Create fixtures programmatically with ZIP local file headers using stored or deflated entries; avoid external commands and dependencies. Include a `word/document.xml` member with XML tags, a `../evil.txt` member, a symlink-mode member, and a large declared uncompressed size.

- [ ] **Step 6: Run focused tests**

Run: `node --import tsx --test tests/document-tools.test.ts`

Expected: FAIL for ZIP behavior.

- [ ] **Step 7: Implement bounded central-directory ZIP inspection**

Parse the ZIP end-of-central-directory and central directory records. Validate member names against absolute paths, `..`, drive letters, and backslashes; reject symlink external attributes and encryption flags. Cap member count and declared uncompressed size. For `document_read`, read only allowlisted text/XML members (`word/document.xml`, `word/header*.xml`, `xl/sharedStrings.xml`, `ppt/slides/slide*.xml`), strip tags conservatively, and bound the combined output. For `archive_list`, emit bounded name/size/CRC metadata only.

- [ ] **Step 8: Run focused tests**

Run: `node --import tsx --test tests/document-tools.test.ts`

Expected: PASS.

### Task 3: Runtime wiring, catalog, and docs

**Files:**
- Modify: `src/runtime/tool-runtime.ts`
- Modify: `src/cli.ts`
- Modify: `src/runtime/tool-catalog.ts`
- Modify: `tests/tool-runtime.test.ts`
- Modify: `tests/tool-catalog.test.ts`
- Modify: `tests/capability-presets.test.ts`
- Modify: `tests/capability-grants-worker.test.ts`
- Modify: `src/runtime/tool-catalog.ts`
- Modify: `docs/openapi.yaml`
- Modify: `docs/API.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/CURRENT_STATE.md`
- Modify: `docs/PROJECT_PLAN.md`

**Interfaces:**
- Consumes: `createDocumentTools`, `enableDocumentTools`, `ToolCatalog`.
- Produces: document tools registered only with the operator flag; catalog family `documents`; no preset grants them.

- [ ] **Step 1: Write failing wiring, grant, and contract tests**

In `tests/tool-runtime.test.ts`, add `document tools require an explicit operator flag`. Assert they are absent by default and present with `enableDocuments: true`. In `tests/cli-wiring.test.ts` or the existing CLI wiring test pattern, assert both `createToolRuntime` call sites forward `enableDocumentTools`. In `tests/tool-catalog.test.ts`, assert the new tools map to family `documents`. In `tests/capability-presets.test.ts`, assert no preset grants the new tools.

In `tests/capability-grants-worker.test.ts`, assert default worker grants exclude all document tools even when the provider registers them. In `tests/openapi-contract.test.ts`, assert the tool-catalog schema enum includes `documents`.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/tool-runtime.test.ts tests/tool-catalog.test.ts tests/capability-presets.test.ts tests/capability-grants-worker.test.ts tests/openapi-contract.test.ts`

Expected: FAIL for missing wiring/family assertions.

- [ ] **Step 3: Wire runtime and CLI**

Add `enableDocuments?: boolean` to `createToolRuntime`; merge `createDocumentTools({ root })` only when set. Add `...(config.enableDocumentTools ? { enableDocuments: true } : {})` to both CLI assembly sites.

- [ ] **Step 4: Update catalog and docs**

Add `document_read`, `document_info`, `archive_list` to the catalog family map with family `documents`; extend `ToolFamily`; bump `TOOL_CATALOG_CONTRACT_VERSION` to 2; add `documents` to the OpenAPI enum and API docs; document the tools, limits, PDF limitation, and disable flag in `ARCHITECTURE.md#tools`, `CURRENT_STATE.md`, and `PROJECT_PLAN.md`.

- [ ] **Step 5: Run focused tests**

Run: `node --import tsx --test tests/document-tools.test.ts tests/tool-runtime.test.ts tests/tool-catalog.test.ts tests/capability-presets.test.ts tests/capability-grants-worker.test.ts tests/openapi-contract.test.ts tests/repository-guardrails.test.ts`

Expected: PASS.

### Task 4: Register tests and full verification

**Files:**
- Modify: `package.json`
- Modify: `scripts/test-suites.mjs`

**Interfaces:**
- Consumes: new test files from Tasks 1–3.
- Produces: all new tests in `npm test` and the `capabilities` suite.

- [ ] **Step 1: Register document tests**

Add `tests/document-tools.test.ts` to `npm test` and the `capabilities` suite.

- [ ] **Step 2: Verify registration**

Run: `node scripts/test-suites.mjs --list`

Expected: `unassigned: (none)` and `missing: (none)`.

- [ ] **Step 3: Run full checks**

Run: `npm run check && npm test && npm run build`

Expected: all pass.

- [ ] **Step 4: Review diff**

Run: `git diff --check && git status --short`

Expected: no whitespace errors, no secrets, no temporary symlinks tracked, and only files named by this plan.

## Execution result

Pending.
