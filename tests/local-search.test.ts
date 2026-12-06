import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createLocalSearchTools } from '../src/runtime/local-search.js';
import { createBuiltinReadTools } from '../src/runtime/tool-provider.js';
import { ToolRejectedError } from '../src/runtime/tool-provider.js';

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'conchbase-local-search-'));
  mkdirSync(path.join(root, 'nested'), { recursive: true });
  writeFileSync(path.join(root, 'a.txt'), 'alpha\nneedle one\nbeta\n');
  writeFileSync(path.join(root, 'nested', 'b.md'), '# Heading\nneedle two\n');
  writeFileSync(path.join(root, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
  return root;
}

test('search_workspace keeps text_search behavior separate and bounded', () => {
  const root = workspace();
  try {
    const legacy = createBuiltinReadTools({ root });
    const local = createLocalSearchTools({ root });
    const legacyNames = legacy.list().map((tool) => tool.id);
    assert.equal(legacyNames.includes('text_search'), true);
    assert.equal(local.list().some((tool) => tool.id === 'text_search'), false);
    assert.deepEqual(local.list().map((tool) => tool.id).sort(), ['find_files', 'search_workspace']);
    for (const tool of local.list()) assert.equal(tool.sideEffect, 'read');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('local search marks oversized file reads as truncated', async () => {
  const root = workspace();
  try {
    writeFileSync(path.join(root, 'large.txt'), `needle ${'x'.repeat(70_000)}`);
    const result = await createLocalSearchTools({ root }).invoke('search_workspace', { path: 'large.txt', pattern: 'needle' });
    assert.equal(result.evidence?.facts.status, 'truncated');
    assert.equal(result.evidence?.facts.fileTruncated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('local search marks summary output truncation', async () => {
  const root = workspace();
  try {
    writeFileSync(path.join(root, 'many.txt'), Array.from({ length: 100 }, (_, index) => `needle ${index} ${'x'.repeat(300)}`).join('\n'));
    const result = await createLocalSearchTools({ root }).invoke('search_workspace', {
      path: 'many.txt', pattern: 'needle', maxMatches: 40,
    });
    assert.equal(result.evidence?.facts.status, 'truncated');
    assert.equal(result.evidence?.facts.outputTruncated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('search_workspace matches literal and regex patterns with bounded context', async () => {
  const root = workspace();
  try {
    const tools = createLocalSearchTools({ root });
    const literal = await tools.invoke('search_workspace', { pattern: 'needle', maxMatches: 5 });
    assert.equal(literal.ok, true);
    assert.equal(literal.evidence?.facts.status, 'ok');
    assert.equal(literal.evidence?.facts.matchCount, 2);
    assert.match(String(literal.summary), /needle one/);
    assert.match(String(literal.summary), /needle two/);

    const regex = await tools.invoke('search_workspace', { pattern: 'needle\\s+\\w+', mode: 'regex' });
    assert.equal(regex.evidence?.facts.status, 'ok');
    assert.match(String(regex.summary), /needle one/);

    const included = await tools.invoke('search_workspace', { pattern: 'needle', include: '*.md', maxMatches: 5 });
    assert.equal(included.evidence?.facts.matchCount, 1);
    assert.match(String(included.summary), /needle two/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('find_files returns bounded metadata and refuses path escapes', async () => {
  const outside = mkdtempSync(path.join(tmpdir(), 'conchbase-local-search-outside-'));
  const root = workspace();
  try {
    writeFileSync(path.join(outside, 'secret-outside.txt'), 'outside');
    symlinkSync(outside, path.join(root, 'outside-link'));
    const tools = createLocalSearchTools({ root });

    const result = await tools.invoke('find_files', { pattern: '*.txt' });
    assert.equal(result.evidence?.facts.status, 'ok');
    assert.match(String(result.summary), /a\.txt/);
    assert.doesNotMatch(String(result.summary), /secret-outside\.txt/);

    await assert.rejects(
      async () => await tools.invoke('find_files', { path: '../', pattern: '*' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'path_escapes_root',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

/**
 * A path-shaped pattern must match the relative path.
 *
 * Matching only the basename made `find_files("docs/START_HERE.md")` answer
 * "No matching files" for a file that exists, which a live model then reported
 * to the user as a missing file.
 */
test('find_files matches a pattern that names a directory', async () => {
  const root = workspace();
  try {
    mkdirSync(path.join(root, 'docs'), { recursive: true });
    writeFileSync(path.join(root, 'docs', 'START_HERE.md'), '# start\n');
    writeFileSync(path.join(root, 'other.md'), '# other\n');
    const tools = createLocalSearchTools({ root });

    const exact = await tools.invoke('find_files', { pattern: 'docs/START_HERE.md' });
    assert.equal(exact.evidence?.facts.status, 'ok');
    assert.match(String(exact.summary), /docs\/START_HERE\.md/);
    assert.doesNotMatch(String(exact.summary), /other\.md/);

    const globbed = await tools.invoke('find_files', { pattern: 'docs/*.md' });
    assert.match(String(globbed.summary), /docs\/START_HERE\.md/);

    const bare = await tools.invoke('find_files', { pattern: '*.md' });
    assert.match(String(bare.summary), /docs\/START_HERE\.md/);
    assert.match(String(bare.summary), /other\.md/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('local search does not read a symlink file that points outside the workspace', async () => {
  const outside = mkdtempSync(path.join(tmpdir(), 'conchbase-local-search-file-outside-'));
  const root = workspace();
  try {
    writeFileSync(path.join(outside, 'secret.txt'), 'needle outside-secret');
    symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'linked.txt'));
    const result = await createLocalSearchTools({ root }).invoke('search_workspace', { pattern: 'needle' });
    assert.equal(String(result.summary).includes('outside-secret'), false);
    assert.equal(result.evidence?.facts.matchCount, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('local search refuses oversized or hostile regex work', async () => {
  const root = workspace();
  try {
    const tools = createLocalSearchTools({ root });
    await assert.rejects(
      async () => await tools.invoke('search_workspace', { pattern: 'a'.repeat(201), mode: 'regex' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'invalid_arguments',
    );
    await assert.rejects(
      async () => await tools.invoke('search_workspace', { pattern: '(a+)+$', mode: 'regex' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'invalid_arguments',
    );
    await assert.rejects(
      async () => await tools.invoke('search_workspace', { pattern: '^(a+){2,}$', mode: 'regex' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'invalid_arguments',
    );
    await assert.rejects(
      async () => await tools.invoke('find_files', { pattern: '*', maxEntries: 1000 }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'invalid_arguments',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('local search reports empty and truncated states', async () => {
  const root = workspace();
  try {
    const tools = createLocalSearchTools({ root });
    const empty = await tools.invoke('search_workspace', { pattern: 'not-present' });
    assert.equal(empty.evidence?.facts.status, 'empty');

    const truncated = await tools.invoke('search_workspace', { pattern: 'needle', maxMatches: 1 });
    assert.equal(truncated.evidence?.facts.status, 'truncated');
    assert.equal(truncated.truncated, true);

    const fileTruncated = await tools.invoke('find_files', { pattern: '*', maxEntries: 1 });
    assert.equal(fileTruncated.evidence?.facts.status, 'truncated');

  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
