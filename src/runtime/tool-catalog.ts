import {
  TOOL_ID_PATTERN,
  type ToolProvider,
  type ToolSideEffect,
} from './tool-provider.js';

export const TOOL_CATALOG_CONTRACT_VERSION = 7;
export const TOOL_CATALOG_PUBLIC_PATHS = Object.freeze(['/v1/tool-catalog'] as const);

export type ToolFamily =
  | 'core-local'
  | 'core-local-write'
  | 'git'
  | 'network'
  | 'search'
  | 'documents'
  | 'local-time'
  | 'local-drafts'
  | 'personal-knowledge'
  | 'developer'
  | 'device'
  | 'external-provider';

export interface ToolCatalogEntry {
  readonly id: string;
  readonly family: ToolFamily;
  readonly version: number;
  readonly sideEffect: ToolSideEffect;
  readonly requiresGrant: boolean;
}

export interface ToolCatalog {
  readonly version: typeof TOOL_CATALOG_CONTRACT_VERSION;
  readonly paths: readonly string[];
  readonly tools: readonly ToolCatalogEntry[];
}

const SIDE_EFFECTS: ReadonlySet<string> = new Set(['read', 'write', 'external']);

const FAMILIES: Readonly<Record<string, ToolFamily>> = Object.freeze({
  workspace_list: 'core-local',
  workspace_read: 'core-local',
  text_search: 'core-local',
  search_workspace: 'search',
  find_files: 'search',
  workspace_write: 'core-local-write',
  workspace_delete: 'core-local-write',
  workspace_move: 'core-local-write',
  workspace_copy: 'core-local-write',
  git_status: 'git',
  git_diff: 'git',
  git_log: 'git',
  git_commit: 'git',
  git_push: 'git',
  http_fetch: 'network',
  web_extract: 'network',
  web_search: 'search',
  document_read: 'documents',
  document_info: 'documents',
  image_read: 'documents',
  archive_list: 'documents',
  calendar_list: 'local-time',
  calendar_create: 'local-time',
  calendar_update: 'local-time',
  calendar_delete: 'local-time',
  reminder_list: 'local-time',
  reminder_create: 'local-time',
  reminder_snooze: 'local-time',
  reminder_complete: 'local-time',
  mail_draft_create: 'local-drafts',
  mail_draft_update: 'local-drafts',
  mail_draft_list: 'local-drafts',
  mail_draft_delete: 'local-drafts',
  message_draft_create: 'local-drafts',
  message_draft_update: 'local-drafts',
  message_draft_list: 'local-drafts',
  message_draft_delete: 'local-drafts',
  mail_send: 'local-drafts',
  message_send: 'local-drafts',
  memory_list: 'personal-knowledge',
  memory_propose: 'personal-knowledge',
  memory_retract: 'personal-knowledge',
  project_status: 'personal-knowledge',
  project_export: 'personal-knowledge',
  diff_apply: 'developer',
  test_run: 'developer',
  repo_search: 'developer',
  system_info: 'device',
  notify: 'device',
  clipboard_read: 'device',
  clipboard_write: 'device',
});

function familyFor(id: string): ToolFamily {
  const known = FAMILIES[id];
  if (known) return known;
  return id.startsWith('mcp_') || id.startsWith('plugin_') ? 'external-provider' : 'core-local';
}

export function createToolCatalog(tools: ToolProvider): ToolCatalog {
  const seen = new Set<string>();
  const entries: ToolCatalogEntry[] = [];
  for (const definition of tools.list()) {
    if (!TOOL_ID_PATTERN.test(definition.id)) {
      throw new Error(`invalid_tool_id: ${definition.id}`);
    }
    if (seen.has(definition.id)) throw new Error(`duplicate_tool: ${definition.id}`);
    seen.add(definition.id);
    if (!SIDE_EFFECTS.has(definition.sideEffect)) {
      throw new Error(`invalid_tool_side_effect: ${definition.sideEffect}`);
    }
    entries.push(Object.freeze({
      id: definition.id,
      family: familyFor(definition.id),
      version: definition.version,
      sideEffect: definition.sideEffect,
      requiresGrant: true,
    }));
  }
  return Object.freeze({
    version: TOOL_CATALOG_CONTRACT_VERSION,
    paths: TOOL_CATALOG_PUBLIC_PATHS,
    tools: Object.freeze(entries),
  });
}
