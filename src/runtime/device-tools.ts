import os from 'node:os';
import { spawn } from 'node:child_process';
import { contentDigest } from './digest.js';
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

export interface DeviceAdapters {
  readonly notify?: (title: string, message: string) => Promise<void>;
  readonly clipboardRead?: () => Promise<string>;
  readonly clipboardWrite?: (value: string) => Promise<void>;
}

const MAX_TITLE = 120;
const MAX_MESSAGE = 500;
const MAX_CLIPBOARD = 20_000;

const definitions: readonly ToolDefinition[] = Object.freeze([
  Object.freeze({
    id: 'system_info', version: 1, sideEffect: 'read',
    description: 'Report coarse runtime facts without environment, user, host, or path details.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  }),
  Object.freeze({
    id: 'notify', version: 1, sideEffect: 'write',
    description: 'Show a bounded local notification through the configured Runtime adapter. Nothing is sent externally.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: MAX_TITLE },
        message: { type: 'string', minLength: 1, maxLength: MAX_MESSAGE },
      },
      required: ['title', 'message'],
      additionalProperties: false,
    },
  }),
  Object.freeze({
    id: 'clipboard_read', version: 1, sideEffect: 'read',
    description: 'Read bounded text from the configured local clipboard adapter.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  }),
  Object.freeze({
    id: 'clipboard_write', version: 1, sideEffect: 'write',
    description: 'Write bounded text to the configured local clipboard adapter.',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', minLength: 1, maxLength: MAX_CLIPBOARD } },
      required: ['text'],
      additionalProperties: false,
    },
  }),
]);

function bounded(value: string, label: string, max: number): string {
  const text = value.trim();
  if (text.length === 0 || text.length > max) {
    throw new ToolRejectedError('invalid_arguments', `${label} must be 1-${max} characters.`);
  }
  if (containsSecretLike(text) || containsSensitiveUrlTarget(text)) {
    throw new ToolRejectedError('invalid_arguments', `${label} contains secret-like content.`);
  }
  return text;
}

function result(toolId: string, facts: Record<string, string | number | boolean>, summary: string): ToolExecutionResult {
  return withToolStatus({
    ok: true,
    summary: summary.slice(0, 20_000),
    digest: contentDigest(`${toolId}:${JSON.stringify(facts)}`),
    bytes: Buffer.byteLength(summary.slice(0, 20_000), 'utf8'),
    truncated: summary.length > 20_000,
  }, summary.length > 20_000 ? 'truncated' : 'ok', facts);
}

export function createDeviceTools(options: { readonly adapters?: DeviceAdapters } = {}): ToolProvider {
  const adapters = options.adapters ?? {};
  async function invoke(toolId: string, args: ToolArguments): Promise<ToolExecutionResult> {
    if (toolId === 'system_info') {
      const facts = {
        platform: os.platform(),
        arch: os.arch(),
        nodeVersion: process.version,
        runtimeVersion: '1.0.0',
        workspaceConfigured: typeof args.workspaceConfigured === 'boolean' ? args.workspaceConfigured : false,
      };
      return result(toolId, facts, `Conchbase runtime on ${facts.platform}/${facts.arch}, Node ${facts.nodeVersion}.`);
    }
    if (toolId === 'notify') {
      if (!adapters.notify) throw new ToolRejectedError('unavailable', 'no local notification adapter is configured.');
      const title = bounded(requiredString(args, 'title'), 'title', MAX_TITLE);
      const message = bounded(requiredString(args, 'message'), 'message', MAX_MESSAGE);
      await adapters.notify(title, message);
      return result(toolId, { titleLength: title.length, messageLength: message.length }, `Local notification queued: ${title}.`);
    }
    if (toolId === 'clipboard_read') {
      if (!adapters.clipboardRead) throw new ToolRejectedError('unavailable', 'no clipboard adapter is configured.');
      const text = await adapters.clipboardRead();
      if (containsSecretLike(text) || containsSensitiveUrlTarget(text)) {
        return result(toolId, { withheld: true }, 'Clipboard content withheld: secret-like content detected.');
      }
      const truncated = text.length > MAX_CLIPBOARD;
      return result(toolId, { bytes: Buffer.byteLength(text, 'utf8'), truncated }, text.slice(0, MAX_CLIPBOARD));
    }
    if (toolId === 'clipboard_write') {
      if (!adapters.clipboardWrite) throw new ToolRejectedError('unavailable', 'no clipboard adapter is configured.');
      const text = bounded(requiredString(args, 'text'), 'text', MAX_CLIPBOARD);
      await adapters.clipboardWrite(text);
      return result(toolId, { bytes: Buffer.byteLength(text, 'utf8') }, `Wrote ${text.length} characters to the local clipboard.`);
    }
    throw new ToolRejectedError('unknown_tool');
  }
  return Object.freeze({
    list: () => definitions,
    has: (toolId: string) => definitions.some((definition) => definition.id === toolId),
    invoke,
  });
}


/**
 * macOS production adapters.
 *
 * These are deliberately narrow: each is a fixed command with no model-supplied
 * argv. They are only constructed when the operator enables device tools on
 * darwin, and every failure degrades to `unavailable` instead of spawning a
 * shell.
 */
export function createMacOsDeviceAdapters(options: {
  readonly run?: (args: readonly string[], stdin?: string) => Promise<{ code: number; stdout: string; stderr: string }>;
} = {}): DeviceAdapters {
  const run = options.run ?? ((args: readonly string[], stdin?: string) => new Promise((resolve) => {
    const child = spawn(args[0]!, [...args.slice(1)], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', () => resolve({ code: 127, stdout: '', stderr: 'adapter unavailable' }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  }));
  return Object.freeze({
    async clipboardRead() {
      const result = await run(['pbpaste']);
      if (result.code !== 0) throw new ToolRejectedError('unavailable', 'clipboard read failed.');
      return result.stdout;
    },
    async clipboardWrite(value: string) {
      const result = await run(['pbcopy'], value);
      if (result.code !== 0) throw new ToolRejectedError('unavailable', 'clipboard write failed.');
    },
    async notify(title: string, message: string) {
      const script = `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`;
      const result = await run(['osascript', '-e', script]);
      if (result.code !== 0) throw new ToolRejectedError('unavailable', 'notification failed.');
    },
  });
}
