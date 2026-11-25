import { contentDigest } from './digest.js';
import { DraftValidationError, type DraftStore } from './draft-store.js';
import { requiredString } from './tool-parameter.js';
import {
  ToolRejectedError,
  type ToolArguments,
  type ToolDefinition,
  type ToolExecutionResult,
  type ToolProvider,
} from './tool-provider.js';
import { withToolStatus } from './tool-result.js';

export interface DraftToolsOptions {
  readonly store: DraftStore;
  readonly now?: () => string;
}

const STR = { type: 'string' } as const;
const INT = { type: 'integer', minimum: 1 } as const;

function definition(id: string, required: readonly string[], optional: readonly string[] = []): ToolDefinition {
  const shape: Readonly<Record<string, unknown>> = Object.freeze(Object.fromEntries([
    ...required.map((name) => [name, name === 'expectedRevision' ? INT : STR]),
    ...optional.map((name) => [name, name === 'expectedRevision' ? INT : STR]),
  ]));
  return Object.freeze({
    id,
    version: 1,
    description: `Create or manage a local ${id.startsWith('mail') ? 'mail' : 'message'} draft. Nothing is sent.`,
    sideEffect: id.endsWith('list') ? 'read' : 'write',
    parameters: Object.freeze({
      type: 'object',
      properties: shape,
      required: Object.freeze(required),
      additionalProperties: false,
    }),
  });
}

const definitions: readonly ToolDefinition[] = Object.freeze([
  definition('mail_draft_create', ['recipient', 'subject', 'body', 'idempotencyKey']),
  definition('mail_draft_update', ['id', 'expectedRevision'], ['recipient', 'subject', 'body']),
  definition('mail_draft_list', []),
  definition('mail_draft_delete', ['id', 'confirm'], ['reason']),
  definition('message_draft_create', ['recipient', 'body', 'idempotencyKey']),
  definition('message_draft_update', ['id', 'expectedRevision'], ['recipient', 'body']),
  definition('message_draft_list', []),
  definition('message_draft_delete', ['id', 'confirm'], ['reason']),
]);

function optional(args: ToolArguments, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ToolRejectedError('invalid_arguments', `${key} must be a string.`);
  return value;
}

function result(toolId: string, facts: Record<string, string | number | boolean>, summary: string): ToolExecutionResult {
  return withToolStatus({
    ok: true,
    summary,
    digest: contentDigest(`${toolId}:${JSON.stringify(facts)}`),
    bytes: Buffer.byteLength(summary, 'utf8'),
  }, 'ok', facts);
}

export function createDraftTools(options: DraftToolsOptions): ToolProvider {
  const now = options.now ?? (() => new Date().toISOString());
  const store = options.store;

  async function invoke(toolId: string, args: ToolArguments): Promise<ToolExecutionResult> {
    const mail = toolId.startsWith('mail');
    const action = toolId.endsWith('create') ? 'create'
      : toolId.endsWith('update') ? 'update'
        : toolId.endsWith('list') ? 'list' : 'delete';
    try {
      if (action === 'list') {
        const drafts = store.listDrafts().filter((draft) => draft.channel === (mail ? 'mail' : 'message')).slice(0, 50);
        return result(toolId, { count: drafts.length }, drafts.length === 0
          ? `No local ${mail ? 'mail' : 'message'} drafts.`
          : drafts.map((draft) => `${draft.id} | ${draft.status} | ${draft.subject || '(no subject)'} | ${draft.recipient}`).join('\n'));
      }
      if (action === 'create') {
        const draft = store.createDraft({
          channel: mail ? 'mail' : 'message',
          recipient: requiredString(args, 'recipient'),
          ...(mail ? { subject: requiredString(args, 'subject') } : {}),
          ...(optional(args, 'subject') ? { subject: optional(args, 'subject')! } : {}),
          body: requiredString(args, 'body'),
          idempotencyKey: requiredString(args, 'idempotencyKey'),
        }, now());
        return result(toolId, {
          id: draft.id, revision: draft.revision, idempotencyKey: requiredString(args, 'idempotencyKey'),
        }, `Created local ${mail ? 'mail' : 'message'} draft ${draft.id}. Nothing was sent.`);
      }
      const id = requiredString(args, 'id');
      if (action === 'update') {
        const revision = args.expectedRevision;
        if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) {
          throw new ToolRejectedError('invalid_arguments', 'expectedRevision must be a positive integer.');
        }
        const draft = store.updateDraft(id, revision, {
          ...(optional(args, 'recipient') ? { recipient: optional(args, 'recipient')! } : {}),
          ...(optional(args, 'subject') ? { subject: optional(args, 'subject')! } : {}),
          ...(optional(args, 'body') ? { body: optional(args, 'body')! } : {}),
        }, now());
        return result(toolId, { id: draft.id, revision: draft.revision }, `Updated local draft ${draft.id}.`);
      }
      if (args.confirm !== 'DISCARD') {
        throw new ToolRejectedError('confirmation_required', `${toolId} requires confirm: "DISCARD".`);
      }
      store.discardDraft(id, optional(args, 'reason') ?? '', now());
      return result(toolId, { id, discarded: true }, `Discarded local draft ${id}. Nothing was sent.`);
    } catch (cause) {
      if (cause instanceof ToolRejectedError) throw cause;
      if (cause instanceof DraftValidationError) throw new ToolRejectedError('invalid_arguments', cause.message);
      throw new ToolRejectedError('unavailable', 'local draft tool failed.');
    }
  }

  return Object.freeze({
    list: () => definitions,
    has: (toolId: string) => definitions.some((definition) => definition.id === toolId),
    invoke,
  });
}
