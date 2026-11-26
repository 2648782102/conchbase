import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createImageTools } from '../src/runtime/image-tools.js';
import { ToolRejectedError } from '../src/runtime/tool-provider.js';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF9BQAAAABJRU5ErkJggg==',
  'base64',
);

function workspace() {
  const root = mkdtempSync(path.join(tmpdir(), 'conchbase-image-'));
  writeFileSync(path.join(root, 'chart.png'), PNG);
  writeFileSync(path.join(root, 'notes.txt'), 'not an image');
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('image_read sends a workspace image to the vision model once', async () => {
  const { root, cleanup } = workspace();
  const calls: { mediaType: string; dataUrl: string; question: string }[] = [];
  try {
    const tools = createImageTools({
      root,
      vision: async (input) => { calls.push(input); return 'A single red pixel.'; },
    });
    const result = await tools.invoke('image_read', { path: 'chart.png', question: 'What is shown?' });
    assert.equal(result.evidence?.facts.status, 'ok');
    assert.match(String(result.summary), /red pixel/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.mediaType, 'image/png');
    assert.ok(calls[0]?.dataUrl.startsWith('data:image/png;base64,'));
    assert.equal(calls[0]?.question, 'What is shown?');
  } finally { cleanup(); }
});

test('image_read fails closed without a vision model or for a non-image', async () => {
  const { root, cleanup } = workspace();
  try {
    await assert.rejects(
      async () => await createImageTools({ root }).invoke('image_read', { path: 'chart.png' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unavailable',
    );
    await assert.rejects(
      async () => await createImageTools({ root, vision: async () => 'x' }).invoke('image_read', { path: 'notes.txt' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'unsupported_format',
    );
  } finally { cleanup(); }
});

test('image_read refuses paths outside the workspace', async () => {
  const outside = mkdtempSync(path.join(tmpdir(), 'conchbase-image-out-'));
  const { root, cleanup } = workspace();
  try {
    writeFileSync(path.join(outside, 'secret.png'), PNG);
    symlinkSync(path.join(outside, 'secret.png'), path.join(root, 'linked.png'));
    const tools = createImageTools({ root, vision: async () => 'x' });
    await assert.rejects(
      async () => await tools.invoke('image_read', { path: '../secret.png' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'path_escapes_root',
    );
    await assert.rejects(
      async () => await tools.invoke('image_read', { path: 'linked.png' }),
      (cause: unknown) => cause instanceof ToolRejectedError && cause.code === 'path_escapes_root',
    );
  } finally {
    cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});
