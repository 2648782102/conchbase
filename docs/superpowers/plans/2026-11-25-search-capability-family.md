# Search Capability Family Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in `web_search` tool, stronger local search tools, and an additive tool-family discovery contract with bounded, citation-ready results.

**Architecture:** Build a shared tool-result helper and a search provider on the existing `ToolProvider` seam. Reuse the checked HTTP fetch boundary and side-effect policy; keep the old `GET /v1/runtime` capability array unchanged and expose tool metadata through a separate additive contract.

**Tech Stack:** Node.js 24, TypeScript, Fastify, Node test runner, existing SQLite/HTTP infrastructure. No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-11-25-personal-assistant-capability-system-design.md`

## Global Constraints

- Use Node.js 24 or newer.
- Add no dependency; keep `package-lock.json` and dependency guardrails unchanged.
- `web_search`, `search_workspace`, and `find_files` are additive tool ids; never change `text_search` behavior.
- `web_search` is `sideEffect: 'external'`, opt-in through `CONCHBASE_ENABLE_HTTP_TOOLS=1`, and not granted by a capability preset.
- Local search tools are `sideEffect: 'read'`, always registered, and remain inside the workspace root.
- Search result `evidence.facts.status` uses the design vocabulary: `ok`, `empty`, `truncated`, `partial`, `unavailable`, `blocked`, `secret_withheld`.
- Search query length is at most 500 characters; result count default 5, maximum 10; snippet default 300 characters, maximum 1,000; total summary at most 12,000 characters.
- The first search backend is operator-configured with `CONCHBASE_SEARCH_URL`; the URL must be a loopback HTTP URL with no credentials. The Runtime replaces `{query}` in a fixed template or sends a documented JSON body; the model never controls headers, URLs, or provider parameters.
- Search responses reuse the 64 KiB bounded HTTP fetch boundary, including private-network and redirect checks.
- Every model-visible string is checked with `containsSecretLike`; any match withholds the whole search result.
- Search results are untrusted data with stable source ids, duplicate URL removal, and unsafe target filtering.
- The existing `GET /v1/runtime.capabilities` stays an array of strings; new metadata lives in an additive contract with its own version.
- Every new test file must be added to `package.json` and `scripts/test-suites.mjs` in the same task.
- Run focused tests first, then `npm run check`, `npm test`, and `npm run build` before claiming the slice complete.

## Review Focus

- A model-supplied query containing a URL, header text, credentials, or template metacharacters must not alter the request target or headers.
- A public search endpoint redirecting to loopback or a private network must fail on the redirected hop.
- Secret-like text in a result title, snippet, link, or response error must not reach model context, evidence, logs, or errors.
- Prompt-injection text in a result snippet must be labelled as untrusted data and must not alter grants or permissions.
- Oversized, duplicated, or malformed results must be bounded with an explicit status and no unbounded model-visible text.
- A local search pattern must not escape the workspace through symlinks or consume unbounded time/files.

---

### Task 1: Shared tool result status and configuration

**Files:**
- Create: `src/runtime/tool-result.ts`
- Create: `tests/tool-result.test.ts`
- Modify: `src/config/runtime-config.ts`
- Modify: `tests/runtime-config.test.ts`

**Interfaces:**
- Consumes: `ToolExecutionResult` and `ToolEvidence` from `src/runtime/tool-provider.ts`; runtime environment parsing conventions.
- Produces: `TOOL_RESULT_STATUSES`, `toolResultStatus(result: ToolExecutionResult): string | undefined`, `withToolStatus(result: ToolExecutionResult, status: ToolResultStatus, facts?: Record<string, string | number | boolean>): ToolExecutionResult`; `RuntimeConfig.searchUrl?: string`.

- [ ] **Step 1: Write failing shared-result tests**

Create `tests/tool-result.test.ts` with tests named `toolResultStatus reads a bounded status from evidence`, `toolResultStatus ignores unknown statuses`, and `withToolStatus adds status facts without replacing existing facts`. Assert the exact status set from Global Constraints, that an unknown value returns `undefined`, and that existing evidence facts survive while `status` and supplied facts are added.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/tool-result.test.ts`

Expected: FAIL because `src/runtime/tool-result.ts` does not exist.

- [ ] **Step 3: Implement the shared result helper**

Create `src/runtime/tool-result.ts`. Export a frozen status tuple and a derived type from it. `toolResultStatus` returns the status only when it is a member of the set. `withToolStatus` returns a frozen result preserving all existing fields and adding `{ ...oldFacts, status, ...facts }` to `evidence`.

- [ ] **Step 4: Write failing configuration tests**

In `tests/runtime-config.test.ts`, add `search URL is absent by default and validated when configured`. Assert `loadRuntimeConfig({}).searchUrl === undefined`; a loopback URL is preserved; an empty value is absent; and `https://example.com`, a URL with userinfo, a malformed URL, and a non-string value are refused with `/CONCHBASE_SEARCH_URL/`.

- [ ] **Step 5: Run focused config tests**

Run: `node --import tsx --test tests/runtime-config.test.ts`

Expected: FAIL for the new assertions.

- [ ] **Step 6: Implement `CONCHBASE_SEARCH_URL` parsing**

Modify `src/config/runtime-config.ts`: add `searchUrl?: string` to `RuntimeConfig`; reuse the existing loopback URL validator for `CONCHBASE_SEARCH_URL`; return the field only when configured. Do not add credentials or arbitrary search provider parameters.

- [ ] **Step 7: Run focused tests**

Run: `node --import tsx --test tests/tool-result.test.ts tests/runtime-config.test.ts`

Expected: PASS.

### Task 2: Bounded web search tool

**Files:**
- Create: `src/runtime/web-search.ts`
- Create: `tests/web-search.test.ts`
- Modify: `src/runtime/tool-runtime.ts`

**Interfaces:**
- Consumes: `HttpFetchOptions` and bounded fetch from `http-fetch-boundary.ts`, `requiredString` from `tool-parameter.ts`, secret filtering, digest helpers, and `ToolProvider`.
- Produces: `createBuiltinWebSearchTool(options: WebSearchToolOptions): ToolProvider`, where options include `searchUrl: string`, injectable `fetch`, `resolve`, `timeoutMs`, `maxBytes`, and `allowPrivateNetworks`. The tool id is `web_search`, version 1, `sideEffect: 'external'`, parameters `{ query, limit?, maxSnippetChars? }`.

- [ ] **Step 1: Write failing web-search tests**

Create `tests/web-search.test.ts`. Add tests named:
  - `web_search returns bounded cited results from a JSON backend`
  - `web_search supports a fixed query template`
  - `web_search rejects a missing or malformed search URL`
  - `web_search refuses query injection into URL, headers, and provider parameters`
  - `web_search refuses a redirect into a private network`
  - `web_search removes duplicate URLs and unsafe targets`
  - `web_search wraps prompt injection as untrusted data`
  - `web_search withholds secret-like output everywhere`
  - `web_search reports empty, truncated, unavailable, and partial states`

Use an injected fetch and `resolve: async () => ['93.184.216.34']`. For a JSON backend, assert that the request uses the configured loopback URL, GET with `{query}` substitution or the documented JSON POST body exactly as configured, no caller-controlled headers, and a bounded user-agent. Assert source ids, `evidence.facts.status`, result count, truncation, duplicate removal, and that no secret appears in `summary`, `evidence`, `errorCode`, or thrown messages.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/web-search.test.ts`

Expected: FAIL because `src/runtime/web-search.ts` does not exist.

- [ ] **Step 3: Implement the search provider**

Implement `src/runtime/web-search.ts`: validate query and bounds; construct the backend URL from operator config only; call the shared bounded fetch; parse only the expected JSON shape (`results` array with `title`, `url`, `snippet`, optional `date`); canonicalize URLs; reject credentials and unsafe schemes; deduplicate by canonical URL; cap fields and total output; label all result text as untrusted data; run `containsSecretLike` on every model-visible and durable string before returning. Map failures to `ToolRejectedError` codes such as `invalid_arguments`, `search_unconfigured`, `search_backend_error`, `invalid_search_response`, and `secret_withheld`.

- [ ] **Step 4: Wire search into the tool runtime**

Modify `src/runtime/tool-runtime.ts`: add an option `searchUrl?: string`; when present and HTTP tools are enabled, add `createBuiltinWebSearchTool` to the providers. The read-only runtime with no `searchUrl` must not expose `web_search`.

- [ ] **Step 5: Run focused tests**

Run: `node --import tsx --test tests/web-search.test.ts tests/tool-runtime.test.ts`

Expected: PASS.

### Task 3: Stronger local search without changing `text_search`

**Files:**
- Create: `src/runtime/local-search.ts`
- Create: `tests/local-search.test.ts`
- Modify: `src/runtime/tool-runtime.ts`

**Interfaces:**
- Consumes: workspace path resolution behavior equivalent to `resolveInsideRoot` and the same bounded read constants as `createBuiltinReadTools`.
- Produces: `createLocalSearchTools(options: { root: string }): ToolProvider`, exposing `search_workspace` (`path`, `pattern`, `mode?: 'literal'|'regex'`, `include?: string`, `exclude?: string`, `maxMatches?`) and `find_files` (`path`, `pattern`, `include?: string`, `maxEntries?`), both `sideEffect: 'read'`.

- [ ] **Step 1: Write failing local search tests**

Create `tests/local-search.test.ts` with tests named `search_workspace keeps text_search behavior separate and bounded`, `search_workspace matches literal and regex patterns with bounded context`, `find_files returns bounded metadata and refuses path escapes`, `local search refuses oversized or hostile regex work`, and `local search reports empty and truncated states`. Use a temporary directory containing nested files and a symlink out of the workspace.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/local-search.test.ts`

Expected: FAIL because `src/runtime/local-search.ts` does not exist.

- [ ] **Step 3: Implement local search provider**

Implement `src/runtime/local-search.ts` with a shared bounded directory walker: resolve and realpath-check target paths, cap depth and entry count, enforce a time budget, reject regex patterns longer than 200 characters, skip binary files, and cap match count and context bytes. Keep all path checks on both lexical and real paths. Return evidence facts for path, counts, truncation, and status.

- [ ] **Step 4: Wire local search into the tool runtime**

Modify `src/runtime/tool-runtime.ts` to merge `createLocalSearchTools` into built-ins. Existing `text_search` definitions and handler stay unchanged; add tests proving its id and result shape remain available.

- [ ] **Step 5: Run focused tests**

Run: `node --import tsx --test tests/local-search.test.ts tests/tool-runtime.test.ts`

Expected: PASS.

### Task 4: Additive tool-family discovery and capability defaults

**Files:**
- Create: `src/runtime/tool-catalog.ts`
- Create: `tests/tool-catalog.test.ts`
- Modify: `src/http/routes/v1/runtime.ts`
- Modify: `src/http/create-app.ts`
- Modify: `tests/http-api.test.ts`
- Modify: `tests/openapi-contract.test.ts`
- Modify: `tests/capability-presets.test.ts`
- Modify: `docs/openapi.yaml`
- Modify: `docs/API.md`
- Modify: `docs/ARCHITECTURE.md`
- Modify: `docs/CURRENT_STATE.md`
- Modify: `docs/PROJECT_PLAN.md`

**Interfaces:**
- Consumes: `ToolProvider`, `ToolDefinition`, `CAPABILITY_PRESETS`, and the actual registered tool surface from the Runtime.
- Produces: `TOOL_CATALOG_CONTRACT_VERSION = 1`, `TOOL_CATALOG_PUBLIC_PATHS = ['/v1/tool-catalog']`, `createToolCatalog(tools: ToolProvider)`, and `GET /v1/tool-catalog`.

- [ ] **Step 1: Write failing catalog tests**

In `tests/tool-catalog.test.ts`, add tests named `tool catalog lists id family version side effect and grant requirement`, `tool catalog rejects duplicate ids and invalid side effects`, and `tool catalog does not expose credentials or arguments`. In `tests/http-api.test.ts`, add a route test proving `/v1/tool-catalog` returns the versioned catalog and `/v1/runtime.capabilities` remains a string array. In `tests/capability-presets.test.ts`, add a test that no preset grants `web_search`, `search_workspace`, or `find_files` unless a preset is explicitly updated in the future.

- [ ] **Step 2: Run focused tests**

Run: `node --import tsx --test tests/tool-catalog.test.ts tests/http-api.test.ts tests/capability-presets.test.ts tests/openapi-contract.test.ts`

Expected: FAIL for missing module/route/contract fields.

- [ ] **Step 3: Implement and register the catalog**

Create `src/runtime/tool-catalog.ts`. Map built-in ids to family names (`core-local`, `core-local-write`, `git`, `network`, `search`), validate ids with `TOOL_ID_PATTERN` and side effects with an exact set, and mark MCP/plugin ids as their provider family using a conservative mapping. Add `GET /v1/tool-catalog` in `src/http/routes/v1/runtime.ts` and register it with the existing runtime route. Publish the contract version and path count through discovery without changing the capabilities array.

- [ ] **Step 4: Update the published contract and docs**

Add `/v1/tool-catalog`, `ToolCatalog`, and `ToolCatalogEntry` schemas to `docs/openapi.yaml`; add the route to the path list in `tests/openapi-contract.test.ts`; describe it in `docs/API.md`; add the new tools to `docs/ARCHITECTURE.md#tools`; update `docs/CURRENT_STATE.md` working tools and limitations; record the delivered search slice in `docs/PROJECT_PLAN.md`.

- [ ] **Step 5: Run focused tests**

Run: `node --import tsx --test tests/tool-catalog.test.ts tests/http-api.test.ts tests/capability-presets.test.ts tests/openapi-contract.test.ts tests/tool-runtime.test.ts`

Expected: PASS.

### Task 5: Wire test registration and full verification

**Files:**
- Modify: `package.json`
- Modify: `scripts/test-suites.mjs`

**Interfaces:**
- Consumes: the new files from Tasks 1–4.
- Produces: every new test file listed in `npm test` and assigned to the `capabilities` or `meta` suite.

- [ ] **Step 1: Register new tests**

Add `tests/tool-result.test.ts` to the `meta` suite, `tests/web-search.test.ts` and `tests/local-search.test.ts` to `capabilities`, and `tests/tool-catalog.test.ts` to `api`. Add all four to the `test` script in `package.json`.

- [ ] **Step 2: Verify registration**

Run: `node scripts/test-suites.mjs --list`

Expected: `unassigned: (none)` and `missing: (none)`.

- [ ] **Step 3: Run standard checks**

Run: `npm run check && npm test && npm run build`

Expected: all pass.

- [ ] **Step 4: Review the diff**

Run: `git diff --check && git status --short`

Expected: no whitespace errors, no secrets, and only files named in this plan plus the pre-existing unrelated files already present in the worktree.

## Execution result

Pending.
