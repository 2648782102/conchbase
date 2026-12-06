import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TOOL_CATALOG_CONTRACT_VERSION,
  TOOL_CATALOG_PUBLIC_PATHS,
  createToolCatalog,
} from '../src/runtime/tool-catalog.js';
import { combineToolProviders, ToolRejectedError, type ToolProvider } from '../src/runtime/tool-provider.js';

function provider(
  id: string,
  sideEffect: 'read' | 'write' | 'external' = 'read',
): ToolProvider {
  return {
    list: () => Object.freeze([{ id, version: 1, description: id, sideEffect }]),
    has: (toolId: string) => toolId === id,
    invoke: () => { throw new Error('not called'); },
  };
}

test('tool catalog lists id family version side effect and grant requirement', () => {
  assert.equal(TOOL_CATALOG_CONTRACT_VERSION, 7);
  assert.deepEqual([...TOOL_CATALOG_PUBLIC_PATHS], ['/v1/tool-catalog']);
  const catalog = createToolCatalog(combineToolProviders([
    provider('workspace_read'),
    provider('workspace_write', 'write'),
    provider('web_search', 'external'),
    provider('search_workspace'),
    provider('git_status'),
    provider('mcp_notes_post', 'external'),
    provider('document_read'),
    provider('document_info'),
    provider('archive_list'),
    provider('mail_send', 'external'),
    provider('message_send', 'external'),
  ]));
  assert.equal(catalog.version, 7);
  assert.equal(catalog.tools.length, 11);
  assert.deepEqual(catalog.tools.find((tool) => tool.id === 'web_search'), {
    id: 'web_search',
    family: 'search',
    version: 1,
    sideEffect: 'external',
    requiresGrant: true,
  });
  assert.equal(catalog.tools.find((tool) => tool.id === 'workspace_read')?.family, 'core-local');
  assert.equal(catalog.tools.find((tool) => tool.id === 'workspace_write')?.family, 'core-local-write');
  assert.equal(catalog.tools.find((tool) => tool.id === 'git_status')?.family, 'git');
  assert.equal(catalog.tools.find((tool) => tool.id === 'mcp_notes_post')?.family, 'external-provider');
  assert.equal(catalog.tools.find((tool) => tool.id === 'document_read')?.family, 'documents');
  assert.equal(catalog.tools.find((tool) => tool.id === 'archive_list')?.family, 'documents');
});

test('tool catalog rejects duplicate ids and invalid side effects', () => {
  assert.throws(
    () => createToolCatalog(combineToolProviders([provider('workspace_read'), provider('workspace_read')])),
    (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'duplicate_tool',
  );
  const malformed = {
    list: () => [{ id: 'valid_id', version: 1, description: 'x', sideEffect: 'trusted' }],
    has: () => true,
    invoke: () => { throw new Error('not called'); },
  } as unknown as ToolProvider;
  assert.throws(
    () => createToolCatalog(malformed),
    (cause: unknown) => cause instanceof Error && cause.message.includes('invalid_tool_side_effect'),
  );
});

test('tool catalog does not expose credentials or arguments', () => {
  const catalog = createToolCatalog(provider('web_search', 'external'));
  const serialized = JSON.stringify(catalog);
  for (const forbidden of ['password', 'token', 'appKey', 'properties', 'parameters', 'query']) {
    assert.equal(serialized.includes(forbidden), false, `${forbidden} must not appear in the catalog`);
  }
});
