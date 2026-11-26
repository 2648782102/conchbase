import path from 'node:path';
import { isPermissionLevel, type PermissionLevel } from '../kernel/policy.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const LOOPBACK_URL_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export const EXECUTION_MODES = Object.freeze(['restricted', 'unrestricted'] as const);
export type ExecutionMode = typeof EXECUTION_MODES[number];

export interface LoopBudget {
  readonly maxIterations: number;
  readonly maxToolCallsPerTurn: number;
  readonly deadlineMs: number;
}

const LOOP_BUDGET_LIMITS = Object.freeze({
  maxIterations: { fallback: 12, min: 1, max: 64 },
  maxToolCallsPerTurn: { fallback: 4, min: 1, max: 16 },
  deadlineMs: { fallback: 120_000, min: 1_000, max: 1_800_000 },
});

function boundedInteger(
  raw: string | undefined,
  name: string,
  limits: { fallback: number; min: number; max: number },
): number {
  if (raw === undefined) return limits.fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer between ${limits.min} and ${limits.max}.`);
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < limits.min || value > limits.max) {
    throw new Error(`${name} must be an integer between ${limits.min} and ${limits.max}.`);
  }
  return value;
}

/** Validates a loopback URL used to reach a local model gateway. */
function requireLoopbackUrl(raw: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${name} must be a loopback HTTP URL.`);
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !LOOPBACK_URL_HOSTS.has(parsed.hostname.replace(/^\[|\]$/g, ''))
    || parsed.username !== ''
    || parsed.password !== ''
  ) {
    throw new Error(`${name} must be a loopback HTTP URL.`);
  }
  return raw;
}

/**
 * Reads `CONCHBASE_PROVIDER_ENDPOINTS` — a JSON object of provider id to
 * `{ baseUrl, appKey? }`.
 *
 * Ids must already be registered, so a typo cannot create a phantom provider
 * that silently never receives traffic. Every URL must be loopback for the same
 * reason Magpie's must be: this product does not yet support remote gateways.
 */
function parseProviderEndpoints(
  env: NodeJS.ProcessEnv,
): Readonly<Record<string, { readonly baseUrl: string; readonly appKey?: string }>> | undefined {
  const raw = env.CONCHBASE_PROVIDER_ENDPOINTS;
  if (raw === undefined || raw.trim().length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('CONCHBASE_PROVIDER_ENDPOINTS must be a JSON object.');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('CONCHBASE_PROVIDER_ENDPOINTS must be a JSON object.');
  }
  const entries: Record<string, { readonly baseUrl: string; readonly appKey?: string }> = {};
  for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
    // Shape only. Whether an id is a registered provider is a Runtime question,
    // answered by `provider-registry`; validating it here made the config layer
    // depend on `src/runtime`, so the dependency now points one way only. An
    // unknown id is inert at resolve time and is rejected with a clear message.
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) {
      throw new Error(`CONCHBASE_PROVIDER_ENDPOINTS names an invalid provider id '${id}'.`);
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`CONCHBASE_PROVIDER_ENDPOINTS['${id}'] must be an object.`);
    }
    const record = value as Record<string, unknown>;
    if (typeof record.baseUrl !== 'string' || record.baseUrl.length === 0) {
      throw new Error(`CONCHBASE_PROVIDER_ENDPOINTS['${id}'].baseUrl is required.`);
    }
    if (record.appKey !== undefined && (typeof record.appKey !== 'string' || record.appKey.length === 0)) {
      throw new Error(`CONCHBASE_PROVIDER_ENDPOINTS['${id}'].appKey must be a non-empty string.`);
    }
    entries[id] = Object.freeze({
      baseUrl: requireLoopbackUrl(record.baseUrl, `CONCHBASE_PROVIDER_ENDPOINTS['${id}'].baseUrl`),
      ...(typeof record.appKey === 'string' ? { appKey: record.appKey } : {}),
    });
  }
  return Object.freeze(entries);
}


interface OperatorTestCommand {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}

const ALLOWED_TEST_COMMANDS = new Set(['npm', 'node', 'git']);
const FORBIDDEN_TEST_ARGS = /^-{0,2}(?:eval|e|exec|shell|sh|bash|cmd|c)$/i;

function parseOperatorTestCommands(raw: string | undefined, workspaceRoot: string): readonly OperatorTestCommand[] {
  if (raw === undefined || raw.trim().length === 0) return Object.freeze([]);
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('CONCHBASE_TEST_COMMANDS must be a JSON array.');
  }
  if (!Array.isArray(value) || value.length > 8) {
    throw new Error('CONCHBASE_TEST_COMMANDS must be an array of at most 8 entries.');
  }
  const ids = new Set<string>();
  return Object.freeze(value.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error('test command must be an object.');
    }
    const record = entry as Record<string, unknown>;
    const allowed = new Set(['id', 'command', 'args', 'cwd', 'timeoutMs']);
    const unknown = Object.keys(record).filter((key) => !allowed.has(key));
    if (unknown.length > 0) throw new Error(`unknown test command fields: ${unknown.join(', ')}`);
    const id = boundedOperatorString(record.id, 'id', 80);
    if (ids.has(id)) throw new Error(`duplicate test command id: ${id}`);
    ids.add(id);
    const command = boundedOperatorString(record.command, 'command', 40);
    if (!ALLOWED_TEST_COMMANDS.has(command)) throw new Error(`command ${command} is not allowlisted.`);
    const rawArgs = record.args ?? [];
    if (!Array.isArray(rawArgs) || rawArgs.length > 16) throw new Error('args must be a bounded array.');
    const args = rawArgs.map((arg) => {
      const text = boundedOperatorString(arg, 'argument', 200);
      if (FORBIDDEN_TEST_ARGS.test(text)) throw new Error(`argument ${text} is forbidden.`);
      return text;
    });
    const cwd = path.resolve(workspaceRoot, boundedOperatorString(record.cwd ?? '.', 'cwd', 500));
    if (cwd !== workspaceRoot && !cwd.startsWith(`${workspaceRoot}${path.sep}`)) {
      throw new Error('cwd must stay inside the workspace.');
    }
    const timeoutMs = record.timeoutMs === undefined ? 30_000 : record.timeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
      throw new Error('timeoutMs must be between 1000 and 120000.');
    }
    return Object.freeze({ id, command, args: Object.freeze(args), cwd, timeoutMs });
  }));
}

function boundedOperatorString(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new Error(`${label} must be a non-empty string of at most ${max} characters.`);
  }
  const text = value.trim();
  if (/(?:sk-[A-Za-z0-9_-]{2,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|\b(?:password|api[\s_-]?key|token|secret)\b\s*[:=]\s*\S+)/i.test(text)) {
    throw new Error(`${label} contains secret-like content.`);
  }
  return text;
}

function parsePdfExtractor(
  executable: string | undefined,
  argsJson: string | undefined,
): { readonly executable: string; readonly args: readonly string[] } | undefined {
  if (executable === undefined || executable.trim().length === 0) return undefined;
  const exe = executable.trim();
  if (exe.length > 500) throw new Error('CONCHBASE_PDF_EXTRACTOR must be a bounded path.');
  let args: unknown = ['-layout', '{{pdf}}', '-'];
  if (argsJson !== undefined && argsJson.trim().length > 0) {
    try { args = JSON.parse(argsJson); } catch { throw new Error('CONCHBASE_PDF_EXTRACTOR_ARGS must be a JSON array.'); }
  }
  if (!Array.isArray(args) || args.length > 8 || args.some((arg) => typeof arg !== 'string' || arg.length > 300)) {
    throw new Error('CONCHBASE_PDF_EXTRACTOR_ARGS must be an array of at most 8 bounded strings.');
  }
  if (!args.some((arg) => arg === '{{pdf}}' || arg === '{{out}}')) {
    throw new Error('CONCHBASE_PDF_EXTRACTOR_ARGS must reference {{pdf}} or {{out}}.');
  }
  return Object.freeze({ executable: exe, args: Object.freeze(args as string[]) });
}

export interface RuntimeConfig {
  host: string;
  port: number;
  databasePath: string;
  magpieBaseUrl: string;
  magpieAppKey?: string;
  /**
   * Endpoints for registered non-default providers, keyed by provider id.
   *
   * Absent means the provider is registered but not reachable: the Runtime
   * reports that clearly rather than routing it to Magpie.
   */
  providerEndpoints?: Readonly<Record<string, { readonly baseUrl: string; readonly appKey?: string }>>;
  defaultModel: string;
  organizationIntentModel?: string;
  bossModel?: string;
  mcpConfigPath?: string;
  skillsDirectory?: string;
  /**
   * Directory of installed plugins, one subdirectory per plugin.
   *
   * Data only: a manifest declares tools and their side-effect class. An Agent
   * still needs the grant, and a consequential tool still needs approval.
   */
  pluginsDirectory?: string;
  allowToolWrites?: boolean;
  /**
   * Read-only git tools. Opt-in because they execute a subprocess;
   * every other built-in tool is a filesystem call.
   */
  enableGitTools?: boolean;
  /**
   * Outbound HTTP tool, off unless explicitly enabled.
   *
   * Opt-in like git: it is the only tool whose effects leave this machine.
   */
  enableHttpTools?: boolean;
  /** Bounded document-reading tools, off unless explicitly enabled. */
  /** Web search tools, off unless explicitly enabled. */
  enableSearchTools?: boolean;
  enableDocumentTools?: boolean;
  /** Pass workspace images to the vision model through `image_read`. */
  enableImageTools?: boolean;
  /** Optional fixed argv for a local PDF text extractor. */
  pdfExtractor?: { readonly executable: string; readonly args: readonly string[] };
  /** Local calendar/reminder tools, off unless explicitly enabled. */
  enableLocalTimeTools?: boolean;
  /** Local mail/message draft tools, off unless explicitly enabled. */
  enableLocalDraftsTools?: boolean;
  /** Directory that receives sent drafts when no mail provider is configured. */
  draftOutboxDirectory?: string;
  /** Personal knowledge tools, off unless explicitly enabled. */
  enableKnowledgeTools?: boolean;
  /** Bounded developer workflow tools, off unless explicitly enabled. */
  enableDeveloperTools?: boolean;
  /** Local device tools, off unless explicitly enabled. */
  enableDeviceTools?: boolean;
  testCommands?: readonly {
    readonly id: string; readonly command: string; readonly args: readonly string[];
    readonly cwd: string; readonly timeoutMs: number;
  }[];
  /**
   * Loopback search backend used by the opt-in `web_search` tool.
   *
   * The URL is operator configuration only: a model supplies a query, never a
   * target, headers, credentials, or provider parameters.
   */
  searchUrl?: string;
  /**
   * Whether the HTTP tool may reach private, loopback, and link-local hosts.
   *
   * Operator-only and independent of `enableHttpTools`. Enabling the tool never
   * disables the SSRF boundary; this flag does, deliberately and visibly.
   */
  allowPrivateNetworks?: boolean;
  /**
   * The only directory tool calls may read or write. Defaults to the process
   * working directory, which is convenient for development and dangerous for
   * writes: a model that runs `workspace_write` would otherwise be able to
   * overwrite the repository the Runtime itself lives in.
   */
  workspaceRoot: string;
  executionMode: ExecutionMode;
  /**
   * How much this Runtime trusts its Agents.
   *
   * Resolved once at startup from the operator's environment and never read
   * from a task, Agent revision, model output, or API request. `executionMode`
   * remains for compatibility; this is the value the policy kernel consumes.
   */
  permissionLevel?: PermissionLevel;
  loopBudget: LoopBudget;
  /** Worker loop iterations per cooperative slice. 0 disables yielding. */
  workerSliceIterations: number;
  /**
   * How long a project may receive no observable activity before the
   * Runtime closes it. Operator configuration only: a model, task, or client
   * can never change the retention policy.
   */
  projectIdleMs: number;
  /** Non-preemptive global work capacity. */
  globalActiveWork: number;
  perProjectActiveWork: number;
  /**
   * How many Agent-backed tasks may hold a provider call at once.
   *
   * Separate from `globalActiveWork`, which governs organization work items: a
   * burst of queued tasks (for example after a restart) would otherwise open
   * one completion stream per task and exhaust the gateway.
   */
  maxConcurrentTasks?: number;
  /**
   * Operator ceiling on prompt tokens, overriding what the model reports.
   *
   * Bounds cost on a very large model and makes summarisation reachable in
   * development. Never read from a task, Agent, model output, or request.
   */
  contextTokens?: number;
  /**
   * Automatic snapshotting of the database.
   *
   * On by default because the alternative — an operator who remembers to run
   * `conchbase backup` — is the failure mode that loses data. A short interval
   * is clamped by the scheduler; 0 disables it entirely.
   */
  backupIntervalMs?: number;
  backupKeep?: number;
  backupDirectory?: string;
  allowAuthenticatedRemoteBinding: boolean;
  authTokenDigest?: string;
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const host = env.CONCHBASE_HOST ?? '127.0.0.1';
  const portValue = env.CONCHBASE_PORT ?? '4318';
  const port = Number(portValue);
  const allowAuthenticatedRemoteBinding = env.CONCHBASE_ALLOW_AUTHENTICATED_REMOTE_BINDING === '1';
  const authTokenDigest = env.CONCHBASE_AUTH_TOKEN_DIGEST;

  if (!LOOPBACK_HOSTS.has(host) && !allowAuthenticatedRemoteBinding) {
    throw new Error('This runtime only supports loopback binding until authenticated pairing is enabled.');
  }
  if (!LOOPBACK_HOSTS.has(host) && !authTokenDigest) {
    throw new Error('Authenticated remote binding requires CONCHBASE_AUTH_TOKEN_DIGEST.');
  }
  if (authTokenDigest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(authTokenDigest)) {
    throw new Error('CONCHBASE_AUTH_TOKEN_DIGEST must be sha256:<64 lowercase hex>.');
  }

  if (!/^\d+$/.test(portValue) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('CONCHBASE_PORT must be an integer between 1 and 65535.');
  }

  const magpieBaseUrl = requireLoopbackUrl(
    env.CONCHBASE_MAGPIE_URL ?? 'http://127.0.0.1:3425',
    'CONCHBASE_MAGPIE_URL',
  );

  const magpieAppKey = env.CONCHBASE_MAGPIE_APP_KEY;
  if (magpieAppKey !== undefined && !/^magpie-[a-zA-Z0-9_-]+$/.test(magpieAppKey)) {
    throw new Error('CONCHBASE_MAGPIE_APP_KEY has an invalid format.');
  }

  const providerEndpoints = parseProviderEndpoints(env);
  const executionModeValue = env.CONCHBASE_EXECUTION_MODE ?? 'restricted';
  if (!EXECUTION_MODES.includes(executionModeValue as ExecutionMode)) {
    throw new Error('CONCHBASE_EXECUTION_MODE must be restricted or unrestricted.');
  }
  const executionMode = executionModeValue as ExecutionMode;
  // The permission level is the forward-looking setting; `executionMode` stays
  // accepted so existing deployments keep working. The valid set comes from the
  // kernel rather than a literal here, so adding or removing a level cannot
  // leave the config accepting a value the policy engine does not know.
  const configuredLevel = env.CONCHBASE_PERMISSION_LEVEL?.trim() || undefined;
  const requestedLevel: unknown = configuredLevel
    ?? (executionMode === 'unrestricted' ? 'trusted' : 'standard');
  if (!isPermissionLevel(requestedLevel)) {
    throw new Error('CONCHBASE_PERMISSION_LEVEL must be strict, standard, or trusted.');
  }
  const permissionLevel: PermissionLevel = requestedLevel;
  const workspaceRoot = env.CONCHBASE_WORKSPACE_ROOT ?? process.cwd();
  if (!path.isAbsolute(workspaceRoot) && !path.posix.isAbsolute(workspaceRoot) && !path.win32.isAbsolute(workspaceRoot)) {
    throw new Error('CONCHBASE_WORKSPACE_ROOT must be an absolute path.');
  }
  const allowToolWrites = env.CONCHBASE_ALLOW_TOOL_WRITES === '1';
  const enableGitTools = env.CONCHBASE_ENABLE_GIT_TOOLS === '1';
  const enableHttpTools = env.CONCHBASE_ENABLE_HTTP_TOOLS === '1';
  const enableSearchTools = env.CONCHBASE_ENABLE_SEARCH_TOOLS === '1';
  const enableDocumentTools = env.CONCHBASE_ENABLE_DOCUMENT_TOOLS === '1';
  const enableImageTools = env.CONCHBASE_ENABLE_IMAGE_TOOLS === '1';
  const pdfExtractor = parsePdfExtractor(env.CONCHBASE_PDF_EXTRACTOR, env.CONCHBASE_PDF_EXTRACTOR_ARGS);
  const enableLocalTimeTools = env.CONCHBASE_ENABLE_LOCAL_TIME_TOOLS === '1';
  const enableLocalDraftsTools = env.CONCHBASE_ENABLE_LOCAL_DRAFTS_TOOLS === '1';
  const draftOutboxDirectory = env.CONCHBASE_DRAFT_OUTBOX;
  if (draftOutboxDirectory !== undefined && !path.isAbsolute(draftOutboxDirectory)) {
    throw new Error('CONCHBASE_DRAFT_OUTBOX must be an absolute path.');
  }
  const enableKnowledgeTools = env.CONCHBASE_ENABLE_KNOWLEDGE_TOOLS === '1';
  const enableDeveloperTools = env.CONCHBASE_ENABLE_DEVELOPER_TOOLS === '1';
  const enableDeviceTools = env.CONCHBASE_ENABLE_DEVICE_TOOLS === '1';
  const testCommands = parseOperatorTestCommands(
    env.CONCHBASE_TEST_COMMANDS,
    path.resolve(env.CONCHBASE_WORKSPACE_ROOT ?? process.cwd()),
  );
  const searchUrl = env.CONCHBASE_SEARCH_URL === undefined || env.CONCHBASE_SEARCH_URL.trim() === ''
    ? undefined
    : requireLoopbackUrl(env.CONCHBASE_SEARCH_URL, 'CONCHBASE_SEARCH_URL');
  const allowPrivateNetworks = env.CONCHBASE_ALLOW_PRIVATE_NETWORKS === '1';
  if (allowToolWrites && env.CONCHBASE_WORKSPACE_ROOT === undefined) {
    throw new Error(
      'CONCHBASE_ALLOW_TOOL_WRITES=1 requires CONCHBASE_WORKSPACE_ROOT. '
      + 'Writing into the process working directory can overwrite the Runtime itself.',
    );
  }
  const loopBudget: LoopBudget = Object.freeze({
    maxIterations: boundedInteger(
      env.CONCHBASE_MAX_ITERATIONS,
      'CONCHBASE_MAX_ITERATIONS',
      LOOP_BUDGET_LIMITS.maxIterations,
    ),
    maxToolCallsPerTurn: boundedInteger(
      env.CONCHBASE_MAX_TOOL_CALLS_PER_TURN,
      'CONCHBASE_MAX_TOOL_CALLS_PER_TURN',
      LOOP_BUDGET_LIMITS.maxToolCallsPerTurn,
    ),
    deadlineMs: boundedInteger(
      env.CONCHBASE_LOOP_DEADLINE_MS,
      'CONCHBASE_LOOP_DEADLINE_MS',
      LOOP_BUDGET_LIMITS.deadlineMs,
    ),
  });
  const globalActiveWork = boundedInteger(
    env.CONCHBASE_GLOBAL_ACTIVE_WORK,
    'CONCHBASE_GLOBAL_ACTIVE_WORK',
    { fallback: 8, min: 1, max: 32 },
  );
  const perProjectActiveWork = boundedInteger(
    env.CONCHBASE_PER_PROJECT_ACTIVE_WORK,
    'CONCHBASE_PER_PROJECT_ACTIVE_WORK',
    { fallback: 2, min: 1, max: 16 },
  );
  const maxConcurrentTasks = boundedInteger(
    env.CONCHBASE_MAX_CONCURRENT_TASKS,
    'CONCHBASE_MAX_CONCURRENT_TASKS',
    { fallback: 4, min: 1, max: 32 },
  );
  const contextTokens = env.CONCHBASE_CONTEXT_TOKENS === undefined
    ? undefined
    : boundedInteger(env.CONCHBASE_CONTEXT_TOKENS, 'CONCHBASE_CONTEXT_TOKENS', {
      fallback: 32_000, min: 1_000, max: 4_000_000,
    });
  // 0 is a deliberate opt-out, so the bound starts at 0 rather than 1.
  const backupIntervalMs = boundedInteger(
    env.CONCHBASE_BACKUP_INTERVAL_MS,
    'CONCHBASE_BACKUP_INTERVAL_MS',
    { fallback: 24 * 60 * 60 * 1000, min: 0, max: 7 * 24 * 60 * 60 * 1000 },
  );
  const backupKeep = boundedInteger(
    env.CONCHBASE_BACKUP_KEEP,
    'CONCHBASE_BACKUP_KEEP',
    { fallback: 7, min: 1, max: 64 },
  );
  const workerSliceIterations = boundedInteger(
    env.CONCHBASE_WORKER_SLICE_ITERATIONS,
    'CONCHBASE_WORKER_SLICE_ITERATIONS',
    { fallback: 0, min: 0, max: 63 },
  );
  const projectIdleMs = boundedInteger(
    env.CONCHBASE_PROJECT_IDLE_MS,
    'CONCHBASE_PROJECT_IDLE_MS',
    { fallback: 30 * 60 * 1000, min: 60_000, max: 86_400_000 },
  );
  return {
    host,
    port,
    databasePath: env.CONCHBASE_DB ?? '.conchbase/runtime.sqlite',
    magpieBaseUrl,
    ...(magpieAppKey ? { magpieAppKey } : {}),
    ...(providerEndpoints ? { providerEndpoints } : {}),
    defaultModel: env.CONCHBASE_MODEL ?? 'workbuddy/blind-model-h',
    ...(env.CONCHBASE_ORGANIZATION_INTENT_MODEL
      ? { organizationIntentModel: env.CONCHBASE_ORGANIZATION_INTENT_MODEL }
      : {}),
    ...(env.CONCHBASE_BOSS_MODEL ? { bossModel: env.CONCHBASE_BOSS_MODEL } : {}),
    ...(env.CONCHBASE_MCP_CONFIG ? { mcpConfigPath: env.CONCHBASE_MCP_CONFIG } : {}),
    ...(env.CONCHBASE_SKILLS_DIR ? { skillsDirectory: env.CONCHBASE_SKILLS_DIR } : {}),
    ...(env.CONCHBASE_PLUGINS_DIR ? { pluginsDirectory: env.CONCHBASE_PLUGINS_DIR } : {}),
    ...(allowToolWrites ? { allowToolWrites: true } : {}),
    ...(enableGitTools ? { enableGitTools: true } : {}),
    ...(enableHttpTools ? { enableHttpTools: true } : {}),
    ...(enableSearchTools ? { enableSearchTools: true } : {}),
    ...(enableDocumentTools ? { enableDocumentTools: true } : {}),
    ...(enableImageTools ? { enableImageTools: true } : {}),
    ...(pdfExtractor ? { pdfExtractor } : {}),
    ...(enableLocalTimeTools ? { enableLocalTimeTools: true } : {}),
    ...(enableLocalDraftsTools ? { enableLocalDraftsTools: true } : {}),
    ...(draftOutboxDirectory ? { draftOutboxDirectory } : {}),
    ...(enableKnowledgeTools ? { enableKnowledgeTools: true } : {}),
    ...(enableDeveloperTools ? { enableDeveloperTools: true } : {}),
    ...(enableDeviceTools ? { enableDeviceTools: true } : {}),
    ...(testCommands.length > 0 ? { testCommands } : {}),
    ...(searchUrl ? { searchUrl } : {}),
    ...(allowPrivateNetworks ? { allowPrivateNetworks: true } : {}),
    workspaceRoot,
    executionMode,
    permissionLevel,
    loopBudget,
    workerSliceIterations,
    projectIdleMs,
    globalActiveWork,
    perProjectActiveWork,
    maxConcurrentTasks,
    ...(contextTokens === undefined ? {} : { contextTokens }),
    backupIntervalMs,
    backupKeep,
    ...(env.CONCHBASE_BACKUP_DIR ? { backupDirectory: env.CONCHBASE_BACKUP_DIR } : {}),
    allowAuthenticatedRemoteBinding,
    ...(authTokenDigest ? { authTokenDigest } : {}),
  };
}
