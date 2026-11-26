/**
 * The complete built-in tool inventory, independent of whether this process
 * happened to construct it.
 *
 * Diagnostics must answer "what would be available at this level?" without
 * opening a database, spawning a process, or requiring a search endpoint. The
 * inventory therefore records each tool's risk shape and the prerequisite that
 * gates its registration, so the report can name the reason a tool is hidden
 * instead of just omitting it.
 */
import type { ToolSideEffect } from './tool-provider.js';

export type ToolPrerequisite =
  | 'none'
  | 'writes'
  | 'git'
  | 'http'
  | 'search-endpoint'
  | 'documents'
  | 'local-time-store'
  | 'draft-store'
  | 'memory-store'
  | 'developer'
  | 'device-adapters'
  | 'vision';

export interface InventoryTool {
  readonly id: string;
  readonly family: string;
  readonly sideEffect: ToolSideEffect;
  readonly prerequisite: ToolPrerequisite;
}

const tool = (id: string, family: string, sideEffect: ToolSideEffect, prerequisite: ToolPrerequisite = 'none'): InventoryTool =>
  Object.freeze({ id, family, sideEffect, prerequisite });

export const TOOL_INVENTORY: readonly InventoryTool[] = Object.freeze([
  // Core local reads are always registered.
  tool('text_search', 'search', 'read'),
  tool('workspace_list', 'core-local', 'read'),
  tool('workspace_read', 'core-local', 'read'),
  tool('search_workspace', 'search', 'read'),
  tool('find_files', 'search', 'read'),

  tool('document_read', 'documents', 'read', 'documents'),
  tool('document_info', 'documents', 'read', 'documents'),
  tool('archive_list', 'documents', 'read', 'documents'),
  tool('image_read', 'documents', 'read', 'vision'),

  tool('calendar_list', 'local-time', 'read', 'local-time-store'),
  tool('calendar_create', 'local-time', 'write', 'local-time-store'),
  tool('calendar_update', 'local-time', 'write', 'local-time-store'),
  tool('calendar_delete', 'local-time', 'write', 'local-time-store'),
  tool('reminder_list', 'local-time', 'read', 'local-time-store'),
  tool('reminder_create', 'local-time', 'write', 'local-time-store'),
  tool('reminder_snooze', 'local-time', 'write', 'local-time-store'),
  tool('reminder_complete', 'local-time', 'write', 'local-time-store'),

  tool('mail_draft_create', 'local-drafts', 'write', 'draft-store'),
  tool('mail_draft_update', 'local-drafts', 'write', 'draft-store'),
  tool('mail_draft_list', 'local-drafts', 'read', 'draft-store'),
  tool('mail_draft_delete', 'local-drafts', 'write', 'draft-store'),
  tool('message_draft_create', 'local-drafts', 'write', 'draft-store'),
  tool('message_draft_update', 'local-drafts', 'write', 'draft-store'),
  tool('message_draft_list', 'local-drafts', 'read', 'draft-store'),
  tool('message_draft_delete', 'local-drafts', 'write', 'draft-store'),
  tool('mail_send', 'local-drafts', 'external', 'draft-store'),
  tool('message_send', 'local-drafts', 'external', 'draft-store'),

  tool('memory_list', 'personal-knowledge', 'read', 'memory-store'),
  tool('memory_propose', 'personal-knowledge', 'write', 'memory-store'),
  tool('memory_retract', 'personal-knowledge', 'write', 'memory-store'),
  tool('project_status', 'personal-knowledge', 'read', 'memory-store'),
  tool('project_export', 'personal-knowledge', 'write', 'memory-store'),

  tool('diff_apply', 'developer', 'write', 'developer'),
  tool('test_run', 'developer', 'read', 'developer'),
  tool('repo_search', 'developer', 'read', 'developer'),

  tool('system_info', 'device', 'read', 'device-adapters'),
  tool('notify', 'device', 'write', 'device-adapters'),
  tool('clipboard_read', 'device', 'read', 'device-adapters'),
  tool('clipboard_write', 'device', 'write', 'device-adapters'),

  tool('workspace_write', 'core-local-write', 'write', 'writes'),
  tool('workspace_delete', 'core-local-write', 'write', 'writes'),
  tool('workspace_move', 'core-local-write', 'write', 'writes'),
  tool('workspace_copy', 'core-local-write', 'write', 'writes'),

  tool('git_status', 'git', 'read', 'git'),
  tool('git_diff', 'git', 'read', 'git'),
  tool('git_commit', 'git', 'write', 'git'),
  tool('git_log', 'git', 'read', 'git'),
  tool('git_push', 'git', 'external', 'git'),

  tool('http_fetch', 'network', 'external', 'http'),
  tool('web_extract', 'network', 'external', 'http'),
  tool('web_search', 'search', 'external', 'search-endpoint'),
]);

/** A provider view of the inventory, used by tests and diagnostics. */
export function createToolInventoryProvider() {
  return Object.freeze({
    list: () => TOOL_INVENTORY.map((entry) => Object.freeze({
      id: entry.id,
      version: 1 as const,
      description: entry.family,
      sideEffect: entry.sideEffect,
    })),
    has: (toolId: string) => TOOL_INVENTORY.some((entry) => entry.id === toolId),
    invoke: () => { throw new Error('inventory is read-only'); },
  });
}
