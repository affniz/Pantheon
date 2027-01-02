import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import type { LoadedPlugin, PluginManifest } from "./types.js";
import { parseManifest } from "./manifest.js";
import { pluginToolName } from "./tool-names.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import type { Sandbox } from "../sandbox/sandbox.js";
import { createMCPTools } from "../mcp/adapter.js";
import type { MCPClient, MCPTransportConfig } from "../mcp/client.js";
import { mcpConnections } from "./mcp-connections.js";

/** Default directory where plugins are installed */
export const DEFAULT_PLUGINS_DIR = path.join(os.homedir(), ".pantheon", "plugins");

const MANIFEST_FILENAME = "pantheon-plugin.json";

/**
 * Load a single plugin from a directory.
 * Reads and validates the manifest, resolves inline tool handlers, and connects to the
 * plugin's MCP server (if it has one) to discover the tools it offers.
 */
export async function loadPlugin(pluginDir: string, sandbox: Sandbox): Promise<LoadedPlugin> {
    const manifestPath = path.join(pluginDir, MANIFEST_FILENAME);

    if (!fs.existsSync(manifestPath)) {
        throw new Error(`No ${MANIFEST_FILENAME} found in ${pluginDir}`);
    }

    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as unknown;
    const manifest = parseManifest(raw);

    // Validate required env vars are present (an MCP server is not started without them)
    if (manifest.env && !manifest.mcp) {
        const missingVars: string[] = [];
        for (const [key, spec] of Object.entries(manifest.env)) {
            if (spec.required && !process.env[key] && !spec.default) {
                missingVars.push(key);
            }
        }
        if (missingVars.length > 0) {
            process.stderr.write(
                `[plugins] Warning: Plugin "${manifest.name}" is missing required env vars: ${missingVars.join(", ")}\n`
            );
        }
    }

    // Resolve inline tool handlers
    const toolRegistry = new ToolRegistry();
    if (manifest.tools) {
        for (const toolConfig of manifest.tools) {
            try {
                const handlerPath = path.resolve(pluginDir, toolConfig.handler);
                // Dynamic import of the tool handler module
                const handlerModule = await import(pathToFileURL(handlerPath).href) as Record<string, unknown>;
                const exportName = toolConfig.exportName ?? "execute";
                const executeFn = handlerModule[exportName];

                if (typeof executeFn !== "function") {
                    throw new Error(`Handler module "${toolConfig.handler}" does not export a function named "${exportName}"`);
                }

                toolRegistry.register({
                    definition: {
                        name: pluginToolName(manifest.name, toolConfig.name),
                        description: toolConfig.description,
                        parameters: toolConfig.parameters,
                        safety: toolConfig.safety,
                        pluginName: manifest.name,
                    },
                    execute: executeFn as (args: Record<string, unknown>, sandbox: Sandbox) => Promise<string>,
                });
            } catch (error) {
                throw new Error(
                    `Failed to load tool "${toolConfig.name}" from plugin "${manifest.name}": ${
                        error instanceof Error ? error.message : String(error)
                    }`,
                    { cause: error }
                );
            }
        }
    }

    let mcpClient: MCPClient | undefined;
    if (manifest.mcp) {
        const { client, tools } = await mcpConnections.get(path.resolve(pluginDir), mcpConfig(manifest, manifest.mcp, pluginDir));
        mcpClient = client;
        for (const tool of createMCPTools(client, tools, manifest.name)) {
            const name = pluginToolName(manifest.name, tool.definition.name);
            toolRegistry.register({ ...tool, definition: { ...tool.definition, name } });
        }
    }

    return {
        manifest,
        directory: path.resolve(pluginDir),
        status: "active",
        tools: toolRegistry.list(),
        ...(mcpClient ? { mcpClient } : {}),
    };
}

/**
 * The manifest's `mcp` block with every `${VAR}` filled in from the environment, or from
 * the variable's `default` under the manifest's `env`.
 * @throws when a variable the server needs is not set, naming it: started without it, the
 * server would fail in its own words, or list its tools and then fail on every call.
 */
function mcpConfig(manifest: PluginManifest, mcp: NonNullable<PluginManifest["mcp"]>, pluginDir: string): MCPTransportConfig {
    const declared = manifest.env ?? {};
    const valueOf = (name: string) => process.env[name] || declared[name]?.default;

    const missing = new Set(Object.keys(declared).filter((name) => declared[name]!.required && !valueOf(name)));
    const expand = (text: string) =>
        text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
            const value = valueOf(name);
            if (!value && declared[name]?.required !== false) missing.add(name);
            return value ?? "";
        });

    // The server does not inherit this process's credentials (see StdioTransport), so
    // pass on the variables the plugin says it uses.
    const env: Record<string, string> = {};
    for (const name of Object.keys(declared)) {
        const value = valueOf(name);
        if (value) env[name] = value;
    }
    for (const [name, template] of Object.entries(mcp.env ?? {})) {
        const value = expand(template);
        // An optional variable that is not set stays unset instead of becoming ""
        if (value || !template) env[name] = value;
    }

    const config: MCPTransportConfig = mcp.transport === "stdio"
        ? { transport: "stdio", command: mcp.command!, args: (mcp.args ?? []).map(expand), env, cwd: path.resolve(pluginDir) }
        : { transport: "sse", url: expand(mcp.url!) };

    if (missing.size > 0) {
        const names = [...missing].map((name) => (declared[name] ? `${name} (${declared[name].description})` : name));
        throw new Error(`Not connected, because these environment variables are not set: ${names.join(", ")}. Set them and restart the Pantheon server.`);
    }
    return config;
}

/**
 * Discover and load all plugins from the plugins directory.
 * Skips plugins that fail to load (logs error, continues).
 */
export async function discoverPlugins(pluginsDir: string, sandbox: Sandbox): Promise<LoadedPlugin[]> {
    if (!fs.existsSync(pluginsDir)) {
        return [];
    }

    const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });

    // All at once: MCP servers take a while to start, and do not depend on each other
    const plugins = await Promise.all(entries.map(async (entry): Promise<LoadedPlugin | undefined> => {
        if (!entry.isDirectory() || entry.name.startsWith(STAGING_PREFIX)) return undefined;
        const pluginDir = path.join(pluginsDir, entry.name);
        const manifestPath = path.join(pluginDir, MANIFEST_FILENAME);
        if (!fs.existsSync(manifestPath)) return undefined;

        try {
            return await loadPlugin(pluginDir, sandbox);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            process.stderr.write(`[plugins] Failed to load plugin from ${pluginDir}: ${message}\n`);
            // Add as errored plugin so it shows up in the list
            try {
                const raw = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as unknown;
                const manifest = raw as Partial<PluginManifest>;
                return {
                    manifest: { name: manifest.name ?? entry.name, version: manifest.version ?? "unknown", description: manifest.description ?? "" },
                    directory: pluginDir,
                    status: "error",
                    error: message,
                    tools: [],
                };
            } catch {
                return undefined; // Can't even read manifest — skip entirely
            }
        }
    }));

    return plugins.filter((plugin) => plugin !== undefined);
}

/** Prefix of a copy in progress. Plugins are discovered by their manifest, but not in these. */
const STAGING_PREFIX = ".installing-";

/**
 * Install a plugin from an npm package name or local directory path.
 * - Local paths (starting with . or /) are copied into the plugins dir
 * - npm packages are fetched with `npm pack`, and their dependencies installed
 *
 * An installed version is replaced only once the new one is complete.
 */
export async function installPlugin(source: string, pluginsDir: string): Promise<string> {
    fs.mkdirSync(pluginsDir, { recursive: true });
    const staging = fs.mkdtempSync(path.join(pluginsDir, STAGING_PREFIX));
    try {
        const isLocalPath = source.startsWith(".") || source.startsWith("/") || source.startsWith("~");
        const manifest = isLocalPath ? copyLocalPlugin(source, staging) : await fetchNpmPlugin(source, staging);

        const previous = installedDirectories(manifest.name, pluginsDir);
        let target = path.join(pluginsDir, manifest.name.replace(/[@/]/g, "").replace(/[^a-z0-9-_.]/gi, "-"));
        // Node keeps every module it has loaded, by path. Only under a new path does a running
        // server load the new version's code, and that of the files it imports.
        if (fs.existsSync(target) || previous.length > 0) target += `-${Date.now().toString(36)}`;
        fs.renameSync(staging, target);

        for (const directory of previous) {
            // The next use starts the new version's server
            await mcpConnections.close(path.resolve(directory));
            fs.rmSync(directory, { recursive: true, force: true });
        }
        process.stderr.write(`[plugins] Installed "${manifest.name}" v${manifest.version} from ${isLocalPath ? "local path " + source : "npm"}\n`);
        return target;
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}

function readManifest(directory: string, described: string): PluginManifest {
    const manifestPath = path.join(directory, MANIFEST_FILENAME);
    if (!fs.existsSync(manifestPath)) throw new Error(`No ${MANIFEST_FILENAME} found in ${described}`);
    return parseManifest(JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as unknown);
}

/** Where a plugin is installed: one directory, unless something went wrong earlier. */
function installedDirectories(pluginName: string, pluginsDir: string): string[] {
    return fs.readdirSync(pluginsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith(STAGING_PREFIX))
        .map((entry) => path.join(pluginsDir, entry.name))
        .filter((directory) => {
            try {
                const manifest = JSON.parse(fs.readFileSync(path.join(directory, MANIFEST_FILENAME), "utf-8")) as Partial<PluginManifest>;
                return manifest.name === pluginName;
            } catch {
                return false; // no manifest, or not a readable one
            }
        });
}

function copyLocalPlugin(sourcePath: string, staging: string): PluginManifest {
    const resolvedSource = path.resolve(sourcePath.replace(/^~/, os.homedir()));
    if (!fs.existsSync(resolvedSource)) {
        throw new Error(`Plugin directory not found: ${resolvedSource}`);
    }
    const manifest = readManifest(resolvedSource, resolvedSource);
    fs.cpSync(resolvedSource, staging, { recursive: true });
    return manifest;
}

async function fetchNpmPlugin(packageName: string, staging: string): Promise<PluginManifest> {
    const { execFileSync } = await import("node:child_process");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pantheon-plugin-"));
    try {
        // Pack the npm package into a tarball
        execFileSync("npm", ["pack", packageName, "--pack-destination", tmpDir], {
            stdio: ["ignore", "pipe", "pipe"],
        });
        const tarball = fs.readdirSync(tmpDir).find((f) => f.endsWith(".tgz"));
        if (!tarball) {
            throw new Error(`npm pack produced no tarball for ${packageName}`);
        }
        const extractDir = path.join(tmpDir, "extracted");
        fs.mkdirSync(extractDir);
        execFileSync("tar", ["-xzf", path.join(tmpDir, tarball), "-C", extractDir]);

        // npm pack creates a "package" subdirectory
        const packageDir = path.join(extractDir, "package");
        const sourceDir = fs.existsSync(packageDir) ? packageDir : extractDir;
        const manifest = readManifest(sourceDir, `npm package ${packageName}`);
        fs.cpSync(sourceDir, staging, { recursive: true });

        const pkgPath = path.join(staging, "package.json");
        const pkg = fs.existsSync(pkgPath) ? (JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as { dependencies?: Record<string, string> }) : {};
        if (Object.keys(pkg.dependencies ?? {}).length > 0) {
            // Without install scripts: fetching a plugin should not run code of its dependencies
            execFileSync("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"], {
                cwd: staging,
                stdio: ["ignore", "pipe", "pipe"],
            });
        }
        return manifest;
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}

/** Uninstall a plugin by name, removing its directory from pluginsDir. */
export function uninstallPlugin(pluginName: string, pluginsDir: string): void {
    if (!fs.existsSync(pluginsDir)) {
        throw new Error(`Plugins directory does not exist: ${pluginsDir}`);
    }
    const directories = installedDirectories(pluginName, pluginsDir);
    if (directories.length === 0) throw new Error(`Plugin "${pluginName}" not found in ${pluginsDir}`);
    for (const directory of directories) {
        void mcpConnections.close(path.resolve(directory));
        fs.rmSync(directory, { recursive: true, force: true });
    }
    process.stderr.write(`[plugins] Uninstalled "${pluginName}"\n`);
}
