/**
 * Any website can make the user's browser send requests to localhost. With auth
 * off nothing else stands between such a page and an agent with a shell, so these
 * run over real HTTP and a real WebSocket handshake.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pantheon-origin-"));
const ENV = ["HOME", "PANTHEON_DB_PATH", "DATABASE_URL", "NODE_ENV", "PANTHEON_AUTH", "PANTHEON_PUBLIC_URL"] as const;
const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
for (const k of ENV) delete process.env[k];
process.env["HOME"] = tmpHome;
process.env["PANTHEON_DB_PATH"] = path.join(tmpHome, "origin-test.db");
process.env["NODE_ENV"] = "production";

const core = await import("@pantheon/core");
const { serve } = await import("@hono/node-server");
const { app, injectWebSocket } = await import("../app.js");

let server: ReturnType<typeof serve>;
let port: number;

/** Raw request, so that Host and Origin can be set freely (fetch forbids it). */
function send(method: string, url: string, headers: Record<string, string> = {}, body?: string): Promise<number> {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, method, path: url, headers }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode!));
        });
        req.on("upgrade", (res, socket) => {
            socket.destroy();
            resolve(res.statusCode!);
        });
        req.on("error", reject);
        req.end(body);
    });
}
const upgrade = (headers: Record<string, string> = {}) =>
    send("GET", "/api/ws", {
        connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers,
    });
/** A POST that reaches its route: 400 for the missing prompt, 403 when refused before it. */
const post = (headers: Record<string, string> = {}) => send("POST", "/api/chat", { "content-type": "text/plain", ...headers }, "{}");

beforeAll(async () => {
    await core.initDb();
    await new Promise<void>((resolve) => {
        server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve());
    });
    injectWebSocket(server);
    port = (server.address() as AddressInfo).port;
});
beforeEach(() => {
    process.env["PANTHEON_AUTH"] = "off";
    delete process.env["PANTHEON_PUBLIC_URL"];
});
afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await core.closeDb();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    for (const k of ENV) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
    }
});

describe("requests from other websites, auth off", () => {
    it("refuses state-changing requests", async () => {
        const evil = { origin: "https://evil.example" };
        expect(await post(evil)).toBe(403);
        expect(await send("POST", "/api/chat/respond", evil, "{}")).toBe(403);
        expect(await send("POST", "/api/plugins/install", evil, "{}")).toBe(403);
        expect(await send("DELETE", "/api/traces", evil)).toBe(403);
    });

    it("refuses the live feed", async () => {
        expect(await upgrade({ origin: "https://evil.example" })).toBe(403);
    });

    it("refuses opaque origins, other local ports, and cross-site requests without an Origin", async () => {
        expect(await post({ origin: "null" })).toBe(403);
        expect(await post({ origin: `http://127.0.0.1:${port + 1}` })).toBe(403);
        expect(await post({ "sec-fetch-site": "cross-site" })).toBe(403);
    });

    it("refuses a domain re-pointed at localhost (DNS rebinding), reads included", async () => {
        const rebound = { host: `evil.example:${port}` };
        expect(await send("GET", "/api/sessions", rebound)).toBe(403);
        expect(await post({ ...rebound, origin: `http://evil.example:${port}` })).toBe(403);
        expect(await upgrade({ ...rebound, origin: `http://evil.example:${port}` })).toBe(403);
    });
});

describe("legitimate clients", () => {
    it("serves the CLI and scripts, which send no Origin", async () => {
        expect(await post()).toBe(400);
        expect(await upgrade()).toBe(101);
        for (const host of [`localhost:${port}`, `[::1]:${port}`, "192.168.1.20:3000", "pantheon-server:3000"]) {
            expect(await send("GET", "/api/sessions", { host }), host).toBe(200);
        }
    });

    it("serves a page on the server's own origin", async () => {
        const own = { host: `localhost:${port}`, origin: `http://localhost:${port}` };
        expect(await post(own)).toBe(400);
        expect(await upgrade(own)).toBe(101);
    });

    it("accepts the configured public URL", async () => {
        process.env["PANTHEON_PUBLIC_URL"] = "https://pantheon.example.com";
        const proxied = { host: "pantheon.example.com", origin: "https://pantheon.example.com" };
        expect(await post(proxied)).toBe(400);
        expect(await upgrade(proxied)).toBe(101);
        expect(await post({ ...proxied, origin: "https://evil.example" })).toBe(403);
        // …and local use still works alongside it
        expect(await post({ host: `localhost:${port}`, origin: `http://localhost:${port}` })).toBe(400);
    });

    it("lets an API token through from any origin, but not a bogus one", async () => {
        process.env["PANTHEON_AUTH"] = "required";
        const auth = new core.AuthStore();
        const user = await auth.upsertUser({ email: "a@example.com", provider: "github", providerUserId: "1" });
        const { token } = await auth.createToken(user.id, "test");
        expect(await post({ origin: "https://evil.example", authorization: `Bearer ${token}` })).toBe(400);
        expect(await post({ origin: "https://evil.example", authorization: "Bearer pth_wrong" })).toBe(401);
    });
});
