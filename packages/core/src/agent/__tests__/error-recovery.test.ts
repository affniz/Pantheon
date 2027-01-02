import { describe, it, expect, vi } from "vitest";
import type { ChatMessage } from "@pantheon/shared";
import { createTestDb, type PantheonDatabase } from "../../db/client.js";
import type { Gateway } from "../../gateway/gateway.js";
import type { PermissionManager } from "../../sandbox/permission-manager.js";
import type { Sandbox } from "../../sandbox/sandbox.js";
import { ToolRegistry } from "../../tools/tool-registry.js";
import { AgentRuntime, TurnFailedError } from "../agent-runtime.js";

let _testDb: PantheonDatabase | null = null;
vi.mock("../../db/client.js", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../db/client.js")>();
    return { ...original, getDb: () => (_testDb ??= createTestDb()) };
});

type Step = "tool" | Error | string;

/** Run a turn against a scripted model: call a tool, fail, or answer. */
async function run(steps: Step[], onText?: (t: string) => void, permissionManager = { check: async () => true } as unknown as PermissionManager) {
    const requests: Array<{ messages: ChatMessage[]; tools: boolean }> = [];
    const complete = vi.fn(async (messages: ChatMessage[], _model: string, tools?: unknown[]) => {
        requests.push({ messages: structuredClone(messages), tools: Boolean(tools) });
        const step = steps[requests.length - 1];
        if (step instanceof Error) throw step;
        const message: ChatMessage = step === "tool"
            ? { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "work", arguments: {} }] }
            : { role: "assistant", content: step ?? "(script exhausted)" };
        return { message, usage: { inputTokens: 1, outputTokens: 1 } };
    });
    const gateway = {
        complete,
        resolveRouting: async () => ({ tier: "standard", selectedModelId: "m", reason: "" }),
        getRoutingConfig: () => ({ enabled: true, tiers: { general: "m", simple: "m", standard: "m", complex: "m" } }),
    } as unknown as Gateway;
    const tools = new ToolRegistry();
    tools.register({
        definition: { name: "work", description: "", parameters: { type: "object", properties: {}, required: [] }, safety: "safe" },
        execute: async () => "wrote file.ts",
    });
    const runtime = new AgentRuntime(gateway, tools, {
        maxIterations: 5, sandbox: {} as Sandbox, permissionManager,
        ...(onText ? { onText } : {}),
    });
    return { requests, turn: runtime.run([{ role: "user", content: "go" }]) };
}

describe("a model request that fails", () => {
    it("after work was done: asks once, without tools and with valid messages, for an account of it", async () => {
        const { requests, turn } = await run(["tool", new Error("502 upstream broke"), "Interrupted; file.ts was written."]);
        const result = await turn;
        expect(result.response).toBe("Interrupted; file.ts was written.");
        expect(requests).toHaveLength(3);

        const { messages, tools } = requests[2]!;
        expect(tools).toBe(false);
        const calls = messages.flatMap((m) => m.toolCalls?.map((c) => c.id) ?? []);
        expect(messages.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual(calls);
        expect(messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("502 upstream broke") });
        // The automatic message is not part of the stored conversation
        expect(result.messages.map((m) => m.role)).toEqual(["assistant", "tool", "assistant"]);
    });

    it("before any work was done: reports the failure", async () => {
        const { requests, turn } = await run([new Error("502 upstream broke"), "I made something up"]);
        await expect(turn).rejects.toThrow("502 upstream broke");
        expect(requests).toHaveLength(1);
    });

    it("in a way that will repeat (no credit): reports it without another request", async () => {
        const { requests, turn } = await run(["tool", new Error("402 Insufficient Balance"), "never asked"]);
        await expect(turn).rejects.toThrow("Insufficient Balance");
        expect(requests).toHaveLength(2);
    });

    it("keeps an account of what was done before", async () => {
        const cause = new Error("402 Insufficient Balance");
        const error = await (await run(["tool", cause])).turn.catch((e: unknown) => e);
        expect(error).toBeInstanceOf(TurnFailedError);
        expect(error).toMatchObject({ message: cause.message, cause });
        const { messages } = error as TurnFailedError;
        expect(messages.map((m) => [m.role, m.content])).toEqual([["assistant", ""], ["tool", "wrote file.ts"]]);
    });

    it("gives every tool call a result, also when the failure came between calls", async () => {
        const failing = { check: async () => { throw new Error("approval channel broke"); } } as unknown as PermissionManager;
        const error = await (await run(["tool"], undefined, failing)).turn.catch((e: unknown) => e);
        expect((error as TurnFailedError).messages).toMatchObject([
            { role: "assistant", toolCalls: [{ id: "call_1" }] },
            { role: "tool", toolCallId: "call_1", content: expect.stringContaining("No result") },
        ]);
    });

    it("twice: reports the original failure, not the second one", async () => {
        const { turn } = await run(["tool", new Error("502 upstream broke"), new Error("400 something secondary")]);
        await expect(turn).rejects.toThrow("502 upstream broke");
    });
});
