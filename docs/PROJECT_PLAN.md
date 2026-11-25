# Personal Agent project plan

This is the active plan for Conchbase and its paired Pagurus console. It is a
product plan, not a promise that every item must be implemented exactly as
written. When the real product teaches us something, update this document and
continue with the smallest useful slice.

## Product goal

Build a private, local-first personal Agent that feels dependable every day:

- the user can talk naturally to one assistant;
- the assistant can use a small set of useful tools safely;
- work can continue for a while without losing state;
- the user can inspect what happened and approve consequential actions;
- useful preferences and project facts survive restart;
- the system remains understandable, recoverable, and easy to develop with
  modest coding models.

## Product principles

1. **Personal before platform.** Optimize for one trusted user on one machine.
2. **Conversation before configuration.** The user should reach a useful answer
   quickly; advanced controls remain available but secondary.
3. **Runtime truth.** The Runtime owns state, permissions, execution, and the
   public contract. The UI presents and requests; it does not decide.
4. **Evidence before confidence.** The Agent should inspect files or state
   before claiming facts, and the UI should show bounded evidence for actions.
5. **Safe by default.** Reads may be convenient; writes, external calls, and
   destructive actions require an explicit policy path.
6. **Recoverable over magical.** Restart, cancellation, timeout, retry, and
   partial failure must be visible and deterministic.
7. **Small vertical slices.** Every feature should work through Runtime,
   persistence, client, tests, and documentation before the next feature.

## What “finished enough” means

The first major milestone is not “many integrations”. It is a daily-use local
assistant that can run for weeks without confusing the user or losing work.
It should have:

- one obvious chat entry;
- a clear setup check and a friendly offline/error screen;
- stable conversations and task history;
- bounded read tools and a safe write approval flow;
- explicit model/provider errors;
- durable memory with review and deletion;
- backup/export and a recovery command;
- a testable release/build path for the supported desktop environment.

## Phases

### Phase 0 — Make development reproducible

**Goal:** A lower-capability coding model can clone, install, run focused tests,
and understand the next task without reading the whole history.

Tasks:

- `P0.1` Require and verify Node 24 in CI and local startup diagnostics.
- `P0.2` Add one root-level paired development guide covering Conchbase and
  Pagurus commands, ports, fake provider use, and common failures.
- `P0.3` Add a `doctor` command or script that checks Node, database path,
  workspace path, Runtime port, provider gateway, and console connectivity.
- `P0.4` Make the focused test commands obvious and keep a short smoke test
  that starts the Runtime, calls health, creates one deterministic task, and
  shuts down cleanly.
- `P0.5` Keep the current entry documents short and remove obsolete process
  documents when they stop helping development.

Exit check: a fresh checkout can run one documented command sequence and a
coding model can choose a task in under ten minutes.

### Phase 1 — Harden the Runtime foundation

**Goal:** Restart and failure behavior are trustworthy before adding more
capabilities.

Tasks:

- `P1.1` Write a state-machine table for task, attempt, conversation message,
  work item, and approval states; identify illegal transitions.
- `P1.2` Add focused tests for cancellation races, timeout, duplicate retry,
  restart during each important phase, and late provider/tool results.
- `P1.3` Add a durable event replay test that proves no duplicate, gap, or
  backwards cursor after restart.
- `P1.4` Add database backup/export and restore validation for a temporary copy.
- `P1.5` Add migration tests from every currently supported schema version and
  a clear incompatible-database error.
- `P1.6` Decide and document the supported single-process operating model,
  then make diagnostics explain it instead of silently failing.
- `P1.7` Add bounded log/error categories with request/task/attempt IDs but no
  prompts, secrets, raw tool arguments, or model transcripts by default.

Exit check: forced interruption, retry, restore, and event replay all have
deterministic tests and readable user-facing outcomes.

### Phase 2 — Make model providers interchangeable

**Goal:** Magpie keeps working, but it is no longer woven through product
semantics.

Tasks:

- `P2.1` Define a small provider interface for catalog, text generation,
  streaming, cancellation, tool-call normalization, and error categories.
- `P2.2` Move provider-specific headers, URLs, and response parsing behind the
  adapter boundary.
- `P2.3` Normalize errors into unavailable, authentication, rate-limit,
  timeout, invalid-request, context-limit, and upstream-failure categories.
- `P2.4` Add a deterministic in-process fake provider used by all Runtime and
  paired tests.
- `P2.5` Add one second provider adapter or a local OpenAI-compatible adapter,
  whichever is most useful on the target machine.
- `P2.6` Show provider/model, latency, retryability, and bounded failure detail
  in Runtime diagnostics without exposing credentials.
- `P2.7` Add model capability metadata: streaming, tool calls, context size,
  reasoning support, and whether the model is suitable for Boss planning.

Exit check: switching provider changes configuration, not task/domain code;
both adapters pass the same contract tests.

### Phase 3 — Make the Agent useful and safe

**Goal:** The Agent can inspect, reason, act, and recover without becoming an
unbounded shell wrapper.

Tasks:

- `P3.1` Stabilize the built-in workspace tools: list, read, search, and bounded
  metadata. Add clear path, size, encoding, and timeout limits.
- `P3.2` Define tool result envelopes with status, evidence, truncation, and a
  user-readable summary.
- `P3.3` Make the Agent explain which tools it used and link each claim to
  bounded evidence where practical.
- `P3.4` Improve approval UX: show intent, target, arguments summary, risk,
  affected files, and the exact decision options.
- `P3.5` Add safe workspace writes with preview/diff, idempotency, approval,
  cancellation, and rollback guidance.
- `P3.6` Add a narrow process tool only if the personal workflow needs it; use
  fixed commands or an allowlist, never arbitrary shell by default.
- `P3.7` Treat tool output as untrusted content. Add prompt-injection fixtures,
  secret-like output fixtures, oversized-output fixtures, and path-escape tests.
- `P3.8` Add per-Agent capability presets that are understandable to the user:
  read-only, workspace editing, local commands, and external integrations.

Exit check: the Agent can complete a file inspection and an approved edit in a
temporary workspace, while unsafe variants fail closed and leave evidence.

### Phase 4 — Make memory and projects reliable

**Goal:** The assistant remembers useful preferences without becoming an
opaque or uncontrollable database.

Tasks:

- `P4.1` Define memory types: preference, project fact, instruction, decision,
  and temporary context. Keep scope explicit.
- `P4.2` Add a user-facing memory review list with source, date, scope, and
  delete/retract actions.
- `P4.3` Improve promotion rules so the model proposes memory but Runtime
  validates scope, size, duplicates, secret-like values, and provenance.
- `P4.4` Add compact retrieval with ranking, freshness, and a strict prompt
  budget. Never inject the entire memory store.
- `P4.5` Add project lifecycle views: active, waiting, completed, archived,
  and failed, with the next user action visible.
- `P4.6` Add a close-out summary and a user-controlled archive/export path.

Exit check: the user can see why a memory was used, remove it, restart, and
confirm that it stays removed.

### Phase 5 — Simplify Pagurus around the personal workflow

**Goal:** The console feels like a personal assistant, not an internal admin
dashboard.

Tasks:

- `P5.1` Make the Agent surface the default entry and keep the operator console
  as an advanced view.
- `P5.2` Add first-run setup: runtime check, provider check, workspace choice,
  default Agent, and a first successful message.
- `P5.3` Merge or hide duplicate concepts across Boss, Agent Chat, tasks, and
  organization screens where the user does not need both.
- `P5.4` Create one activity timeline for messages, tool calls, approvals,
  reports, errors, and user decisions.
- `P5.5` Improve small-screen and keyboard workflows, including focus recovery
  after streaming and approval dialogs.
- `P5.6` Add user-facing diagnostics and a copyable support bundle that excludes
  secrets, prompts, and private file contents.
- `P5.7` Keep advanced configuration, capability records, and SecretHandles
  accessible without making them the first-run experience.

Exit check: a new user can install, configure, send a message, approve a safe
edit, inspect the result, and recover from a disconnected Runtime without
reading documentation.

### Phase 6 — Operate the local product

**Goal:** The personal Agent is easy to run every day and safe to upgrade.

Tasks:

- `P6.1` Choose a packaging target: desktop wrapper, background service, or a
  well-documented local web process. Do not build all three at once.
- `P6.2` Add start/stop/status/log commands and graceful shutdown.
- `P6.3` Add automatic database backup rotation and restore instructions.
- `P6.4` Add versioned upgrade checks and migration rollback guidance.
- `P6.5` Add long-running soak tests for conversations, events, memory, and
  bounded work.
- `P6.6` Add optional authenticated remote access only after local operation is
  stable and the threat model is written in plain language.

Exit check: the user can upgrade without losing data, recover from a bad
runtime, and understand what the process is doing.

### Phase 7 — Optional integrations

Only start this phase after the core daily workflow is reliable.

Possible integrations, each as a complete vertical slice:

- local Git read/write with preview and approval;
- calendar and reminders;
- email or messaging drafts before sending;
- web search and page extraction with citation/evidence;
- external project trackers;
- additional model providers;
- plugin packages with manifest, permissions, isolation, and uninstall.

Every integration must define ownership, credentials, rate limits, failure
recovery, audit evidence, and a disable path before implementation.

## What not to do yet

- Do not build a cloud control plane before the local product is dependable.
- Do not add a generic unrestricted shell tool as a shortcut.
- Do not let model text directly mutate files, send messages, or change policy.
- Do not add a second client-side schema for Runtime state.
- Do not add a large framework or state library to solve a small local problem.
- Do not make an elaborate multi-Agent topology the main product before the
  single-Agent daily loop is excellent.

## Task template

When turning a task ID into an implementation prompt, copy this template:

```text
Task: <ID and title>
Goal: <one user-visible result>
Read: docs/START_HERE.md, docs/CURRENT_STATE.md, docs/PROJECT_PLAN.md,
      and the owning source/test files.
Change: <exact modules and contract impact>
Tests first: <focused test names or files>
Acceptance: <observable behavior, including failure/restart/security cases>
Commands: npm run check; npm test; npm run build
Do not: change unrelated behavior, expose secrets, or invent a second schema.
Report: changed files, checks, failures, and remaining risks.
```

## Progress

Phases 0–4 are implemented in the Runtime and guarded by tests. The plan below
stays as the reference for what each task meant; this section records state so a
coding model does not redo finished work.

- **Phase 0 — done.** Node 24 is enforced at both entry points (`.nvmrc`,
  `assertSupportedNode`); `docs/PAIRED_DEVELOPMENT.md` covers ports and shared
  failures; `conchbase diagnose` checks Node/paths/port/gateway/console;
  `npm run smoke` is the one-command end-to-end check; obsolete process
  documents stay gone (guardrail test).
- **Phase 1 — done.** State machines are documented and table-driven
  (`tests/task-state-machine.test.ts`); cancellation/retry/timeout races are
  covered (`tests/task-race.test.ts`, which also found and fixed an unbounded
  single-turn deadline); event replay is gap-free and cursor-stable; backup and
  verify-backup exist, and `restore-backup` validates a snapshot, stages and
  re-verifies the copy, then keeps the previous database
  (`tests/backup.test.ts`); legacy databases upgrade in place; the single-process
  model is documented with an actionable owner error; errors are categorized and
  request logs exclude prompts.
- **Phase 2 — done.** `model-provider.ts` defines the provider contract;
  `provider-registry.ts` is the one place provider ids live; failures are
  classified into provider kinds with retryability; a deterministic
  `FakeProvider` exists; the catalog publishes capability metadata and
  `diagnose` shows gateway latency/model count. `openai-compatible` now routes
  to its own endpoint and credential, verified against a local fixture gateway,
  a loopback HTTP server, and the local Magpie service using its test models.
- **Phase 3 — done.** Read tools are bounded (depth, time, UTF-8-safe
  truncation, evidence); writes require explicit overwrite and report evidence;
  approvals name tool/target/risk; capability presets exist; untrusted-output
  fixtures cover prompt injection, oversized output, symlink escape, and match
  caps; the tool set deliberately has no arbitrary shell — only fixed read-only
  git commands.
- **Phase 4 — done.** Memory entries are typed (preference/project-fact/
  instruction/decision/temporary) with an in-place migration; the injected index
  is ranked and bounded by a character budget; promotion rules (scope existence,
  reviewer confirmation for global facts, secret/size rejection) are tested; a
  project lifecycle view and portable project export exist.
- **Phase 5 — client work, largely Pagurus-side.** The Agent surface is the
  default entry and already shows connecting/connected/disconnected with a
  Runtime error message. Remaining items (first-run wizard, merged activity
  timeline, small-screen/keyboard polish, copyable support bundle) belong to the
  Pagurus session; the Runtime already exposes what they need.
- **Phase 6 — done.** The packaging target (`P6.1`) is the documented local web
  process, recorded in `ARCHITECTURE.md`. `start`/`status`/`stop`/`logs` sit on
  a pid file beside the database, refuse a second process per database, and
  degrade to SIGKILL after the grace period. `backup`, `verify-backup`,
  timestamped naming with rotation, upgrade/rollback guidance, and `npm run
  soak` complete the operator loop.
- **Phase 7 — two integrations done, the rest gated.** `git_commit` is the first
  completed vertical slice: read-only `git_status`/`git_diff`/`git_log` plus an
  approval-gated commit that shows the staged preview and accepts no caller
  subcommand. `web_extract` is the second: owner is the Runtime tool layer, it
  needs no credential, the existing external approval and side-effect ledger
  give recovery/audit evidence, and `CONCHBASE_ENABLE_HTTP_TOOLS=0` disables
  it. Its rate limit is structural: GET/HEAD only, no cookies or redirects into
  private networks, one request per call, 64 KiB raw body, 8k characters by
  default (20k hard cap), and 10 links by default (25 hard cap); the Runtime
  task loop still bounds iterations and tool calls per turn.
  The search family is the third integration slice. `web_search` uses a
  credential-free loopback backend configured by the operator, reuses the
  bounded HTTP boundary with a trusted first hop, caps queries and results,
  deduplicates and labels results as untrusted data, and is disabled when
  `CONCHBASE_SEARCH_URL` is absent. `search_workspace` and `find_files` are
  additive bounded local reads; `text_search` is unchanged. Owner: the Runtime
  tool layer. Audit evidence comes from the existing side-effect ledger;
  `CONCHBASE_ENABLE_HTTP_TOOLS=0` disables the network tool. Calendar, email,
  and trackers stay blocked until each has an owner, credential boundary,
  rate limit, recovery path, audit evidence, and disable path.

  The document family is the fourth integration slice. `document_read`,
  `document_info`, and `archive_list` are operator-gated with
  `CONCHBASE_ENABLE_DOCUMENT_TOOLS=1`, never auto-granted to presets or default
  workers, and bounded to workspace text and structural ZIP/Office inspection.
  Owner: Runtime tool layer. No credential is required; existing approval and
  side-effect ledgers provide audit evidence for reads; disabling the flag
  removes the whole family. PDF text extraction stays gated on an approved
  parser dependency or checked local binary.

  The local-time family is the fifth integration slice. Its eight calendar and
  reminder tools are operator-gated with `CONCHBASE_ENABLE_LOCAL_TIME_TOOLS=1`,
  never auto-granted to presets or default workers, and persist in the Runtime
  database with idempotency keys and tombstones. Owner: Runtime tool layer. No
  credential is required, side effects use the existing approval and ledger,
  and disabling the flag removes the whole family.

  The local-drafts family is the sixth integration slice. Its eight mail and
  message draft tools are operator-gated with
  `CONCHBASE_ENABLE_LOCAL_DRAFTS_TOOLS=1`, never auto-granted, persist in the
  Runtime database with idempotency keys and tombstones, and never send or
  contact an external account. Owner: Runtime tool layer.

  The personal-knowledge family is the seventh integration slice. Its memory
  and project tools are operator-gated with
  `CONCHBASE_ENABLE_KNOWLEDGE_TOOLS=1`, route through existing Runtime memory
  and organization services, and never expose a second state schema.

## Current next task

### T1 — Prove the `openai-compatible` adapter against a real endpoint — done

**Goal:** One documented command takes a real OpenAI-compatible endpoint and
proves the adapter works end to end, so `openai-compatible` stops being a
contract that has only met a fixture.

**Why it is next:** `P2.5` is implemented and routing has its own tests
(`tests/provider-routing.test.ts`), but every one of them uses a local fixture
gateway. A real provider differs where it matters: SSE framing, tool-call
shapes, error bodies, and the model catalogue.

**Read:** `docs/DEVELOPMENT.md`, `docs/ARCHITECTURE.md#provider-retry`,
`src/runtime/provider-registry.ts`, `src/runtime/magpie-provider.ts`,
`src/runtime/diagnostics.ts`.

**Change:** a `scripts/provider-contract.mjs` that reads the same
`CONCHBASE_PROVIDER_ENDPOINTS` configuration the Runtime does, then lists the
catalogue, makes one streaming call, and classifies one deliberate failure
(an unknown model) without printing the credential. Wire it behind
`npm run probe:provider`. No change to task or domain code: if the script needs
one, the adapter is leaking provider detail and that is the finding.

**Landed:** `scripts/provider-contract.mjs` uses the compiled Runtime config,
registry, catalog, and streaming adapter, with an injected-fetch test covering
the complete catalog/stream/failure path, a real loopback HTTP round-trip test,
and CLI tests covering missing config and redaction.

**Live verification (2026-11-24):** the local Magpie gateway was used as the
real OpenAI-compatible endpoint. `CONCHBASE_MODEL=workbuddy/blind-model-a npm
run probe:provider` exited `0` with 21 models, a 1699 ms streaming reply of
`PROBE_OK`, and a classified `validation` failure for the unknown model. The
same probe with `CONCHBASE_PROBE_PROVIDER=openai-compatible`,
`CONCHBASE_PROVIDER_ENDPOINTS` pointing that provider id at
`http://127.0.0.1:3425`, and `CONCHBASE_MODEL=workbuddy/blind-model-b` also
exited `0`, proving the non-default adapter's own endpoint resolution and
credential boundary on a real HTTP service.

**Tests first:** a test that the script refuses a missing endpoint with an
actionable message and redacts a token-shaped value from every output line;
then the live run itself is a manual check with its result recorded here.

**Acceptance:** the script exits `0` against a configured endpoint, reports
latency and model count, and a wrong endpoint or credential exits non-zero with
a category (`auth`, `unavailable`, …) rather than a stack trace or the secret.

**Do not:** add a provider selector to the product, log request bodies, or treat
this as a reason to touch the task schema.

### T2 — Keep the published contract honest as it grows — done

**Goal:** A field the Runtime accepts or returns cannot be missing from
`docs/openapi.yaml` without a test failing.

**Why it was next:** this already happened once. `postMessage` grew
`attachments`, `reasoningEffort`, and `modelOverride` while
`AgentChatMessageRequest` stayed at two properties with
`additionalProperties: false`, and nothing failed. The guards added on
2026-11-23 cover the Agent Chat message request and message object only.

**Read:** `tests/openapi-contract.test.ts`, `docs/openapi.yaml`,
`src/http/routes/v1/`.

**Change:** extend the same pattern — runtime-exported field lists compared
against the documented schema — to the remaining request bodies that validate
unknown fields themselves (`CreateTaskRequest`, tool requests, configuration
apply). Keep each list beside the validator that enforces it, not in the test.

**Tests first:** add one failing comparison per body before exporting the list.
The comparisons were written first and failed because the field lists were not
exported yet.

**Acceptance:** `npm test` fails if a request field is added to a route without
being documented, and `docs/API.md` states which bodies are covered.

**Landed:** the route files export the field lists beside their validators for
`CreateTaskRequest` and its model override, `CreateToolRequest`,
`ToolCallProposal`, `ToolRequestDecisionRequest`, and
`ApplyConfigurationRequest`. `tests/openapi-contract.test.ts` compares each
list with the matching schema, and `docs/API.md` names every covered body.

**Do not:** generate the whole spec from TypeScript, or add a schema-validation
dependency for this.

## Hardening added after Phases 0–6

The following landed as one pass because each was a structural gap rather than a
missing feature. They are recorded here so a coding model does not treat them as
future work:

- context budget and trimming (`docs/ARCHITECTURE.md#prompt-budget`);
- provider retry with capped backoff (`#provider-retry`);
- Agent Chat cancel (`POST …/cancel`);
- memory for direct Agent conversations, not only the Boss;
- plugin installation from `CONCHBASE_PLUGINS_DIR`;
- recurring tasks (`/v1/schedules`) and image attachments;
- a bounded `TaskService.stop()`.
- one `components.schemas` block. The document carried two for a long time;
  YAML keeps the last one, so 23 schemas (Agent, capability, and definition
  references) were present in the file but invisible to every reader, and
  `$ref` targets for them did not resolve. They are merged, and a test now
  refuses a duplicate section header or an unresolvable `$ref`.
- the Agent Chat request/message schema. A message could switch model and carry
  attachments while the published request schema still listed two fields with
  `additionalProperties: false`. Fields, attachments, and `modelReference` are
  documented, and the test compares the document against the list the Runtime
  validates with.

Phases 0–6 are complete. The approval slice is done on both sides: the Runtime
publishes the pending change and its bounded preview on the `waiting_approval`
message, and Pagurus renders it as one decision card.

`P2.5` is now real rather than nominal: `openai-compatible` resolves its own
base URL, credential, and model catalog through
`CONCHBASE_PROVIDER_ENDPOINTS`, never falls back to Magpie, and fails clearly
when unconfigured (`tests/provider-routing.test.ts`). What remains is a live
run against an actual endpoint; the adapter has only been exercised against a
local fixture gateway.

The developer-workflow family is the eighth integration slice. Its bounded
patch and fixed-command tools are operator-gated with
`CONCHBASE_ENABLE_DEVELOPER_TOOLS=1`, use digest confirmation and an argv
allowlist, and never expose arbitrary shell execution.

  The local-device family is the ninth integration slice. Its coarse system
  info, notification, and clipboard tools are operator-gated with
  `CONCHBASE_ENABLE_DEVICE_TOOLS=1`, use injected adapters, and fail closed
  without OS consent. Screenshots remain a separate future slice.

The next slice is that live contract check, or one focused hardening item from
`CURRENT_STATE.md`. Pick a Phase 7 integration only after naming its owner,
credential boundary, and disable path.

Everything in Phases 0–6 that belongs to the Runtime is implemented and covered
by `npm test`; `npm run smoke` is the end-to-end check a fresh checkout should
run first.
