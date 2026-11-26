/**
 * Which tools a permission level may see at all.
 *
 * Registration and permission are different questions. A family that needs an
 * operator-supplied endpoint, store, or adapter is only constructed when that
 * prerequisite exists; this module then decides whether the resulting tools are
 * exposed to the model at the current level.
 *
 * The mapping is deliberately conservative: reading local data starts at
 * `strict`, local mutation at `standard`, and anything that leaves the machine,
 * parses hostile input, spawns a process, or touches the OS starts at `trusted`
 * or explicit `standard`. Approval remains the kernel's decision; being visible
 * never means being allowed to run without approval.
 */
import type { PermissionLevel } from '../kernel/policy.js';
import type { ToolArguments, ToolDefinition, ToolProvider, ToolSideEffect } from './tool-provider.js';

export const ACCESS_RANK: Readonly<Record<PermissionLevel, number>> = Object.freeze({
  strict: 0,
  standard: 1,
  trusted: 2,
});

const EFFECT_MIN: Readonly<Record<ToolSideEffect, PermissionLevel>> = Object.freeze({
  read: 'strict',
  write: 'standard',
  external: 'trusted',
});

/** Extra floors for tools whose effect class understates their risk. */
const TOOL_MIN: Readonly<Record<string, PermissionLevel>> = Object.freeze({
  // Subprocess or OS access.
  git_status: 'standard',
  git_diff: 'standard',
  git_log: 'standard',
  git_commit: 'standard',
  git_push: 'trusted',
  test_run: 'trusted',
  diff_apply: 'trusted',
  // Device and clipboard access.
  system_info: 'standard',
  notify: 'standard',
  clipboard_read: 'standard',
  clipboard_write: 'standard',
  // Destructive local mutation.
  workspace_delete: 'trusted',
  calendar_delete: 'trusted',
  mail_draft_delete: 'trusted',
  message_draft_delete: 'trusted',
  // Network and hostile input.
  http_fetch: 'trusted',
  web_extract: 'trusted',
  web_search: 'trusted',
  document_read: 'standard',
  document_info: 'standard',
  archive_list: 'standard',
});

export function minimumLevelFor(tool: Pick<ToolDefinition, 'id' | 'sideEffect'>): PermissionLevel {
  const byEffect = EFFECT_MIN[tool.sideEffect];
  const byTool = TOOL_MIN[tool.id];
  if (!byTool) return byEffect;
  return ACCESS_RANK[byTool] >= ACCESS_RANK[byEffect] ? byTool : byEffect;
}

export function toolVisibleAt(level: PermissionLevel, tool: Pick<ToolDefinition, 'id' | 'sideEffect'>): boolean {
  return ACCESS_RANK[level] >= ACCESS_RANK[minimumLevelFor(tool)];
}

export function filterToolProvider(tools: ToolProvider, level: PermissionLevel): ToolProvider {
  const visible = tools.list().filter((tool) => toolVisibleAt(level, tool));
  const ids = new Set(visible.map((tool) => tool.id));
  return Object.freeze({
    list: () => visible,
    has: (toolId: string) => ids.has(toolId),
    invoke: (toolId: string, args: ToolArguments) => {
      if (!ids.has(toolId)) throw new Error(`tool_not_visible:${toolId}`);
      return tools.invoke(toolId, args);
    },
  });
}
