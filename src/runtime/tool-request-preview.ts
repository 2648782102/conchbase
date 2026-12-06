/**
 * A bounded, renderable summary of a pending write request.
 *
 * Computed at request time from the arguments the caller already supplied; it is
 * never persisted, so it cannot drift from durable state. It is safe to render
 * in a client: the target is workspace-relative, the diff is bounded, and
 * secret-like content is withheld rather than shown.
 */
import { contentDigest } from './digest.js';
import { containsSecretLike } from './secret-filter.js';

function contentPreviewDigest(value: string): string {
  return contentDigest(value).slice(0, 24);
}

export const PREVIEW_LIMITS = Object.freeze({
  target: 200,
  summary: 240,
  diffBytes: 2_000,
  riskNote: 240,
});

export type PreviewEffect = 'create' | 'modify' | 'delete';

export interface ToolRequestPreview {
  readonly targetLabel: string;
  readonly effect: PreviewEffect;
  readonly reversible: boolean;
  readonly summary: string;
  readonly diff?: string;
  readonly riskNote?: string;
}

/** Tools that change a file, and so can produce a preview. */
const WRITE_TOOLS = new Set(['workspace_write']);
const LOCAL_TIME_TOOLS = new Set([
  'calendar_create', 'calendar_update', 'calendar_delete',
  'reminder_create', 'reminder_snooze', 'reminder_complete',
]);
const KNOWLEDGE_TOOLS = new Set(['memory_retract', 'project_export']);
const DEVELOPER_TOOLS = new Set(['diff_apply']);
function knowledgePreview(input: { readonly toolName: string; readonly arguments: Readonly<Record<string, unknown>> }): ToolRequestPreview | null {
  if (!KNOWLEDGE_TOOLS.has(input.toolName)) return null;
  const value = typeof input.arguments.id === 'string' ? input.arguments.id : input.arguments.projectId;
  const target = typeof value === 'string' ? value.slice(0, 80) : input.toolName;
  return Object.freeze({
    targetLabel: `${input.toolName}: ${target}`.slice(0, PREVIEW_LIMITS.target),
    effect: 'modify',
    reversible: false,
    summary: `${input.toolName}: runtime-owned operation`,
    riskNote: input.toolName === 'memory_retract' ? 'retraction cannot be silently undone' : 'exports Runtime-owned project data',
  });
}

const DRAFT_TOOLS = new Set([
  'mail_send', 'message_send',
  'mail_draft_create', 'mail_draft_update', 'mail_draft_delete',
  'message_draft_create', 'message_draft_update', 'message_draft_delete',
]);

function draftPreview(input: {
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}): ToolRequestPreview | null {
  if (!DRAFT_TOOLS.has(input.toolName)) return null;
  const recipient = typeof input.arguments.recipient === 'string' ? input.arguments.recipient.slice(0, 120) : '';
  const subject = typeof input.arguments.subject === 'string' ? input.arguments.subject.slice(0, 120) : '';
  const id = typeof input.arguments.id === 'string' ? input.arguments.id.slice(0, 80) : '';
  const kind = input.toolName.startsWith('mail') ? 'mail' : 'message';
  const targetLabel = `${kind} draft: ${recipient || id || input.toolName}`.slice(0, PREVIEW_LIMITS.target);
  const bodyLength = typeof input.arguments.body === 'string' ? Buffer.byteLength(input.arguments.body, 'utf8') : 0;
  const summary = [
    ...(subject ? [`subject=${subject}`] : []),
    ...(bodyLength > 0 ? [`body ${bodyLength} bytes (withheld)`] : []),
    ...(input.arguments.confirm === 'DISCARD' ? ['confirm=DISCARD'] : []),
  ].join(' ').slice(0, PREVIEW_LIMITS.summary);
  if (containsSecretLike(targetLabel) || containsSecretLike(summary)) {
    return Object.freeze({
      targetLabel: `${kind} draft: (withheld)`.slice(0, PREVIEW_LIMITS.target),
      effect: input.toolName.endsWith('create') ? 'create' : 'modify',
      reversible: !input.toolName.endsWith('delete'),
      summary: `${input.toolName}: content withheld`,
      riskNote: 'content looks secret-like and is not shown',
    });
  }
  const riskNote = input.toolName.endsWith('delete')
    ? 'discards a local draft and cannot be undone'.slice(0, PREVIEW_LIMITS.riskNote)
    : '';
  return Object.freeze({
    targetLabel,
    effect: input.toolName.endsWith('create') ? 'create' : 'modify',
    reversible: !input.toolName.endsWith('delete'),
    summary: `${input.toolName}: ${summary}`.slice(0, PREVIEW_LIMITS.summary),
    ...(riskNote.length > 0 ? { riskNote } : {}),
  });
}

function localTimePreview(input: {
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}): ToolRequestPreview | null {
  if (!LOCAL_TIME_TOOLS.has(input.toolName)) return null;
  const id = typeof input.arguments.id === 'string' ? input.arguments.id.slice(0, 80) : '';
  const title = typeof input.arguments.title === 'string' ? input.arguments.title.slice(0, 80) : '';
  const kind = input.toolName.startsWith('calendar') ? 'calendar' : 'reminder';
  const target = title || id || input.toolName;
  const targetLabel = `${kind}: ${target}`.slice(0, PREVIEW_LIMITS.target);
  const body = ['startAt', 'endAt', 'dueAt', 'reason', 'confirm']
    .map((key) => {
      const value = input.arguments[key];
      return typeof value === 'string' ? `${key}=${value}` : '';
    })
    .filter((entry) => entry.length > 0)
    .join(' ')
    .slice(0, PREVIEW_LIMITS.summary);
  if (containsSecretLike(targetLabel) || containsSecretLike(body)) {
    return Object.freeze({
      targetLabel: `${kind}: (withheld)`.slice(0, PREVIEW_LIMITS.target),
      effect: input.toolName.endsWith('create') ? 'create' : 'modify',
      reversible: !input.toolName.endsWith('delete'),
      summary: `${input.toolName}: content withheld`,
      riskNote: 'content looks secret-like and is not shown',
    });
  }
  const riskNote = input.toolName.endsWith('delete')
    ? 'deletes a local record and cannot be undone'.slice(0, PREVIEW_LIMITS.riskNote)
    : '';
  return Object.freeze({
    targetLabel,
    effect: input.toolName.endsWith('create') ? 'create' : 'modify',
    reversible: !input.toolName.endsWith('delete'),
    summary: `${input.toolName}: ${body}`.slice(0, PREVIEW_LIMITS.summary),
    ...(riskNote.length > 0 ? { riskNote } : {}),
  });
}

function safeRelative(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > PREVIEW_LIMITS.target) return null;
  if (value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) return null;
  if (value.split(/[\\/]/).includes('..')) return null;
  return value;
}

function lineDiff(before: string, after: string, budget: number): string {
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const lines: string[] = [];
  const max = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < max; i += 1) {
    const old = beforeLines[i];
    const next = afterLines[i];
    if (old === next) continue;
    if (old !== undefined) lines.push(`-${old}`);
    if (next !== undefined) lines.push(`+${next}`);
    if (lines.join('\n').length >= budget) break;
  }
  const text = lines.join('\n');
  if (Buffer.byteLength(text, 'utf8') <= budget) return text;
  return `${text.slice(0, budget)}\n[truncated at ${budget} bytes]`;
}

export function buildToolRequestPreview(input: {
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly existing: string | null;
}): ToolRequestPreview | null {
  const localTime = localTimePreview(input);
  if (localTime) return localTime;
  const draft = draftPreview(input);
  if (draft) return draft;
  const knowledge = knowledgePreview(input);
  if (knowledge) return knowledge;
  if (DEVELOPER_TOOLS.has(input.toolName)) {
    const patch = typeof input.arguments.patch === 'string' ? input.arguments.patch.slice(0, 200) : '';
    return Object.freeze({
      targetLabel: `patch: ${contentPreviewDigest(patch)}`.slice(0, PREVIEW_LIMITS.target),
      effect: 'modify',
      reversible: false,
      summary: 'apply bounded unified diff to workspace files',
      riskNote: 'inspect the dry-run preview before approving',
    });
  }
  if (!WRITE_TOOLS.has(input.toolName)) return null;
  const target = safeRelative(input.arguments.path);
  if (target === null) return null;
  const content = typeof input.arguments.content === 'string' ? input.arguments.content : null;
  if (content === null) return null;
  // A secret-like body is withheld: the reviewer can still approve by digest,
  // but the value must never be displayed.
  if (containsSecretLike(content)) {
    return Object.freeze({
      targetLabel: target,
      effect: input.existing === null ? 'create' : 'modify',
      reversible: true,
      summary: `write ${target} (${Buffer.byteLength(content, 'utf8')} bytes; content withheld)`,
      riskNote: 'content looks secret-like and is not shown',
    });
  }

  const effect: PreviewEffect = input.existing === null ? 'create' : 'modify';
  const bytes = Buffer.byteLength(content, 'utf8');
  const previousBytes = input.existing === null ? 0 : Buffer.byteLength(input.existing, 'utf8');
  const summary = effect === 'create'
    ? `create ${target} (${bytes} bytes)`
    : `replace ${target} (${previousBytes} → ${bytes} bytes)`;
  const diff = input.existing === null
    ? `+${content.slice(0, PREVIEW_LIMITS.diffBytes)}`
    : lineDiff(input.existing, content, PREVIEW_LIMITS.diffBytes);
  const truncatedDiff = Buffer.byteLength(diff, 'utf8') > PREVIEW_LIMITS.diffBytes
    ? `${diff.slice(0, PREVIEW_LIMITS.diffBytes)}\n[truncated at ${PREVIEW_LIMITS.diffBytes} bytes]`
    : diff;
  return Object.freeze({
    targetLabel: target,
    effect,
    reversible: true,
    summary: summary.slice(0, PREVIEW_LIMITS.summary),
    ...(truncatedDiff.length > 0 ? { diff: truncatedDiff } : {}),
    ...(effect === 'modify'
      ? { riskNote: `replaces existing content of ${target}`.slice(0, PREVIEW_LIMITS.riskNote) }
      : {}),
  });
}
