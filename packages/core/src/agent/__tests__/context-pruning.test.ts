import { describe, it, expect, vi } from "vitest";
import type { ChatMessage } from "@pantheon/shared";
import { createTestDb, type PantheonDatabase } from "../../db/client.js";
import type { Gateway } from "../../gateway/gateway.js";
import type { PermissionManager } from "../../sandbox/permission-manager.js";
import type { Sandbox } from "../../sandbox/sandbox.js";
import { ToolRegistry } from "../../tools/tool-registry.js";
import { AgentRuntime } from "../agent-runtime.js";

let _testDb: PantheonDatabase | null = null;
vi.mock("../../db/client.js", async (importOriginal) => {
    const original = await importOriginal<typeof import("../../db/client.js")>();
    return { ...original, getDb: () => (_testDb ??= createTestDb()) };
});

/** The rule OpenAI-compatible providers enforce: every tool call is answered, every answer has its call. */
function pairingErrors(messages: ChatMessage[]): string[] {
    const errors: string[] = [];
    messages.forEach((m, i) => {
        for (const call of m.toolCalls ?? []) {
            if (!messages.slice(i + 1).some((r) => r.role === "tool" && r.toolCallId === call.id)) errors.push(`no result for ${call.id}`);
        }
        if (m.role === "tool" && !messages.slice(0, i).some((c) => c.toolCalls?.some((t) => t.id === m.toolCallId))) errors.push(`orphan ${m.toolCallId}`);
    });
    return errors;
}

/** A turn of `steps` tool calls returning `resultChars` characters each, with a small context budget. */
async function run({ steps, resultChars, maxContextChars, callsPerStep = 1, summaryFails = false }: { steps: number; resultChars: number; maxContextChars: number; callsPerStep?: number; summaryFails?: boolean }) {
    const requests: ChatMessage[][] = [];
    const summaries: string[] = [];
    let step = 0;
    const complete = vi.fn(async (messages: ChatMessage[], _model: string, tools?: unknown[]) => {
        const usage = { inputTokens: 1, outputTokens: 1 };
        if (!tools) {
            summaries.push(messages[1]!.content);
            if (summaryFails) throw new Error("rate limited");
            return { message: { role: "assistant", content: "SUMMARY" }, usage };
        }
        requests.push(structuredClone(messages));
        if (step >= steps) return { message: { role: "assistant", content: "done" }, usage };
        step++;
        const toolCalls = Array.from({ length: callsPerStep }, (_, k) => ({ id: `s${step}-${k}`, name: "dump", arguments: {} }));
        return { message: { role: "assistant", content: "", toolCalls }, usage };
    });
    const gateway = {
        complete,
        resolveRouting: async () => ({ tier: "standard", selectedModelId: "m", reason: "" }),
        getRoutingConfig: () => ({ enabled: true, tiers: { general: "fast", simple: "m", standard: "m", complex: "m" } }),
    } as unknown as Gateway;
    const tools = new ToolRegistry();
    let n = 0;
    tools.register({
        definition: { name: "dump", description: "", parameters: { type: "object", properties: {}, required: [] }, safety: "safe" },
        execute: async () => `result-${++n} `.padEnd(resultChars, "x"),
    });
    const turn = await new AgentRuntime(gateway, tools, {
        maxIterations: steps + 2, maxContextChars, sandbox: {} as Sandbox, permissionManager: { check: async () => true } as unknown as PermissionManager,
    }).run([{ role: "user", content: "go" }]);
    return { requests, summaries, turn };
}

describe("context pruning", () => {
    it.each([{ callsPerStep: 1 }, { callsPerStep: 3 }])("never separates a tool call from its result ($callsPerStep calls per step)", async ({ callsPerStep }) => {
        const { requests, summaries, turn } = await run({ steps: 10, resultChars: 2000, maxContextChars: 9000, callsPerStep });
        expect(summaries.length).toBeGreaterThan(1);
        for (const request of requests) expect(pairingErrors(request)).toEqual([]);
        expect(turn.response).toBe("done");
        // What gets stored is the full transcript, not the pruned view
        expect(turn.messages.filter((m) => m.role === "tool").every((m) => m.content.length === 2000)).toBe(true);
    });

    it("shrinks the context and tells the model what was dropped", async () => {
        const { requests } = await run({ steps: 6, resultChars: 2000, maxContextChars: 9000 });
        const results = requests.at(-1)!.filter((m) => m.role === "tool").map((m) => m.content);
        expect(results).toHaveLength(6);
        expect(results[0]).toContain("[Context pruned]");
        expect(results.some((r) => r === "[Context pruned] SUMMARY")).toBe(true);
    });

    it("never prunes results the model has not seen yet", async () => {
        const { requests, summaries } = await run({ steps: 1, resultChars: 20_000, maxContextChars: 9000 });
        expect(requests[1]!.at(-1)!.content).toHaveLength(20_000);
        expect(summaries).toEqual([]);
    });

    it("includes every pruned result in the summary request, and prunes none twice", async () => {
        const { summaries } = await run({ steps: 4, resultChars: 9000, maxContextChars: 30_000, callsPerStep: 2 });
        const summarised = summaries.join(" ").match(/result-\d+/g)!;
        expect(summarised.length).toBeGreaterThan(1);
        expect(new Set(summarised).size).toBe(summarised.length);
        expect(summaries.every((s) => s.length <= 8100)).toBe(true);
    });

    it("still prunes, with valid messages, when the summary call fails", async () => {
        const { requests, turn } = await run({ steps: 8, resultChars: 2000, maxContextChars: 9000, summaryFails: true });
        for (const request of requests) expect(pairingErrors(request)).toEqual([]);
        expect(requests.at(-1)!.some((m) => m.content.includes("Output too large to retain"))).toBe(true);
        expect(turn.response).toBe("done");
    });
});
