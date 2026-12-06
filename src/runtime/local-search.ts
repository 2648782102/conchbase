import fsConstants from 'node:constants';
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { contentDigest } from './digest.js';
import { containsSecretLike } from './secret-filter.js';
import { optionalString, requiredString } from './tool-parameter.js';
import {
  ToolRejectedError,
  type ToolArguments,
  type ToolDefinition,
  type ToolExecutionResult,
  type ToolProvider,
} from './tool-provider.js';
import { withToolStatus } from './tool-result.js';

const MAX_DEPTH = 8;
const MAX_ENTRIES = 200;
const MAX_MATCHES = 40;
const MAX_PATTERN_CHARS = 200;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_CONTEXT_CHARS = 300;
const MAX_SUMMARY_CHARS = 12_000;
const TIME_BUDGET_MS = 2_000;
const CANDIDATE_HOSTILE_REGEX = /(?:\([^)]*[+*][^)]*\)\s*[+*])|(?:\([^)]*\|[^)]*\)\s*[+*])|\{\s*\d+\s*,/;

const definitions: readonly ToolDefinition[] = Object.freeze([
  Object.freeze({
    id: 'search_workspace',
    version: 1,
    description: 'Search workspace text with literal or bounded regex patterns and bounded match context.',
    sideEffect: 'read',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        pattern: { type: 'string', minLength: 1, maxLength: MAX_PATTERN_CHARS },
        mode: { type: 'string', enum: ['literal', 'regex'] },
        include: { type: 'string', maxLength: 200 },
        exclude: { type: 'string', maxLength: 200 },
        maxMatches: { type: 'integer', minimum: 1, maximum: MAX_MATCHES },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    id: 'find_files',
    version: 1,
    description: [
      'Find files by a bounded glob inside the workspace.',
      'A bare pattern matches file names anywhere; a pattern with "/" matches',
      'the relative path, so `docs/START_HERE.md` works.',
    ].join(' '),
    sideEffect: 'read',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        pattern: { type: 'string', minLength: 1, maxLength: 200 },
        include: { type: 'string', maxLength: 200 },
        maxEntries: { type: 'integer', minimum: 1, maximum: MAX_ENTRIES },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  }),
]);

function resolveInsideRoot(root: string, relative: string): string {
  if (relative.includes('\0')) throw new ToolRejectedError('invalid_path');
  const target = path.resolve(root, relative);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new ToolRejectedError('path_escapes_root');
  }
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = realpathSync(root);
    realTarget = realpathSync(target);
  } catch {
    return target;
  }
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new ToolRejectedError('path_escapes_root');
  }
  return realTarget;
}

function integerArg(
  args: ToolArguments,
  key: string,
  fallback: number,
  max: number,
): number {
  const value = args[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw new ToolRejectedError('invalid_arguments', `${key} must be an integer between 1 and ${max}.`);
  }
  return value;
}

function globToRegExp(pattern: string): RegExp {
  if (pattern.length > 200) throw new ToolRejectedError('invalid_arguments', 'pattern is too long.');
  const escaped = pattern.replaceAll(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.');
  return new RegExp(`^${escaped}$`, 'i');
}

/**
 * A pattern that names a directory part is matched against the whole relative
 * path, not just the basename.
 *
 * `find_files` documented "bounded name pattern" while every caller reasonably
 * passes `docs/START_HERE.md`. Matching only `basename` turned that into "no
 * matching files" for a file that exists, which reads as a broken tool. A
 * slash is an explicit statement that the caller means a path, so honour it;
 * bare patterns keep matching names wherever they live.
 */
function pathGlobToRegExp(pattern: string): RegExp {
  if (pattern.length > 200) throw new ToolRejectedError('invalid_arguments', 'pattern is too long.');
  const escaped = pattern.replaceAll(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('**', '\u0000')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
    .replaceAll('\u0000', '.*');
  return new RegExp(`^(?:.*/)?${escaped}$`, 'i');
}

function buildMatcher(pattern: string, mode: 'literal' | 'regex'): (text: string) => boolean {
  if (pattern.length > MAX_PATTERN_CHARS) {
    throw new ToolRejectedError('invalid_arguments', 'pattern is too long.');
  }
  if (mode === 'literal') {
    return (text) => text.includes(pattern);
  }
  if (CANDIDATE_HOSTILE_REGEX.test(pattern)) {
    throw new ToolRejectedError('invalid_arguments', 'pattern has unbounded regex work.');
  }
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, 'm');
  } catch {
    throw new ToolRejectedError('invalid_arguments', 'pattern is not a valid regex.');
  }
  return (text) => regex.test(text);
}

interface WalkedFile {
  readonly absolute: string;
  readonly relative: string;
}

function walkFiles(root: string, start: string): { files: WalkedFile[]; truncated: boolean } {
  const deadline = Date.now() + TIME_BUDGET_MS;
  const files: WalkedFile[] = [];
  let truncated = false;
  const queue: { absolute: string; relative: string; depth: number }[] = [{
    absolute: start,
    relative: path.relative(root, start) || '.',
    depth: 0,
  }];
  const displayPath = (absolute: string): string => path.relative(root, absolute) || '.';
  let internalTruncated = false;
  while (queue.length > 0) {
    if (Date.now() > deadline || files.length >= MAX_ENTRIES) {
      internalTruncated = true;
      break;
    }
    const current = queue.shift()!;
    let stats;
    try {
      stats = statSync(current.absolute);
      const real = realpathSync(current.absolute);
      const realRoot = realpathSync(root);
      if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) continue;
    } catch {
      continue;
    }
    if (stats.isFile()) {
      files.push({ absolute: current.absolute, relative: displayPath(current.absolute) });
      continue;
    }
    if (!stats.isDirectory() || current.depth >= MAX_DEPTH) {
      internalTruncated = internalTruncated || current.depth >= MAX_DEPTH;
      continue;
    }
    let entries;
    try {
      entries = readdirSync(current.absolute, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(current.absolute, entry.name);
      const relative = path.join(current.relative, entry.name);
      if (entry.isDirectory() || entry.isFile()) {
        queue.push({ absolute, relative, depth: current.depth + 1 });
      }
    }
  }
  return { files, truncated: internalTruncated };
}


function readTextFile(absolute: string): { text: string; truncated: boolean } | undefined {
  let descriptor: number | undefined;
  try {
    const stats = statSync(absolute);
    if (!stats.isFile() || stats.isSymbolicLink()) return undefined;
    if (stats.size > MAX_FILE_BYTES) {
      return { text: '', truncated: true };
    }
    if (realpathSync(absolute) !== absolute) return undefined;
    descriptor = openSync(absolute, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    const buffer = Buffer.alloc(MAX_FILE_BYTES);
    const bytesRead = readSync(descriptor, buffer, 0, MAX_FILE_BYTES, 0);
    const slice = buffer.subarray(0, bytesRead);
    const firstZero = slice.indexOf(0);
    const textSlice = firstZero === -1 ? slice : slice.subarray(0, firstZero);
    return {
      text: textSlice.toString('utf8'),
      truncated: bytesRead >= MAX_FILE_BYTES || firstZero !== -1,
    };
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

function summary(lines: string): { text: string; truncated: boolean } {
  const truncated = lines.length > MAX_SUMMARY_CHARS;
  const text = lines.slice(0, MAX_SUMMARY_CHARS);
  return containsSecretLike(text)
    ? { text: 'Local search result withheld: secret-like content detected.', truncated: false }
    : { text, truncated };
}

export function createLocalSearchTools(options: { root: string }): ToolProvider {
  const root = realpathSync(path.resolve(options.root));

  function searchWorkspace(args: ToolArguments): ToolExecutionResult {
    const relative = optionalString(args, 'path', '.');
    const start = resolveInsideRoot(root, relative);
    const pattern = requiredString(args, 'pattern');
    const modeInput = optionalString(args, 'mode', 'literal');
    if (modeInput !== 'literal' && modeInput !== 'regex') {
      throw new ToolRejectedError('invalid_arguments', 'mode must be literal or regex.');
    }
    const matcher = buildMatcher(pattern, modeInput);
    const maxMatches = integerArg(args, 'maxMatches', MAX_MATCHES, MAX_MATCHES);
    const include = optionalString(args, 'include') ? globToRegExp(optionalString(args, 'include')) : undefined;
    const exclude = optionalString(args, 'exclude') ? globToRegExp(optionalString(args, 'exclude')) : undefined;
    const walked = walkFiles(root, start);
    const resultLines: string[] = [];
    let matchCount = 0;
    let skipped = 0;
    let fileTruncated = false;
    let moreMatches = false;
    for (const file of walked.files) {
      if (include && !include.test(path.basename(file.relative))) continue;
      if (exclude && exclude.test(path.basename(file.relative))) continue;
      const fileContent = readTextFile(file.absolute);
      if (fileContent === undefined) {
        skipped += 1;
        continue;
      }
      fileTruncated = fileContent.truncated;
      const sourceLines = fileContent.text.split(/\r?\n/);
      if (fileTruncated) sourceLines.pop();
      for (const line of sourceLines) {
        if (!matcher(line)) continue;
        if (matchCount < maxMatches) {
          matchCount += 1;
          resultLines.push(`${file.relative}: ${line.slice(0, MAX_CONTEXT_CHARS)}`);
        } else {
          moreMatches = true;
        }
      }
    }
    const { text: resultSummary, truncated: outputTruncated } = summary(resultLines.join('\n'));
    const secretWithheld = resultSummary.startsWith('Local search result withheld');
    let status: 'ok' | 'empty' | 'truncated' | 'secret_withheld' = 'ok';
    if (secretWithheld) status = 'secret_withheld';
    else if (walked.truncated || outputTruncated || fileTruncated || moreMatches) status = 'truncated';
    else if (matchCount === 0) status = 'empty';
    return withToolStatus({
      ok: true,
      summary: resultSummary,
      digest: contentDigest(`search_workspace:${relative}:${pattern}:${matchCount}`),
      bytes: Buffer.byteLength(resultSummary, 'utf8'),
      truncated: status === 'truncated',
    }, status, {
      path: relative,
      matchCount,
      filesScanned: walked.files.length,
      skipped,
      outputTruncated,
      fileTruncated,
    });
  }

  function findFiles(args: ToolArguments): ToolExecutionResult {
    const relative = optionalString(args, 'path', '.');
    const start = resolveInsideRoot(root, relative);
    const rawPattern = requiredString(args, 'pattern');
    const pattern = rawPattern.includes('/') ? pathGlobToRegExp(rawPattern) : globToRegExp(rawPattern);
    const maxEntries = integerArg(args, 'maxEntries', MAX_ENTRIES, MAX_ENTRIES);
    const walked = walkFiles(root, start);
    const matches: string[] = [];
    let moreMatches = false;
    for (const file of walked.files) {
      const candidate = rawPattern.includes('/') ? file.relative.split(path.sep).join('/') : path.basename(file.relative);
      if (!pattern.test(candidate)) continue;
      if (matches.length < maxEntries) matches.push(file.relative);
      else moreMatches = true;
    }
    const { text: resultSummary, truncated: outputTruncated } = summary(matches.length === 0 ? 'No matching files.' : matches.join('\n'));
    const secretWithheld = resultSummary.startsWith('Local search result withheld');
    let status: 'ok' | 'empty' | 'truncated' | 'secret_withheld' = 'ok';
    if (secretWithheld) status = 'secret_withheld';
    else if (matches.length === 0 && !walked.truncated) status = 'empty';
    else if (walked.truncated || outputTruncated || moreMatches) status = 'truncated';
    return withToolStatus({
      ok: true,
      summary: resultSummary,
      digest: contentDigest(`find_files:${relative}:${matches.join(',')}`),
      bytes: Buffer.byteLength(resultSummary, 'utf8'),
      truncated: status === 'truncated',
    }, status, {
      path: relative,
      matchCount: matches.length,
      filesScanned: walked.files.length,
      outputTruncated,
    });
  }

  const handlers = Object.freeze({
    search_workspace: searchWorkspace,
    find_files: findFiles,
  });

  return Object.freeze({
    list: () => definitions,
    has: (toolId: string) => toolId in handlers,
    invoke: (toolId: string, args: ToolArguments) => {
      const handler = handlers[toolId as keyof typeof handlers];
      if (!handler) throw new ToolRejectedError('unknown_tool');
      return handler(args);
    },
  });
}
