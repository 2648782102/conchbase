/**
 * Visibility filtering for a tool provider.
 *
 * The *policy* — which risk maps to which permission level — lives in
 * `kernel/policy.ts`, the one module allowed to answer permission questions.
 * This file only applies that decision to a provider's advertised surface.
 */
import type { PermissionLevel } from '../kernel/policy.js';
import {
  ACCESS_RANK,
  minimumLevelForTool,
  toolVisibleAtLevel,
} from '../kernel/policy.js';
import { ToolRejectedError, type ToolArguments, type ToolDefinition, type ToolProvider } from './tool-provider.js';

export { ACCESS_RANK, toolVisibleAtLevel as toolVisibleAt };

export function minimumLevelFor(tool: Pick<ToolDefinition, 'id' | 'sideEffect'>): PermissionLevel {
  return minimumLevelForTool({ id: tool.id, effect: tool.sideEffect });
}

export function filterToolProvider(tools: ToolProvider, level: PermissionLevel): ToolProvider {
  const visible = tools.list().filter((tool) => toolVisibleAtLevel(level, { id: tool.id, effect: tool.sideEffect }));
  const ids = new Set(visible.map((tool) => tool.id));
  return Object.freeze({
    list: () => visible,
    has: (toolId: string) => ids.has(toolId),
    invoke: (toolId: string, args: ToolArguments) => {
      if (!ids.has(toolId)) throw new ToolRejectedError('tool_not_visible');
      return tools.invoke(toolId, args);
    },
  });
}

void ACCESS_RANK;
