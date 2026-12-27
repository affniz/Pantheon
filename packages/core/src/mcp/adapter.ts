import type { MCPToolDefinition, MCPToolCallResult, MCPContentBlock } from "./protocol.js";
import type { MCPClient } from "./client.js";
import type { Tool } from "../tools/tool-registry.js";
import type { Sandbox } from "../sandbox/sandbox.js";
import type { ToolParameter } from "@pantheon/shared";

/**
 * Convert an MCP tool definition to a Pantheon ToolDefinition.
 * Maps the MCP inputSchema to our ToolDefinition.parameters format.
 */
export function mcpToolToDefinition(
    mcpTool: MCPToolDefinition,
    pluginName: string
): Tool["definition"] {
    const inputSchema = mcpTool.inputSchema;

    const properties: Record<string, ToolParameter> = {};
    for (const [key, val] of Object.entries(inputSchema.properties ?? {})) {
        properties[key] = convertProperty(key, val);
    }

    // Properties may refer to shared definitions at the top of the schema
    const shared: Record<string, unknown> = {};
    for (const key of ["$defs", "definitions"]) {
        if (key in inputSchema) shared[key] = (inputSchema as Record<string, unknown>)[key];
    }

    return {
        name: mcpTool.name,
        description: mcpTool.description ?? `Tool provided by ${pluginName}`,
        parameters: {
            ...shared,
            type: "object",
            properties,
            required: inputSchema.required ?? [],
        },
        // MCP tools are treated as destructive (may have side effects) unless overridden
        safety: "destructive",
        pluginName,
    };
}

/**
 * Create a Pantheon Tool from an MCP tool definition.
 * The tool's execute function calls the MCP server via the provided MCPClient.
 */
export function createMCPTool(client: MCPClient, mcpTool: MCPToolDefinition, pluginName: string): Tool {
    return {
        definition: mcpToolToDefinition(mcpTool, pluginName),
        execute: async (args: Record<string, unknown>, _sandbox: Sandbox): Promise<string> => {
            try {
                if (!client.isConnected) {
                    return `Error: MCP server "${client.serverName}" is not connected`;
                }

                const result: MCPToolCallResult = await client.callTool(mcpTool.name, args);
                return formatMCPResult(result);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                return `Error calling MCP tool "${mcpTool.name}": ${message}`;
            }
        },
    };
}

/**
 * Convert a list of MCP tool definitions to Pantheon Tool instances.
 */
export function createMCPTools(
    client: MCPClient,
    mcpTools: MCPToolDefinition[],
    pluginName: string
): Tool[] {
    return mcpTools.map((tool) => createMCPTool(client, tool, pluginName));
}

/** Format an MCP tool result as a plain string for the agent runtime */
function formatMCPResult(result: MCPToolCallResult): string {
    const parts: string[] = [];

    for (const block of result.content ?? []) {
        parts.push(formatContentBlock(block));
    }

    const output = parts.join("\n");
    return result.isError ? `Error: ${output}` : output;
}

function formatContentBlock(block: MCPContentBlock): string {
    switch (block.type) {
        case "text":
            return block.text ?? "";
        case "image":
            return `[Image: ${block.mimeType ?? "unknown type"}, base64 data omitted]`;
        case "resource":
            return `[Resource: ${JSON.stringify(block.resource ?? {})}]`;
        default:
            return JSON.stringify(block);
    }
}

function normalizeParamType(type: string | undefined): ToolParameter["type"] {
    switch (type) {
        case "string": return "string";
        case "number":
        case "integer": return "number";
        case "boolean": return "boolean";
        case "array": return "array";
        case "object": return "object";
        default: return "string"; // default to string for unknown types
    }
}

/**
 * Keep the property as the server wrote it, so the model sees what the server will
 * accept: the fields of nested objects, unions such as "string or null", limits,
 * defaults. Only what Pantheon's own type requires is filled in.
 */
function convertProperty(key: string, val: unknown): ToolParameter {
    const prop = (val && typeof val === "object" ? val : {}) as Record<string, unknown>;
    const describesType = ["type", "anyOf", "oneOf", "allOf", "$ref", "enum", "const"].some((k) => k in prop);
    return {
        ...prop,
        ...(typeof prop.type === "string" || !describesType ? { type: normalizeParamType(prop.type as string | undefined) } : {}),
        // An array without `items` is rejected by the model providers
        ...(prop.type === "array" && prop.items === undefined ? { items: {} } : {}),
        description: typeof prop.description === "string" ? prop.description : `Parameter: ${key}`,
    } as ToolParameter;
}
