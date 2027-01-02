import { describe, it, expect, vi } from "vitest";
import type { ChatMessage } from "@pantheon/shared";
import { createTestDb } from "../../db/client.js";

const db = createTestDb();
vi.mock("../../db/client.js", async (importOriginal) => ({ ...(await importOriginal<object>()), getDb: () => db }));
const { Gateway } = await import("../gateway.js");

const PROVIDERS: Record<string, string> = { flash: "deepseek", llama: "groq" };
const registry = {
    getGatewayConfig: () => ({ baseUrl: "http://localhost:1/v1", masterKey: "k", failoverChain: [] }),
    getRoutingConfig: () => ({ enabled: false, tiers: { general: "llama", simple: "flash", standard: "flash", complex: "flash" } }),
    get: (id: string) => (PROVIDERS[id] ? { id, provider: PROVIDERS[id] } : undefined),
};
const TOOLS = [{ type: "function" as const, function: { name: "read_file", description: "", parameters: { type: "object" as const, properties: {}, required: [] } } }];
const CALL = { id: "c1", function: { name: "read_file", arguments: '{"path":"a.ts"}' } };

type SentMessage = { role: string; reasoning_content?: string };

/** A gateway whose provider gives `reply`, and everything it was sent. */
function gatewayWith(reply: () => unknown) {
    const gateway = new Gateway(registry as never, undefined, { retryBaseDelayMs: 0 });
    const sent: SentMessage[][] = [];
    (gateway as unknown as { client: { chat: { completions: { create: unknown } } } }).client.chat.completions.create =
        async (params: { messages: SentMessage[] }) => { sent.push(params.messages); return reply(); };
    return { gateway, sent };
}
async function* chunks(...deltas: object[]) {
    for (const delta of deltas) yield { choices: [{ delta }] };
}

describe("reasoning of DeepSeek models", () => {
    const question: ChatMessage = { role: "user", content: "what is in a.ts?" };
    const result: ChatMessage = { role: "tool", content: "text", toolCallId: "c1" };

    it.each([
        ["whole", undefined, () => ({ choices: [{ message: { content: null, reasoning_content: "I should read it.", tool_calls: [CALL] } }] })],
        ["streamed", () => {}, () => chunks({ reasoning_content: "I should " }, { reasoning_content: "read it." }, { tool_calls: [{ index: 0, ...CALL }] })],
    ])("is returned with the message and sent back with the next request (%s)", async (_how, onToken, reply) => {
        const { gateway, sent } = gatewayWith(reply);
        const { message } = await gateway.complete([question], "flash", TOOLS, onToken ? { onToken } : {});
        expect(message.reasoningContent).toBe("I should read it.");
        expect(message.content).toBe("");

        await gateway.complete([question, message, result], "flash", TOOLS, onToken ? { onToken } : {});
        expect(sent[1]!.map((m) => m.reasoning_content)).toEqual([undefined, "I should read it.", undefined]);
    });

    it("has a stand-in on assistant messages that carry none, with and without tool calls", async () => {
        const { gateway, sent } = gatewayWith(() => ({ choices: [{ message: { content: "ok" } }] }));
        const stored: ChatMessage[] = [
            question,
            { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_file", arguments: { path: "a.ts" } }] },
            result,
            { role: "assistant", content: "It is empty." },
            { role: "user", content: "fill it" },
        ];
        await gateway.complete(stored, "flash", TOOLS);
        expect(sent[0]!.map((m) => m.reasoning_content)).toEqual([undefined, " ", undefined, " ", undefined]);
    });

    it("is not sent to other providers, which may reject the field", async () => {
        const { gateway, sent } = gatewayWith(() => ({ choices: [{ message: { content: "ok" } }] }));
        await gateway.complete([question, { role: "assistant", content: "hm", reasoningContent: "thoughts" }, question], "llama", TOOLS);
        expect(sent[0]!.every((m) => !("reasoning_content" in m))).toBe(true);
    });
});
