/**
 * Public API for using burt as a library / SDK.
 *
 * This is the entry point for programmatic usage, not the CLI.
 */

// Core types
export type {
  Message,
  AssistantMessage,
  UserMessage,
  ContentBlock,
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  ThinkingBlock,
  QueryEvent,
  SessionState,
  CostInfo,
} from "./core/types.js";

// Tool system
export type { Tool, ToolDef, ToolResult, ToolUseContext, PermissionDecision } from "./core/tool.js";
export { buildTool, findToolByName } from "./core/tool.js";
export { registerTool, getAllTools, getTools, assembleToolPool } from "./core/tool-registry.js";

// Query loop
export { queryLoop } from "./core/query.js";
export type { QueryParams } from "./core/query.js";

// Providers
export type { Provider, MessageCreateParams, ProviderStreamEvent, ModelInfo } from "./providers/provider.js";
export { createProvider, getAvailableProviders } from "./providers/index.js";
export type { ProviderName } from "./providers/index.js";

// Config
export type { BurtConfig } from "./config/defaults.js";
export { DEFAULT_CONFIG } from "./config/defaults.js";
export { loadConfig, saveGlobalConfig, saveProjectConfig } from "./config/config.js";

// Permissions
export { evaluatePermission, createPermissionContext } from "./permissions/permission.js";
export type { PermissionContext, PermissionMode, PermissionRule } from "./permissions/permission.js";

// Store
export { createStore } from "./core/store.js";
export type { Store } from "./core/store.js";
