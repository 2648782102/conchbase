import type { AgentMemoryEntry, AgentMemoryStore, MemoryScope } from './agent-memory.js';
import { contentDigest } from './digest.js';
import type { OrganizationSnapshot } from './organization-contract.js';
import { buildProjectExport } from './project-export.js';
import { projectLifecycleView } from './project-lifecycle-view.js';
import { requiredString } from './tool-parameter.js';
import {
  ToolRejectedError,
  type ToolArguments,
  type ToolDefinition,
  type ToolExecutionResult,
  type ToolProvider,
} from './tool-provider.js';
import { withToolStatus } from './tool-result.js';

export interface KnowledgeToolsOptions {
  readonly memory: AgentMemoryStore;
  readonly organization: () => OrganizationSnapshot;
}

const STR = { type: 'string' } as const;

function definition(id: string, required: readonly string[], optional: readonly string[] = []): ToolDefinition {
  return Object.freeze({
    id,
    version: 1,
    description: `Runtime-owned ${id.replaceAll('_', ' ')}. Model output cannot widen memory or project authority.`,
    sideEffect: ['memory_list', 'project_status'].includes(id) ? 'read' : 'write',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze(Object.fromEntries([...required, ...optional].map((name) => [name, STR]))),
      required: Object.freeze(required),
      additionalProperties: false,
    }),
  });
}

const definitions: readonly ToolDefinition[] = Object.freeze([
  definition('memory_list', [], ['scope', 'scopeId']),
  definition('memory_propose', ['scope', 'key', 'title', 'body'], ['scopeId', 'sourceIntentId', 'confirmRuntimeScope']),
  definition('memory_retract', ['id']),
  definition('project_status', ['projectId']),
  definition('project_export', ['projectId']),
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
    summary: summary.slice(0, 20_000),
    digest: contentDigest(`${toolId}:${JSON.stringify(facts)}`),
    bytes: Buffer.byteLength(summary.slice(0, 20_000), 'utf8'),
    truncated: summary.length > 20_000,
  }, summary.length > 20_000 ? 'truncated' : 'ok', facts);
}

function memoryLine(entry: AgentMemoryEntry): string {
  return `${entry.id} | ${entry.type} | ${entry.scope}/${entry.scopeId || '-'} | ${entry.title}`;
}

export function createKnowledgeTools(options: KnowledgeToolsOptions): ToolProvider {
  async function invoke(toolId: string, args: ToolArguments): Promise<ToolExecutionResult> {
    try {
      if (toolId === 'memory_list') {
        const scope = optional(args, 'scope');
        const scopeId = optional(args, 'scopeId');
        const entries = options.memory.list(
          scope ? { scope: scope as MemoryScope, ...(scopeId ? { scopeId } : {}), limit: 50 } : { limit: 50 },
        );
        return result(toolId, { count: entries.length }, entries.length === 0
          ? 'No memory entries.'
          : entries.map(memoryLine).join('\n'));
      }
      if (toolId === 'memory_propose') {
        const scope = requiredString(args, 'scope');
        if (!['runtime', 'project', 'agent'].includes(scope)) {
          throw new ToolRejectedError('invalid_arguments', 'scope must be runtime, project, or agent.');
        }
        if (scope === 'runtime' && args.confirmRuntimeScope !== 'true') {
          throw new ToolRejectedError('confirmation_required', 'runtime memory requires confirmRuntimeScope: "true".');
        }
        if (scope !== 'runtime' && !optional(args, 'scopeId')) {
          throw new ToolRejectedError('invalid_arguments', 'scopeId is required for project/agent memory.');
        }
        const entry = options.memory.write({
          scope: scope as MemoryScope,
          ...(optional(args, 'scopeId') ? { scopeId: optional(args, 'scopeId')! } : {}),
          key: requiredString(args, 'key'),
          title: requiredString(args, 'title'),
          body: requiredString(args, 'body'),
          ...(optional(args, 'sourceIntentId') ? { sourceIntentId: optional(args, 'sourceIntentId')! } : {}),
          origin: 'conversational',
        });
        return result(toolId, { id: entry.id, scope: entry.scope, reviewedBy: entry.reviewedBy }, `Proposed memory ${entry.id}.`);
      }
      if (toolId === 'memory_retract') {
        const id = requiredString(args, 'id');
        const removed = options.memory.remove(id);
        if (!removed) throw new ToolRejectedError('not_found', 'memory entry was not found.');
        return result(toolId, { id, retracted: true }, `Retracted memory ${id}.`);
      }
      const projectId = requiredString(args, 'projectId');
      const snapshot = options.organization();
      if (toolId === 'project_status') {
        const view = projectLifecycleView(snapshot, projectId);
        if (!view) throw new ToolRejectedError('not_found', 'project was not found.');
        return result(toolId, {
          projectId, state: view.state, openAttention: view.openAttention, activeWorkers: view.activeWorkers,
        }, `${view.summary} Next: ${view.nextAction ?? 'none'}`);
      }
      if (toolId === 'project_export') {
        const exported = buildProjectExport(snapshot, projectId, { now: new Date().toISOString() });
        if (!exported) throw new ToolRejectedError('not_found', 'project was not found.');
        return result(toolId, {
          projectId, state: exported.state, workers: exported.workers.length, reports: exported.reports.length,
        }, exported.summary);
      }
      throw new ToolRejectedError('unknown_tool');
    } catch (cause) {
      if (cause instanceof ToolRejectedError) throw cause;
      if (cause instanceof Error && /must|contains|at most/.test(cause.message)) {
        throw new ToolRejectedError('invalid_arguments', cause.message.slice(0, 200));
      }
      throw new ToolRejectedError('unavailable', 'knowledge tool failed.');
    }
  }

  return Object.freeze({
    list: () => definitions,
    has: (toolId: string) => definitions.some((definition) => definition.id === toolId),
    invoke,
  });
}
