import { describe, it, expect, vi, afterEach } from "vitest";
import { MCPClient } from "../client.js";

const SERVER = `
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    const answer = (result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "initialize") answer({ protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "slow", version: "1" } });
    if (method === "tools/call") setTimeout(() => answer({ content: [{ type: "text", text: "finished" }] }), 300);
});`;

describe("an MCP tool that takes long", () => {
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it("is waited for beyond the 30 seconds other requests get, but not forever", async () => {
        vi.spyOn(process.stderr, "write").mockReturnValue(true);
        const client = await MCPClient.connect({ transport: "stdio", command: process.execPath, args: ["-e", SERVER] });
        try {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            const patient = client.callTool("crawl");
            vi.advanceTimersByTime(4 * 60_000);
            expect(await patient).toMatchObject({ content: [{ text: "finished" }] });

            const stuck = client.callTool("crawl");
            vi.advanceTimersByTime(5 * 60_000);
            await expect(stuck).rejects.toThrow("timed out after 300s");
        } finally {
            vi.useRealTimers();
            await client.close();
        }
    });
});
