export { validateManifest, parseManifest } from "./manifest.js";
export { loadPlugin, discoverPlugins, installPlugin, uninstallPlugin, DEFAULT_PLUGINS_DIR } from "./loader.js";
export { PluginRegistry } from "./registry.js";
export { MCPConnections, mcpConnections } from "./mcp-connections.js";
export type {
    PluginManifest,
    PluginToolConfig,
    MCPServerConfig,
    PluginEnvSpec,
    LoadedPlugin,
    PluginInfo,
    PluginStatus,
    PluginTransport,
    PluginValidationError,
    PluginValidationResult,
} from "./types.js";
