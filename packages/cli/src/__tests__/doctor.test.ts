import { it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { doctorCommand } from "../commands/doctor.js";

const saved = { ...process.env };
afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...saved };
});

it("checks the gateway and the models that config.yml names", async () => {
    const asked: Array<{ url: string; key: string | undefined; model?: string }> = [];
    const server = http.createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        asked.push({ url: req.url!, key: req.headers.authorization, ...(raw ? { model: (JSON.parse(raw) as { model: string }).model } : {}) });
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-"));
    try {
        for (const name of ["LITELLM_BASE_URL", "LITELLM_MASTER_KEY", "DATABASE_URL", "PANTHEON_DB_PATH", "DEEPSEEK_API_KEY"]) delete process.env[name];
        Object.assign(process.env, { HOME: home, GROQ_API_KEY: "g" });
        fs.mkdirSync(path.join(home, ".pantheon"));
        fs.writeFileSync(path.join(home, ".pantheon", "config.yml"), [
            `gateway: { baseUrl: "http://127.0.0.1:${(server.address() as AddressInfo).port}", masterKey: sk-mine }`,
            "models: [{ id: fast, provider: groq, modelName: upstream/fast }]",
            "routing: { tiers: { general: fast } }",
        ].join("\n"));
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(process, "exit").mockImplementation(() => undefined as never); // Docker may not be there
        await doctorCommand();
        expect(asked).toEqual([
            { url: "/health/liveliness", key: undefined },
            { url: "/chat/completions", key: "Bearer sk-mine", model: "upstream/fast" },
        ]);
    } finally {
        server.closeAllConnections();
        server.close();
        fs.rmSync(home, { recursive: true, force: true });
    }
}, 30_000);
