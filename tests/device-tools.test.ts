import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { createDeviceTools, createMacOsDeviceAdapters, type DeviceAdapters } from '../src/runtime/device-tools.js';
import { ToolRejectedError } from '../src/runtime/tool-provider.js';

function adapters(): DeviceAdapters {
  let clipboard = '';
  const notifications: readonly string[] = [];
  return Object.freeze({
    notify: async (title: string, message: string) => { (notifications as string[]).push(`${title}: ${message}`); },
    clipboardRead: async () => clipboard,
    clipboardWrite: async (value: string) => { clipboard = value; },
  });
}

test('device tools advertise strict schemas and safe side effects', () => {
  const tools = createDeviceTools({ adapters: adapters() });
  assert.deepEqual(tools.list().map((tool) => tool.id), [
    'system_info', 'notify', 'clipboard_read', 'clipboard_write',
  ]);
  assert.deepEqual(tools.list().map((tool) => tool.sideEffect), ['read', 'write', 'read', 'write']);
  for (const tool of tools.list()) {
    assert.equal((tool.parameters as { additionalProperties?: unknown }).additionalProperties, false);
  }
});

test('system_info exposes only coarse runtime facts', async () => {
  const result = await createDeviceTools({ adapters: adapters() }).invoke('system_info', {});
  assert.equal(result.evidence?.facts.status, 'ok');
  assert.equal(result.evidence?.facts.platform, os.platform());
  for (const forbidden of [process.env.HOME ?? 'home-dir', process.cwd(), os.hostname(), os.userInfo().username]) {
    if (forbidden.length > 0) assert.equal(String(result.summary).includes(forbidden), false);
  }
});

test('notify bounds text and refuses secret-like content', async () => {
  const tools = createDeviceTools({ adapters: adapters() });
  const ok = await tools.invoke('notify', { title: 'Done', message: 'Task finished' });
  assert.equal(ok.evidence?.facts.status, 'ok');
  await assert.rejects(
    async () => await tools.invoke('notify', { title: 'Key', message: 'sk-abcdefghijklmnopqrstuvwxyz' }),
    (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'invalid_arguments',
  );
});

test('clipboard tools round trip bounded text and fail closed without an adapter', async () => {
  const withAdapters = createDeviceTools({ adapters: adapters() });
  await withAdapters.invoke('clipboard_write', { text: 'hello' });
  const read = await withAdapters.invoke('clipboard_read', {});
  assert.match(String(read.summary), /hello/);
  const withoutAdapters = createDeviceTools({});
  await assert.rejects(
    async () => await withoutAdapters.invoke('clipboard_read', {}),
    (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unavailable',
  );
});

test('macOS adapters run fixed commands and surface failures as unavailable', async () => {
  const calls: string[][] = [];
  const adapters = createMacOsDeviceAdapters({
    run: async (args) => {
      calls.push([...args]);
      return { code: 0, stdout: 'clipboard text', stderr: '' };
    },
  });
  assert.equal(await adapters.clipboardRead?.(), 'clipboard text');
  await adapters.clipboardWrite?.('value');
  await adapters.notify?.('Title', 'Message');
  assert.deepEqual(calls.map((args) => args[0]), ['pbpaste', 'pbcopy', 'osascript']);
  assert.equal(calls[2]?.includes('shell'), false);

  const failing = createMacOsDeviceAdapters({
    run: async () => ({ code: 1, stdout: '', stderr: 'denied' }),
  });
  await assert.rejects(
    async () => await failing.notify?.('Title', 'Message'),
    (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unavailable',
  );
});
