import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/http/create-app.js';

test('read-only status routes return the documented API shapes', async () => {
  const app = createApp({ logger: false });

  try {
    const index = await app.inject({ method: 'GET', url: '/' });
    assert.equal(index.statusCode, 200);
    assert.equal(index.json().service, 'conchbase');
    assert.equal(index.json().entryPoints.conversations, '/v1/agent-chat/conversations');
    assert.match(index.json().hint, /agent-chat\/conversations/);

    const health = await app.inject({ method: 'GET', url: '/v1/health' });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), {
      status: 'ok',
      service: 'conchbase',
      apiVersion: 1,
    });

    const runtime = await app.inject({ method: 'GET', url: '/v1/runtime' });
    assert.equal(runtime.statusCode, 200);
    assert.deepEqual(runtime.json(), {
      name: 'Conchbase',
      version: '1.0.0',
      state: 'ready',
      permissionLevel: 'standard',
      executionMode: 'restricted',
      executionModeIsLegacy: true,
      capabilities: [],
    });

    const tasks = await app.inject({ method: 'GET', url: '/v1/tasks' });
    assert.equal(tasks.statusCode, 503);
  } finally {
    await app.close();
  }

  const configured = createApp({ logger: false, taskService: {} as never });
  try {
    const runtime = await configured.inject({ method: 'GET', url: '/v1/runtime' });
    assert.deepEqual(runtime.json<{ capabilities: string[] }>().capabilities, [
      'tasks',
      'events',
      'models',
      'streaming-output',
      'configuration-revisions',
      'composition-execution',
      'tool-approval-ledger',
      'provider-tool-call-observation',
      'agents',
      'provider-neutral-model-catalog',
      'durable-work-contract',
      'authenticated-pairing',
      'asynchronous-work-control',
      'local-source-policy',
      'capability-directory',
      'write-only-secret-handles',
      'execution-modes',
    ]);
  } finally {
    await configured.close();
  }
});

test('tool catalog is additive and does not change the runtime capabilities array', async () => {
  const app = createApp({ logger: false });
  try {
    const catalog = await app.inject({ method: 'GET', url: '/v1/tool-catalog' });
    assert.equal(catalog.statusCode, 200);
    assert.equal(catalog.json().version, 1);
    assert.deepEqual(catalog.json().paths, ['/v1/tool-catalog']);
    assert.deepEqual(catalog.json().tools, []);

    const runtime = await app.inject({ method: 'GET', url: '/v1/runtime' });
    assert.equal(Array.isArray(runtime.json().capabilities), true);
    assert.equal(runtime.json().capabilities.includes('tool-catalog'), false);
  } finally {
    await app.close();
  }
});
