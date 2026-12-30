import { describe, it, expect, vi } from "vitest";
import type { ChatMessage, ToolCall } from "@pantheon/shared";
import { createTestDb, type PantheonDatabase } from "../../db/client.js";
import type { Gateway } from "../../gateway/gateway.js";
import { PermissionManager } from "../../sandbox/permission-manager.js";
import type { Sandbox } from "../../sandbox/sandbox.js";
import { ToolRegistry } from "../../tools/tool-registry.js";
import { AgentRuntime } from "../agent-runtime.js";

let _testDb: PantheonDatabase | null = null;
vi.mock("../../db/client.js", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../db/client.js")>();
    return { ...original, getDb: () => (_testDb ??= createTestDb()) };
});

describe("a tool call whose arguments could not be read", () => {
    it("is neither run nor put to the user; the model hears why and can send it again", async () => {
        const calls: ToolCall[] = [
            { id: "c1", name: "deploy", arguments: {}, argumentsError: "Unterminated string in JSON at position 41" },
            { id: "c2", name: "deploy", arguments: { target: "staging" } },
        ];
        const seen: ChatMessage[][] = [];
        const gateway = {
            complete: async (messages: ChatMessage[]) => {
                seen.push(structuredClone(messages));
                const call = calls[seen.length - 1];
                const message: ChatMessage = { role: "assistant", content: call ? "" : "Done.", ...(call ? { toolCalls: [call] } : {}) };
                return { message, usage: { inputTokens: 1, outputTokens: 1 } };
            },
            resolveRouting: async () => ({ tier: "standard", selectedModelId: "m", reason: "" }),
            getRoutingConfig: () => ({ enabled: true, tiers: { general: "m", simple: "m", standard: "m", complex: "m" } }),
        } as unknown as Gateway;
        const execute = vi.fn(async (_args: Record<string, unknown>) => "deployed");
        const tools = new ToolRegistry();
        tools.register({
            definition: { name: "deploy", description: "", parameters: { type: "object", properties: {}, required: [] }, safety: "destructive" },
            execute,
        });
        const ask = vi.fn(async () => "allow_once" as const);
        const onToolResult = vi.fn();

        const result = await new AgentRuntime(gateway, tools, {
            maxIterations: 5, sandbox: {} as Sandbox, permissionManager: new PermissionManager(ask), onToolResult,
        }).run([{ role: "user", content: "deploy it" }]);

        expect(result.response).toBe("Done.");
        expect(ask).toHaveBeenCalledTimes(1);
        expect(execute.mock.calls.map(([args]) => args)).toEqual([{ target: "staging" }]);
        expect(onToolResult.mock.calls.map(([r]) => r.isError)).toEqual([true, false]);
        expect(seen[1]!.at(-1)).toMatchObject({ role: "tool", toolCallId: "c1" });
        expect(seen[1]!.at(-1)!.content).toMatch(/^Error: "deploy" was not run.*Unterminated string.*Send the call again/);
    });
});
