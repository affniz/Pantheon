import { it, expect } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { closeDatabase, openDatabase, SessionManager } from "@pantheon/core";

it("a stopped server ends its turns in order: told to the client, stored, and quickly", async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-")));
    let asked = false;
    const llm = http.createServer(() => { asked = true; }); // never answers
    await new Promise<void>((resolve) => llm.listen(0, "127.0.0.1", resolve));
    const server = spawn(
        fileURLToPath(new URL("../../node_modules/.bin/tsx", import.meta.url)),
        [fileURLToPath(new URL("../index.ts", import.meta.url))],
        {
            env: {
                PATH: process.env["PATH"], HOME: home, PORT: "0", PANTHEON_DB_PATH: path.join(home, "p.db"),
                LITELLM_BASE_URL: `http://127.0.0.1:${(llm.address() as AddressInfo).port}`,
            },
            stdio: ["ignore", "pipe", "ignore"],
        },
    );
    const exited = new Promise<number | null>((resolve) => server.on("exit", resolve));
    try {
        const url = await new Promise<string>((resolve) => {
            let out = "";
            server.stdout.on("data", (chunk) => {
                out += chunk;
                const match = /Listening on (http:\S+)/.exec(out);
                if (match) resolve(match[1]!);
            });
        });
        const response = await fetch(`${url}/api/chat`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ prompt: "explain src/a.ts", workingDir: home, model: "deepseek-v4-flash" }),
        });
        const stream = response.text();
        await expect.poll(() => asked, { timeout: 10_000 }).toBe(true);

        const started = Date.now();
        server.kill("SIGTERM");
        const error = JSON.parse(/event: error\ndata: (.*)/.exec(await stream)![1]!) as { message: string; sessionId: string };
        expect(error.message).toContain("server was stopped");
        expect(await exited).toBe(0);
        expect(Date.now() - started).toBeLessThan(5000);

        const db = await openDatabase({ dialect: "sqlite", path: path.join(home, "p.db") });
        const messages = await new SessionManager(db).getMessages(error.sessionId);
        await closeDatabase(db);
        expect(messages.at(-1)!.content).toContain("This turn was stopped before it finished");
    } finally {
        server.kill("SIGKILL");
        llm.closeAllConnections();
        llm.close();
        fs.rmSync(home, { recursive: true, force: true });
    }
}, 60_000);
