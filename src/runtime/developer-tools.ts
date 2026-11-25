import { spawn } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { contentDigest } from './digest.js';
import { createLocalSearchTools } from './local-search.js';
import { containsSecretLike, containsSensitiveUrlTarget } from './secret-filter.js';
import { requiredString } from './tool-parameter.js';
import {
  ToolRejectedError,
  type ToolArguments,
  type ToolDefinition,
  type ToolExecutionResult,
  type ToolProvider,
} from './tool-provider.js';
import { withToolStatus } from './tool-result.js';

export interface TestCommand {
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}

export type TestCommandPolicy = readonly TestCommand[];

const ALLOWED_COMMANDS = new Set(['npm', 'node', 'git']);
const FORBIDDEN_ARGS = /^-{0,2}(?:eval|e|exec|shell|sh|bash|cmd|c)$/i;
const MAX_COMMANDS = 8;
const MAX_ARGS = 16;
const MAX_ARG_CHARS = 200;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_PATCH_BYTES = 16 * 1024;
const MAX_PATCH_FILES = 50;
const MAX_PATCH_LINES = 2_000;
const MAX_OUTPUT_CHARS = 20_000;

function bounded(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > max) {
    throw new Error(`${label} must be a non-empty string of at most ${max} characters.`);
  }
  const text = value.trim();
  if (containsSecretLike(text) || containsSensitiveUrlTarget(text)) {
    throw new Error(`${label} contains secret-like content.`);
  }
  return text;
}

export function parseTestCommands(value: unknown, root: string): TestCommandPolicy {
  const resolvedRoot = realpathSync(path.resolve(root));
  if (value === undefined) return Object.freeze([]);
  if (!Array.isArray(value) || value.length > MAX_COMMANDS) {
    throw new Error(`CONCHBASE_TEST_COMMANDS must be an array of at most ${MAX_COMMANDS} entries.`);
  }
  const ids = new Set<string>();
  const commands = value.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error('test command must be an object.');
    }
    const record = entry as Record<string, unknown>;
    const allowed = new Set(['id', 'command', 'args', 'cwd', 'timeoutMs']);
    const unknown = Object.keys(record).filter((key) => !allowed.has(key));
    if (unknown.length > 0) throw new Error(`unknown test command fields: ${unknown.join(', ')}`);
    const id = bounded(record.id, 'id', 80);
    if (ids.has(id)) throw new Error(`duplicate test command id: ${id}`);
    ids.add(id);
    const command = bounded(record.command, 'command', 40);
    if (!ALLOWED_COMMANDS.has(command)) throw new Error(`command ${command} is not allowlisted.`);
    const rawArgs = record.args ?? [];
    if (!Array.isArray(rawArgs) || rawArgs.length > MAX_ARGS) throw new Error('args must be a bounded array.');
    const args = rawArgs.map((arg) => {
      const text = bounded(arg, 'argument', MAX_ARG_CHARS);
      if (FORBIDDEN_ARGS.test(text)) throw new Error(`argument ${text} is forbidden.`);
      return text;
    });
    const cwd = path.resolve(resolvedRoot, bounded(record.cwd ?? '.', 'cwd', 500));
    if (cwd !== resolvedRoot && !cwd.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error('cwd must stay inside the workspace.');
    const timeoutMs = record.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : record.timeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new Error('timeoutMs must be between 1000 and 120000.');
    }
    return Object.freeze({ id, command, args: Object.freeze(args), cwd, timeoutMs });
  });
  return Object.freeze(commands);
}

interface PatchFile {
  readonly path: string;
  readonly before: readonly string[];
  readonly after: readonly string[];
}

function resolveWorkspaceFile(root: string, relative: string): string {
  if (relative.includes('\0') || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) {
    throw new ToolRejectedError('path_escapes_root');
  }
  const target = path.resolve(root, relative);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new ToolRejectedError('path_escapes_root');
  try {
    const stats = lstatSync(target);
    if (stats.isSymbolicLink() || !stats.isFile()) throw new ToolRejectedError('path_escapes_root');
    if (realpathSync(target) !== target) throw new ToolRejectedError('path_escapes_root');
  } catch (cause) {
    if (cause instanceof ToolRejectedError) throw cause;
    throw new ToolRejectedError('not_found');
  }
  return target;
}

function parsePatch(patch: string, root: string): readonly PatchFile[] {
  if (Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) throw new ToolRejectedError('patch_too_large');
  const lines = patch.split('\n');
  if (lines.length > MAX_PATCH_LINES) throw new ToolRejectedError('patch_too_large');
  const files: PatchFile[] = [];
  let index = 0;
  while (index < lines.length) {
    if (!lines[index]?.startsWith('--- ')) {
      index += 1;
      continue;
    }
    const beforeName = lines[index]!.slice(4).trim();
    const plus = lines[index + 1];
    if (!plus?.startsWith('+++ ')) throw new ToolRejectedError('invalid_patch');
    const afterName = plus.slice(4).trim();
    const beforePath = beforeName.startsWith('a/') ? beforeName.slice(2) : beforeName;
    const afterPath = afterName.startsWith('b/') ? afterName.slice(2) : afterName;
    if (beforePath !== afterPath) throw new ToolRejectedError('invalid_patch');
    const absolute = resolveWorkspaceFile(root, beforePath);
    const before = readFileSync(absolute, 'utf8').split('\n');
    if (!lines[index + 2]?.startsWith('@@')) throw new ToolRejectedError('invalid_patch');
    index += 3;
    const after = [...before];
    let cursor = 0;
    while (index < lines.length && !lines[index]!.startsWith('--- ') && !lines[index]!.startsWith('@@')) {
      const line = lines[index]!;
      if (line.startsWith('-')) {
        if (before[cursor] !== line.slice(1)) throw new ToolRejectedError('patch_context_mismatch');
        after[cursor] = null as never;
      } else if (line.startsWith('+')) {
        after.splice(cursor, 0, line.slice(1));
        cursor += 1;
      } else if (line.startsWith(' ')) {
        if (before[cursor] !== line.slice(1)) throw new ToolRejectedError('patch_context_mismatch');
        cursor += 1;
      } else if (line.length === 0) {
        break;
      } else {
        throw new ToolRejectedError('invalid_patch');
      }
      index += 1;
    }
    files.push(Object.freeze({ path: beforePath, before, after: after.filter((line) => line !== null) }));
    if (files.length > MAX_PATCH_FILES) throw new ToolRejectedError('patch_too_large');
  }
  if (files.length === 0) throw new ToolRejectedError('invalid_patch');
  return Object.freeze(files);
}

function patchPreview(files: readonly PatchFile[]): string {
  const lines: string[] = [];
  for (const file of files) {
    lines.push(`--- ${file.path}`);
    const max = Math.max(file.before.length, file.after.length);
    for (let index = 0; index < max; index += 1) {
      if (file.before[index] !== file.after[index]) {
        if (file.before[index] !== undefined) lines.push(`-${file.before[index]}`);
        if (file.after[index] !== undefined) lines.push(`+${file.after[index]}`);
      }
    }
  }
  return lines.join('\n').slice(0, MAX_OUTPUT_CHARS);
}

function runCommand(command: TestCommand): Promise<ToolExecutionResult> {
  return new Promise((resolve) => {
    const child = spawn(command.command, [...command.args], {
      cwd: command.cwd,
      shell: false,
      env: Object.freeze({ PATH: process.env.PATH ?? '' }),
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (result: ToolExecutionResult) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(withToolStatus({
        ok: true,
        summary: `test command ${command.id} timed out after ${command.timeoutMs}ms.`,
        digest: contentDigest(`test:${command.id}:timeout`),
        bytes: 0,
      }, 'unavailable', { commandId: command.id, timeout: true }));
    }, command.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', () => {
      clearTimeout(timer);
      finish(withToolStatus({
        ok: true,
        summary: `test command ${command.id} could not start.`,
        digest: contentDigest(`test:${command.id}:start-error`),
        bytes: 0,
      }, 'unavailable', { commandId: command.id }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const combined = `${stdout}\n${stderr}`.trim().slice(0, MAX_OUTPUT_CHARS);
      if (containsSecretLike(combined) || containsSensitiveUrlTarget(combined)) {
        finish(withToolStatus({
          ok: true,
          summary: 'test output withheld: secret-like content detected.',
          digest: contentDigest(`test:${command.id}:withheld`),
          bytes: 0,
        }, 'secret_withheld', { commandId: command.id }));
        return;
      }
      finish(withToolStatus({
        ok: true,
        summary: combined.length > 0 ? combined : `test command ${command.id} exited ${code}.`,
        digest: contentDigest(`test:${command.id}:${code}:${combined}`),
        bytes: Buffer.byteLength(combined, 'utf8'),
        truncated: `${stdout}\n${stderr}`.length > MAX_OUTPUT_CHARS,
      }, code === 0 ? 'ok' : 'partial', { commandId: command.id, exitCode: code ?? -1 }));
    });
  });
}

const definitions: readonly ToolDefinition[] = Object.freeze([
  Object.freeze({
    id: 'diff_apply', version: 1, sideEffect: 'write',
    description: 'Apply a bounded unified diff to workspace files after a dry-run digest and explicit confirmation.',
    parameters: {
      type: 'object',
      properties: {
        patch: { type: 'string', minLength: 1, maxLength: MAX_PATCH_BYTES },
        digest: { type: 'string', maxLength: 200 },
        confirm: { type: 'string', enum: ['APPLY'] },
      },
      required: ['patch'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    id: 'test_run', version: 1, sideEffect: 'read',
    description: 'Run one operator-declared test command with fixed argv and bounded output.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, maxLength: 80 } },
      required: ['id'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    id: 'repo_search', version: 1, sideEffect: 'read',
    description: 'Search workspace text with bounded literal patterns.',
    parameters: {
      type: 'object',
      properties: { pattern: { type: 'string', minLength: 1, maxLength: 200 }, path: { type: 'string' } },
      required: ['pattern'],
      additionalProperties: false,
    },
  }),
]);

export function createDeveloperTools(options: {
  readonly root: string;
  readonly commands?: TestCommandPolicy;
}): ToolProvider {
  const root = realpathSync(path.resolve(options.root));
  const commands = new Map((options.commands ?? []).map((command) => [command.id, command]));
  const search = createLocalSearchTools({ root });

  async function invoke(toolId: string, args: ToolArguments): Promise<ToolExecutionResult> {
    if (toolId === 'diff_apply') {
      const patch = requiredString(args, 'patch');
      const files = parsePatch(patch, root);
      const digest = contentDigest(`diff:${patch}`);
      if (args.confirm !== 'APPLY' || args.digest !== digest) {
        if (args.confirm === 'APPLY' && args.digest !== undefined && args.digest !== digest) {
          throw new ToolRejectedError('digest_mismatch');
        }
        const preview = patchPreview(files);
        return withToolStatus({
          ok: true,
          summary: `Dry run for ${files.length} file(s):\n${preview}`,
          digest,
          bytes: Buffer.byteLength(preview, 'utf8'),
        }, 'needs_confirmation', { files: files.length, digest });
      }
      for (const file of files) {
        const absolute = resolveWorkspaceFile(root, file.path);
        writeFileSync(absolute, file.after.join('\n'), 'utf8');
      }
      return withToolStatus({
        ok: true,
        summary: `Applied patch to ${files.length} file(s).`,
        digest,
        bytes: 0,
      }, 'ok', { files: files.length });
    }
    if (toolId === 'test_run') {
      const id = requiredString(args, 'id');
      const command = commands.get(id);
      if (!command) throw new ToolRejectedError('unknown_test_command');
      return runCommand(command);
    }
    if (toolId === 'repo_search') {
      return await search.invoke('search_workspace', {
        pattern: requiredString(args, 'pattern'),
        ...(args.path === undefined ? {} : { path: args.path }),
      });
    }
    throw new ToolRejectedError('unknown_tool');
  }

  return Object.freeze({
    list: () => definitions,
    has: (toolId: string) => definitions.some((definition) => definition.id === toolId),
    invoke,
  });
}
