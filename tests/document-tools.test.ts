import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDocumentTools } from '../src/runtime/document-tools.js';
import { ToolRejectedError } from '../src/runtime/tool-provider.js';

function withRoot(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(tmpdir(), 'conchbase-document-tools-'));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('document tools are read-only and advertise strict schemas', () => {
  const { root, cleanup } = withRoot();
  try {
    const tools = createDocumentTools({ root });
    assert.deepEqual(tools.list().map((tool) => tool.id), [
      'document_read',
      'document_info',
      'archive_list',
    ]);
    for (const tool of tools.list()) {
      assert.equal(tool.version, 1);
      assert.equal(tool.sideEffect, 'read');
      assert.equal((tool.parameters as { additionalProperties?: unknown }).additionalProperties, false);
    }
    assert.deepEqual(
      (tools.list()[0]?.parameters as { required?: unknown }).required,
      ['path'],
    );
    assert.deepEqual(
      (tools.list()[1]?.parameters as { required?: unknown }).required,
      ['path'],
    );
    assert.deepEqual(
      (tools.list()[2]?.parameters as { required?: unknown }).required,
      ['path'],
    );
    assert.equal(tools.has('document_read'), true);
    assert.equal(tools.has('nope'), false);
    assert.throws(
      () => tools.invoke('nope', { path: 'a.txt' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unknown_tool',
    );
  } finally {
    cleanup();
  }
});
