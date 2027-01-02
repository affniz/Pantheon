import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTestDb } from "../../db/client.js";
import { CostTracker } from "../../cost/tracker.js";
import { AgentRuntime } from "../../agent/agent-runtime.js";
import { ToolRegistry } from "../../tools/tool-registry.js";

let db = createTestDb();
vi.mock("../../db/client.js", async (importOriginal) => ({ ...(await importOriginal<object>()), getDb: () => db }));
const { Gateway, CUT_OFF_NOTE } = await import("../gateway.js");

const MODELS = [
    { id: "pro", provider: "deepseek", modelName: "deepseek/deepseek-v4-pro", pricing: { inputPer1M: 1, outputPer1M: 1 } },
    { id: "claude-fallback", provider: "anthropic", modelName: "anthropic/claude-sonnet-5-5", pricing: { inputPer1M: 100, outputPer1M: 100 } },
];

/** A gateway whose provider gives these responses (or stream chunks), the last one again and again. */
function gatewayWith(...responses: object[]) {
    const gateway = new Gateway({
        getGatewayConfig: () => ({ baseUrl: "http://localhost:1/v1", masterKey: "k", failoverChain: [] }),
        getRoutingConfig: () => ({ enabled: false, tiers: { general: "pro", simple: "pro", standard: "pro", complex: "pro" } }),
        get: (id: string) => MODELS.find((m) => m.id === id),
        list: () => MODELS,
    } as never, undefined, { retryBaseDelayMs: 0 });
    (gateway as unknown as { client: { chat: { completions: { create: unknown } } } }).client.chat.completions.create =
        async () => (responses.length > 1 ? responses.shift() : responses[0]);
    return gateway;
}
async function* stream(...chunks: object[]) { yield* chunks; }
const HELLO = [{ role: "user" as const, content: "hi" }];
const usage = { prompt_tokens: 1_000_000, completion_tokens: 0 };

beforeEach(() => { db = createTestDb(); });

describe("usage after LiteLLM passed a request on to a fallback model", () => {
    const costs = () => new CostTracker().getByModel();

    it.each([
        ["the fallback, under its configured id and price", "claude-sonnet-5-5", "claude-fallback", 100],
        ["a model that is not configured, by its own name", "gpt-4o", "gpt-4o", 0],
        ["the requested model, when it gives a more exact name", "deepseek-v4-pro-0324", "pro", 1],
        ["another model whose name only begins the same", "deepseek-v4-pro2", "deepseek-v4-pro2", 0],
        ["the requested model, when nothing else is said", undefined, "pro", 1],
    ])("is put down to %s", async (_what, model, recorded, costUsd) => {
        await gatewayWith({ model, choices: [{ message: { content: "ok" } }], usage }).complete(HELLO, "pro");
        expect(await costs()).toMatchObject({ [recorded]: { calls: 1, costUsd } });
    });

    it("also for streamed answers", async () => {
        const chunks = () => stream({ model: "claude-sonnet-5-5", choices: [{ delta: { content: "ok" } }] }, { choices: [], usage });
        await gatewayWith(chunks()).complete(HELLO, "pro", undefined, { onToken: () => {} });
        for await (const _ of (await gatewayWith(chunks()).stream(HELLO, "pro")).generator);
        expect(await costs()).toMatchObject({ "claude-fallback": { calls: 2 } });
    });
});

describe("an answer that ends at the model's output limit", () => {
    const cut = { finish_reason: "length" };

    it("says so in a plain reply", async () => {
        const gateway = gatewayWith(stream({ choices: [{ delta: { content: "Half an" } }] }, { choices: [{ delta: {}, ...cut }] }));
        let text = "";
        for await (const delta of (await gateway.stream(HELLO, "pro")).generator) text += delta;
        expect(text).toBe("Half an" + CUT_OFF_NOTE);
    });

    it.each([["streamed", true], ["whole", false]])("says so in an agent's answer, and in what is stored (%s)", async (_how, streamed) => {
        const gateway = gatewayWith(streamed
            ? stream({ choices: [{ delta: { content: "Half an" } }] }, { choices: [{ delta: {}, ...cut }] })
            : { choices: [{ message: { content: "Half an" }, ...cut }] });
        let text = "";
        const runtime = new AgentRuntime(gateway, new ToolRegistry(), {
            maxIterations: 2, sandbox: {} as never, permissionManager: {} as never, ...(streamed ? { onText: (d: string) => { text += d; } } : {}),
        });
        const result = await runtime.run(HELLO, "pro");
        expect(result.response).toBe("Half an" + CUT_OFF_NOTE);
        expect(result.messages.at(-1)!.content).toBe(result.response);
        if (streamed) expect(text).toBe(result.response);
    });

    it("is not announced for one that ended by itself", async () => {
        const result = await gatewayWith({ choices: [{ message: { content: "All of it." }, finish_reason: "stop" }] }).complete(HELLO, "pro");
        expect(result.cutOff).toBeUndefined();
    });
});
