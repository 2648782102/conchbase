import { combineToolProviders, createBuiltinReadTools, ToolRejectedError, type ToolProvider } from './tool-provider.js';
import { createMcpToolProvider } from './mcp-provider.js';
import { loadSkillDirectory, type SkillSet } from './skill-provider.js';
import { createBuiltinWriteTools } from './write-tools.js';
import { createGitReadTools } from './git-tools.js';
import { PluginRegistry, type PluginDefinition } from './plugin-registry.js';
import { loadPluginDirectory } from './plugin-loader.js';
import { createBuiltinHttpTools } from './http-tools.js';
import { createBuiltinWebSearchTool } from './web-search.js';
import { createLocalSearchTools } from './local-search.js';
import { createDocumentTools } from './document-tools.js';
import type { PdfExtractor } from './pdf-text.js';
import { createLocalTimeTools } from './local-time-tools.js';
import type { LocalTimeStore } from './local-time-store.js';
import { createDraftTools, type DraftSender } from './draft-tools.js';
import type { DraftStore } from './draft-store.js';
import { createKnowledgeTools } from './knowledge-tools.js';
import { createDeveloperTools, type TestCommandPolicy } from './developer-tools.js';
import { createDeviceTools, type DeviceAdapters } from './device-tools.js';
import { createImageTools, type VisionAnswer } from './image-tools.js';
import { filterToolProvider, minimumLevelFor } from './tool-availability.js';
import type { PermissionLevel } from '../kernel/policy.js';
import type { AgentMemoryStore } from './agent-memory.js';
import type { OrganizationSnapshot } from './organization-contract.js';

export interface ToolRuntime {
  readonly tools: ToolProvider;
  readonly skills: SkillSet;
  close(): Promise<void>;
}

export async function createToolRuntime(options: {
  /** Operator permission level; families below it are not constructed. */
  readonly permissionLevel?: PermissionLevel;
  readonly root: string;
  readonly mcpConfigPath?: string;
  readonly skillsDirectory?: string;
  readonly allowWrites?: boolean;
  /** Read-only git tools, off unless explicitly enabled. */
  readonly enableGit?: boolean;
  /** Plugins are supplied by composition, never imported by path. */
  readonly plugins?: readonly PluginDefinition[];
  /**
   * A directory of installed plugins.
   *
   * Present so an operator can add a plugin without changing code. A broken
   * plugin is skipped with a report entry rather than preventing startup.
   */
  readonly pluginsDirectory?: string;
  /**
   * Outbound HTTP, off unless explicitly enabled.
   *
   * A network tool is the one capability whose failure mode is outside this
   * machine, so it is opt-in like git rather than part of the default surface.
   */
  readonly enableHttp?: boolean;
  /** Loopback search backend for the opt-in `web_search` tool. */
  readonly searchUrl?: string;
  readonly enableSearchTools?: boolean;
  /** Document reading tools, off unless explicitly enabled. */
  readonly enableDocuments?: boolean;
  readonly pdf?: PdfExtractor;
  /** Local calendar/reminder tools, off unless both flag and store are present. */
  readonly enableLocalTimeTools?: boolean;
  readonly localTimeStore?: LocalTimeStore;
  readonly enableLocalDraftsTools?: boolean;
  readonly draftStore?: DraftStore;
  readonly draftSender?: DraftSender;
  readonly enableKnowledgeTools?: boolean;
  readonly memoryStore?: AgentMemoryStore;
  readonly organizationSnapshot?: () => OrganizationSnapshot;
  readonly enableDeveloperTools?: boolean;
  readonly testCommands?: TestCommandPolicy;
  readonly enableDeviceTools?: boolean;
  readonly enableImageTools?: boolean;
  readonly vision?: VisionAnswer;
  readonly deviceAdapters?: DeviceAdapters;
  /**
   * Whether outbound HTTP may reach private, loopback, and link-local addresses.
   *
   * Operator-only, and separate from `enableHttp`: turning on the tool does not
   * turn off the SSRF boundary.
   */
  readonly allowPrivateNetworks?: boolean;
}): Promise<ToolRuntime> {
  const level: PermissionLevel = options.permissionLevel ?? 'standard';
  const allowed = (tool: { id: string; sideEffect: 'read' | 'write' | 'external' }) => {
    const rank: Record<PermissionLevel, number> = { strict: 0, standard: 1, trusted: 2 };
    return rank[level] >= rank[minimumLevelFor(tool)];
  };
  const builtins = createBuiltinReadTools({ root: options.root });
  const localSearch = createLocalSearchTools({ root: options.root });
  const allOpen = level === 'trusted';
  const documents = (options.enableDocuments || allOpen) && allowed({ id: 'document_read', sideEffect: 'read' })
    ? createDocumentTools({ root: options.root, ...(options.pdf ? { pdf: options.pdf } : {}) })
    : null;
  const localTime = (options.enableLocalTimeTools || allOpen) && options.localTimeStore && allowed({ id: 'calendar_list', sideEffect: 'read' })
    ? createLocalTimeTools({ store: options.localTimeStore })
    : null;
  const drafts = (options.enableLocalDraftsTools || allOpen) && options.draftStore && allowed({ id: 'mail_draft_list', sideEffect: 'read' })
    ? createDraftTools({
      store: options.draftStore,
      ...(options.draftSender ? { send: options.draftSender } : {}),
    })
    : null;
  const knowledge = (options.enableKnowledgeTools || allOpen) && options.memoryStore && options.organizationSnapshot && allowed({ id: 'memory_list', sideEffect: 'read' })
    ? createKnowledgeTools({ memory: options.memoryStore, organization: options.organizationSnapshot })
    : null;
  const images = options.enableImageTools && options.vision && allowed({ id: 'image_read', sideEffect: 'read' })
    ? createImageTools({ root: options.root, vision: options.vision })
    : null;
  const devices = (options.enableDeviceTools || allOpen) && allowed({ id: 'system_info', sideEffect: 'read' })
    ? createDeviceTools(options.deviceAdapters ? { adapters: options.deviceAdapters } : {})
    : null;
  const developer = (options.enableDeveloperTools || allOpen) && allowed({ id: 'repo_search', sideEffect: 'read' })
    ? createDeveloperTools({
      root: options.root,
      ...(options.testCommands ? { commands: options.testCommands } : {}),
    })
    : null;
  const writes = (options.allowWrites || allOpen) && allowed({ id: 'workspace_write', sideEffect: 'write' })
    ? createBuiltinWriteTools({ root: options.root })
    : null;
  // Git is a read-only provider layered on the filesystem tools. It is opt-in
  // because it executes a subprocess, unlike every other built-in tool.
  const git = (options.enableGit || allOpen) && allowed({ id: 'git_status', sideEffect: 'read' })
    ? createGitReadTools({ root: options.root })
    : null;
  const httpOptions = {
    allowPrivateNetworks: options.allowPrivateNetworks === true,
  };
  const http = (options.enableHttp || allOpen) && allowed({ id: 'http_fetch', sideEffect: 'external' })
    ? createBuiltinHttpTools(httpOptions)
    : null;
  const search = (options.enableHttp || allOpen) && (options.enableSearchTools || allOpen) && options.searchUrl && level === 'trusted'
    ? createBuiltinWebSearchTool({
      ...httpOptions,
      searchUrl: options.searchUrl,
    })
    : null;
  const loaded = options.pluginsDirectory ? loadPluginDirectory({ directory: options.pluginsDirectory }) : null;
  const definitions = [
    ...(options.plugins ?? []),
    ...(loaded?.loaded.map((entry) => entry.definition) ?? []),
  ];
  const pluginRegistry = definitions.length > 0 ? new PluginRegistry(definitions) : null;
  // The registry already exposes one provider per plugin; merging them is what
  // `combineToolProviders` does. A hand-written loop here duplicated its
  // dispatch and its id checks, and would have kept the old behaviour if the
  // merge point ever changed.
  const pluginProvider = pluginRegistry && pluginRegistry.tools().length > 0
    ? combineToolProviders(pluginRegistry.list().map((plugin) => plugin.provider))
    : null;
  const providers = [
    builtins,
    localSearch,
    ...(documents ? [documents] : []),
    ...(localTime ? [localTime] : []),
    ...(drafts ? [drafts] : []),
    ...(knowledge ? [knowledge] : []),
    ...(developer ? [developer] : []),
    ...(images ? [images] : []),
    ...(devices ? [devices] : []),
    ...(writes ? [writes] : []),
    ...(git ? [git] : []),
    ...(http ? [http] : []),
    ...(search ? [search] : []),
    ...(pluginProvider ? [pluginProvider] : []),
  ];
  const baseTools = providers.length === 1 ? builtins : combineToolProviders(providers);
  const skills = options.skillsDirectory
    ? loadSkillDirectory({ directory: options.skillsDirectory })
    : Object.freeze({ skills: Object.freeze([]), instructions: '' });
  /*
   * One close path for both seams.
   *
   * A plugin subprocess and an MCP server are both child processes; closing only
   * the one that happened to be configured last left the other running after the
   * Runtime exited.
   */
  const closeAll = async () => {
    pluginRegistry?.close();
  };
  if (!options.mcpConfigPath) {
    return Object.freeze({ tools: filterToolProvider(baseTools, level), skills, close: closeAll });
  }
  const mcp = await createMcpToolProvider(options.mcpConfigPath);
  return Object.freeze({
    tools: filterToolProvider(combineToolProviders([baseTools, mcp]), level),
    skills,
    close: async () => {
      await mcp.close();
      await closeAll();
    },
  });
}
