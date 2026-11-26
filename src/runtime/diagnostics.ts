/**
 * `conchbase diagnose`: one readable pass over the things that usually break a
 * local install. Each check is independent and injectable so it can be tested
 * without a real network, port, or filesystem.
 */
import { accessSync, constants, existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import path from 'node:path';
import { checkNodeVersion } from './node-version.js';
import { toolVisibleAtLevel, minimumLevelForTool, type PermissionLevel } from '../kernel/policy.js';
import { TOOL_INVENTORY } from './tool-inventory.js';
import {
  isSupportedProvider,
  resolveProviderEndpoint,
  type ProviderEndpointsConfig,
} from './provider-registry.js';

export type DiagnosticStatus = 'ok' | 'warn' | 'fail';

export interface DiagnosticCheck {
  readonly id: string;
  readonly status: DiagnosticStatus;
  readonly detail: string;
}

export interface DiagnosticContext {
  readonly nodeVersion: string;
  readonly databasePath: string;
  readonly workspaceRoot: string;
  readonly port: number;
  readonly host: string;
  readonly magpieBaseUrl: string;
  readonly providerEndpoints?: Readonly<Record<string, { readonly baseUrl: string; readonly appKey?: string }>>;
  readonly consolePort: number;
  /** Operator permission level used to explain tool visibility. */
  readonly permissionLevel?: PermissionLevel;
  /** 'free' | 'busy' */
  readonly checkPort: (host: string, port: number) => Promise<'free' | 'busy'>;
  /** 'reachable' | 'unreachable' */
  readonly checkHttp: (url: string) => Promise<'reachable' | 'unreachable'>;
  /** Number of models the gateway advertises, or null when unavailable. */
  readonly modelCount: () => Promise<number | null>;
}

/**
 * The console port that belongs to a Runtime port.
 *
 * Both processes derive the number from the same rule, so a worktree gets a
 * matching pair without configuration. It lives here, in one exported function,
 * because the operations routes had already re-implemented the expression twice
 * and `defaultDiagnosticContext` a third time.
 */
export function consolePortFor(runtimePort: number): number {
  return runtimePort === 4318 ? 5173 : 5173 + (runtimePort - 4318);
}

function probePort(host: string, port: number): Promise<'free' | 'busy'> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (result: 'free' | 'busy') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.once('connect', () => finish('busy'));
    socket.once('error', () => finish('free'));
    socket.setTimeout(500, () => finish('free'));
  });
}

async function probeHttp(url: string): Promise<'reachable' | 'unreachable'> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return response.ok ? 'reachable' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}

function checkDatabase(file: string): DiagnosticCheck {
  // An existing, non-empty file is fine to report on; the lock itself is only
  // observable by trying to open it, which diagnose deliberately does not do.

  const directory = path.dirname(file);
  try {
    mkdirSync(directory, { recursive: true });
    const probe = path.join(directory, `.diagnose-${process.pid}`);
    writeFileSync(probe, 'ok');
    unlinkSync(probe);
    if (existsSync(file) && statSync(file).isDirectory()) {
      return { id: 'database', status: 'fail', detail: `${file} is a directory, not a database file.` };
    }
    return { id: 'database', status: 'ok', detail: `${file} is writable.` };
  } catch (cause) {
    return {
      id: 'database',
      status: 'fail',
      detail: `cannot write database directory ${directory}: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

function checkWorkspace(root: string): DiagnosticCheck {
  try {
    if (!existsSync(root)) {
      return { id: 'workspace', status: 'fail', detail: `${root} does not exist. Create it or set CONCHBASE_WORKSPACE_ROOT.` };
    }
    accessSync(root, constants.R_OK);
    return { id: 'workspace', status: 'ok', detail: `${root} is readable.` };
  } catch (cause) {
    return {
      id: 'workspace',
      status: 'fail',
      detail: `cannot read ${root}: ${cause instanceof Error ? cause.message : String(cause)}`,
    };
  }
}

export async function buildDiagnosticChecks(context: DiagnosticContext): Promise<readonly DiagnosticCheck[]> {
  const checks: DiagnosticCheck[] = [];

  const node = checkNodeVersion(context.nodeVersion);
  checks.push({ id: 'node', status: node.ok ? 'ok' : 'fail', detail: node.message });

  checks.push(checkDatabase(context.databasePath));
  checks.push(checkWorkspace(context.workspaceRoot));

  const port = await context.checkPort(context.host, context.port);
  // When diagnostics run *inside* a live Runtime, that Runtime is the process
  // holding the port. Reporting it as a conflict is a false alarm the operator
  // cannot act on, so ask health whether the listener is us.
  const selfListening = port === 'busy'
    && await context.checkHttp(`http://${context.host}:${context.port}/v1/health`) === 'reachable';
  checks.push({
    id: 'runtime-port',
    status: port === 'free' || selfListening ? 'ok' : 'warn',
    detail: port === 'free'
      ? `${context.host}:${context.port} is free.`
      : selfListening
        ? `${context.host}:${context.port} is this Runtime.`
        : `${context.host}:${context.port} is already in use (another Runtime or process).`,
  });

  const startedAt = Date.now();
  const gateway = await context.checkHttp(`${context.magpieBaseUrl.replace(/\/$/, '')}/v1/models`);
  const latency = Date.now() - startedAt;
  const modelCount = await context.modelCount();
  checks.push({
    id: 'gateway',
    status: gateway === 'reachable' ? 'ok' : 'warn',
    detail: gateway === 'reachable'
      ? `${context.magpieBaseUrl} answered in ${latency}ms; ${modelCount ?? 0} model(s) available.`
      : `${context.magpieBaseUrl} is unreachable after ${latency}ms; real model calls will fail (tests do not need it).`,
  });

  const endpointConfig: ProviderEndpointsConfig = {
    magpieBaseUrl: context.magpieBaseUrl,
    ...(context.providerEndpoints ? { providers: context.providerEndpoints } : {}),
  };
  const configuredProviders = Object.keys(context.providerEndpoints ?? {})
    .filter(isSupportedProvider);
  const unreachableProviders: string[] = [];
  for (const providerId of configuredProviders) {
    const endpoint = resolveProviderEndpoint(providerId, endpointConfig);
    if (!endpoint) continue;
    const state = await context.checkHttp(`${endpoint.baseUrl.replace(/\/$/, '')}/v1/models`);
    if (state === 'unreachable') unreachableProviders.push(providerId);
  }
  checks.push({
    id: 'providers',
    status: unreachableProviders.length === 0 ? 'ok' : 'warn',
    detail: unreachableProviders.length === 0
      ? `${configuredProviders.length} provider(s) checked: ${configuredProviders.join(', ') || 'none'}.`
      : `unreachable provider endpoint(s): ${unreachableProviders.join(', ')}.`,
  });

  const level = context.permissionLevel ?? 'standard';
  const visible = TOOL_INVENTORY.filter((entry) => toolVisibleAtLevel(level, { id: entry.id, sideEffect: entry.sideEffect }));
  const hidden = TOOL_INVENTORY.filter((entry) => !toolVisibleAtLevel(level, { id: entry.id, sideEffect: entry.sideEffect }));
  checks.push({
    id: 'tools',
    status: 'ok',
    detail: hidden.length === 0
      ? `permissionLevel=${level}; all ${TOOL_INVENTORY.length} built-in tools are visible (prerequisites still apply).`
      : `permissionLevel=${level}; ${visible.length} visible, ${hidden.length} hidden by permission `
        + `(raise to ${[...new Set(hidden.map((entry) => minimumLevelForTool({ id: entry.id, sideEffect: entry.sideEffect })))].join('/')}): `
        + `${hidden.map((entry) => entry.id).join(', ')}.`,
  });

  const consoleUrl = `http://127.0.0.1:${context.consolePort}/`;
  const consoleState = await context.checkHttp(consoleUrl);
  checks.push({
    id: 'console',
    status: consoleState === 'reachable' ? 'ok' : 'warn',
    detail: consoleState === 'reachable'
      ? `Pagurus console answered on ${consoleUrl}.`
      : `no console on ${consoleUrl}; start it with "cd pagurus && npm run dev".`,
  });

  return Object.freeze(checks);
}

export function formatDiagnostics(checks: readonly DiagnosticCheck[]): string {
  const labels: Record<DiagnosticStatus, string> = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' };
  const lines = checks.map((check) => `${labels[check.status]}  ${check.id.padEnd(12)} ${check.detail}`);
  const failed = checks.filter((check) => check.status === 'fail').length;
  const warned = checks.filter((check) => check.status === 'warn').length;
  lines.push('');
  lines.push(failed > 0
    ? `${failed} check(s) failed, ${warned} warning(s). Fix the failures before starting the Runtime.`
    : warned > 0
      ? `All required checks passed with ${warned} warning(s).`
      : 'All checks passed.');
  return `${lines.join('\n')}\n`;
}

export function defaultDiagnosticContext(config: {
  nodeVersion?: string;
  databasePath: string;
  workspaceRoot: string;
  port: number;
  host: string;
  magpieBaseUrl: string;
  providerEndpoints?: Readonly<Record<string, { readonly baseUrl: string; readonly appKey?: string }>>;
  consolePort?: number;
}): DiagnosticContext {
  return {
    nodeVersion: config.nodeVersion ?? process.versions.node,
    databasePath: config.databasePath,
    workspaceRoot: config.workspaceRoot,
    port: config.port,
    host: config.host,
    magpieBaseUrl: config.magpieBaseUrl,
    ...(config.providerEndpoints ? { providerEndpoints: config.providerEndpoints } : {}),
    consolePort: config.consolePort ?? consolePortFor(config.port),
    checkPort: probePort,
    checkHttp: probeHttp,
    modelCount: async () => {
      try {
        const response = await fetch(`${config.magpieBaseUrl.replace(/\/$/, '')}/v1/models`, { signal: AbortSignal.timeout(2_000) });
        if (!response.ok) return null;
        const payload = await response.json() as { data?: unknown };
        return Array.isArray(payload.data) ? payload.data.length : null;
      } catch {
        return null;
      }
    },
  };
}

/** Runs the checks, prints a report, and returns a process exit code. */
export async function runDiagnostics(config: {
  permissionLevel?: PermissionLevel;
  databasePath: string;
  workspaceRoot: string;
  port: number;
  host: string;
  magpieBaseUrl: string;
  providerEndpoints?: Readonly<Record<string, { readonly baseUrl: string; readonly appKey?: string }>>;
}): Promise<number> {
  const checks = await buildDiagnosticChecks({
    ...defaultDiagnosticContext(config),
    ...(config.permissionLevel ? { permissionLevel: config.permissionLevel } : {}),
  });
  process.stdout.write(formatDiagnostics(checks));
  return checks.some((check) => check.status === 'fail') ? 1 : 0;
}
