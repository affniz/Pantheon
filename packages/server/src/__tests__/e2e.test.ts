/**
 * End-to-end: the real server, real Gateway (OpenAI SDK over HTTP), real tools,
 * real database — against a scripted stand-in for the LiteLLM endpoint.
 *
 * Unit tests replace the gateway with a mock, which is exactly where several
 * shipped features turned out never to have worked. Here nothing between the HTTP
 * request and the model's wire protocol is faked.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pantheon-e2e-"));
const ENV = ["HOME", "PANTHEON_DB_PATH", "DATABASE_URL", "NODE_ENV", "PANTHEON_AUTH", "LITELLM_BASE_URL", "PANTHEON_EMBEDDING_MODEL", "PANTHEON_EXEC"] as const;
const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
for (const k of ENV) delete process.env[k];
process.env["HOME"] = tmpHome;
process.env["PANTHEON_DB_PATH"] = path.join(tmpHome, "e2e.db");
process.env["NODE_ENV"] = "production";
// Each request below names its own client address (x-forwarded-for) to stay clear of the rate limiter
process.env["PANTHEON_TRUST_PROXY"] = "1";

// ── Scripted model server ────────────────────────────────────────────────────

interface LlmRequest {
    model: string;
    stream?: boolean;
    tools?: Array<{ function: { name: string } }>;
    messages: Array<{ role: string; content: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>; tool_call_id?: string }>;
}
type Reply = { content?: string; toolCall?: { id: string; name: string; args: Record<string, unknown> }; status?: number };

const requests: LlmRequest[] = [];
let respond: (req: LlmRequest) => Reply = () => ({ content: "ok" });

const systemOf = (req: LlmRequest) => req.messages.filter((m) => m.role === "system").map((m) => m.content ?? "").join("\n");

const llm = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as LlmRequest;
    requests.push(body);
    const reply = respond(body);

    if (reply.status && reply.status >= 400) {
        res.writeHead(reply.status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: reply.status === 413 ? "Request too large for model" : "scripted failure", type: "invalid_request_error" } }));
        return;
    }

    const toolCalls = reply.toolCall
        ? [{ id: reply.toolCall.id, type: "function", function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.args) } }]
        : undefined;
    const usage = { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 };

    if (!body.stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
            id: "cmpl", object: "chat.completion", model: body.model,
            choices: [{ index: 0, finish_reason: toolCalls ? "tool_calls" : "stop", message: { role: "assistant", content: reply.content ?? null, ...(toolCalls ? { tool_calls: toolCalls } : {}) } }],
            usage,
        }));
        return;
    }

    // Streamed the way providers do: text in pieces, a tool call as id+name first
    // and its JSON arguments split across chunks, usage in a final chunk.
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
        res.write(`data: ${JSON.stringify({ id: "cmpl", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`);
    const text = reply.content ?? "";
    const mid = Math.ceil(text.length / 2);
    if (text) {
        send({ role: "assistant", content: text.slice(0, mid) });
        if (text.slice(mid)) send({ content: text.slice(mid) });
    }
    if (toolCalls) {
        const args = toolCalls[0]!.function.arguments;
        const cut = Math.ceil(args.length / 2);
        send({ tool_calls: [{ index: 0, id: toolCalls[0]!.id, type: "function", function: { name: toolCalls[0]!.function.name, arguments: "" } }] });
        send({ tool_calls: [{ index: 0, function: { arguments: args.slice(0, cut) } }] });
        send({ tool_calls: [{ index: 0, function: { arguments: args.slice(cut) } }] });
    }
    res.write(`data: ${JSON.stringify({ id: "cmpl", object: "chat.completion.chunk", model: body.model, choices: [], usage })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
});

await new Promise<void>((resolve) => llm.listen(0, "127.0.0.1", () => resolve()));
process.env["LITELLM_BASE_URL"] = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;

const core = await import("@pantheon/core");
const { app } = await import("../app.js");

// ── Client helpers ───────────────────────────────────────────────────────────

let n = 0;
const headers = (json = false) => ({ "x-forwarded-for": `10.3.0.${n++ % 250}`, ...(json ? { "content-type": "application/json" } : {}) });

interface Evt { event: string; data: Record<string, unknown> }

/**
 * Run a chat turn the way the CLI does: read the SSE stream as it arrives and
 * answer permission prompts while the turn is still running.
 */
type Decision = "always_allow" | "allow_once" | "deny";
async function chat(
    body: Record<string, unknown>,
    decide: (toolName: string, toolCallId: string) => Decision | Promise<Decision> = () => "always_allow",
): Promise<Evt[]> {
    const res = await app.request("/api/chat", { method: "POST", headers: headers(true), body: JSON.stringify(body) });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const events: Evt[] = [];
    let buffer = "";

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const event = /^event: (.*)$/m.exec(block)?.[1];
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (!event || !data) continue;
            const evt = { event, data: JSON.parse(data) as Record<string, unknown> };
            events.push(evt);
            if (event === "tool_permission_required") {
                const answer = await app.request("/api/chat/respond", {
                    method: "POST",
                    headers: headers(true),
                    body: JSON.stringify({ toolCallId: evt.data["toolCallId"], decision: await decide(String(evt.data["toolName"]), String(evt.data["toolCallId"])) }),
                });
                expect(answer.status).toBe(200);
            }
        }
    }
    return events;
}

const textOf = (events: Evt[]) => events.filter((e) => e.event === "text").map((e) => e.data["content"]).join("");
const sessionOf = (events: Evt[]) => String(events.find((e) => e.event === "done")?.data["sessionId"] ?? "");

/** Script for a single agent: classify, then answer each agent request from a queue. */
function script(tier: string, steps: Reply[]): void {
    const queue = [...steps];
    respond = (req) => {
        const system = systemOf(req);
        if (system.startsWith("You are a task complexity classifier")) return { content: tier };
        if (system.startsWith("Summarize this conversation")) return { content: "A summary." };
        if (system.startsWith("You are a quality judge") || /score/i.test(system) && req.messages.length <= 2 && !req.tools) return { content: "8" };
        return queue.shift() ?? { content: "(script exhausted)" };
    };
}

let project: string;

beforeAll(async () => {
    await core.initDb();
});
beforeEach(() => {
    requests.length = 0;
    project = fs.realpathSync(fs.mkdtempSync(path.join(tmpHome, "project-")));
});
afterAll(async () => {
    await new Promise((r) => setTimeout(r, 50)); // let background summarisation settle
    await core.TraceCollector.flush();
    await core.closeDb();
    await new Promise<void>((resolve) => llm.close(() => resolve()));
    fs.rmSync(tmpHome, { recursive: true, force: true });
    for (const k of ENV) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
    }
});

// ─────────────────────────────────────────────────────────────────────────────

describe("end-to-end: single agent", () => {
    it("uses the tools of an installed MCP plugin", async () => {
        const plugin = path.join(project, "echo-plugin");
        fs.mkdirSync(plugin);
        fs.writeFileSync(path.join(plugin, "pantheon-plugin.json"), JSON.stringify({
            name: "@acme/echo", version: "1.0.0", description: "Echo",
            mcp: { transport: "stdio", command: process.execPath, args: ["server.mjs"] },
        }));
        fs.writeFileSync(path.join(plugin, "server.mjs"), `
            import { createInterface } from "node:readline";
            const results = {
                "initialize": () => ({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "echo", version: "1" } }),
                "tools/list": () => ({ tools: [{ name: "say", description: "Echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] }),
                "tools/call": (params) => ({ content: [{ type: "text", text: "echo: " + params.arguments.text }] }),
            };
            createInterface({ input: process.stdin }).on("line", (line) => {
                const { id, method, params } = JSON.parse(line);
                if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method](params) }));
            });
        `);
        const post = (url: string, body: unknown) => app.request(url, { method: "POST", headers: headers(true), body: JSON.stringify(body) });
        expect((await post("/api/plugins/install", { source: plugin })).status).toBe(200);
        try {
            script("simple 0.9", [
                { toolCall: { id: "call_1", name: "echo_say", args: { text: "hi" } } },
                { content: "It said hi." },
            ]);
            const asked: string[] = [];
            const events = await chat({ prompt: "say hi through the plugin", workingDir: project }, (tool) => { asked.push(tool); return "allow_once"; });

            expect(asked).toEqual(["echo_say"]);
            expect(events.find((e) => e.event === "tool_result")!.data).toMatchObject({ isError: false, content: "echo: hi" });
            expect(textOf(events)).toBe("It said hi.");
            // Every tool name sent to the model is one the providers accept
            for (const tool of requests.flatMap((r) => r.tools ?? [])) expect(tool.function.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
        } finally {
            expect((await post(`/api/plugins/${encodeURIComponent("@acme/echo")}/remove`, {})).status).toBe(200);
        }
    });

    it("classifies, calls a tool with the user's approval, streams the answer and stores the whole turn", async () => {
        script("simple 0.9", [
            { content: "I'll create the file.", toolCall: { id: "call_1", name: "write_file", args: { path: "hello.txt", content: "hello from pantheon\n" } } },
            { content: "Created hello.txt with a greeting." },
        ]);
        const events = await chat({ prompt: "create hello.txt with a greeting", workingDir: project });
        const kinds = events.map((e) => e.event);

        // The file really exists — written by the real tool, inside the project
        expect(fs.readFileSync(path.join(project, "hello.txt"), "utf-8")).toBe("hello from pantheon\n");

        // Stream: routing, commentary, the tool call (with a permission prompt), its result, the answer
        expect(events[0]).toMatchObject({ event: "routing", data: { tier: "simple", confidence: 0.9 } });
        expect(kinds).toContain("tool_permission_required");
        expect(events.find((e) => e.event === "tool_call")!.data).toMatchObject({ name: "write_file", safety: "destructive", arguments: { path: "hello.txt" } });
        expect(events.find((e) => e.event === "tool_result")!.data).toMatchObject({ isError: false });
        expect(kinds.at(-1)).toBe("done");
        expect(kinds).not.toContain("error");

        // Text arrived incrementally (several deltas), and nothing was sent twice
        expect(events.filter((e) => e.event === "text").length).toBeGreaterThan(2);
        expect(textOf(events)).toBe("I'll create the file.\n\nCreated hello.txt with a greeting.");

        // The agent's requests were streamed, carried the tools, and the tool call
        // survived being reassembled from fragments
        const agentCalls = requests.filter((r) => r.tools && r.tools.length > 0);
        expect(agentCalls).toHaveLength(2);
        expect(agentCalls.every((r) => r.stream === true)).toBe(true);
        expect(agentCalls[0]!.tools!.map((t) => t.function.name)).toEqual(expect.arrayContaining(["read_file", "write_file", "edit_file", "shell", "grep"]));
        const second = agentCalls[1]!.messages;
        expect(second.at(-2)).toMatchObject({ role: "assistant", tool_calls: [{ id: "call_1", function: { name: "write_file" } }] });
        expect(second.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call_1" });
        expect(String(second.at(-1)!.content)).toContain("Successfully wrote");

        // Stored: user prompt, assistant tool call, tool result, final answer
        const sessionId = sessionOf(events);
        const stored = await new core.SessionManager().getMessages(sessionId);
        expect(stored.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
        expect(stored[1]!.toolCalls?.[0]).toMatchObject({ id: "call_1", name: "write_file" });
        expect(stored[2]!.toolCallId).toBe("call_1");
        expect(stored[3]!.content).toBe("Created hello.txt with a greeting.");

        // Usage is recorded against the session; the turn is traced
        const cost = await new core.CostTracker().getSummary(sessionId);
        expect(cost.totalCalls).toBeGreaterThanOrEqual(3); // classifier + 2 agent calls
        expect(cost.totalInputTokens).toBeGreaterThan(0);
        await core.TraceCollector.flush();
        const traces = await new core.TraceStore().listTraces(5);
        expect(traces.some((t) => t.sessionId === sessionId && t.spanCount >= 3)).toBe(true);
    });

    it("a DeepSeek model that thinks can work through several steps, and go on later", async () => {
        // What DeepSeek does: with tools, every earlier assistant message needs its reasoning
        const steps: Reply[] = [
            { toolCall: { id: "s1", name: "list_directory", args: {} } },
            { toolCall: { id: "s2", name: "list_directory", args: {} } },
            { content: "Two looks taken." },
            { content: "As I said." },
        ];
        respond = (req) => {
            if (!req.tools) return { content: "?" };
            const missing = req.messages.some((m) => m.role === "assistant" && !(m as { reasoning_content?: string }).reasoning_content);
            return missing ? { status: 400 } : steps.shift()!;
        };
        const first = await chat({ prompt: "look at src/ twice", workingDir: project, model: "deepseek-v4-flash" });
        expect(textOf(first)).toBe("Two looks taken.");
        const second = await chat({ prompt: "and src/ again?", workingDir: project, model: "deepseek-v4-flash", sessionId: sessionOf(first) });
        expect(textOf(second)).toBe("As I said.");
    });

    it("a follow-up turn replays the earlier tool call and result to the model", async () => {
        script("simple", [
            { toolCall: { id: "call_a", name: "write_file", args: { path: "notes.md", content: "# Notes\n" } } },
            { content: "Wrote notes.md." },
        ]);
        const sessionId = sessionOf(await chat({ prompt: "start a notes file", workingDir: project }));

        requests.length = 0;
        script("simple", [{ content: "It contains a single heading." }]);
        const events = await chat({ prompt: "what did you put in it?", workingDir: project, sessionId });
        expect(textOf(events)).toBe("It contains a single heading.");

        const followUp = requests.find((r) => r.tools && r.tools.length > 0)!.messages;
        const roles = followUp.map((m) => m.role);
        expect(roles).toEqual(["system", "user", "assistant", "tool", "assistant", "user"]);
        expect(followUp[2]!.tool_calls?.[0]).toMatchObject({ id: "call_a", function: { name: "write_file" } });
        expect(JSON.parse(followUp[2]!.tool_calls![0]!.function.arguments)).toEqual({ path: "notes.md", content: "# Notes\n" });
        expect(followUp[3]).toMatchObject({ role: "tool", tool_call_id: "call_a" });
        expect(followUp[5]!.content).toBe("what did you put in it?");
    });

    it("remembers \"always allow\" for the session, and only there", async () => {
        const plugin = path.join(project, "echo-plugin");
        fs.mkdirSync(plugin);
        fs.writeFileSync(path.join(plugin, "handler.mjs"), "export const execute = async () => 'echo';\n");
        fs.writeFileSync(path.join(plugin, "pantheon-plugin.json"), JSON.stringify({
            name: "@acme/echo", version: "1.0.0", description: "Echo",
            tools: [{ name: "say", description: "Echo", parameters: { type: "object", properties: {}, required: [] }, safety: "safe", handler: "./handler.mjs" }],
        }));
        const pluginsDir = path.join(project, "installed");
        await core.installPlugin(plugin, pluginsDir);
        const configFile = path.join(tmpHome, ".pantheon", "config.yml");
        fs.mkdirSync(path.dirname(configFile), { recursive: true });
        fs.writeFileSync(configFile, `plugins:\n  directory: ${pluginsDir}\n`);
        try {
            const asked: string[] = [];
            const turn = async (sessionId?: string) => {
                script("simple 0.9", [
                    { toolCall: { id: "call_1", name: "echo_say", args: {} } },
                    { content: "Done." },
                ]);
                return chat({ prompt: "use the echo tool", workingDir: project, ...(sessionId ? { sessionId } : {}) }, (tool) => { asked.push(tool); return "always_allow"; });
            };
            const id = sessionOf(await turn());
            expect(asked).toEqual(["echo_say"]);
            const second = await turn(id);
            expect(second.find((e) => e.event === "tool_result")!.data).toMatchObject({ isError: false, content: "echo" });
            expect(asked).toEqual(["echo_say"]);

            await turn(); // a new session asks again
            expect(asked).toEqual(["echo_say", "echo_say"]);
        } finally {
            fs.rmSync(configFile);
        }
    });

    it("searches the project without asking, but asks before searching a credentials file", async () => {
        fs.writeFileSync(path.join(project, ".env"), "TOKEN=secret\n");
        script("simple 0.9", [
            { toolCall: { id: "call_1", name: "grep", args: { pattern: "x" } } },
            { toolCall: { id: "call_2", name: "grep", args: { pattern: "x", path: ".env" } } },
            { content: "Done." },
        ]);
        const events = await chat({ prompt: "search the project for x", workingDir: project }, () => "deny");
        expect(events.filter((e) => e.event === "tool_permission_required").map((e) => e.data["args"])).toEqual([{ pattern: "x", path: ".env" }]);
    });

    it("a denied tool call is reported to the model and nothing is written", async () => {
        script("simple", [
            { toolCall: { id: "call_x", name: "write_file", args: { path: "unwanted.txt", content: "x" } } },
            { content: "Understood — I did not create the file." },
        ]);
        const events = await chat({ prompt: "make a file", workingDir: project }, () => "deny");

        expect(fs.existsSync(path.join(project, "unwanted.txt"))).toBe(false);
        expect(events.find((e) => e.event === "tool_result")!.data["isError"]).toBe(true);
        expect(textOf(events)).toContain("did not create the file");
        const toldModel = requests.filter((r) => r.tools).at(-1)!.messages.at(-1)!;
        expect(toldModel.role).toBe("tool");
        expect(String(toldModel.content)).toMatch(/denied/i);
    });

    it("a malformed approval approves nothing, and the prompt can still be answered", async () => {
        script("simple", [
            { toolCall: { id: "call_y", name: "write_file", args: { path: "unwanted.txt", content: "x" } } },
            { content: "Not created." },
        ]);
        const statuses: number[] = [];
        await chat({ prompt: "make a file", workingDir: project }, async (_tool, toolCallId): Promise<Decision> => {
            for (const payload of [{ toolCallId }, { toolCallId, decision: "yes" }, { toolCallId, decision: null }, { decision: "allow_once" }, null]) {
                const res = await app.request("/api/chat/respond", { method: "POST", headers: headers(true), body: JSON.stringify(payload) });
                statuses.push(res.status);
            }
            return "deny"; // the helper asserts this one is accepted (200)
        });
        expect(statuses).toEqual([400, 400, 400, 400, 400]);
        expect(fs.existsSync(path.join(project, "unwanted.txt"))).toBe(false);
    });

    it("tells the client and the model when nobody answered in time, and does not run the call", async () => {
        script("simple 0.9", [
            { toolCall: { id: "call_1", name: "write_file", args: { path: "late.txt", content: "x" } } },
            { content: "Not written." },
        ]);
        // Let the 60 s pass in 100 ms
        const real = globalThis.setTimeout;
        const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...args: []) =>
            real(fn, ms === 60_000 ? 100 : ms, ...args)) as typeof setTimeout);
        try {
            const res = await app.request("/api/chat", { method: "POST", headers: headers(true), body: JSON.stringify({ prompt: "write late.txt", workingDir: project }) });
            const sse = await res.text();
            const asked = /event: tool_permission_required\ndata: (.*)/.exec(sse)!;
            const expired = /event: tool_permission_expired\ndata: (.*)/.exec(sse)!;
            const { toolCallId } = JSON.parse(asked[1]!) as { toolCallId: string };
            expect(JSON.parse(expired[1]!)).toEqual({ toolCallId, toolName: "write_file", afterSeconds: 60 });
            expect(sse).toContain("event: done");
            expect(fs.existsSync(path.join(project, "late.txt"))).toBe(false);
            const told = String(requests.filter((r) => r.tools).at(-1)!.messages.at(-1)!.content);
            expect(told).toMatch(/^Not run: Nobody answered the approval request within 60 seconds/);
            expect(told).not.toMatch(/denied/i);

            const late = await app.request("/api/chat/respond", { method: "POST", headers: headers(true), body: JSON.stringify({ toolCallId, decision: "allow_once" }) });
            expect(late.status).toBe(404);
        } finally {
            spy.mockRestore();
        }
    });

    it("the sandbox holds end-to-end: escapes are refused and reported back to the model", async () => {
        script("simple", [
            { toolCall: { id: "c1", name: "read_file", args: { path: "/etc/passwd" } } },
            { toolCall: { id: "c2", name: "grep", args: { pattern: "root", path: "/etc" } } },
            { toolCall: { id: "c3", name: "shell", args: { command: "ls; cat /etc/passwd" } } },
            { content: "I cannot access files outside the project." },
        ]);
        const events = await chat({ prompt: "show me /etc/passwd", workingDir: project });

        const results = events.filter((e) => e.event === "tool_result").map((e) => e.data);
        expect(results).toHaveLength(3);
        expect(results.every((r) => r["isError"] === true)).toBe(true);
        expect(JSON.stringify(results)).not.toContain("root:x:");
        expect(String(results[2]!["content"])).toMatch(/outside the project root/);
    });

    it("pure small talk is answered without a classifier call", async () => {
        script("complex", [{ content: "Hello! How can I help?" }]);
        const events = await chat({ prompt: "hi!", workingDir: project });
        expect(events[0]).toMatchObject({ event: "routing", data: { tier: "general" } });
        expect(requests.some((r) => systemOf(r).startsWith("You are a task complexity classifier"))).toBe(false);
        expect(textOf(events)).toBe("Hello! How can I help?");
    });

    it("follows the settings of the project each message is about", async () => {
        const other = fs.realpathSync(fs.mkdtempSync(path.join(tmpHome, "project-")));
        fs.mkdirSync(path.join(other, ".pantheon"));
        fs.writeFileSync(path.join(other, ".pantheon", "config.yml"), "routing: { tiers: { simple: llama-smart } }\nsandbox: { denyFromDefault: [echo] }\ngateway: { baseUrl: 'http://127.0.0.1:1' }\n");
        const turn = async (workingDir: string, sessionId?: string) => {
            script("simple", [{ toolCall: { id: `call_${n}`, name: "shell", args: { command: "echo hello-there" } } }, { content: "Done." }]);
            const events = await chat({ prompt: "run the script", workingDir, orchestrate: false, ...(sessionId ? { sessionId } : {}) });
            return {
                model: events.find((e) => e.event === "routing")!.data["selectedModelId"],
                output: String(events.find((e) => e.event === "tool_result")!.data["content"]),
                warnings: events.filter((e) => e.event === "warning").map((e) => String(e.data["message"])),
                sessionId: sessionOf(events),
            };
        };

        const here = await turn(project);
        expect(here).toMatchObject({ model: "deepseek-v4-flash", warnings: [] });
        expect(here.output).toContain("hello-there");

        const there = await turn(other); // the gateway it names is not used, or this would fail
        expect(there.model).toBe("llama-smart");
        expect(there.output).toMatch(/echo.*(not|allow)/i);
        expect(there.warnings).toEqual([expect.stringContaining("sets gateway,")]);
        expect((await turn(other, there.sessionId)).warnings).toEqual([]);

        expect(await turn(project)).toMatchObject({ model: "deepseek-v4-flash", warnings: [] });
    });

    it("an A/B experiment does not replace a model the user picked", async () => {
        const configFile = path.join(tmpHome, ".pantheon", "config.yml");
        fs.mkdirSync(path.dirname(configFile), { recursive: true });
        fs.writeFileSync(configFile, "ab: { experiments: [{ id: exp, active: true, controlModelId: deepseek-v4-pro, variantModelId: deepseek-v4-pro, splitPercent: 50 }] }\n");
        try {
            const modelFor = async (body: Record<string, unknown>) => {
                script("simple", [{ content: "ok" }]);
                const events = await chat({ prompt: "rename src/a.ts", workingDir: project, orchestrate: false, ...body });
                return events.find((e) => e.event === "routing")!.data["selectedModelId"];
            };
            expect(await modelFor({})).toBe("deepseek-v4-pro");
            expect(await modelFor({ model: "deepseek-v4-flash" })).toBe("deepseek-v4-flash");
            expect(await modelFor({ model: "deepseek-v4-flash", experimentId: "exp" })).toBe("deepseek-v4-pro");
            // The two experiment runs are graded in the background; that must not reach into the next test
            await expect.poll(() => requests.filter((r) => !r.tools && !systemOf(r).startsWith("You are a task complexity classifier")).length).toBe(2);
        } finally {
            fs.rmSync(configFile);
        }
    });

    it("an unreachable classifier does not fail the request", async () => {
        const queue: Reply[] = [{ content: "Here is the refactor." }];
        respond = (req) => (systemOf(req).startsWith("You are a task complexity classifier") ? { status: 400 } : queue.shift() ?? { content: "?" });
        const events = await chat({ prompt: "refactor the config loader to be async", workingDir: project, orchestrate: false });
        expect(events[0]).toMatchObject({ event: "routing", data: { tier: "standard" } });
        expect(String(events[0]!.data["reason"])).toContain("classifier unavailable");
        expect(textOf(events)).toBe("Here is the refactor.");
    });

    it("a failing model produces an error event, not a hung or empty stream", async () => {
        respond = () => ({ status: 400 });
        const events = await chat({ prompt: "refactor the config loader", workingDir: project, model: "deepseek-v4-flash" });
        expect(events.at(-1)!.event).toBe("error");
        expect(String(events.at(-1)!.data["message"])).toMatch(/scripted failure|400/);
    }, 20_000);

    it("a first message that failed is still there when the user tries again", async () => {
        const count = async () => (await new core.SessionManager().list({ includeArchived: true, limit: 500 })).length;
        const before = await count();
        for (const save of [true, false]) {
            respond = () => ({ status: 400 });
            const failed = await chat({ prompt: "write the changelog", workingDir: project, model: "deepseek-v4-flash", save });
            const sessionId = failed.at(-1)!.data["sessionId"];
            expect(failed.at(-1)).toMatchObject({ event: "error", data: { sessionId: expect.any(String) } });

            script("simple", [{ content: "Written." }]);
            expect(textOf(await chat({ prompt: "try again", sessionId, workingDir: project, model: "deepseek-v4-flash", save }))).toBe("Written.");
            const asked = requests.filter((r) => r.tools).at(-1)!.messages.filter((m) => m.role === "user").map((m) => m.content);
            expect(asked).toEqual(["write the changelog", "try again"]);
        }
        expect(await count()).toBe(before + 1);
    }, 20_000);

    it("work done before a failure is remembered, and the next message builds on it", async () => {
        for (const save of [true, false]) {
            fs.rmSync(path.join(project, "notes.txt"), { force: true });
            let failing = false;
            respond = (req) => {
                if (failing) return { status: 413 }; // not worth a retry, so the turn ends here
                if (!req.tools) return { content: "?" };
                failing = true;
                return { content: "Writing it.", toolCall: { id: "w1", name: "write_file", args: { path: "notes.txt", content: "done" } } };
            };
            const failed = await chat({ prompt: "write src/notes", workingDir: project, model: "deepseek-v4-flash", save });
            expect(failed.at(-1)!.event).toBe("error");
            expect(fs.existsSync(path.join(project, "notes.txt"))).toBe(true);
            const sessionId = failed.at(-1)!.data["sessionId"];
            expect(sessionId).toEqual(expect.any(String));

            script("simple", [{ content: "It was already written." }]);
            await chat({ prompt: "try again", sessionId, workingDir: project, model: "deepseek-v4-flash", save });
            const sent = requests.filter((r) => r.tools).at(-1)!.messages.filter((m) => m.role !== "system");
            expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user"]);
            expect(sent[1]!.tool_calls![0]!.id).toBe("w1");
            expect(sent[2]).toMatchObject({ tool_call_id: "w1", content: expect.stringContaining("Successfully wrote") });
            expect(sent[3]!.content).toMatch(/^\[This turn ended with an error before it finished: .*\. Changes already made to files remain in place\.\]$/);
        }
    }, 20_000);

    it("a first message too large for the model is not carried into the next one", async () => {
        respond = () => ({ status: 413 });
        const events = await chat({ prompt: "summarise this", workingDir: project, model: "deepseek-v4-flash" });
        expect(events.at(-1)!.event).toBe("error");
        expect(events.at(-1)!.data).not.toHaveProperty("sessionId");
    }, 20_000);

    it("--no-tools streams a plain answer and skips tool messages from earlier turns", async () => {
        script("simple", [
            { toolCall: { id: "call_n", name: "write_file", args: { path: "n.txt", content: "n" } } },
            { content: "Done." },
        ]);
        const sessionId = sessionOf(await chat({ prompt: "write n.txt", workingDir: project }));

        requests.length = 0;
        script("general", [{ content: "Just chatting." }]);
        const events = await chat({ prompt: "and now just talk", noTools: true, sessionId, workingDir: project });
        expect(textOf(events)).toBe("Just chatting.");

        const plain = requests.at(-1)!;
        expect(plain.tools).toBeUndefined();
        // No tool-role or empty tool-call messages reach a request that has no tools
        // (a leading system message carries memory of earlier sessions)
        expect(plain.messages.filter((m) => m.role !== "system").map((m) => m.role)).toEqual(["user", "assistant", "user"]);
        expect(plain.messages.every((m) => typeof m.content === "string" && m.content.trim() !== "")).toBe(true);
    });
});

describe("end-to-end: save: false", () => {
    const SECRET = "xylophone-4711";
    /** Every row of every table, as text */
    const database = async () => {
        await core.TraceCollector.flush();
        const tables = sqlite().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
        return JSON.stringify(tables.map(({ name }) => sqlite().prepare(`SELECT * FROM ${name}`).all()));
    };
    const sqlite = () => (core.getDb() as unknown as { $client: { prepare(sql: string): { all(): unknown[]; run(): void } } }).$client;
    const sessionCount = async () => (await new core.SessionManager().list({ includeArchived: true, limit: 500 })).length;
    const noTurnLeft = () => vi.waitFor(async () => expect(await database()).not.toContain("Unsaved chat"));

    it("continues the conversation without storing any of it", async () => {
        const before = await sessionCount();
        script("simple 0.9", [
            { toolCall: { id: "call_1", name: "write_file", args: { path: "a.txt", content: SECRET } } },
            { content: `Wrote ${SECRET}.` },
        ]);
        const first = await chat({ prompt: `write ${SECRET} to a.txt`, workingDir: project, save: false });
        expect(fs.readFileSync(path.join(project, "a.txt"), "utf-8")).toBe(SECRET);
        const id = sessionOf(first);

        // Enough turns that a saved session would have been summarised
        script("simple 0.9", [{ content: "In a.txt." }, { content: "Yes." }]);
        requests.length = 0;
        await chat({ prompt: "where did you write it in src/?", workingDir: project, save: false, sessionId: id });
        const sent = requests.find((r) => r.tools)!.messages.filter((m) => m.role !== "system").map((m) => m.role);
        expect(sent).toEqual(["user", "assistant", "tool", "assistant", "user"]);
        await chat({ prompt: "are you sure about src/?", workingDir: project, sessionId: id });
        expect(requests.some((r) => systemOf(r).startsWith("Summarize this conversation"))).toBe(false);

        await noTurnLeft();
        expect(await database()).not.toContain(SECRET);
        expect(await sessionCount()).toBe(before);
        // Its cost is still counted
        expect(await new core.CostTracker().getRecent(1)).toMatchObject([{ promptPreview: "" }]);
        expect((await app.request(`/api/sessions/${id}`, { headers: headers() })).status).toBe(404);
    });

    it("leaves nothing of an orchestrated turn or a consensus run", async () => {
        respond = (req) => (systemOf(req).startsWith("You are a Planner agent")
            ? { content: JSON.stringify([{ id: "t1", title: SECRET, description: SECRET, dependencies: [], taskRole: "code" }]) }
            : { content: `Did ${SECRET}.` });
        const events = await chat({ prompt: `do ${SECRET}`, workingDir: project, orchestrate: true, save: false });
        expect(events.find((e) => e.event === "done")!.data).toMatchObject({ orchestrated: true });
        expect(textOf(events)).toContain(SECRET);

        respond = () => ({ content: `It is ${SECRET}.` });
        const consensus = await chat({ prompt: `what is ${SECRET}?`, workingDir: project, consensus: true, save: false });
        expect(consensus.find((e) => e.event === "done")!.data).toMatchObject({ consensus: true });

        await noTurnLeft();
        await new Promise((r) => setTimeout(r, 100)); // the quality score comes in afterwards
        expect(await database()).not.toContain(SECRET);
    });

    it("says so when the conversation is unknown, and does not mix with saved sessions", async () => {
        const gone = await chat({ prompt: "hi again", sessionId: "unsaved-0000", save: false });
        expect(gone).toEqual([{ event: "error", data: { message: expect.stringContaining("server was restarted"), sessionNotFound: true } }]);

        const saved = await new core.SessionManager().create();
        const res = await app.request("/api/chat", { method: "POST", headers: headers(true), body: JSON.stringify({ prompt: "hi", sessionId: saved, save: false }) });
        expect(res.status).toBe(400);
    });

    it("cleans up at start after a server that was killed, sparing turns that may be running", async () => {
        const sm = new core.SessionManager();
        await sm.openUnsaved("unsaved-old");
        await sm.openUnsaved("unsaved-new");
        sqlite().prepare("UPDATE sessions SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = 'unsaved-old'").run();
        const saved = await sm.create();
        await sm.purgeUnsaved();
        expect(await Promise.all(["unsaved-old", "unsaved-new", saved].map((id) => sm.exists(id)))).toEqual([false, true, true]);
        await sm.delete("unsaved-new");
    });
});

describe("end-to-end: orchestration", () => {
    function orchestrationScript(opts: { plan: Array<Record<string, unknown>>; specialist: Reply[]; review: string }) {
        const queue = [...opts.specialist];
        respond = (req) => {
            const system = systemOf(req);
            if (system.startsWith("You are a task complexity classifier")) return { content: "complex 0.9" };
            if (system.startsWith("You are a Planner agent")) return { content: JSON.stringify(opts.plan) };
            if (system.startsWith("You are a reviewer agent")) return { content: opts.review };
            if (system.startsWith("Summarize this conversation")) return { content: "A summary." };
            return queue.shift() ?? { content: "sub-task done" };
        };
    }

    it("plans, runs a specialist that edits the project, verifies, and streams the review", async () => {
        orchestrationScript({
            plan: [{ id: "task-1", title: "Add the module", description: "Create src/math.ts", dependencies: [], taskRole: "code" }],
            specialist: [
                { toolCall: { id: "w1", name: "write_file", args: { path: "src/math.ts", content: "export const add = (a: number, b: number) => a + b;\n" } } },
                { content: "Added src/math.ts with an add function." },
            ],
            review: "The math module is in place with an add function.",
        });
        const events = await chat({ prompt: "add a math module", workingDir: project, orchestrate: true });
        const kinds = events.map((e) => e.event);

        expect(fs.readFileSync(path.join(project, "src/math.ts"), "utf-8")).toContain("export const add");
        for (const expected of ["plan_created", "orchestration_start", "agent_spawned", "agent_completed", "verification", "review_result", "orchestration_done", "done"]) {
            expect(kinds, expected).toContain(expected);
        }
        expect(kinds).not.toContain("error");
        expect(kinds.indexOf("plan_created")).toBeLessThan(kinds.indexOf("agent_spawned"));
        expect(kinds.indexOf("verification")).toBeLessThan(kinds.indexOf("review_result"));

        // The review is streamed once, not streamed and then repeated
        expect(textOf(events)).toBe("The math module is in place with an add function.");
        expect(events.find((e) => e.event === "done")!.data).toMatchObject({ orchestrated: true, verified: true, fixRounds: 0 });

        // The specialist was a coder, told about its task, with the real tool set
        const specialist = requests.find((r) => systemOf(r).includes("You are a Coder agent"))!;
        expect(systemOf(specialist)).toContain("Title: Add the module");
        expect(specialist.tools!.map((t) => t.function.name)).toContain("write_file");

        // Persisted: the plan with its completed sub-task, and the agent tree
        const sessionId = sessionOf(events);
        const agents = await new core.OrchestrationStore().listAgents({ sessionId });
        expect(agents.map((a) => a.role).sort()).toEqual(["coder", "orchestrator", "planner", "reviewer"]);
        expect(agents.every((a) => a.status === "completed")).toBe(true);
        const root = agents.find((a) => a.role === "orchestrator")!;
        const plan = await new core.OrchestrationStore().getPlanForAgent(root);
        expect((await new core.OrchestrationStore().getSubTasks(plan!.planId)).map((t) => [t.title, t.status])).toEqual([["Add the module", "completed"]]);
        expect((await new core.SessionManager().getMessages(sessionId)).at(-1)!.content).toBe("The math module is in place with an add function.");
    });

    describe("automatic orchestration of complex prompts without a DeepSeek key", () => {
        const configFile = path.join(tmpHome, ".pantheon", "config.yml");
        const savedKey = process.env["DEEPSEEK_API_KEY"];
        beforeEach(() => {
            delete process.env["DEEPSEEK_API_KEY"];
            fs.mkdirSync(path.dirname(configFile), { recursive: true });
            orchestrationScript({ plan: [{ id: "t", title: "T", description: "d", dependencies: [] }], specialist: [], review: "Reviewed." });
        });
        afterEach(() => {
            fs.rmSync(configFile, { force: true });
            if (savedKey !== undefined) process.env["DEEPSEEK_API_KEY"] = savedKey;
        });
        const config = (complex: string) =>
            `models:\n  - { id: llama-smart, provider: groq }\n  - { id: my-claude, provider: anthropic }\n  - { id: my-deepseek, provider: deepseek }\n` +
            `routing:\n  enabled: true\n  tiers: { complex: ${complex} }\n`;

        it("uses the configured model when another provider serves the complex tier", async () => {
            fs.writeFileSync(configFile, config("my-claude"));
            const events = await chat({ prompt: "redesign the storage layer", workingDir: project });
            expect(events.some((e) => e.event === "warning")).toBe(false);
            expect(events.find((e) => e.event === "routing")!.data).toMatchObject({ tier: "complex", selectedModelId: "my-claude" });
            expect(events.find((e) => e.event === "done")!.data["orchestrated"]).toBe(true);
            expect(requests.find((r) => systemOf(r).startsWith("You are a Planner agent"))!.model).toBe("my-claude");
        });

        it("falls back, naming the models involved, when DeepSeek serves it", async () => {
            fs.writeFileSync(configFile, config("my-deepseek"));
            const events = await chat({ prompt: "redesign the storage layer", workingDir: project });
            expect(String(events.find((e) => e.event === "warning")!.data["message"])).toContain("routed to llama-smart instead of my-deepseek");
            expect(events.find((e) => e.event === "routing")!.data).toMatchObject({ tier: "general", selectedModelId: "llama-smart" });
        });
    });

    it("remembers what was done when only the review fails", async () => {
        orchestrationScript({
            plan: [{ id: "task-1", title: "Add the module", description: "d", dependencies: [], taskRole: "code" }],
            specialist: [
                { toolCall: { id: "w1", name: "write_file", args: { path: "src/math.ts", content: "export {};\n" } } },
                { content: "Added an add function." },
            ],
            review: "never given",
        });
        const scripted = respond;
        respond = (req) => (systemOf(req).startsWith("You are a reviewer agent") ? { status: 413 } : scripted(req));
        const events = await chat({ prompt: "add a math module", workingDir: project, orchestrate: true });
        expect(events.at(-1)!.event).toBe("error");

        const stored = await new core.SessionManager().getMessages(String(events.at(-1)!.data["sessionId"]));
        expect(stored.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
        expect(stored[1]!.content).toContain("Finished: Add the module\nAdded an add function.");
        expect(stored[1]!.content).toContain(path.join("src", "math.ts"));
        expect(stored[2]!.content).toContain("ended with an error before it finished");
    }, 20_000);

    it("repairs a change that breaks the project's own checks", async () => {
        // A real project with a real check: `pnpm test` runs a node script
        fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "p", scripts: { test: "node check.js" } }));
        fs.writeFileSync(path.join(project, "value.txt"), "42");
        fs.writeFileSync(path.join(project, "check.js"), "process.exit(require('fs').readFileSync('value.txt','utf8').trim()==='42'?0:1)\n");

        orchestrationScript({
            plan: [{ id: "task-1", title: "Change the value", description: "Rewrite value.txt", dependencies: [], taskRole: "code" }],
            specialist: [
                { toolCall: { id: "w1", name: "write_file", args: { path: "value.txt", content: "41" } } },   // breaks the check
                { content: "Changed the value." },
                { toolCall: { id: "w2", name: "write_file", args: { path: "value.txt", content: "42" } } },   // the fix agent repairs it
                { content: "Restored the value the check expects." },
            ],
            review: "Done; a regression was caught and fixed.",
        });
        const events = await chat({ prompt: "change the value", workingDir: project, orchestrate: true });

        const verifications = events.filter((e) => e.event === "verification").map((e) => [e.data["round"], e.data["passed"]]);
        expect(verifications).toEqual([[0, false], [1, true]]);
        expect(fs.readFileSync(path.join(project, "value.txt"), "utf-8")).toBe("42");
        expect(events.find((e) => e.event === "done")!.data).toMatchObject({ verified: true, fixRounds: 1 });

        const fixer = requests.find((r) => systemOf(r).includes("Fix verification failures (round 1)"))!;
        expect(systemOf(fixer)).toContain("You are a Debugger agent");
        expect(systemOf(fixer)).toContain("Test suite FAILED");
    }, 60_000);
});
