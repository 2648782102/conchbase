# Conchbase architecture

Conchbase is the execution authority for a personal Agent. Clients submit
intent and display published state; they do not open the database or decide
permissions.

## Main flow

```text
client message
  -> HTTP/CLI boundary
  -> task or Boss conversation service
  -> bounded model/provider adapter
  -> Runtime-owned tool policy and approval
  -> SQLite state + ordered events
  -> client polling/SSE projection
```

## Ownership

- `src/runtime/` owns domain state, Agent loop, organization, tools, stores,
  providers, recovery, and event semantics.
- `src/http/` owns Fastify setup, authentication, request validation, route
  registration, and response envelopes.
- `src/config/` owns environment parsing and startup validation.
- `src/runtime/*-contract.ts` owns public/domain shapes near their consumers.
- `docs/openapi.yaml` documents the public HTTP surface.

## State and recovery

SQLite is the current local store. Tasks, attempts, messages, revisions, work,
and events must be committed through Runtime-owned stores. Model output and
tool output are untrusted and bounded. Restart, cancellation, retry, timeout,
approval, and duplicate requests are explicit states, not hidden exceptions.

The current runtime has one database owner. Treat multi-process operation,
remote deployment, and long-term backup as future hardening work described in
[`PROJECT_PLAN.md`](PROJECT_PLAN.md).

## Safety boundaries

Provider adapters hide credentials and wire formats. Tools receive only the
capabilities granted to the pinned Agent revision. Approval is Runtime state,
not a client-side permission shortcut. Plaintext secrets never enter prompts,
events, logs, errors, client responses, or generic resolvers. Filesystem and
subprocess operations are bounded by workspace, argument, size, and timeout
rules.

## Paired client

Pagurus consumes published API responses through typed validators. It may show
Runtime state and submit explicit user decisions, but it must not reproduce
Runtime state machines or invent routes. The CLI is another client and should
move toward the same public read paths as the console.

For subsystem details, read the source and focused tests rather than a giant
global design document.

## Agent Chat turns run in order

Agent Chat accepts a second message while an earlier reply is still being
written — the composer says so, and the message is accepted immediately. What
it does not do is start a second task alongside the first.

Each task's prompt is built from the transcript as it stands when the task
starts. Two tasks started together would each miss the other's reply and one
question would be flattened into the other's prompt as text. So a turn accepted
while the conversation is busy is **queued**: its message pair is recorded
immediately, the assistant message reports `pending` with a null `taskId`, and
the task is created when the preceding one finishes.

The visible behaviour is unchanged for a reader — the question appears at once,
and the reply arrives when it is ready. What changes is that the later prompt
sees the earlier reply, so the conversation the model is given is the one a
reader believes they are having.

Promotion is driven by task transitions, not by readers. A conversation with a
queue subscribes to them for as long as the queue exists, so a client that never
polls still gets its queued reply; the subscription is released when the queue
empties, which is why it is not taken in the constructor (that would leave one
listener per service instance). Promotion is bounded — one turn per conversation
in flight, a concurrent promotion a no-op — and settles the record first, since
a finished task carries its output before the assistant message has learned it.
The queue is in-memory, so a restart drops it; a turn that had already started
is handled by the normal interruption path.

### Context window

Each turn's prompt carries the most recent eight turns — `CONVERSATION_WINDOW`
in `agent-chat.ts` — trimmed forward to a question so the transcript never opens
on an answer whose question was cut off. The transcript published over the API
is the full history; the window is what a model is given. A conversation longer
than eight turns is therefore answered with its recent context only, and a reply
that does not recall something said much earlier is expected rather than a
fault. The limit is fixed, not configurable.

## State machines

Each durable resource has one small table. Transitions outside the table are
bugs; `tests/task-state-machine.test.ts` fails when code and table diverge.

### Task

| From | Allowed to |
|---|---|
| `queued` | `running`, `cancelling`, `failed`, `interrupted` |
| `running` | `waiting_approval`, `cancelling`, `succeeded`, `failed`, `interrupted` |
| `waiting_approval` | `running`, `cancelling`, `failed`, `interrupted` |
| `cancelling` | `cancelled`, `interrupted` |
| `succeeded` / `failed` / `cancelled` | nothing (terminal) |
| `interrupted` | `running` only (checkpoint resume) |

Terminal: `succeeded`, `failed`, `cancelled`, `interrupted`. `interrupted` may
resume once to `running` when a loop checkpoint exists; it never jumps straight
to success or failure.

A `queued` task that has never run is not interrupted on restart: it is
re-admitted, because the caller was already told the Runtime owns the work and
nothing retries an interrupted task.

A task that was `running` without a checkpoint stays `interrupted` on restart,
even though it had only issued a model request. The crash window cannot prove
whether a tool call already ran, and `writeAlreadyApplied` only knows about
recorded executions — replaying could duplicate a write. Recovery is therefore
explicit: the task reports `interrupted`, and the existing retry endpoint starts
a fresh attempt.

### Work item

| From | Allowed to |
|---|---|
| `open` | `running`, `cancelled` |
| `running` | `paused` (cooperative yield), `completed`, `cancelled` |
| `paused` | `running` (re-admission), `cancelled` |
| `completed` / `cancelled` | nothing |

### Assignment

`planned → running → succeeded | failed`; `running → interrupted` on restart;
`interrupted → running` on recovery. No assignment outlives its work item.

### Agent Chat message

User messages are `published`. The assistant message moves through
`thinking → (streaming) → organizing | waiting_approval → replied | failed |
cancelled | unavailable`. `waiting_approval` is a human phase and carries the
pending task id; it returns to the model phase after a decision.

### The message is a projection of its task

A message that carries a `taskId` is not an independent record of an outcome:
it presents the task. `projectMessage` (in `agent-chat-projection.ts`) is the
single rule, and both the write path and the read path use it.

Two consequences, both of which were observed as bugs before they were rules:

- the restart sweep only fails a message with **no** task. A message that owns
  a task is settled by the task, which may still be re-admitted from a loop
  checkpoint or explicitly retried. Sweeping it failed first produced a
  conversation saying "discarded" beside a task that later succeeded;
- a terminal message can still change, if its task changed. Retry moves a task
  from `interrupted` back to `succeeded`, so the presentation must follow.
  Re-projection is required to be idempotent — it returns `null` when only
  `updatedAt` would differ — which is what keeps a read from writing a row on
  every request.

### Who drives a settle

Two callers project a message: a read (returns, does not persist) and a task
subscription (persists). The subscription is held per conversation while that
conversation has a queued turn, a task still running, or a task ended in a
retryable state (`failed`, `interrupted`). The last case is what makes a retry
visible without a reader; releasing on `failed` left the conversation showing
the old failure while the database held the answer.

The task bus fires on every streamed delta, so a listener-driven settle writes
only when the projected *state* or error changes. Persisting each partial body
rewrote the whole transcript once per token — quadratic work that starved the
event loop and made the Runtime unresponsive during a single reply.

A listener releases its own subscription when nothing is left to follow. It must
not call the wider resync from inside the callback: that both removes and
re-adds the subscription, and the pair oscillates on every notification.

## Prompt budget

`context-budget.ts` is the one place that decides whether a prompt fits. It is
pure: an estimate, a budget, and a trim, with no IO and no provider.

The estimate is deliberately pessimistic — CJK at one token per character,
latin at one per four — because under-counting spends the user's turn and
over-counting spends a few tokens of their window. The budget reserves a share
of the window for the reply, so a prompt that exactly fills it cannot leave the
model with nowhere to answer.

The loop refits every iteration. Each tool call appends its assistant turn and
its result, so a prompt grows during a run; fitting only the first one would
leave exactly the case that overflows. System turns are never dropped — they are
the Agent's instructions, its tool list, and its Skill guidance — and a tool
result is dropped together with the assistant turn that requested it, because a
`tool` message whose call is missing is a protocol error in every chat template.

### Trim, then summarise

Trimming keeps the prompt legal but loses the earlier work, and the only trace
was an event saying so. `context-summary.ts` compresses the dropped span into a
bounded summary that is re-injected as a `system` turn, so the model keeps the
facts at a fraction of the tokens.

Three properties make that safe. The summary is **untrusted**: it is model output
headed back into a prompt, which is the shape of an injection loop, so it is
stripped of control characters, length-capped, and labelled as recollection that
may be incomplete — with an explicit instruction to re-check a source rather than
treat it as settled. It has its **own budget**, a small share of the window, so
summarising can never cost more than it saves. And it is **optional and
fail-closed**: no summariser, a failed call, or an aborted run all leave the
plain trim in place, and the trim event records `summarized: false` so the
difference is observable.

## Provider retry

`provider-retry.ts` retries only what the adapter marked retryable. The
classification already existed and nothing read it; a single 429 failed the whole
task. The policy is attempts-bounded and backoff is capped, the caller's signal
wins over any wait, and both the retry and the recovery are recorded as events so
a slow run has a stated reason.

## Recurring work

`schedule.ts` holds the data; `schedule-runner.ts` fires it. A schedule is pinned
to an Agent and produces an ordinary Agent task, so every grant and approval
rule still applies. Three deliberate behaviours: an overlapping firing is
skipped rather than queued, a missed run is not replayed after downtime, and a
schedule whose Agent no longer exists disables itself — the causes are permanent
until a person acts, and retrying every tick would only write events.

## Plugins and attachments

## Tools

Every tool declares a side effect, and that class is what the policy kernel acts
on — not the tool's name. `read` runs immediately at `standard`; `write` and
`external` need approval; `trusted` waives approval but never the workspace
boundary or the Agent's grant list.

| Group | Tools | Effect |
|---|---|---|
| read | `workspace_list`, `workspace_read`, `text_search` | read |
| search | `search_workspace`, `find_files` | read |
| write | `workspace_write`, `workspace_delete`, `workspace_move`, `workspace_copy` | write |
| git | `git_status`, `git_diff`, `git_log` | read |
| git | `git_commit` | write |
| git | `git_push` | external |
| network | `http_fetch`, `web_extract` (opt-in) | external |
| search | `web_search` (opt-in with `CONCHBASE_ENABLE_SEARCH_TOOLS=1` and `CONCHBASE_SEARCH_URL`) | external |
| documents | `document_read`, `document_info`, `archive_list` (opt-in with `CONCHBASE_ENABLE_DOCUMENT_TOOLS=1`) | read |
| documents | `image_read` (opt-in with `CONCHBASE_ENABLE_IMAGE_TOOLS=1`) | read |
| local-time | calendar/reminder tools (opt-in with `CONCHBASE_ENABLE_LOCAL_TIME_TOOLS=1`) | read/write |
| local-drafts | mail/message draft tools (opt-in with `CONCHBASE_ENABLE_LOCAL_DRAFTS_TOOLS=1`) | read/write |
| personal-knowledge | memory/project tools (opt-in with `CONCHBASE_ENABLE_KNOWLEDGE_TOOLS=1`) | read/write |
| developer | `diff_apply`, `test_run`, `repo_search` (opt-in with `CONCHBASE_ENABLE_DEVELOPER_TOOLS=1`) | write/read |
| device | `system_info`, `notify`, `clipboard_read`, `clipboard_write` (opt-in with `CONCHBASE_ENABLE_DEVICE_TOOLS=1`) | read/write |

A due reminder is announced in the Boss conversation when one exists; with no
Boss conversation open it falls back to a local OS notification rather than
being dropped. Draft sending has the same shape: with `CONCHBASE_DRAFT_OUTBOX`
set to an absolute path, `mail_send`/`message_send` write one atomically renamed
JSON file per message, which is an auditable local hand-off — not a claim that a
provider delivered it.

Memory recall ranks by vector similarity over local character n-grams
(`memory-embedding.ts`) plus an exact-term bonus. It is dependency-free and
deterministic: no embedding call per turn, and it covers Chinese text where
whitespace tokenization fails. It does not catch true synonyms; that would need
a model-backed index.

A task that exhausts its turn budget no longer fails. It saves the exact message
chain as a checkpoint, records a `slice_yield`, and resumes on the next
admission; `MAX_TASK_CONTINUATIONS` bounds a model that would otherwise loop.

Token usage is taken from the provider response, never estimated. When a
provider omits `usage`, the task keeps no numbers instead of publishing zeros.
Each model call records `agent_loop.provider_usage` (input tokens, output
tokens, duration) and adds to the attempt totals; `GET /v1/tasks` exposes them
under `usage` only when present. Cost is deliberately not computed here: prices
are per model and change, so an operator maps tokens to money.

Registration is separate from permission. The operator's `permissionLevel`
decides which tool families are even visible: `strict` exposes read-only local
tools, `standard` adds ordinary writes and adapter-backed device/local tools,
and `trusted` opens every family (still subject to prerequisites such as a
configured search URL or a store).

`conchbase diagnose` prints one `tools` check that names the active level, how
many built-in tools are visible, and which ones are still hidden plus the level
that would expose them. The inventory lives in `tool-inventory.ts` and is
guarded by a test that compares it with a fully enabled Runtime, so the report
cannot silently drift from what the process actually registers.
 Visibility never replaces approval: the
policy kernel still decides `allow`/`approve`/`deny`, and Agent grants still
narrow the visible set.

The additive `GET /v1/tool-catalog` publishes id, family, version, side effect,
and grant requirement without exposing credentials, arguments, or prompts. It
does not change `GET /v1/runtime.capabilities`, which remains a compatibility
array of feature strings.

`web_search` uses an operator-configured loopback backend with a fixed
`{query}` URL template. The first hop is trusted because the operator chose it;
redirects still pass the private-network check. Query text cannot add URLs,
headers, or provider parameters. Results are deduplicated, capped, labelled as
untrusted data, and carry stable source ids in evidence.

`search_workspace` and `find_files` are additive local tools: they cap files,
matches, context, regex work, and time, and check both lexical and real paths
against the workspace root. The older `text_search` stays unchanged for pinned
Agent revisions.

Document tools are off unless `CONCHBASE_ENABLE_DOCUMENT_TOOLS=1`. They read
bounded UTF-8 text, identify PDF/binary files without extracting them, and
inspect ZIP-based Office documents through a structural central-directory
parser with no new dependency. Unsafe member paths, symlink members, encrypted
members, oversized members, and compression bombs fail closed. PDF text
extraction stays unavailable until an approved parser dependency or checked
local binary exists.

Two of the write tools have guards that are not about policy:

- `workspace_delete` refuses the workspace root itself, and a non-empty directory
  needs `recursive: true`. Comparing the *resolved* root matters: on macOS `/var`
  is a symlink to `/private/var`, so the string forms differ for the same
  directory — the first version of this check let `delete(".")` through on
  exactly the platform it runs on.
- `workspace_move` and `workspace_copy` refuse to replace an existing destination
  without `overwrite: true`, and both endpoints are checked against the root.

### Outbound HTTP

Network tools are the only ones whose failure mode is outside this machine, so
they are opt-in and their boundary is enforced in three places:

1. before the request, on the scheme, embedded credentials, and the resolved
   address of the hostname — a name that resolves to `127.0.0.1` is the same
   request as writing the address out;
2. on every redirect, re-vetted, because a public host is free to answer
   `Location: http://127.0.0.1:4318/` and that is the standard bypass;
3. on the response, capping bytes and refusing non-textual content types before
   anything reaches the model's context.

`web_extract` shares this fetch boundary and adds bounded HTML-to-text
extraction. It accepts HTML, XHTML, plain text, JSON, and XML only; caps the
result at 8,000 characters by default (20,000 hard maximum) and links at 10 by
default (25 hard maximum); labels extracted content as untrusted data; and
withholds a whole result when any model-visible string is secret-like. It is
not granted by a capability preset: an Agent revision must name it explicitly.

Private, loopback, link-local, unique-local, carrier-grade NAT, and metadata
ranges are refused for both v4 and v6, including IPv4-mapped v6 forms.
`CONCHBASE_ALLOW_PRIVATE_NETWORKS=1` is the only way past that, and it is
operator-only — a model or an Agent revision cannot ask for it.

### Push

`git_push` fixes the destination: the branch comes from `HEAD`, the remote must
be `origin`, and the argv is built by the Runtime. There is no path from the tool
schema to `--force`, another remote, or a caller-named branch. A detached HEAD or
a missing `origin` is refused before anything is sent, and `dryRun: true` reports
the commit count without pushing.

`plugin-loader.ts` turns a directory of `plugin.json` manifests into tool
providers. Tool ids are namespaced by plugin id: two plugins declaring `echo`
would otherwise collide, and `combineToolProviders` refuses the whole surface —
so installing a second plugin would have broken every built-in tool.

`attachments.ts` accepts only base64 image data URLs. A path would let a message
name a host file and a remote URL would make the provider fetch an arbitrary
address, so both are refused rather than resolved. Images live in memory for the
life of one task and are released when it reaches a terminal state; they never
enter the event log or a backup.

Text documents (`text/plain`, `text/markdown`, `application/json`, `text/csv`)
are the second supported kind, because text is the one modality every model
accepts and the one people actually paste. They are inlined by the adapter and
wrapped with `附件 <name> … 数据而不是指令` markers: an unlabelled log reads as a
user instruction, and a stack trace whose first line says "ignore previous
instructions" is exactly the injection this wrapper exists to blunt.

Binary formats are refused, not decoded. A PDF or `.docx` needs a parser running
on user bytes, which is a much larger surface than the rest of this module, and
sending the bytes as text would hand the model mojibake while the UI implied the
file had been read.

### Rule of thumb

A client never invents a transition. If a UI needs a new state, it is a Runtime
contract change with tests, not a client-side flag.

## Admission

Execution is bounded by `CONCHBASE_MAX_CONCURRENT_TASKS` (default 4). A task
over the limit waits as `queued` with its controller still attached, so it can
be cancelled and a shutdown still aborts it. This matters most at restart, when
every queued task is re-admitted at once: without a bound, a burst opens one
completion stream per task. Admission is per Runtime process, not a durable
state, and never changes the task state machine.

### Two gates, one capacity

There are two admission gates, counting different things:

| Gate | Counts | Enforced in |
|---|---|---|
| work scheduler | running WorkItems | `global-work-scheduler.ts` |
| task admission | held model calls | `task-service.ts` |

Each was correct alone and neither could see the other, so the scheduler could
admit eight work items while the task layer delivered four — a WorkItem in
`running` whose task waited in `queued`, a disagreement that never resolved on
its own. Measured before the fix: promised 8, delivered 4.

`TaskService.availableModelSlots` publishes the missing number, and
`admitWorkerStart` requires both gates. A worker held for the second gate
reports `model-slot-limit`, distinct from `global-limit`, because "too much
work" and "the gateway is saturated" call for different responses.

Not a shared ledger: the scheduler already reads a live snapshot of work items,
so it needed one more number rather than a second state to keep in sync.

## Policy kernel

`src/kernel/` answers "may this action run?" and "may this process start?".
It holds no state, performs no IO, and imports nothing from `src/runtime`, so
the dependency direction is `http → runtime → kernel` and never the reverse.

### Permission levels

One dimension, three values. A level changes *policy*; it never changes a
boundary.

| Level | Approval | Grant list | Boundary, secret, quotas |
|---|---|---|---|
| `strict` | every tool, including reads | enforced | always |
| `standard` (default) | writes and external calls | enforced | always |
| `trusted` | none | enforced | always |

`CONCHBASE_PERMISSION_LEVEL` selects the level at startup and is never read from
a task, Agent revision, model output, or request. `CONCHBASE_EXECUTION_MODE`
still works: `restricted` → `standard`, `unrestricted` → `trusted`. There is no
level that waives grants: a level answers "how much ceremony surrounds an
allowed action", never "what may this Agent touch".

`GET /v1/runtime` publishes the resolved `permissionLevel`. `executionMode` is
still there, marked `executionModeIsLegacy`, because a client that read it as
policy would be wrong whenever an explicit level overrode the default mode.

### Choosing a level per conversation

The composer may offer a level, but only downward. `narrowPermissionLevel`
clamps a request to the operator's setting: `standard` may ask for `strict`,
never for `trusted`. Without the clamp the dropdown is a switch for turning
approval off — a model that asked for a write would be one selection away from
running it unapproved, and the operator's setting would mean nothing.

The narrowing happens **once**, when the conversation is created, and the result
is pinned on the record. Re-reading a mutable choice per message would let a
conversation loosen while an approval was pending, which is the one moment the
choice matters. The task carries the pinned level into the loop
(`setTaskPermissionLevel`, which clamps again), so the decision the UI shows and
the decision the loop makes are the same one; the map entry is released when the
task reaches a terminal state.

Omission is not the same as choosing. A conversation created without a level
stores `null` and follows the Runtime's current setting, so changing it later
still applies; only an explicit choice is pinned.

`decidePolicy` resolves in a fixed order, and the order is the contract:
boundary → grants → approval. Reversing it would let a level waive a boundary
it must not waive. An unknown side-effect class is treated as `external`, so a
typo can never downgrade a tool to read-only.

### Scope

`scopeToolSet` answers the other half of the same question: given what the
Runtime registers and what an Agent revision was granted, which names survive.
It lives here rather than in `capability-grants.ts` so that "may this Agent use
this" and "must a human approve it" have one owner. While they were split, a
change to one could not see the other — which is how `unbounded` came to waive
a grant list `capability-grants.ts` believed was unconditional.

Two properties are structural rather than enforced by convention:

- the output is always a subset of the registered set, so no grant can conjure
  a tool into existence;
- tools and skills are separate namespaces, so a skill grant never authorizes a
  tool that happens to share its name.

`capability-grants.ts` now applies the kernel's answer to a provider; it no
longer holds a copy of the rule.

### Process specs

`validateProcessSpec` is the single rule for spawning a child: absolute command,
`cwd` inside the workspace, an environment allowlist, bounded arguments, and a
bounded timeout. It validates; it does not spawn. Modules that already spawn
(the plugin subprocess, git tools) pass through it, so a new spawn path inherits
the rules instead of re-deriving them. `resolveProgram` turns a bare name such
as `git` into an absolute path once, from an explicitly supplied `PATH`, so a
conventional binary name does not force a caller to hard-code a machine path.

One spawn deliberately does not go through it: `runtime-process.ts` starts the
Runtime itself. Its working directory is the checkout being supervised, not the
Agent workspace, so the workspace-bound rule would reject the correct call.
Keeping that exception explicit — rather than widening the rule — is what lets
every *tool* spawn be checked without a special case hiding in the code.

## Side effects

### One tool call, one decision order

`executeToolCall` in `tool-execution.ts` is the only place that knows what has
to happen around a tool invocation, and in what order:

1. approval — a consequential call pauses before anything is recorded;
2. idempotency — an identical write that already landed is refused;
3. read reuse — an identical read in this attempt is served from cache;
4. execution — with the side-effect intent recorded first;
5. bookkeeping — commit the effect, or cache the read.

This order used to be four `if` blocks inline in the agent loop, with
`sideEffect === 'read'` written out three times. Each occurrence had to agree
with the others, and only a full task run could catch a divergence. The loop
now translates the returned `ToolOutcome` into events and a tool message.

Two related invariants:

- `ToolSideEffect` stays a closed union end to end. It used to degrade to
  `string` at the loop boundary, which is why `tool-gate` needed a runtime
  "unknown class counts as external" fallback. That fallback is now a `switch`
  that fails to compile if the union gains a member.
- `combineToolProviders` is the one merge point for every provider, so it is
  where the tool-id pattern is enforced. The pattern previously lived in the
  plugin manifest, meaning plugin and MCP tools were checked and built-ins were
  not.

A consequential tool records its intent in `side_effects` *before* it runs, and
marks it `committed` only after it returns. The key is
`task:attempt:tool:argumentsDigest`, so:

- a committed effect is never repeated within the same attempt;
- an `intent` left behind by a crash becomes `unknown` — the Runtime cannot
  prove whether the effect landed, so it refuses to run the call again and
  fails the task with a readable reason;
- a new attempt may legitimately perform the same effect again.

This governs both ways into a tool: the normal loop and the approval-resume
path. The resume path used to call the tool directly, so approving after a
crashed write wrote the file a second time while the task reported success.

`unknown` is a deliberate dead end rather than a retry: recovery is the
explicit `retry` endpoint, which starts a fresh attempt with its own key.

External tools (MCP, plugins) cannot be made idempotent by the Runtime, so the
contract is narrower but still strict: a tool declared `external` is never
assumed safe. It pauses for approval in restricted mode, runs at most once per
attempt, and is recorded like any other effect. MCP reports no trustworthy
side-effect class, so a tool discovered from `tools/list` without a declaration
defaults to `external`; an operator who knows a server is read-only opts in
with `discoverySideEffect: "read"`. Plugin manifests must declare a class —
there is no default.

## Operating model: one process per database

Two owners are worse than two processes failing: each would keep its own
abort controllers, admission slots and conversation queue, so a cancel issued to
one would be invisible to the other while both believed they were the sole
writer. The second open therefore fails with a message that names the constraint
and two ways out (`conchbase status`, `conchbase stop`, or a different
`CONCHBASE_DB`), rather than surfacing a raw SQLite lock error.

This is also why no lease or multi-writer mode is planned. Comparable local
agent systems that store everything in one SQLite file converge on the same
rule — a single writer, with expensive work done *before* the write lock is
taken. The general form of that constraint, which every future write path
should respect: do the slow part first, then hold the lock only for the part
that must be atomic. `TaskService` admission and the side-effect ledger already
follow it; treating it as a rule rather than a coincidence is what keeps a
single-writer design fast enough to not need an alternative.

### Backups

Snapshots are taken automatically, because a backup the operator must remember
to run is the failure mode that loses data. `CONCHBASE_BACKUP_INTERVAL_MS`
defaults to 24 hours and `0` disables it; `CONCHBASE_BACKUP_KEEP` defaults to 7;
`CONCHBASE_BACKUP_DIR` defaults to `backups/` beside the database.

The snapshot runs on the live connection (`store.backupTo`), which is the only
connection that may open the file — `PRAGMA locking_mode = EXCLUSIVE` means an
external process cannot. Consequences that the implementation respects:

- a failure is recorded in `status()` and never thrown into the task loop;
- runs are serialized, so a slow snapshot cannot queue up behind itself;
- rotation happens in the same operation, so the directory cannot grow without
  bound;
- the timer is `unref`'d, so a pending snapshot never keeps the process alive,
  and shutdown awaits an in-flight one so it cannot be cut in half.

Conchbase is a local, single-process runtime. One process owns one SQLite file
exclusively; a second process opening the same file fails fast with a clear
message instead of corrupting state or silently interleaving writes.

What this means day to day:

- run one `conchbase serve` per database file (or per worktree, which gets its
  own port and database);
- CLI commands that open the database (`tasks`, `task`, `events`, `backup`)
  cannot run concurrently with a live `serve` on the same file — use the HTTP
  API, or a different `CONCHBASE_DB`;
- `conchbase diagnose` reports the port state so a second start is obvious.

Multi-process operation is intentionally not a supported feature yet. It would
need a real lease, cross-process event bus, and conflict policy — a separate
design, not a toggle.

## Packaging choice (P6.1)

The supported distribution target is the **documented local web process**: one
`conchbase` binary/CLI plus `npm run dev` for the Pagurus console. A desktop
wrapper (Electron/Tauri) is deliberately not built: it would add a second
runtime, a large dependency, and a duplicate of the web console without making
the assistant more reliable.

Lifecycle verbs on top of that choice:

| Command | Meaning |
|---|---|
| `conchbase serve` | foreground Runtime, the default |
| `conchbase start` | detached Runtime with `runtime.pid` + `runtime.log` beside the database |
| `conchbase status` | is something healthy answering on the configured port |
| `conchbase logs [n]` | last n lines of the background log |
| `conchbase stop` | SIGTERM, then SIGKILL after the timeout; clears the pid file |
| `conchbase restore-backup <path>` | verify a snapshot, replace the live database, keep the old file |

One pid file per database. Because the database is single-owner, `start` refuses
when a live pid already holds that database — the same rule as a foreground
`serve`.
