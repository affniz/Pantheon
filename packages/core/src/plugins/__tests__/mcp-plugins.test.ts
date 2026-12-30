import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { installPlugin, uninstallPlugin } from "../loader.js";
import { mcpConnections } from "../mcp-connections.js";
import { PluginRegistry } from "../registry.js";
import { ToolRegistry } from "../../tools/tool-registry.js";
import { Sandbox } from "../../sandbox/sandbox.js";
import type { PluginManifest } from "../types.js";

const BUNDLED = fileURLToPath(new URL("../../../../../plugins", import.meta.url));

/**
 * A real MCP server process: newline-delimited JSON-RPC over stdio. It hands out its tools
 * in two pages, and before each page it asks the client something under an id the client is
 * using itself, waiting for the answer — all of which the protocol allows.
 */
const SERVER = `
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
if (process.env.LOG) appendFileSync(process.env.LOG, process.pid + "\\n");
if (process.env.BROKEN) { console.error("bad token"); process.exit(1); }
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const schema = { type: "object", properties: {} };
let onAnswer;
createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method, params, ...rest } = JSON.parse(line);
    if (method === undefined) return onAnswer(rest);
    if (method === "initialize") out({ id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1.0.0" } } });
    if (method === "tools/list") {
        out({ id, method: params.cursor ? "roots/list" : "ping" });
        onAnswer = (answer) => {
            if (!params.cursor && !answer.result) return;
            if (params.cursor && !answer.error) return;
            out({ id, result: params.cursor ? { tools: [{ name: "crash", inputSchema: schema }] } : { tools: [{ name: "get_env", inputSchema: schema }], nextCursor: "2" } });
        };
    }
    if (method === "tools/call") {
        if (params.name === "crash") { console.error("out of memory"); process.exit(3); }
        out({ id, result: { content: [{ type: "text", text: JSON.stringify({ env: process.env, cwd: process.cwd() }) }] } });
    }
});
`;

describe("plugins with an MCP server", () => {
    let dir: string;
    let pluginsDir: string;
    let log: string;
    const realEnv = { ...process.env };

    beforeEach(() => {
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-plugins-")));
        pluginsDir = path.join(dir, "plugins");
        log = path.join(dir, "starts.log");
        vi.spyOn(process.stderr, "write").mockReturnValue(true);
    });
    afterEach(async () => {
        vi.restoreAllMocks();
        await mcpConnections.closeAll();
        process.env = { ...realEnv };
        fs.rmSync(dir, { recursive: true, force: true });
    });

    /** Install a plugin whose server is SERVER, shipped in the plugin's own directory */
    async function install(manifest: Partial<PluginManifest> = {}, serverEnv: Record<string, string> = {}) {
        const source = path.join(dir, "source");
        fs.mkdirSync(source, { recursive: true });
        fs.writeFileSync(path.join(source, "server.mjs"), SERVER);
        fs.writeFileSync(path.join(source, "pantheon-plugin.json"), JSON.stringify({
            name: "@acme/fake", version: "1.0.0", description: "Fake",
            mcp: { transport: "stdio", command: process.execPath, args: ["server.mjs"], env: { LOG: log, ...serverEnv } },
            ...manifest,
        }));
        return installPlugin(source, pluginsDir);
    }

    /** What a chat turn does: a new registry each time */
    async function load() {
        const tools = new ToolRegistry();
        const sandbox = Sandbox.create(dir);
        const registry = new PluginRegistry(tools, pluginsDir);
        await registry.loadFromDirectory(sandbox);
        return {
            info: registry.list()[0]!,
            names: tools.list().map((t) => t.definition.name),
            call: (name: string) => tools.get(name)!.execute({}, sandbox),
        };
    }

    const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8").trim().split("\n").map(Number) : []);
    const isRunning = (pid: number) => {
        try { process.kill(pid, 0); return true; } catch { return false; }
    };

    it("offers the server's tools, all pages of them, and calls them", async () => {
        await install();
        const plugin = await load();
        expect(plugin.info).toMatchObject({ status: "active", toolCount: 2, transport: "stdio" });
        expect(plugin.names).toEqual(["fake_get_env", "fake_crash"]);
        expect(await plugin.call("fake_get_env")).toContain('"env"');
    });

    it("gives the server the variables it is configured with, and none of Pantheon's secrets", async () => {
        process.env["ACME_TOKEN"] = "acme-secret";
        process.env["GROQ_API_KEY"] = "groq-secret";
        const installed = await install({
            env: {
                ACME_TOKEN: { description: "Token", required: true },
                ACME_URL: { description: "URL", required: true, default: "https://acme.example" },
                ACME_TEAM: { description: "Team", required: false },
            },
        }, { AUTH: "Bearer ${ACME_TOKEN}", URL: "${ACME_URL}/api", TEAM: "${ACME_TEAM}" });

        const { env, cwd } = JSON.parse(await (await load()).call("fake_get_env")) as { env: Record<string, string>; cwd: string };
        expect(env).toMatchObject({ AUTH: "Bearer acme-secret", URL: "https://acme.example/api", ACME_TOKEN: "acme-secret" });
        expect(env).not.toHaveProperty("TEAM");
        expect(env).not.toHaveProperty("GROQ_API_KEY");
        expect(cwd).toBe(installed);
    });

    it("says which variable is missing instead of starting the server without it", async () => {
        await install({ env: { ACME_TOKEN: { description: "Token from acme.example", required: true } } }, { AUTH: "${ACME_TOKEN}" });
        const plugin = await load();
        expect(plugin.info.status).toBe("error");
        expect(plugin.info.error).toContain("ACME_TOKEN (Token from acme.example)");
        expect(starts()).toEqual([]);

        process.env["ACME_TOKEN"] = "now set";
        expect((await load()).info.status).toBe("active");
    });

    it("starts the server once, also for turns that run at the same time", async () => {
        await install();
        await Promise.all([load(), load()]);
        await load();
        expect(starts()).toHaveLength(1);
    });

    it("reports a server that stops, and starts it again for the next turn", async () => {
        await install();
        const plugin = await load();
        expect(await plugin.call("fake_crash")).toMatch(/^Error: .*exited unexpectedly \(code 3\).*out of memory/);
        expect(await plugin.call("fake_get_env")).toMatch(/^Error: .*not connected/);

        expect(await (await load()).call("fake_get_env")).toContain('"env"');
        expect(starts()).toHaveLength(2);
    });

    it("passes on why a server did not start, and does not make every turn wait for it again", async () => {
        await install({}, { BROKEN: "1" });
        const { info } = await load();
        expect(info).toMatchObject({ status: "error", toolCount: 0 });
        expect(info.error).toMatch(/exited unexpectedly \(code 1\): bad token/);

        expect((await load()).info.status).toBe("error");
        expect(starts()).toHaveLength(1);

        const now = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(now + 61_000);
        await load();
        expect(starts()).toHaveLength(2);
    });

    it("reports a command that does not exist", async () => {
        await install({ mcp: { transport: "stdio", command: "no-such-command-xyz" } });
        expect((await load()).info.error).toMatch(/Failed to start MCP server "no-such-command-xyz".*ENOENT/);
    });

    it("stops the server when the plugin is reinstalled or removed", async () => {
        await install();
        await load();
        await install();
        expect(isRunning(starts()[0]!)).toBe(false);

        await load();
        uninstallPlugin("@acme/fake", pluginsDir);
        await vi.waitFor(() => expect(isRunning(starts()[1]!)).toBe(false));
    });

    it("connects to a remote server", async () => {
        const server = http.createServer((req, res) => {
            let body = "";
            req.on("data", (chunk) => { body += chunk; });
            req.on("end", () => {
                if (req.method !== "POST") return void res.writeHead(405).end();
                const { id, method } = JSON.parse(body) as { id?: number; method: string };
                if (id === undefined) return void res.writeHead(202).end();
                const result = method === "initialize"
                    ? { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "remote", version: "1" } }
                    : method === "tools/list" ? { tools: [{ name: "hello", inputSchema: { type: "object" } }] }
                    : { content: [{ type: "text", text: `called ${req.url}` }] };
                res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            process.env["ACME_WORKSPACE"] = "w1";
            await install({ mcp: { transport: "sse", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/\${ACME_WORKSPACE}` } });
            const plugin = await load();
            expect(plugin.names).toEqual(["fake_hello"]);
            expect(await plugin.call("fake_hello")).toBe("called /w1");
        } finally {
            server.closeAllConnections();
            server.close();
        }
    });

    // The bundled manifests, with stand-ins for the commands that would download the servers
    it.each([
        { name: "github", command: "docker", vars: { GITHUB_TOKEN: "t1" }, expected: { GITHUB_PERSONAL_ACCESS_TOKEN: "t1" } },
        { name: "jira", command: "uvx", vars: { JIRA_URL: "u", JIRA_USERNAME: "n", JIRA_API_TOKEN: "t2" }, expected: { JIRA_URL: "u", JIRA_USERNAME: "n", JIRA_API_TOKEN: "t2" } },
    ])("connects the bundled $name plugin", async ({ name, command, vars, expected }) => {
        const bin = path.join(dir, "bin");
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, "server.mjs"), SERVER);
        fs.writeFileSync(path.join(bin, command), `#!/bin/sh\nexec "${process.execPath}" "${bin}/server.mjs"\n`, { mode: 0o755 });
        Object.assign(process.env, vars, { PATH: `${bin}:/usr/bin:/bin` });

        await installPlugin(path.join(BUNDLED, name), pluginsDir);
        const plugin = await load();
        expect(plugin.info).toMatchObject({ status: "active", toolCount: 2 });
        const { env } = JSON.parse(await plugin.call(`${name}_get_env`)) as { env: Record<string, string> };
        expect(env).toMatchObject(expected);
    });
});
