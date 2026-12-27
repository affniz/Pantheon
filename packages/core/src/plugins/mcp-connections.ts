import { MCPClient, type MCPTransportConfig } from "../mcp/client.js";
import type { MCPToolDefinition } from "../mcp/protocol.js";

export interface MCPConnection {
    client: MCPClient;
    tools: MCPToolDefinition[];
}

interface Entry {
    /** The configuration it was made with, to notice a changed token or manifest */
    config: string;
    connection: Promise<MCPConnection>;
    client?: MCPClient;
    failedAt?: number;
}

/**
 * How long a server that did not start is left alone. Plugins are loaded for every chat
 * message, and each would otherwise wait for the same failure again.
 */
const RETRY_AFTER_MS = 60_000;

/**
 * The MCP servers in use, one connection per plugin, shared by the whole process.
 * Plugins are loaded for every chat turn and starting a server takes seconds, so it is
 * started once, on first use, and again only after it died or its configuration changed.
 */
export class MCPConnections {
    private entries = new Map<string, Entry>();

    /** The connection of the plugin in `directory`, made now if there is no usable one. */
    get(directory: string, config: MCPTransportConfig): Promise<MCPConnection> {
        const fingerprint = JSON.stringify(config);
        const existing = this.entries.get(directory);
        if (existing && existing.config === fingerprint && isUsable(existing)) return existing.connection;
        if (existing) void this.close(directory);

        const entry: Entry = { config: fingerprint, connection: open(config) };
        entry.connection.then(
            ({ client }) => { entry.client = client; },
            () => { entry.failedAt = Date.now(); },
        );
        this.entries.set(directory, entry);
        return entry.connection;
    }

    /** Stop a plugin's server, e.g. because the plugin was removed or replaced. */
    async close(directory: string): Promise<void> {
        const entry = this.entries.get(directory);
        if (!entry) return;
        this.entries.delete(directory);
        await entry.connection.then(({ client }) => client.close(), () => {});
    }

    async closeAll(): Promise<void> {
        await Promise.all([...this.entries.keys()].map((directory) => this.close(directory)));
    }
}

function isUsable(entry: Entry): boolean {
    if (entry.failedAt !== undefined) return Date.now() - entry.failedAt < RETRY_AFTER_MS;
    return entry.client ? entry.client.isConnected : true; // no client yet: still connecting
}

async function open(config: MCPTransportConfig): Promise<MCPConnection> {
    const client = await MCPClient.connect(config);
    try {
        return { client, tools: await client.listTools() };
    } catch (error) {
        await client.close();
        throw error;
    }
}

export const mcpConnections = new MCPConnections();
