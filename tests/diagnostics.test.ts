import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildDiagnosticChecks,
  consolePortFor,
  formatDiagnostics,
  type DiagnosticContext,
} from '../src/runtime/diagnostics.js';
import { readFileSync } from 'node:fs';

function baseContext(directory: string): DiagnosticContext {
  return {
    nodeVersion: '24.22.2',
    databasePath: path.join(directory, 'runtime.sqlite'),
    workspaceRoot: directory,
    port: 4318,
    host: '127.0.0.1',
    magpieBaseUrl: 'http://127.0.0.1:3425',
    consolePort: 5173,
    checkPort: async () => 'free',
    checkHttp: async () => 'reachable',
    modelCount: async () => 3,
  };
}

test('a healthy environment reports every check as ok', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-diag-'));
  try {
    const checks = await buildDiagnosticChecks(baseContext(directory));
    const ids = checks.map((check) => check.id);
    for (const id of ['node', 'database', 'workspace', 'runtime-port', 'gateway', 'console']) {
      assert.ok(ids.includes(id), `missing check ${id}`);
    }
    assert.equal(checks.every((check) => check.status === 'ok'), true, JSON.stringify(checks, null, 2));
    assert.equal(formatDiagnostics(checks).includes('ok'), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an old Node version is a failure, not a warning', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-diag-'));
  try {
    const checks = await buildDiagnosticChecks({ ...baseContext(directory), nodeVersion: '22.11.0' });
    const node = checks.find((check) => check.id === 'node');
    assert.equal(node?.status, 'fail');
    assert.match(node?.detail ?? '', /Node\.js 24/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a missing workspace and unreachable gateway are reported separately', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-diag-'));
  try {
    const checks = await buildDiagnosticChecks({
      ...baseContext(directory),
      workspaceRoot: path.join(directory, 'does-not-exist'),
      checkHttp: async (url) => (url.includes('3425') ? 'unreachable' : 'reachable'),
    });
    assert.equal(checks.find((check) => check.id === 'workspace')?.status, 'fail');
    assert.equal(checks.find((check) => check.id === 'gateway')?.status, 'warn');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an occupied runtime port is a warning with the reason', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-diag-'));
  try {
    const checks = await buildDiagnosticChecks({
      ...baseContext(directory),
      checkPort: async () => 'busy',
      // The port is held by *another* process: health probes answer nothing.
      checkHttp: async (url) => (url.includes('/v1/health') ? 'unreachable' : 'reachable'),
    });
    const port = checks.find((check) => check.id === 'runtime-port');
    assert.equal(port?.status, 'warn');
    assert.match(port?.detail ?? '', /in use|already/i);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a port held by this very Runtime is reported as ok, not a conflict', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-diag-'));
  try {
    const checks = await buildDiagnosticChecks({
      ...baseContext(directory),
      checkPort: async () => 'busy',
      // Health answers on this port, so the listener is us.
      checkHttp: async () => 'reachable',
    });
    const port = checks.find((check) => check.id === 'runtime-port');
    assert.equal(port?.status, 'ok');
    assert.match(port?.detail ?? '', /this Runtime|本实例/i);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The console port derivation must have one owner.
 *
 * `pagurus/vite.config.ts` computes the matching console port from the branch,
 * and the Runtime needs the same number to tell the operator where the console
 * should be. Three copies of the expression is how one of them eventually
 * disagrees.
 */
test('console port derivation lives in one function', async () => {
  assert.equal(consolePortFor(4318), 5173);
  assert.equal(consolePortFor(4320), 5175);
  const { readdirSync } = await import('node:fs');
  const offenders: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) { walk(child); continue; }
      if (!child.endsWith('.ts')) continue;
      if (child.endsWith('diagnostics.ts')) continue;
      if (/\?\s*5173\s*:\s*5173\s*\+/.test(readFileSync(child, 'utf8'))) offenders.push(child);
    }
  };
  walk(path.join(import.meta.dirname, '..', 'src'));
  assert.deepEqual(offenders, [], 'derive the console port with consolePortFor()');
});

test('diagnostics checks every configured provider endpoint without printing credentials', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-diag-providers-'));
  try {
    const seen: string[] = [];
    const context: DiagnosticContext = {
      ...baseContext(directory),
      providerEndpoints: {
        'openai-compatible': {
          baseUrl: 'http://127.0.0.1:3426',
          appKey: 'sk-this-token-must-not-print',
        },
      },
      checkHttp: async (url) => {
        seen.push(url);
        return 'reachable';
      },
      modelCount: async () => 3,
    };
    const checks = await buildDiagnosticChecks(context);
    const providerCheck = checks.find((check) => check.id === 'providers');
    assert.equal(providerCheck?.status, 'ok');
    assert.match(providerCheck?.detail ?? '', /1 provider\(s\) checked.*openai-compatible/);
    assert.ok(seen.some((url) => url.startsWith('http://127.0.0.1:3426')));
    assert.doesNotMatch(formatDiagnostics(checks), /sk-this-token-must-not-print/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('diagnostics explain tool visibility for the current permission level', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'conchbase-diag-tools-'));
  try {
    const strict = await buildDiagnosticChecks({ ...baseContext(directory), permissionLevel: 'strict' });
    const strictTools = strict.find((check) => check.id === 'tools');
    assert.equal(strictTools?.status, 'ok');
    assert.match(strictTools?.detail ?? '', /permissionLevel=strict/);
    assert.match(strictTools?.detail ?? '', /hidden by permission/);
    assert.match(strictTools?.detail ?? '', /workspace_write/);
    assert.doesNotMatch(strictTools?.detail ?? '', /hidden by permission.*workspace_read/);

    const trusted = await buildDiagnosticChecks({ ...baseContext(directory), permissionLevel: 'trusted' });
    const trustedTools = trusted.find((check) => check.id === 'tools');
    assert.match(trustedTools?.detail ?? '', /all \d+ built-in tools are visible/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
