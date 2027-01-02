import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import OpenAI from "openai";
import { createTestDb } from "../../db/client.js";

const db = createTestDb();
vi.mock("../../db/client.js", async (importOriginal) => ({ ...(await importOriginal<object>()), getDb: () => db }));
const { Gateway } = await import("../gateway.js");

// A real server and the real SDK: its hidden retries are the point
let requests = 0;
const server = http.createServer((_req, res) => {
    requests++;
    res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "overloaded" } }));
});
beforeAll(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)));
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => { requests = 0; });

const gatewayFor = (chain: string[]) => new Gateway({
    getGatewayConfig: () => ({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, masterKey: "k", failoverChain: chain }),
    getRoutingConfig: () => ({ enabled: false, tiers: { general: "a", simple: "a", standard: "a", complex: "a" } }),
    get: () => undefined,
} as never, undefined, { retryBaseDelayMs: 0 });

describe("a model that keeps failing", () => {
    it.each([["whole", {}], ["streamed", { onToken: () => {} }]])("is asked three times in all (%s)", async (_how, options) => {
        await expect(gatewayFor([]).complete([{ role: "user", content: "hi" }], "m", undefined, options)).rejects.toThrow("overloaded");
        expect(requests).toBe(3);
    });

    it("costs three requests for each model of the failover chain", async () => {
        await expect(gatewayFor(["a", "b", "c"]).complete([{ role: "user", content: "hi" }], "a")).rejects.toThrow("overloaded");
        expect(requests).toBe(9);
    });

    it("is not asked again after it timed out", async () => {
        const gateway = gatewayFor([]);
        const create = vi.fn(async () => { throw new OpenAI.APIConnectionTimeoutError(); });
        (gateway as unknown as { client: { chat: { completions: { create: unknown } } } }).client.chat.completions.create = create;
        await expect(gateway.complete([{ role: "user", content: "hi" }], "m")).rejects.toThrow("timed out");
        expect(create).toHaveBeenCalledTimes(1);
    });
});
