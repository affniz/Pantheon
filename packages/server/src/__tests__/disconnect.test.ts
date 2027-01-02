/**
 * What happens to a turn when the client goes away — over a real socket, because
 * how a closed connection reaches the route is exactly what is being tested.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pantheon-disconnect-"));
const ENV = ["HOME", "PANTHEON_DB_PATH", "DATABASE_URL", "NODE_ENV", "PANTHEON_AUTH", "LITELLM_BASE_URL", "PANTHEON_EMBEDDING_MODEL", "PANTHEON_EXEC"] as const;
const savedEnv = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
for (const k of ENV) delete process.env[k];
process.env["HOME"] = tmpHome;
process.env["PANTHEON_DB_PATH"] = path.join(tmpHome, "test.db");
process.env["NODE_ENV"] = "production";

type Reply = { content?: string; toolCall?: { name: string; args: Record<string, unknown> } } | "hang";
interface LlmRequest { model: string; stream?: boolean; tools?: unknown[]; messages: Array<{ role: string; content: string | null }>; cancelled: boolean }
const requests: LlmRequest[] = [];
let respond: (system: string, req: LlmRequest) => Reply;

const llm = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body: LlmRequest = { ...JSON.parse(raw), cancelled: false };
    requests.push(body);
    res.on("close", () => { body.cancelled = !res.writableFinished; });
    const system = body.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
    const reply = system.startsWith("You are a task complexity classifier") ? { content: "simple" } : respond(system, body);
    if (reply === "hang") return; // never answers
    const tool_calls = reply.toolCall && [{ index: 0, id: `call_${requests.length}`, type: "function", function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.args) } }];
    const message = { role: "assistant", content: reply.content ?? "", ...(tool_calls ? { tool_calls } : {}) };
    if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: message }] })}\n\ndata: [DONE]\n\n`);
    } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ index: 0, message }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    }
});
await new Promise<void>((resolve) => llm.listen(0, "127.0.0.1", () => resolve()));
process.env["LITELLM_BASE_URL"] = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;

const core = await import("@pantheon/core");
const { serve } = await import("@hono/node-server");
const { app } = await import("../app.js");
let server: ReturnType<typeof serve>;
let project: string;

beforeAll(async () => {
    await core.initDb();
    await new Promise<void>((resolve) => { server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, () => resolve()); });
});
beforeEach(() => {
    requests.length = 0;
    project = fs.realpathSync(fs.mkdtempSync(path.join(tmpHome, "project-")));
});
afterAll(async () => {
    llm.closeAllConnections();
    await Promise.all([new Promise((r) => server.close(r)), new Promise((r) => llm.close(r))]);
    await core.TraceCollector.flush();
    await core.closeDb();
    fs.rmSync(tmpHome, { recursive: true, force: true });
    for (const k of ENV) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
    }
});

/** Start a turn and close the connection as soon as `when` holds. Returns the session id. */
async function chatThenLeave(body: Record<string, unknown>, when: (sseSoFar: string) => boolean): Promise<string> {
    const sessionId = await new core.SessionManager().create();
    const req = http.request({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, method: "POST", path: "/api/chat", headers: { "content-type": "application/json" } });
    req.on("error", () => {}); // "socket hang up": our own doing
    let sse = "";
    req.on("response", (res) => {
        res.on("error", () => {});
        res.on("data", (d) => { sse += d; });
    });
    req.end(JSON.stringify({ sessionId, workingDir: project, ...body }));
    await until(() => when(sse));
    req.destroy();
    return sessionId;
}
async function until(condition: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error("condition not met in time");
        await new Promise((r) => setTimeout(r, 10));
    }
}
const stored = (id: string) => new core.SessionManager().getMessages(id);
const stopped = (id: string) => until(async () => (await stored(id)).at(-1)?.content.startsWith("[This turn was stopped") ?? false);
const agentRequests = () => requests.filter((r) => r.tools);

describe("while a turn has nothing to say", () => {
    it("sends something now and then, so that the connection is not given up", async () => {
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        try {
            respond = () => "hang";
            let sse = "";
            const id = await chatThenLeave({ prompt: "explain src/a.ts", orchestrate: false }, (soFar) => {
                sse = soFar;
                if (agentRequests().length === 1) vi.advanceTimersByTime(20_000);
                return sse.includes(": still working\n\n");
            });
            await stopped(id);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("when the client disconnects", () => {
    it("cancels the model request in flight and makes no further ones", async () => {
        respond = () => "hang";
        const id = await chatThenLeave({ prompt: "explain src/a.ts", orchestrate: false }, () => agentRequests().length === 1);
        await stopped(id);
        await until(() => agentRequests()[0]!.cancelled);
        await new Promise((r) => setTimeout(r, 700)); // longer than the first retry delay
        expect(agentRequests()).toHaveLength(1);
        expect((await stored(id)).map((m) => m.role)).toEqual(["user", "assistant"]);
    });

    it("while an approval is pending: runs nothing, at once, and records what was done before", async () => {
        const steps: Reply[] = [
            { content: "Looking first.", toolCall: { name: "list_directory", args: {} } },
            { toolCall: { name: "write_file", args: { path: "new.txt", content: "x" } } },
            { content: "never asked for" },
        ];
        respond = (_s, r) => (r.tools ? steps.shift()! : { content: "?" });
        const started = Date.now();
        const id = await chatThenLeave({ prompt: "create src/new.ts", orchestrate: false }, (sse) => sse.includes("event: tool_permission_required"));
        await stopped(id);
        expect(Date.now() - started).toBeLessThan(5000); // not after the 60 s approval timeout
        expect(fs.existsSync(path.join(project, "new.txt"))).toBe(false);
        expect(agentRequests()).toHaveLength(2);

        const messages = await stored(id);
        expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant"]);
        expect(messages[4]!.content).toMatch(/^Not run: the turn was stopped/);
        // Every stored call has its result, so the session can be continued
        const calls = messages.flatMap((m) => m.toolCalls?.map((c) => c.id) ?? []);
        expect(messages.filter((m) => m.role === "tool").map((m) => m.toolCallId)).toEqual(calls);
    });

    it("stops an orchestration: running agents end, later tasks never start", async () => {
        const plan = [
            { id: "a", title: "First", description: "d", dependencies: [], taskRole: "code" },
            { id: "b", title: "Second", description: "d", dependencies: ["a"], taskRole: "code" },
        ];
        respond = (system) => (system.startsWith("You are a Planner agent") ? { content: JSON.stringify(plan) } : "hang");
        const id = await chatThenLeave({ prompt: "build it", orchestrate: true }, () => agentRequests().length === 1);
        await stopped(id);
        await new Promise((r) => setTimeout(r, 200));
        expect(requests.filter((r) => /Title: Second|You are a reviewer/.test(r.messages.map((m) => m.content).join()))).toEqual([]);
        const agents = await new core.OrchestrationStore().listAgents({ sessionId: id });
        expect(Object.fromEntries(agents.map((a) => [a.role, a.status]))).toEqual({ orchestrator: "failed", planner: "completed", coder: "failed" });
    });

    it("does not touch a turn that finished: its answer is stored, with no note", async () => {
        respond = () => ({ content: "All done." });
        const id = await chatThenLeave({ prompt: "explain src/a.ts", orchestrate: false }, (sse) => sse.includes("event: done"));
        await new Promise((r) => setTimeout(r, 100));
        expect((await stored(id)).map((m) => m.content)).toEqual(["explain src/a.ts", "All done."]);
    });
});
