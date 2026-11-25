import { contentDigest } from './digest.js';
import {
  LocalTimeValidationError,
  type LocalTimeStore,
} from './local-time-store.js';
import { requiredString } from './tool-parameter.js';
import {
  ToolRejectedError,
  type ToolArguments,
  type ToolDefinition,
  type ToolExecutionResult,
  type ToolProvider,
} from './tool-provider.js';
import { withToolStatus } from './tool-result.js';

export interface LocalTimeToolsOptions {
  readonly store: LocalTimeStore;
  readonly now?: () => string;
}

const STR = { type: 'string' } as const;
const properties = (names: readonly string[]): Readonly<Record<string, unknown>> =>
  Object.freeze(Object.fromEntries(names.map((name) => [name, STR])));

function definition(
  id: string,
  required: readonly string[],
  optional: readonly string[] = [],
): ToolDefinition {
  return Object.freeze({
    id,
    version: 1,
    description: `Local ${id.startsWith('calendar') ? 'calendar' : 'reminder'} tool. No external service is contacted.`,
    sideEffect: id.endsWith('list') ? 'read' : 'write',
    parameters: Object.freeze({
      type: 'object',
      properties: properties([...required, ...optional]),
      required: Object.freeze(required),
      additionalProperties: false,
    }),
  });
}

const definitions: readonly ToolDefinition[] = Object.freeze([
  definition('calendar_list', []),
  definition('calendar_create', ['title', 'startAt', 'endAt', 'idempotencyKey'], ['note', 'location', 'recurrence']),
  definition('calendar_update', ['id', 'expectedRevision'], ['title', 'startAt', 'endAt', 'note', 'location', 'recurrence']),
  definition('calendar_delete', ['id', 'confirm'], ['reason']),
  definition('reminder_list', []),
  definition('reminder_create', ['title', 'dueAt', 'idempotencyKey'], ['note']),
  definition('reminder_snooze', ['id', 'dueAt']),
  definition('reminder_complete', ['id']),
]);

function optional(args: ToolArguments, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ToolRejectedError('invalid_arguments', `${key} must be a string.`);
  return value;
}

function required(args: ToolArguments, key: string): string {
  try {
    return requiredString(args, key);
  } catch {
    throw new ToolRejectedError('invalid_arguments', `${key} is required.`);
  }
}

function result(toolId: string, facts: Record<string, string | number | boolean>, summary: string): ToolExecutionResult {
  return withToolStatus({
    ok: true,
    summary,
    digest: contentDigest(`${toolId}:${JSON.stringify(facts)}`),
    bytes: Buffer.byteLength(summary, 'utf8'),
  }, 'ok', facts);
}

export function createLocalTimeTools(options: LocalTimeToolsOptions): ToolProvider {
  const now = options.now ?? (() => new Date().toISOString());
  const store = options.store;

  async function invoke(toolId: string, args: ToolArguments): Promise<ToolExecutionResult> {
    try {
      if (toolId === 'calendar_list') {
        const events = store.listCalendarEvents().slice(0, 50);
        return result(toolId, { count: events.length }, events.length === 0
          ? 'No local calendar events.'
          : events.map((event) => `${event.id} | ${event.title} | ${event.startAt} | ${event.status}`).join('\n'));
      }
      if (toolId === 'calendar_create') {
        const event = store.createCalendarEvent({
          title: required(args, 'title'),
          startAt: required(args, 'startAt'),
          endAt: required(args, 'endAt'),
          ...(optional(args, 'note') ? { note: optional(args, 'note')! } : {}),
          ...(optional(args, 'location') ? { location: optional(args, 'location')! } : {}),
          ...(optional(args, 'recurrence') ? { recurrence: optional(args, 'recurrence')! } : {}),
          idempotencyKey: required(args, 'idempotencyKey'),
        }, now());
        return result(toolId, {
          id: event.id, revision: event.revision, idempotencyKey: required(args, 'idempotencyKey'),
        }, `Created local calendar event ${event.id}: ${event.title}.`);
      }
      if (toolId === 'calendar_update') {
        const event = store.updateCalendarEvent(
          required(args, 'id'),
          Number(required(args, 'expectedRevision')),
          {
            ...(optional(args, 'title') ? { title: optional(args, 'title')! } : {}),
            ...(optional(args, 'startAt') ? { startAt: optional(args, 'startAt')! } : {}),
            ...(optional(args, 'endAt') ? { endAt: optional(args, 'endAt')! } : {}),
            ...(optional(args, 'note') ? { note: optional(args, 'note')! } : {}),
            ...(optional(args, 'location') ? { location: optional(args, 'location')! } : {}),
            ...(optional(args, 'recurrence') ? { recurrence: optional(args, 'recurrence')! } : {}),
          },
          now(),
        );
        return result(toolId, { id: event.id, revision: event.revision }, `Updated local calendar event ${event.id}.`);
      }
      if (toolId === 'calendar_delete') {
        if (args.confirm !== 'DELETE') {
          throw new ToolRejectedError('confirmation_required', 'calendar_delete requires confirm: "DELETE".');
        }
        const id = required(args, 'id');
        const deleted = store.deleteCalendarEvent(id, optional(args, 'reason') ?? '', now());
        if (!deleted) throw new ToolRejectedError('not_found');
        return result(toolId, { id, deleted: true }, `Cancelled local calendar event ${id}.`);
      }
      if (toolId === 'reminder_list') {
        const reminders = store.listReminders().slice(0, 50);
        return result(toolId, { count: reminders.length }, reminders.length === 0
          ? 'No local reminders.'
          : reminders.map((item) => `${item.id} | ${item.title} | ${item.dueAt} | ${item.status}`).join('\n'));
      }
      if (toolId === 'reminder_create') {
        const reminder = store.createReminder({
          title: required(args, 'title'),
          dueAt: required(args, 'dueAt'),
          ...(optional(args, 'note') ? { note: optional(args, 'note')! } : {}),
          idempotencyKey: required(args, 'idempotencyKey'),
        }, now());
        return result(toolId, {
          id: reminder.id, revision: reminder.revision, idempotencyKey: required(args, 'idempotencyKey'),
        }, `Created local reminder ${reminder.id}: ${reminder.title}.`);
      }
      if (toolId === 'reminder_snooze') {
        const reminder = store.snoozeReminder(required(args, 'id'), required(args, 'dueAt'), now());
        return result(toolId, { id: reminder.id, revision: reminder.revision }, `Snoozed local reminder ${reminder.id}.`);
      }
      if (toolId === 'reminder_complete') {
        const reminder = store.completeReminder(required(args, 'id'), now());
        return result(toolId, { id: reminder.id, revision: reminder.revision }, `Completed local reminder ${reminder.id}.`);
      }
      throw new ToolRejectedError('unknown_tool');
    } catch (cause) {
      if (cause instanceof ToolRejectedError) throw cause;
      if (cause instanceof LocalTimeValidationError) throw new ToolRejectedError('invalid_arguments', cause.message);
      throw new ToolRejectedError('unavailable', 'local time tool failed.');
    }
  }

  return Object.freeze({
    list: () => definitions,
    has: (toolId: string) => definitions.some((definition) => definition.id === toolId),
    invoke,
  });
}
