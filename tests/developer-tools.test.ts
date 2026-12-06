import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseTestCommands,
  createDeveloperTools,
  type TestCommandPolicy,
} from '../src/runtime/developer-tools.js';
import { ToolRejectedError } from '../src/runtime/tool-provider.js';

function workspace(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'conchbase-developer-'));
  writeFileSync(path.join(root, 'a.txt'), 'alpha\nbeta\n');
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('test command policy allows only bounded operator declarations', () => {
  const valid = parseTestCommands([
    { id: 'unit', command: 'npm', args: ['test'], cwd: '.', timeoutMs: 5000 },
  ], process.cwd());
  assert.equal(valid[0]?.id, 'unit');
  assert.throws(() => parseTestCommands([{ id: 'x', command: 'sh', args: ['-c', 'id'] }], process.cwd()), /command/);
  assert.throws(() => parseTestCommands([{ id: 'x', command: 'node', args: ['--eval', 'process.exit()'] }], process.cwd()), /argument|forbidden/i);
  assert.throws(() => parseTestCommands([{ id: 'x', command: 'node', cwd: '../' }], process.cwd()), /cwd/);
  assert.throws(() => parseTestCommands([{ id: 'x', command: 'node', timeoutMs: 200000 }], process.cwd()), /timeout/);
  assert.throws(() => parseTestCommands([{ id: 'x', command: 'node', args: ['sk-abcdefghijklmnopqrstuvwxyz'] }], process.cwd()), /secret/);
});

test('developer tools advertise strict schemas and safe side effects', () => {
  const { root, cleanup } = workspace();
  try {
    const tools = createDeveloperTools({ root, commands: [] });
    assert.deepEqual(tools.list().map((tool) => tool.id), ['diff_apply', 'test_run', 'repo_search']);
    assert.equal(tools.list()[0]?.sideEffect, 'write');
    assert.equal(tools.list()[1]?.sideEffect, 'read');
    assert.equal(tools.list()[2]?.sideEffect, 'read');
    for (const tool of tools.list()) {
      assert.equal((tool.parameters as { additionalProperties?: unknown }).additionalProperties, false);
    }
  } finally { cleanup(); }
});

test('diff_apply dry run, digest, and confirmation protect workspace files', async () => {
  const { root, cleanup } = workspace();
  try {
    const tools = createDeveloperTools({ root, commands: [] });
    const patch = [
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,2 +1,2 @@',
      ' alpha',
      '-beta',
      '+gamma',
    ].join('\n');
    const dry = await tools.invoke('diff_apply', { patch });
    assert.equal(dry.evidence?.facts.status, 'needs_confirmation');
    const digest = String(dry.evidence?.facts.digest);
    assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'alpha\nbeta\n');
    await assert.rejects(
      async () => await tools.invoke('diff_apply', { patch, confirm: 'APPLY', digest: 'wrong' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'digest_mismatch',
    );
    const applied = await tools.invoke('diff_apply', { patch, confirm: 'APPLY', digest });
    assert.equal(applied.evidence?.facts.status, 'ok');
    assert.equal(readFileSync(path.join(root, 'a.txt'), 'utf8'), 'alpha\ngamma\n');
  } finally { cleanup(); }
});

test('diff_apply refuses paths outside the workspace and symlink targets', async () => {
  const outside = mkdtempSync(path.join(tmpdir(), 'conchbase-dev-outside-'));
  const { root, cleanup } = workspace();
  try {
    writeFileSync(path.join(outside, 'file.txt'), 'safe\n');
    symlinkSync(path.join(outside, 'file.txt'), path.join(root, 'linked.txt'));
    const tools = createDeveloperTools({ root, commands: [] });
    const escape = ['--- a/../evil.txt', '+++ b/../evil.txt', '@@ -0,0 +1 @@', '+x'].join('\n');
    await assert.rejects(
      async () => await tools.invoke('diff_apply', { patch: escape }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'path_escapes_root',
    );
    const linkPatch = ['--- a/linked.txt', '+++ b/linked.txt', '@@ -1 +1 @@', '-safe', '+changed'].join('\n');
    await assert.rejects(
      async () => await tools.invoke('diff_apply', { patch: linkPatch }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'path_escapes_root',
    );
  } finally {
    cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test('test_run accepts only declared ids and bounds output', async () => {
  const { root, cleanup } = workspace();
  writeFileSync(path.join(root, 'print-ok.cjs'), 'process.stdout.write("ok")\n');
  const commands: TestCommandPolicy = parseTestCommands([
    { id: 'echo', command: 'node', args: ['print-ok.cjs'], cwd: '.', timeoutMs: 5000 },
  ], root);
  try {
    const tools = createDeveloperTools({ root, commands });
    const result = await tools.invoke('test_run', { id: 'echo' });
    assert.equal(result.evidence?.facts.status, 'ok');
    assert.match(String(result.summary), /ok/);
    await assert.rejects(
      async () => await tools.invoke('test_run', { id: 'undeclared' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unknown_test_command',
    );
  } finally { cleanup(); }
});

test('repo_search delegates to bounded local search', async () => {
  const { root, cleanup } = workspace();
  try {
    const result = await createDeveloperTools({ root, commands: [] }).invoke('repo_search', { pattern: 'beta' });
    assert.equal(result.evidence?.facts.status, 'ok');
    assert.match(String(result.summary), /a\.txt/);
  } finally { cleanup(); }
});
