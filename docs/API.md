# Runtime API status

The service listens on loopback. `CONCHBASE_PORT` selects the port; without it a
checkout derives one from its branch, so parallel worktrees never collide
(`4318` in the original clone, see
[`PAIRED_DEVELOPMENT.md`](PAIRED_DEVELOPMENT.md#ports-and-databases)). The
machine-readable source of truth for all routes is [`openapi.yaml`](openapi.yaml).
Conchbase owns this contract; Pagurus and other clients consume it.

The contract tests compare the documented fields against the field lists the
Runtime validates with for `AgentChatMessageRequest`, `CreateTaskRequest` (and
its `AgentReference` model override), `CreateToolRequest`,
`ToolCallProposal`, `ToolRequestDecisionRequest`, and
`ApplyConfigurationRequest`, `CreateScheduleRequest`, and
`UpdateScheduleRequest`. Adding a field to one of those request bodies without
documenting it fails `npm test`.

## Implemented routes

| Method and path | Behavior |
|---|---|
| `GET /v1/health` | Service health and API version `1`. |
| `GET /v1/runtime` | Runtime identity, version `1.0.0`, the effective `permissionLevel`, the configured `executionMode` (marked `executionModeIsLegacy`), and advertised capabilities including `durable-work-contract`. |
| `GET /v1/tool-catalog` | Additive versioned catalog (contract `3`) of registered tool ids, families, versions, side effects, and grant requirements. It never returns credentials, tool arguments, or prompts. |
| `GET /v1/models` | Chat model ids from the configured local Magpie gateway; `502` when the catalog is unavailable. |
| `GET /v1/model-catalog` | Provider-neutral model references with normalized capabilities; currently the `magpie` compatibility adapter; `502` when unavailable. |
| `GET /v1/agents` | Runtime-local Agent collection and current revisions. |
| `POST /v1/agents` | Validate model availability and create an Agent plus initial immutable revision; `201`. |
| `GET /v1/agents/{agentId}` | Read an Agent and all its revisions; `404` when absent. |
| `PATCH /v1/agents/{agentId}` | Append a profile revision using `expectedRevisionId`; stale edits return `409`. |
| `POST /v1/agents/{agentId}/duplicate` | Create a new Agent identity from a selected revision; `201`. |
| `POST /v1/agents/{agentId}/archive` | Soft archive; preserves tasks/revisions, clears default, and blocks new tasks. |
| `GET /v1/agents/{agentId}/revisions` | Read the immutable revision history. |
| `POST /v1/agents/{agentId}/revisions/apply` | Roll back by appending a new revision from history with optimistic concurrency. |
| `GET /v1/agents/capability-grants` | Audit every stored Agent revision's grants against the tools and skills this Runtime can actually register. |
| `GET /v1/agents/default` | Read the default Agent or `null`. |
| `PUT /v1/agents/default` | Set a non-archived default Agent or clear the default with `null`. |
| `POST /v1/tasks` | Accept either legacy `{ prompt, model? }` or Agent `{ prompt, agentId, modelOverride? }`; pin the active configuration and (for Agent tasks) Agent revision plus effective provider/model; create and start; `202`. |
| `GET /v1/tasks` | Persisted tasks and the active configuration revision id. |
| `GET /v1/tasks/{taskId}` | One persisted task; `404` when absent. |
| `POST /v1/tasks/{taskId}/cancel` | Request cancellation of an active task; `409` when it is not active. |
| `POST /v1/tasks/{taskId}/retry` | Start a new attempt from the original prompt and pinned configuration revision for a terminal task; `409` otherwise. |
| `POST /v1/tasks/{taskId}/approval` | Resolve one pending approval on a `waiting_approval` task with `approved` or `rejected`; `400` for any other decision. |
| `GET /v1/events?after=<eventId>` | Persisted events strictly after a known global event ID, plus the resulting cursor; `400` for an unknown cursor. |
| `GET /v1/configuration` | Active immutable configuration revision and versioned document. |
| `GET /v1/configuration/revisions` | Revision summaries, newest first, plus the active revision id. |
| `GET /v1/configuration/revisions/{revisionId}` | One immutable revision document; `404` when absent. |
| `POST /v1/configuration/validate` | Validate a complete candidate document without persisting it; `400` includes bounded `details`. |
| `POST /v1/configuration/apply` | Apply a complete document or roll back with `{ "rollbackTo": "cfg_..." }`; `404` for an unknown rollback id. |
| `POST /v1/tool-requests` | Create one normalized tool request ledger record for an eligible `schemaVersion: 2` task attempt; `201`, or `200` for exact replay. No tool is executed. |
| `GET /v1/tool-requests/{requestId}` | Read one durable tool request record; `404` when absent. |
| `POST /v1/tool-requests/{requestId}/approval` | Record one explicit `approved` or `rejected` decision; `201`, or `200` for exact replay, `409` for a conflicting decision. No tool is executed. |
| `POST /v1/provider-observations/tool-calls` | Normalize one bounded OpenAI Chat Completions-compatible non-streaming function tool call into a transient observation; `200`, including `observation: null` when no tool call is present. No state, ledger request, event, or tool execution. |
| `POST /v1/work/triggers` | Idempotently ingest one bounded fake/manual Trigger; `201` for a new Trigger, `200` for exact replay, `409` for a conflict. Creates one immutable Mandate and one open WorkItem per Thread, pins one planned Assignment, and records digest-only Outbox/DeliveryReceipt evidence. No model, tool, external write, or secret resolution. |
| `GET /v1/work/items` | List durable WorkItems and their current state. |
| `GET /v1/work/items/{workItemId}` | Read one WorkItem with its context-only Thread, immutable Mandate, planned Assignments, pending Outbox records, and observed DeliveryReceipts; `404` when absent. |
| `GET /v1/work/delivery-receipts` | List digest-only delivery evidence across durable WorkItems. |
| `POST /v1/work/delivery-receipts/{receiptId}/decision` | Record `accepted` or `rejected` on an observed receipt; `409` after a decision. |
| `POST /v1/work/assignments/{assignmentId}/reconcile` | Resolve an interrupted assignment as `succeeded` or `failed`; `409` for other states. |
| `POST /v1/work/items/{workItemId}/start` | Start or resume a WorkItem from its exact expected state. |
| `POST /v1/work/items/{workItemId}/stop` | Stop a running or paused WorkItem. |
| `POST /v1/work/items/{workItemId}/complete` | Complete a running WorkItem and mark bounded evidence delivered/accepted. |
| `GET /v1/work/events` | Read bounded durable work, Source, capability, pairing, token, and SecretHandle evidence events. |
| `GET /v1/auth/pairings` | List pairing sessions; values are challenge digests and metadata only. |
| `POST /v1/auth/pairings` | Create a pending pairing session; `201`. |
| `POST /v1/auth/pairings/approve` | Approve a pairing by exact challenge digest; `409` on mismatch. |
| `POST /v1/auth/pairings/{pairingId}/revoke` | Revoke a pairing and its tokens. |
| `GET /v1/auth/tokens` | List token records; only digests and metadata are returned. |
| `POST /v1/auth/tokens` | Register a token digest for an approved pairing; `201`. |
| `POST /v1/auth/tokens/{tokenId}/revoke` | Revoke one token record. |
| `GET /v1/sources/local/events` | List bounded local Source evidence. |
| `POST /v1/sources/local/events` | Ingest a deterministic `allow`/`deny` Source event; allowed events may start matching work. |
| `GET /v1/capabilities` | List bounded capability directory records. |
| `POST /v1/capabilities` | Upsert one `mcp`, `skill`, `plugin`, or `secret-handle` directory record; `201`. Records do not grant execution. |
| `GET /v1/secret-handles` | List digest-only handle metadata; no value, cipher, IV, or tag is returned. |
| `POST /v1/secret-handles` | Register one write-only value; `201`. |
| `POST /v1/secret-handles/{handleId}/rotate` | Rotate to another one-shot value and increment `secretVersion`. |
| `POST /v1/secret-handles/{handleId}/status` | Set `active` or `disabled`. |
| `POST /v1/secret-handles/{handleId}/use` | Invoke the runtime-owned fixed adapter with pinned identities; returns a digest-only `injected`/`denied` receipt. |
| `GET /v1/secret-handles/use-receipts` | List digest-only use receipts. |
| `GET /v1/organization/session` | Read published primary session facts; `1.1.0` additive organization contract, no raw transcript or private state. |
| `POST /v1/organization/session/intents` | Submit one bounded natural-language intent with an idempotency key; `202`, exact replay, or `409` for a conflicting body. |
| `GET /v1/organization/projects` | List published projects. |
| `GET /v1/organization/projects/{projectId}` | Read one published project; `404` when absent. |
| `GET /v1/organization/projects/{projectId}/threads` | Read ordered published project facts, not a second user conversation. |
| `GET /v1/organization/agents/proposals` | List digest-only dynamic-Agent audit proposals. |
| `GET /v1/organization/agents/proposals/{proposalId}` | Read one digest-only proposal. |
| `GET /v1/organization/delegations` | List published delegation authority records. |
| `GET /v1/organization/delegations/{delegationId}` | Read one published delegation. |
| `GET /v1/organization/work-items` | List organization views of durable work items. |
| `GET /v1/organization/work-items/{workItemId}` | Read one organization work-item view. |
| `GET /v1/organization/reports` | List structured organization reports. |
| `GET /v1/organization/reports/{reportId}` | Read one structured report. |
| `GET /v1/organization/attention` | List AttentionRequests with published `expectedVersion`. |
| `GET /v1/organization/attention/{attentionId}` | Read one AttentionRequest. |
| `POST /v1/organization/attention/{attentionId}/answer` | Answer an open request using its published `expectedVersion`; stale versions return `409`. |
| `POST /v1/organization/attention/{attentionId}/withdraw` | Withdraw an open request using its published `expectedVersion`; stale versions return `409`. |
| `GET /v1/organization/events?after=<eventId>&limit=<n>` | Read immutable organization events in strict ascending sequence, default limit `100`, maximum `1000`; unknown cursors return `400`. |
| `GET /v1/organization/conversation?limit=<n>` | Read the bounded ordered primary-conversation projection; `1.4.0` additive contract, no raw transcript or private state. |
| `GET /v1/organization/conversation/messages?after=<messageId>&limit=<n>` | Read published primary-conversation messages with bounded cursors; `1.4.0` additive contract. |
| `GET /v1/agent-chat/agents` | List configured Agents for direct Agent Chat; `1.5.0` additive contract. |
| `POST /v1/agent-chat/conversations` | Create a direct Agent Chat conversation pinned to a selected Agent revision and optional provider-neutral model override; `201`. |
| `GET /v1/agent-chat/conversations/{conversationId}` | Read one Agent Chat conversation with bounded user, assistant, pending, and terminal state. |
| `POST /v1/agent-chat/conversations/{conversationId}/messages` | Send one bounded user message and start a real Agent-backed model task; `202`. Optional `reasoningEffort` overrides the conversation's level for that turn and becomes the new default; optional `modelOverride` switches the model for this and later turns; `attachments` carry images or text documents. An unpublished level or unknown model is refused with `400` before anything is written. |
| `POST /v1/agent-chat/conversations/{conversationId}/approval` | Resolve the conversation's pending tool approval; the decision is applied to the waiting task. |
| `POST /v1/agent-chat/conversations/{conversationId}/cancel` | Stop the running turn, or drop a turn that is still queued; `409` when nothing is running. |
| `GET /v1/agent-chat/conversations/{conversationId}/events` | Server-Sent Events projection of one conversation; see the Agent Chat `1.8.0` notes below. |
| `GET /v1/schedules` | List recurring Agent tasks ordered by next firing. |
| `POST /v1/schedules` | Create a schedule (`name`, `agentId`, `prompt`, `intervalMs`, optional `enabled`/`startAt`); `201`. The Agent must exist now. |
| `GET /v1/schedules/{scheduleId}` | Read one schedule; `404` when absent. |
| `PATCH /v1/schedules/{scheduleId}` | Enable or disable a schedule. |
| `DELETE /v1/schedules/{scheduleId}` | Remove a schedule. Tasks it already created are unaffected. |
| `GET /v1/memory` | Read reviewable memory entries filtered by scope; bounded `limit` up to 200. |
| `DELETE /v1/memory/{memoryId}` | Retract one memory entry; `404` when absent. This is the only client-side mutation — there is no write route. |
| `GET /v1/operations/data` | Report the database path, size, existence, and schema version. Never its contents. |
| `POST /v1/operations/backup` | Write one consistent snapshot to a caller-named absolute path outside the live database. |
| `GET /v1/operations/diagnostics` | Run the same bounded checks as `conchbase diagnose`. |
| `GET /v1/operations/support-bundle` | Return a copyable support bundle that excludes secrets, prompts, and private file contents. |
| `GET /v1/execution/health` | Read controlled-execution `1.2.0` availability and exact published paths. |
| `GET /v1/execution/capabilities` | List published capability facts; recorded data never grants execution. |
| `GET /v1/execution/grants` | List explicit Runtime-owned grants. |
| `POST /v1/execution/grants` | Create one explicit grant bound to Agent/Delegation/WorkItem/Assignment/policy identity. |
| `POST /v1/execution/grants/{grantId}/revoke` | Revoke an active grant using its published expected version. |
| `POST /v1/execution/requests` | Create a bounded pending request under an active grant. |
| `GET /v1/execution/requests/{requestId}` | Read one published request. |
| `POST /v1/execution/requests/{requestId}/decide` | Approve and fake-execute, or reject, a pending request. |
| `GET /v1/execution/events?after=<eventId>&limit=<n>` | Read bounded deterministic execution audit events. |
| `GET /v1/execution/run-health` | Read isolated execution `1.3.0` availability and exact run paths. |
| `GET /v1/execution/adapters` | List published isolated local executor adapters. |
| `GET /v1/execution/runs` | List durable isolated execution runs. |
| `POST /v1/execution/runs` | Create a queued run from an approved request and active grant. |
| `GET /v1/execution/runs/{runId}` | Read one durable run. |
| `POST /v1/execution/runs/{runId}/start` | Start a queued run in an isolated local child process. |
| `POST /v1/execution/runs/{runId}/cancel` | Cancel a queued run with its published expected version. |
| `POST /v1/execution/runs/{runId}/recover` | Recover an interrupted or failed run for a fresh bounded attempt. |
| `GET /v1/execution/runs/{runId}/events` | Read bounded audit events for one run. |

An Agent profile is a versioned resource with bounded name, instructions, and `{ providerId, modelId }` default model reference. It contains no credential, provider URL, or permission. It may carry `grantedCapabilities`, which only ever *narrow* the Runtime's registered tools and skills — a grant cannot create a capability, and an Agent without grants sees none. The first Agent becomes default; there is no implicit default selection for task creation. Profile edits and history apply use `expectedRevisionId`; rollback appends a revision. Archiving is soft and irreversible in the current API, preserves history, and prevents new tasks. Existing tasks, including retries, stay bound to their pinned revision.

A task has a stable ID, its original prompt, selected model id, pinned configuration revision, current state, attempt number, final output, current `partialOutput`, and error. Agent tasks also expose `agentId`, `agentRevisionId`, `providerId`, and `modelId`; the queued event carries the same identity. `model` and `modelOverride` cannot be combined with Agent mode; `modelOverride` cannot be sent without `agentId`. Agent tasks use a bounded Agent loop through their pinned provider/model even if the active runtime configuration is v2, and may call tools across several turns. Legacy tasks keep their old global v1/v2 dispatch and request shape. `partialOutput` is visible while a v1 model task is `running` or `cancelling` and is null in terminal states; final `output` remains authoritative. States include `queued`, `running`, `cancelling`, `succeeded`, `failed`, `cancelled`, and `interrupted`. A restart changes persisted nonterminal states to `interrupted`; retry creates a visible new attempt.

Agent Chat `1.9.0` adds per-turn `reasoningEffort`, a mid-conversation `modelOverride`, and per-message `modelReference`, and publishes `reasoningLevels` in the model catalogue. The effort vocabulary is no longer a fixed `low|medium|high`: a model's catalogue entry lists every level it accepts (`none`, `xhigh`, `max`, `ultra` and others appear today, and different models accept different subsets), and a conversation reports `reasoningEffort: null` when its model publishes no levels. A level is accepted only when the model publishes it, checked at conversation creation and again per turn, so a stored level never reaches a model that has stopped accepting it. A conversation may change model between turns: `modelOverride` on a message is validated before anything is appended, re-resolves the effort against the new model's published levels, and applies to this and later turns. Because of that switch, every assistant message records `modelReference` as `<providerId>:<modelId>`, captured when its turn started; it is `null` for a reply no model wrote and for messages stored before the field existed, and a later switch never rewrites an earlier answer's attribution. `Agent Chat 1.8.0` added `GET /v1/agent-chat/conversations/{conversationId}/events` as a Server-Sent Events projection. The first frame is a `snapshot` with the full bounded conversation; later `message` frames carry a complete published assistant message and the Runtime event id. Clients can resume with `Last-Event-ID` or `?after=<eventId>`; an unknown or foreign cursor returns `400` before the stream starts. Replay is bounded to 500 events, a `health` frame is sent every 15 seconds, slow clients above 1 MB of buffered output are disconnected, at most 32 streams may be open per process, and no frame contains tool arguments, file contents, provider reasoning, or private paths. Polling `GET /v1/agent-chat/conversations/{conversationId}` remains supported as the compatibility transport; approval stays on `POST .../approval`. SSE is available on loopback. With authenticated non-loopback binding, `EventSource` cannot send the required bearer token, so clients must use polling until a paired cookie or stream-ticket flow is accepted; a token is never accepted in the query string.

Attachments on a message are either an image as a `data:image/...` URL or a UTF-8 text document, never a host path or a remote URL. They are bounded before the turn is accepted (4 per message, 8 MB decoded per image, 192 KiB per text document, 512 KiB of text in total) and refused with `400` when malformed, so a bad attachment leaves the transcript untouched. A queued turn and a Boss conversation refuse attachments with `409` rather than accepting bytes neither path can carry.

Events use stable IDs and a global monotonic `sequence`. Each event records its task, type, resulting state, pinned configuration revision, attempt, and a bounded `data` object. `task.output_delta.data` contains `delta`, zero-based per-attempt `index`, and accumulated `outputLength`. Composition events carry `compositionDocumentId`, `compositionNodeId`, `nodeIndex`, `nodeCount`, `completedNodeCount`, and `terminalNodeIds` as documented in `docs/openapi.yaml` and the published API contract. Public tool ledger events carry `toolRequestId`, `configurationRevisionId`, `attempt`, `compositionDocumentId`, `compositionNodeId`, `toolName`, `argumentsDigest`, `idempotencyKey`, `status`, and decision-only `decision`, `approvalId`, and `reasonDigest` fields. They do not transition task state and never claim execution. `/v1/events` polling remains the general transport for task events; Agent Chat adds a bounded SSE projection of its own conversation. Cross-process event fan-out is not implemented, because the database has a single owner.

Errors use `{ "error": "message" }` with documented status codes. Validation errors return `400`; missing resources return `404`; conflicting task or Agent operations return `409`; model-catalog failures return `502`; an unconfigured task service returns `503`.

Configuration documents use `schemaVersion: 1` or `schemaVersion: 2`. Both require bounded opaque references for Skills, policies, MCP servers, plugins, secret references, and metadata. `schemaVersion: 2` also requires a topology-neutral `composition` section with user-authored nodes, links, entry node ids, and metadata; terminal node ids and `cmp_` identity are derived by the runtime. All sections and `metadata` are required; use empty arrays or an empty object when a section is unused. `source: url` and absolute URL labels are not accepted. Documents are data, not installed capabilities or grants. A validation error returns `{ "error": "...", "details": [{ "path": "...", "reason": "..." }] }`. Applying a document creates a content-addressed immutable revision if its content is new; a no-op returns `changed: false`. Rolling back changes the active pointer without deleting history. Already-created tasks keep their pinned revision; new tasks use the active revision. A v1 task uses one streaming model turn; a v2 task uses the deterministic composition executor and makes no model call. See the configuration validators and published API contract.

Tool request documents are provider-neutral data. A request includes `taskId`, `attempt`, `compositionNodeId`, and `toolCall` with a bounded `toolName` and scalar `arguments`. The runtime requires a v2 task in `queued`, `running`, or `waiting_approval`, derives `cmp_` identity and the pinned configuration revision, validates the node, stores an arguments digest and a composition-scoped idempotency key, and returns a pending record. An approval includes only `decision` and a bounded `reason`; the runtime stores a reason digest. Exact replay returns the same record without adding events; a conflicting decision returns `409`. See the tool-request validators and routes.

Provider observation documents are transient, untrusted normalization inputs. A request has `version: 1`, `provider: 'openai-chat-completions'`, and one bounded plain-JSON `payload`. The route returns a `version: 1` observation with `providerToolCallId`, a normalized `toolCall`, and an `argumentsDigest`, or `null` for a no-tool-call response. It rejects unsupported providers, raw envelope fields, secret-like or absolute-URL data, streaming deltas, mixed answers, multiple calls, and malformed shapes with bounded `details`. A client that wants a durable ledger record must explicitly submit the normalized `toolCall` to `POST /v1/tool-requests` with task, attempt, and composition node identity. See the provider observation validators and route.

`npm run probe:provider` checks a configured loopback endpoint with the
Runtime's own catalog and streaming adapters. It uses
`CONCHBASE_PROVIDER_ENDPOINTS` for `openai-compatible` (or
`CONCHBASE_MAGPIE_URL` for the default provider), prints model count, stream
latency, and the classified `validation` failure for an unknown model, and
redacts token-shaped values from every line. Missing configuration exits `2`;
a failed live contract check exits `1`. The full catalog/stream/failure path is
covered in-process with an injected fetch, so tests do not need a real gateway.
The same catalog/stream/failure path also runs against a temporary loopback
HTTP server, so SSE framing and request routing are covered over a real socket
without a real provider credential.

Durable work documents are deterministic, topology-neutral state from the Runtime work contract. A Trigger request contains bounded `source`, `trigger`, `mandate`, provider-neutral `model`, and pinned revision ids; all digests are `sha256:<64 lowercase hex>`. `POST /v1/work/triggers` parses its raw `application/json` body and delegates exact shape validation to the pure domain contract, so top-level or nested unknown fields, malformed JSON, and unsupported shape changes return `400` before persistence. The `trigger.triggerId` is stored as `sourceEventId`, while the Runtime derives an opaque `trg_` id. An exact replay returns the stored envelope without new rows or events. A later Trigger with the same `threadKey` must carry the same Mandate and Assignment proposal; it adds context to the Thread but creates no second WorkItem, Mandate, Assignment, Outbox record, or DeliveryReceipt. A changed proposal returns `409`. Version-2 WorkItem, Assignment, Outbox, and DeliveryReceipt states have widened enums; all evidence remains digest-only and is not proof of an external write. The runtime advertises `durable-work-contract`, `authenticated-pairing`, `asynchronous-work-control`, `local-source-policy`, `capability-directory`, and `write-only-secret-handles`; clients must gate features on those capabilities. The Runtime adds start/stop/complete, recovery, delivery decisions, local Source events, capability records, and write-only SecretHandle routes.

## Boundaries

- The API defaults to loopback-only. Remote binding requires explicit authenticated pairing and an approved token digest.
- Legacy model ids come from the user's Magpie catalog. Agent profiles and the new model catalog use provider-neutral references; only the `magpie` adapter is currently registered. No model credentials enter Agent documents or API responses.
- A `schemaVersion: 1` task performs one streaming text completion. Reasoning text is ignored and model-requested tools are rejected, not executed.
- The provider parser is wired into the transient observation route. A whole message-shaped tool call becomes a transient observation; streaming deltas and unsupported shapes remain rejected. No observation creates a ledger request, task transition, event, or execution permission.
- A legacy `schemaVersion: 2` task performs bounded deterministic graph traversal. It makes no model call and executes no model-requested or real host tool. Agent-backed tasks use a single model turn and do not implicitly execute the global composition graph.
- There is no public arbitrary tool execution route, real MCP/Skill/plugin lifecycle, model-driven composition, or dedicated composition management route. The executing path is the Agent loop and Agent Chat; their approval routes are `POST /v1/tasks/{taskId}/approval` and `POST /v1/agent-chat/conversations/{conversationId}/approval`. The separate `POST /v1/tool-requests/{requestId}/approval` route is a ledger record only and never executes.
- Configuration document routes do not install, enable, grant, resolve secrets, load code, or execute tools.
- Tool request and approval routes do not execute tools, transition task state, load code, resolve secrets, or grant capabilities.
- Work and platform routes do not call a model, execute a host tool, perform an external write, expose a generic secret resolver, read a private file from a client, define a canonical topology, or reinterpret the phase-1 `Task` resource. A submitted SecretHandle value is sealed with a process-scoped key and is exposed only to one runtime-owned fixed adapter; restart invalidates old sealed values.
- The additive `1.1.0` organization contract publishes only Runtime-owned facts. Intents are bounded, idempotent text submissions; the Runtime may use a deterministic or OpenAI-compatible structured parser, then validates all proposed actions, creates real Agent revisions, starts durable work, commits structured reports/Attention, and returns `202` while clients read published state. Clients cannot submit lifecycle commands, inspect drafts or raw transcripts, compute authority locally, or read private files/database state.
- The additive `1.2.0` controlled-execution contract adds explicit grants, pending requests, approval/rejection, deterministic fake execution, revocation, and bounded audit. It does not install MCP servers, load Skills/plugins, execute host tools, write external systems, or expose plaintext secrets. Capability records are data; only an active explicit grant plus an approved request can reach the fake executor.
- The additive `1.3.0` isolated execution contract adds a Runtime-owned fixed Node child-process executor, closed deterministic operations, durable run state, explicit start/cancel/recover, restart interruption, and digest-only run audit. It performs no file, network, credential, package, shell, or external write operation.
- The additive `1.4.0` primary-conversation contract publishes a deterministic read model over Runtime-owned organization facts. It includes bounded user messages, Boss acknowledgements, worker activity, structured reports, Attention, and task status. It is not a durable writeable chat table, raw model transcript, draft stream, multi-session chat, or generic secret resolver.
- The additive `1.5.0` Agent Chat contract is a separate direct-conversation module. It reuses configured Agent identities, immutable revisions, and Agent-backed tasks; model, provider, credential, routing, and app-key configuration remain in the user's Magpie/OpenAI-compatible gateway. Conversation creation accepts an optional provider-neutral `modelOverride` that must be configured and present in that provider's catalog, and pins it for the conversation, including the Boss Agent's conversational model. The Runtime-owned Boss Agent uses the same protocol endpoint for natural replies and may propose organization actions, but `BossModeService` validates and commits them; pure chat performs no organization write. It does not publish raw provider envelopes, private paths, or SecretHandle plaintext.

> The local-first Runtime contract keeps execution and private state authoritative. Write-only SecretHandle values are sealed at rest with a process-scoped AES-256-GCM key, exposed only to one runtime-owned fixed adapter, and never returned, logged, or sent to a model, client, event, or UI. Restart invalidates previously sealed values; cross-process key sources, real external adapters, executors, Sources, external writes, and tools remain future roadmap work.
