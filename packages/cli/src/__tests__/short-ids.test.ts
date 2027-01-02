import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

// The server below is already "running"; these tests must never start a real one
vi.mock("../server-manager.js", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    ensureServerRunning: async () => {},
}));
vi.mock("node:readline", () => ({
    default: { createInterface: () => ({ question: (text: string, answer: (a: string) => void) => { asked.push(text); answer("y"); }, close: () => {} }) },
}));
const asked: string[] = [];

const { sessionsShow, sessionsDelete, sessionsArchive } = await import("../commands/sessions.js");
const { costSummary, costRecent } = await import("../commands/cost.js");
const { agentsShow, agentsPlan } = await import("../commands/agents.js");
const { consensusShow } = await import("../commands/consensus.js");

const SESSION = "0a1b2c3d-1111-4111-8111-111111111111";
const TWIN_1 = "77777777-1111-4111-8111-111111111111";
const TWIN_2 = "77777777-2222-4222-8222-222222222222";
const AGENT = "aaaa1111-3333-4333-8333-333333333333";
const RUN = "cccc1111-4444-4444-8444-444444444444";

const now = new Date().toISOString();
const session = (id: string) => ({ id, title: `Title of ${id.slice(0, 8)}`, createdAt: now, updatedAt: now, messageCount: 0 });
const agent = { agentId: AGENT, role: "orchestrator", modelId: "m", sessionId: SESSION, status: "completed", startTime: 1, endTime: 2, createdAt: now };
const summary = { totalCalls: 3, totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0 };

/** Like the real server: lists everything, and knows records by their complete id only. */
const ANSWERS: Record<string, unknown> = {
    "GET /api/sessions": { sessions: [SESSION, TWIN_1, TWIN_2].map(session) },
    [`GET /api/sessions/${SESSION}`]: { session: session(SESSION) },
    [`GET /api/sessions/${SESSION}/messages`]: { messages: [] },
    [`DELETE /api/sessions/${SESSION}`]: { ok: true },
    [`POST /api/sessions/${SESSION}/archive`]: { ok: true },
    "GET /api/agents": { agents: [agent] },
    [`GET /api/agents/${AGENT}`]: { agent },
    [`GET /api/agents/${AGENT}/plan`]: { plan: { planId: "p", tasks: [{ id: "p_t1", title: "The task", status: "completed" }] } },
    "GET /api/consensus": { runs: [{ id: RUN }] },
    [`GET /api/consensus/${RUN}`]: { run: { id: RUN, sessionId: null, promptHash: "h", synthesizedContent: "Agreed.", modelResponses: [], synthesisLatencyMs: 1, createdAt: now } },
    "GET /api/cost": { summary, byModel: {} },
    "GET /api/cost/recent": { records: [] },
};

describe("the short ids that lists show", () => {
    let server: http.Server;
    let requests: URL[];
    let output: string;
    const savedUrl = process.env["PANTHEON_SERVER_URL"];

    beforeEach(async () => {
        requests = [];
        output = "";
        asked.length = 0;
        server = http.createServer((req, res) => {
            const url = new URL(req.url!, "http://x");
            requests.push(url);
            const answer = ANSWERS[`${req.method} ${url.pathname}`];
            res.writeHead(answer ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(answer ?? { error: "Not found" }));
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        process.env["PANTHEON_SERVER_URL"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        vi.spyOn(console, "log").mockImplementation((...args) => { output += args.join(" ") + "\n"; });
        vi.spyOn(console, "error").mockImplementation((...args) => { output += args.join(" ") + "\n"; });
        vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}: ${output}`); });
    });
    afterEach(async () => {
        vi.restoreAllMocks();
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
        if (savedUrl === undefined) delete process.env["PANTHEON_SERVER_URL"];
        else process.env["PANTHEON_SERVER_URL"] = savedUrl;
    });

    it("work for showing, deleting and archiving a session", async () => {
        await sessionsShow("0a1b2c3d");
        expect(output).toContain(SESSION);
        await sessionsArchive("0a1b2c3d");
        expect(output).toContain('Archived "Title of 0a1b2c3d"');
        await sessionsDelete("0a1b2c3d");
        expect(asked.join()).toContain('0a1b2c3d "Title of 0a1b2c3d"');
        expect(output).toContain("Session deleted");
    });

    it("work for the cost of a session, instead of showing 0", async () => {
        await costSummary({ session: "0a1b2c3d" });
        await costRecent(10, "0a1b2c3d");
        const filters = requests.filter((u) => u.pathname.startsWith("/api/cost")).map((u) => u.searchParams.get("sessionId"));
        expect(filters).toEqual([SESSION, SESSION]);
    });

    it("work for agents, plans and consensus runs", async () => {
        await agentsShow("aaaa1111");
        expect(output).toContain(AGENT);
        await agentsPlan("0a1b2c3d");
        expect(requests.some((u) => u.searchParams.get("sessionId") === SESSION)).toBe(true);
        expect(output).toContain("The task");
        await consensusShow("cccc1111");
        expect(output).toContain("Agreed.");
    });

    it("are refused when they match nothing or several things — before anything is deleted", async () => {
        await expect(sessionsDelete("77777777")).rejects.toThrow('2 sessions start with "77777777"');
        await expect(sessionsDelete("ffffffff")).rejects.toThrow('No session "ffffffff"');
        await expect(costSummary({ session: "ffffffff" })).rejects.toThrow('No session "ffffffff"');
        await expect(agentsShow("ffffffff")).rejects.toThrow('No agent "ffffffff"');
        expect(asked).toEqual([]);
        expect(requests.some((u) => u.pathname === "/api/cost")).toBe(false);
    });
});
