import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { MCPClient } from "../client.js";

interface Seen { method: string; headers: http.IncomingHttpHeaders; rpc?: string | undefined }
type Rpc = { id?: number; method: string };

/** As strict as the protocol allows a server to be. */
function strictServer(options: { stream?: (rpc: Rpc, answer: string) => string[]; keepOpen?: boolean } = {}) {
    const seen: Seen[] = [];
    const sessions = new Set<string>();
    const server = http.createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const rpc = raw ? (JSON.parse(raw) as Rpc) : undefined;
        seen.push({ method: req.method!, headers: req.headers, rpc: rpc?.method });
        const session = String(req.headers["mcp-session-id"] ?? "");
        if (req.headers.authorization !== "Bearer t0ken") return void res.writeHead(401).end("who are you?");
        if (req.method === "DELETE") { sessions.delete(session); return void res.writeHead(204).end(); }
        if (req.method !== "POST") return void res.writeHead(405).end();
        if (!req.headers.accept?.includes("application/json") || !req.headers.accept.includes("text/event-stream")) return void res.writeHead(406).end();
        if (rpc!.method !== "initialize") {
            if (!session || !req.headers["mcp-protocol-version"]) return void res.writeHead(400).end();
            if (!sessions.has(session)) return void res.writeHead(404).end();
        }
        if (rpc!.id === undefined) return void res.writeHead(202).end();
        const result = rpc!.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "remote", version: "1" } }
            : rpc!.method === "tools/list" ? { tools: [{ name: "hello", inputSchema: { type: "object" } }] } : { content: [{ type: "text", text: "grüße" }] };
        const answer = JSON.stringify({ jsonrpc: "2.0", id: rpc!.id, result });
        const headers = rpc!.method === "initialize" ? { "Mcp-Session-Id": "s1" } : {};
        if (rpc!.method === "initialize") sessions.add("s1");
        if (!options.stream) return void res.writeHead(200, { ...headers, "Content-Type": "application/json" }).end(answer);
        res.writeHead(200, { ...headers, "Content-Type": "text/event-stream" });
        for (const part of options.stream(rpc!, answer)) {
            res.write(part);
            await new Promise((r) => setTimeout(r, 5));
        }
        if (!options.keepOpen) res.end();
    });
    return { server, seen, sessions };
}

let current: ReturnType<typeof strictServer>;
async function connect(options?: Parameters<typeof strictServer>[0], token = "t0ken") {
    current = strictServer(options);
    await new Promise<void>((resolve) => current.server.listen(0, "127.0.0.1", resolve));
    return MCPClient.connect({ transport: "sse", url: `http://127.0.0.1:${(current.server.address() as AddressInfo).port}/mcp?key=s3cret`, headers: { Authorization: `Bearer ${token}` } });
}
beforeEach(() => { vi.spyOn(process.stderr, "write").mockReturnValue(true); });
afterEach(async () => {
    vi.restoreAllMocks();
    current.server.closeAllConnections();
    await new Promise((r) => current.server.close(r));
});

describe("a remote MCP server", () => {
    it("gets the headers the protocol asks for, in every request after the first", async () => {
        const client = await connect();
        expect((await client.listTools()).map((t) => t.name)).toEqual(["hello"]);
        expect(await client.callTool("hello")).toMatchObject({ content: [{ text: "grüße" }] });
        await expect.poll(() => current.seen.map((s) => s.rpc)).toEqual(expect.arrayContaining(["initialize", "notifications/initialized", "tools/list", "tools/call"]));
        for (const { rpc, headers } of current.seen.filter((s) => s.rpc !== "initialize")) {
            expect(headers, rpc).toMatchObject({ "mcp-session-id": "s1", "mcp-protocol-version": "2025-06-18" });
        }
        await client.close();
        expect(current.seen.at(-1)!.method).toBe("DELETE");
        expect(current.sessions.size).toBe(0);
    });

    it("may answer with a stream: other messages first, cut anywhere, and left open", async () => {
        const client = await connect({
            keepOpen: true,
            // The answer comes in two data lines, split where JSON allows a line break
            stream: (_rpc, answer) => {
                const text = ': hello\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\r\n\r\n' +
                    `id: 7\r\ndata: ${answer.slice(0, 17)}\r\ndata: ${answer.slice(17)}\r\n\r\n`;
                return [text.slice(0, 30), text.slice(30, 131), text.slice(131)];
            },
        });
        expect((await client.listTools()).map((t) => t.name)).toEqual(["hello"]);
    });

    it("is connected to anew after it has forgotten the session", async () => {
        const client = await connect();
        current.sessions.clear();
        await expect(client.callTool("hello")).rejects.toThrow("ended the session");
        expect(client.isConnected).toBe(false); // which makes the next turn open a new connection
    });

    it("that refuses the credentials is reported, without the URL's secrets", async () => {
        const error = await connect({}, "wrong").catch((e: unknown) => e as Error);
        expect((error as Error).message).toMatch(/HTTP 401: who are you\?\. Check the credentials/);
        expect((error as Error).message).not.toContain("s3cret");
    });

    it("that is not there is reported with the reason", async () => {
        await connect(); // for afterEach
        await expect(MCPClient.connect({ transport: "sse", url: "http://127.0.0.1:1/mcp" })).rejects.toThrow(/Could not reach the MCP server at http:\/\/127\.0\.0\.1:1/);
    });
});
