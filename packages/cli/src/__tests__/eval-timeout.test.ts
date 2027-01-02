import { it, expect } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { PantheonApiClient } from "../api-client.js";
import { runTask, type EvalClient } from "../eval/eval.js";

it("a task that times out closes its connection, so that the server stops working on it", async () => {
    let closed = false;
    const server = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" }).write('event: routing\ndata: {"tier":"simple","selectedModelId":"m"}\n\n');
        res.on("close", () => { closed = true; }); // and then nothing more
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        const client = new PantheonApiClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, "t") as unknown as EvalClient;
        const { result } = await runTask(client, { name: "slow", prompt: "p", checks: [{ file_absent: "x" }], timeoutSeconds: 0.3 });
        expect(result).toMatchObject({ passed: false, error: "timed out after 0.3s", model: "m" });
        await expect.poll(() => closed).toBe(true);
    } finally {
        server.closeAllConnections();
        server.close();
    }
});
