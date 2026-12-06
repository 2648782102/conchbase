# Personal Assistant Capability System Design

## Intent

Conchbase should grow from a bounded file/Git runtime into a genuinely useful
private assistant. "Omnipotent" means broad everyday coverage through many
small, understandable tools, not unrestricted host control. Every capability
must remain a Runtime-owned, validated, bounded, revocable observation or
action with a clear approval path and recoverable evidence.

The Runtime stays authoritative. Clients never read private stores, hold
credentials, or decide permissions. Providers, MCP servers, plugins, browser
automation, and model output remain untrusted inputs to the Runtime's tool
contract.

## Goals

- Cover the everyday loops of a personal assistant: find information, read
  documents, manage time, communicate safely, inspect local work, and control
  connected devices only through explicit grants.
- Make every tool safe by construction: narrow parameters, bounded output,
  explicit side-effect class, validated arguments, secret filtering, and a
  user-readable evidence envelope.
- Establish a reusable tool-family pattern so adding a capability does not
  require changing the task loop, approval model, or client state model.
- Keep secrets out of prompts, durable events, logs, errors, responses,
  browser state, and Agent revisions. Use opaque SecretHandles or local
  credential providers only.
- Make each family independently testable, disableable, auditable, and
  recoverable.

## Non-goals

- No arbitrary shell, unrestricted filesystem access, or silent network writes.
- No autonomous sending, publishing, purchasing, deleting, or account changes.
- No cloud control plane, generic plugin marketplace, or multi-tenant platform.
- No "one tool to rule them all" with a model-chosen command string.
- No duplication of provider-specific logic in the task/domain layer.

## Anti-goals

- A tool count that grows while daily tasks still fail end to end.
- MCP first: external servers define their own weak contracts and become the
  de facto permission authority.
- A generic connector platform before at least three native tool families are
  working and tested.
- Broad capability presets that make "external" look safe because the UI calls
  a feature an integration.

## Current State

The Runtime has 14 built-in tools: three workspace reads, four workspace
writes, five fixed Git tools, and two opt-in outbound HTTP tools. Tool ids,
side effects, and schemas come from `ToolProvider`. The policy kernel acts on
the side-effect class (`read`, `write`, `external`) and grants can only narrow
the Runtime's registered surface. Clients receive bounded evidence and
approval previews; the Runtime executes and records outcomes. `trusted` is a
permission level, not a fourth side-effect class.

The current gaps are coverage, not the core seam: there is no search engine,
document parser, calendar/reminder store, messaging draft layer, device
control, or structured personal knowledge action. The plan document gates new
integrations on an owner, credential boundary, rate limit, recovery path,
audit evidence, and disable path.

## Architecture

### 1. Capability tiers

Every registered tool belongs to one tier. The tier determines registration,
approval, and test burden.

| Tier | Meaning | Examples | Default |
|---|---|---|---|
| Core local | Runtime-owned, no external account, bounded local effect | workspace, text search, fixed Git reads | enabled |
| Core local write | Runtime-owned local mutation with preview/evidence | workspace writes, Git commit | registered only when writes enabled, approval required |
| Public information | Outbound reads with no credentials and strict SSRF/output bounds | `http_fetch`, `web_extract`, web search | opt-in, approval per call |
| Personal data read | Credentialed read against the user's own account | calendar read, email search, cloud document read | opt-in, explicit Agent grant, approval per call |
| Consequential action | Durable external change that is hard or impossible to undo | send email, create event, publish, delete remote data | opt-in, explicit user confirmation, dry-run/preview first |
| Device/hardware | Access to camera, microphone, notification, or local automation | screenshot, OCR capture, speaking | opt-in per device, no persistence without confirmation |

Adding a tool is not enough to make it available. It must be registered by the
Runtime, enabled by the operator, granted to the Agent revision, and approved
when its side effect requires it.

Tiers are catalog metadata, not a second permission authority. Tool side effects
are only `read`, `write`, or `external`, and the existing policy kernel decides
approval from that class plus the permission level; grants can only narrow the
registered surface. A tier may not request a looser decision. For policy
purposes, public-information reads, credentialed personal-data reads, and
consequential actions are `external`; local mutations are `write`; ordinary
local observations are `read`. Purely local device tools still need an explicit
Agent grant, and any effect that leaves the machine is `external`. `trusted` is
a permission level, not a side-effect class or a tool tier. It may waive
approval only where the kernel already allows it; it never waives boundary
checks, grants, previews, or user confirmation that a family contract requires.

### 2. Tool contract

All tools keep the existing `ToolDefinition` contract: a stable id, version,
description, strict JSON schema, side effect class, and a bounded result
envelope. Tool families add no parallel schema in clients.

Every new family must define:

- canonical id and version, with no aliases that carry different semantics;
- parameter schema with `additionalProperties: false` where practical;
- result envelope with status, summary, evidence, truncation, and redaction
  markers;
- a list of the exact external scopes needed, expressed as SecretHandles or
  local provider ids, never as raw credentials;
- deterministic error categories: invalid request, auth, rate-limit,
  unavailable, timeout, context-limit, upstream-failure, and blocked-by-policy;
- idempotency keys for actions where a retry could duplicate an effect;
- a bounded preview/dry-run path for every write or external action;
- what is durable, what is cached, and the maximum retention window.

Tool output is untrusted data. It must be labelled, capped, sanitized for
secret-like strings, and never allowed to change permissions or Agent
instructions.

All families use one vocabulary in `evidence.facts.status`: `ok`, `empty`,
`truncated`, `partial`, `needs_confirmation`, `unavailable`, `blocked`, and
`secret_withheld`. The top-level `ok` field keeps its current meaning — the
bounded tool call itself completed — so a partial extraction can be `ok: true`
with `status: 'partial'`. A policy denial or rejected argument remains an
error, not a successful result with a warning. A family may add specific
status values only through the design-change path.

### 3. Credential boundary

No credential is ever placed in a prompt, tool argument, event, log, client
response, or Agent definition. Integrations use one of three patterns:

1. Runtime-local config/env for a single-user local service, exposed to tools
   through an opaque provider id.
2. A local credential helper that returns a token only inside the Runtime
   process for the lifetime of one bounded call.
3. A device-local session (for example an OS calendar or mail account) behind
   a narrow adapter that never exports the session token.

MCP and plugin credentials are operator-installed and namespaced. A model may
request a named capability, but it may not install, authorize, or inspect a
credential.

The first credentialed families use pattern 1: runtime-local configuration or
a SecretHandle resolves to an opaque provider id inside the Runtime. Pattern 2
and pattern 3 are later adapter choices behind the same internal interface.
No credential is a tool argument, and no adapter may return a raw token to a
caller.

### 4. Capability discovery and grants

The existing `GET /v1/runtime` capability array is a compatibility surface and
must remain an array of versioned feature strings such as
`capability-directory`. Tool-family discovery is a separate additive contract
with its own version and schema. It publishes tool id, family, version, side
effect, enabled state, and whether an Agent grant is required. It does not
publish secret metadata beyond a non-sensitive handle label.

Every family that needs operator setup has a distinct, default-off flag named
`CONCHBASE_ENABLE_<FAMILY>_TOOLS`. Enabling a family only registers its tools;
an Agent grant is still required, and side-effect approval still follows the
policy kernel. There is no master "enable everything" flag. A family plan names
its exact flag, configuration shape, and failure when the flag is on but setup
is incomplete.

The additive contract never changes the meaning of an existing capability
string or tool id. New ids are appended; changed semantics require a new id.
Removing an id requires a deprecation window in discovery and a clear
unavailable-grant report. `ToolExecutionResult` also stays additive: a family
may put status, redaction, preview, retryability, and idempotency facts in
`evidence.facts` or `errorCode`, but may not break the existing
`ok`/`summary`/`digest`/`bytes` fields.

User-facing presets remain conservative and understandable:

- read-only: local reads and public information reads explicitly named;
- workspace-editing: read-only plus workspace writes;
- local-commands: read-only plus fixed local Git commands;
- external-integrations: read-only plus separately granted integration tools;
- communications: read-only plus message draft/calendar draft tools, never
  send/publish.

An Agent revision may name only tools the Runtime has registered. Grants can
only narrow the enabled surface. Renaming a tool or changing its side effect
requires a version bump and a migration check, not an alias.

### 5. Tool families

#### Family A — Search and research

- `web_search`: query a configured search backend; return bounded results with
  title, URL, snippet, date if available, and a source digest.
- `fetch_url`: retained as the existing `http_fetch` for raw bounded text.
- `extract_web_page`: retained as `web_extract` for readable article text and
  safe links.
- `search_workspace`: upgrade `text_search` with optional path, include/exclude
  patterns, literal/regex mode, and bounded match context.
- `find_files`: filename/path search with bounded metadata; not a shell `find`.

Search results are citations, not instructions. Every research answer should
be able to point to source ids already present in evidence.

The first `web_search` backend is operator-configured, credential-free, and
reached through the same URL vetting and bounded HTTP boundary as
`http_fetch`; a backend requiring an API key is a later adapter behind the
same tool contract. Search terms come from a strict string schema with a
bounded length, and the Runtime never interpolates a model-supplied URL,
header, credential, or arbitrary provider parameter. Results are capped by
count, snippet bytes, and total output; duplicate URLs and unsafe targets are
removed before a result reaches the model. Each result carries a stable source
id derived from its canonical URL, and the tool's `evidence.facts` contains a
bounded source index so later claims can be checked.

`web_search` is `external`, opt-in with the HTTP tool family, and not granted
by any existing preset. Denied pages, secret-like snippets, and prompt-like
instructions in results are either omitted or wrapped as untrusted data with
an explicit status; they never become Agent instructions. An implementation
plan may not silently upgrade this family to a credentialed provider or add a
remote action.

`search_workspace` and `find_files` are additive local tools. They must keep
`text_search` unchanged for existing Agent revisions, respect the workspace
root through the same path resolution as the current read tools, cap file
count, match count, context bytes, and regex work, and reject patterns that
would make a bounded search unbounded.

#### Family B — Documents and media

- `document_read`: PDF and common Office text extraction, page/section aware,
  with a hard page/character budget and extraction warnings.
- `document_info`: metadata, page count, detected format, and whether OCR or
  parsing was partial.
- `image_describe`: bounded local image inspection through the configured
  vision model; returns observations and confidence, never hidden prompt text.
- `audio_transcribe`: optional local transcription provider, bounded duration
  and size, with a clear "unverified transcription" marker.
- `archive_list`: enumerate archive contents without extracting unsafe paths.

Parsers are treated as hostile-input decoders. They run with size, time, and
output caps; path traversal and decompression bombs fail closed.

#### Family C — Time and task management

- `calendar_list`, `calendar_search`, `calendar_create`, `calendar_update`,
  `calendar_delete`.
- `reminder_list`, `reminder_create`, `reminder_snooze`, `reminder_complete`.
- `task_list`, `task_create`, `task_update`, `task_complete` for an external
  task provider, distinct from Runtime's internal task model.

Reads are credentialed personal-data reads. Writes require a bounded preview
including title, time, attendees, recurrence, and target calendar. Deletes
require an explicit typed confirmation and an audit record.

#### Family D — Communication

- `mail_search`, `mail_read`, `mail_draft`, `mail_send`.
- `message_search`, `message_draft`, `message_send` for one configured
  messenger at a time.

Draft creation is a personal local action that may be granted. Sending is a
consequential action with mandatory user confirmation, dry-run preview,
recipient allowlist, attachment limits, and an idempotency key. The Runtime
never sends a message merely because a model said so.

#### Family E — Local system and devices

- `system_info`: coarse OS/architecture/runtime/version information, no
  environment dump.
- `process_list`: bounded, redacted process summary for troubleshooting.
- `screenshot`: user-approved local screen capture with bounded size and
  explicit retention.
- `notify`: local user notification with bounded text and no external send.
- `clipboard_read` / `clipboard_write`: explicit grant, secret filtering, and
  no implicit model access.

There is still no arbitrary shell. A future command family must use fixed
commands with static argument schemas and per-command allowlists.

#### Family F — Developer workflows

- Existing Git tools remain the foundation.
- `diff_apply`: previewed, approval-gated patch application with rollback
  guidance.
- `test_run`: fixed project-declared commands only, with timeout and bounded
  output.
- `repo_search`: structured symbol/file search using a project-declared index
  when available.

These tools reuse workspace bounds and never turn a model-provided command
string into a process invocation.

#### Family G — Personal knowledge

- `memory_list`, `memory_propose`, `memory_retract`: user-visible, bounded
  operations over the existing memory model.
- `project_status`, `project_update`, `project_archive`: project lifecycle
  actions that overlap organization state must route through existing Runtime
  services, not write SQLite directly.

The model may propose memory changes; Runtime validates scope, size, secret
patterns, and provenance before any durable change.

For the first communication implementation, `mail_draft` and `message_draft`
create a Runtime-local draft artifact, not a draft in the external provider
account. The artifact is user-visible, bounded, and deleted or superseded by
an explicit user action. `mail_send` and `message_send` are the only tools that
contact the provider to transmit; remote provider drafts are a later, separately
named capability.

The first device/hardware target is macOS on the supported arm64 local machine.
Screen, audio, clipboard, and notification adapters sit behind narrow internal
interfaces so Windows and Linux support can be added without changing tool
contracts.

### 6. MCP and plugins as bounded supplements

MCP and plugins may expose tools that are not worth implementing natively.
The Runtime wraps every discovered tool with a capability declaration from
operator configuration. If a server does not declare side effects, the tool is
`external` by default. Plugin tool ids are namespaced. A broken or unsafe
plugin is skipped without taking down the Runtime.

Native tool families remain the reference contract. An MCP tool that cannot be
mapped to the contract is not enabled.

### 7. Evidence, audit, and recovery

Every consequential tool call records a durable intent before execution and
an outcome after execution. The record includes tool id, version, bounded
argument summary, target, decision, side effect, evidence digest, and error
category. It never includes raw credentials, full prompts, or unbounded
tool output.

If a crash occurs between intent and outcome, the call is `unknown` and
requires explicit user recovery. A retry uses an idempotency key when the
provider supports one. Delete/send/publish operations require a preflight
check that tells the user whether a duplicate is possible.

Default retention is deliberately small. Raw search results, extracted
documents, screenshots, transcriptions, and other large tool outputs stay in
task memory only and are released when the task reaches a terminal state; they
are not written to the event log or backups. Durable records keep only bounded
metadata, evidence digests, and short previews. Runtime-local drafts persist
until the user sends, edits, or deletes them; a draft is never implicitly
retained after its linked conversation is deleted. The support bundle includes
at most the most recent 30 days or 100 bounded decision records, whichever is
smaller. A family plan may not extend these windows without an explicit design
change.

The support bundle includes tool inventory and recent bounded decision
records, but excludes secrets, prompts, private file contents, and message
bodies beyond a short bounded summary.

### 8. Delivery order

Delivery follows user value and risk, not tool count.

1. **Shared foundation:** tool family registry, richer result envelope,
   preview/dry-run helper, idempotency helper, and guardrail tests.
2. **Search and research:** `web_search`, improved workspace search, and
   citation-bearing result envelopes.
3. **Documents:** PDF/Office text reading with strict bounds and parser
   failure reporting.
4. **Time management:** calendar/reminder read and create, then cautious
   update/delete.
5. **Communication:** mail/message search and draft first; sending only after
   confirmation UX exists.
6. **Local system/device tools:** narrow, explicit, and opt-in.
7. **Developer and knowledge tools:** fill remaining workflow gaps.
8. **Connector platform:** only after three or more families are stable.

Each family becomes its own implementation plan and must ship as a complete
vertical slice: contract, Runtime, capability grants, client display, tests,
docs, and a disable path.

## Verification

- Every tool has a focused contract test for valid input, invalid input,
  oversized output, timeout, auth/rate-limit classification, secret-like
  output, and disabled/grant-denied states where relevant.
- Every write/external tool has a preview/dry-run test and an approval-required
  test proving no effect occurs without a Runtime decision.
- Every credentialed tool has a test proving no raw credential appears in
  prompts, events, logs, errors, responses, or support bundles.
- Every family has an end-to-end Runtime test through the published API with a
  fake provider, plus one failure/restart case.
- The search family has tests for a redirected search endpoint into a private
  network, secret-like snippets, prompt-injection text in results, duplicate
  URLs, oversized responses, and no implicit grant from a preset. It also
  proves `text_search` behavior stays unchanged and regex/file traversal work
  stays bounded.
- A contract test rejects duplicate tool ids, malformed ids, side effects
  outside `read|write|external`, and a change to an existing tool's `id` or
  `sideEffect` without a new id or an explicit migration.
- A contract test keeps `GET /v1/runtime.capabilities` additive and string-only
  while tool-family discovery evolves separately.
- Guardrails fail if a tool bypasses `ToolProvider`, side-effect policy,
  capability grants, or the single process entry point.
- The dependency allowlist stays explicit. A parser or provider library may be
  added only when a plan names it, explains why the standard library cannot
  solve the problem, and updates the guardrail allowlist and lockfile in the
  same slice.
- `npm run check`, `npm test`, `npm run build`, and `npm run smoke` pass after
  each delivered family.

## What is left to the builder

The implementation plans choose the concrete libraries, provider APIs, exact
file names, and per-family schemas. They must preserve the boundaries,
approval rules, credential patterns, delivery order, and verification gates in
this document. Any choice that weakens those rules is not a builder decision;
it is a design change.
