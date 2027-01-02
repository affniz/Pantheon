import { describe, it, expect, afterEach } from "vitest";
import { startChat } from "./chat-harness.js";
import { tailThatFits } from "../ui/message.js";

let chat: Awaited<ReturnType<typeof startChat>> | undefined;
afterEach(async () => { await chat?.stop(); chat = undefined; });

describe("the chat screen", () => {
    it("keeps the tool calls of every turn, between the texts they came between", async () => {
        let turn = 0;
        chat = await startChat({
            onChat: (t) => {
                const n = ++turn;
                t.send("routing", { tier: "simple", selectedModelId: `model-${n}`, reason: "r" });
                t.send("text", { content: `Looking ${n}.` });
                t.send("tool_call", { id: `c${n}`, name: "read_file", arguments: { path: `file${n}.ts` }, safety: "safe" });
                t.send("tool_result", { toolCallId: `c${n}`, content: `content ${n}`, isError: false });
                t.send("text", { content: `Answer ${n}.` });
                t.send("done", { sessionId: "s", iterations: 2 });
                t.end();
            },
        });
        await chat.say("first question");
        await chat.shows("Answer 1.");
        await chat.say("second question");
        await chat.shows("Answer 2.");
        await chat.shows("type a message...");
        const order = ["first question", "Looking 1.", "file1.ts", "content 1", "Answer 1.", "model-1", "second question", "Looking 2.", "file2.ts", "content 2", "Answer 2.", "model-2"];
        const screen = chat.screen();
        const positions = order.map((text) => screen.indexOf(text));
        expect(positions).toEqual([...positions].sort((a, b) => a - b));
        expect(positions[0]).toBeGreaterThanOrEqual(0);
        for (const text of ["Looking 1.", "Answer 1.", "content 2"]) expect(screen.split(text), text).toHaveLength(2); // once
    });

    it("keeps what was written before an error", async () => {
        chat = await startChat({
            onChat: (t) => {
                t.send("text", { content: "Half an answer" });
                t.send("error", { message: "It broke." });
                t.end();
            },
        });
        await chat.say("go");
        await chat.shows("✗ It broke.");
        expect(chat.screen()).toContain("Half an answer");
    });

    it("calls a task the same when it starts and when it is done", async () => {
        chat = await startChat({
            onChat: (t) => {
                t.send("agent_spawned", { type: "agent_spawned", agent: { taskId: "plan-1_task-1", role: "coder" } });
                t.send("agent_completed", { type: "agent_completed", agentId: "f28648aa", taskId: "plan-1_task-1", result: "r" });
                t.send("agent_failed", { type: "agent_failed", agentId: "plan-1_task-2", error: "no" });
                t.end();
            },
        });
        await chat.say("go");
        await chat.shows("✗ task-2 failed: no");
        expect(chat.screen()).toContain("▶ task-1 started [coder]");
        expect(chat.screen()).toContain("✓ task-1 completed");
    });
});

describe("tailThatFits", () => {
    it("leaves a text alone that fits", () => {
        expect(tailThatFits("a\nb\nc", 3, 10)).toBe("a\nb\nc");
    });
    it("shows the last lines of a longer one, counting wrapped lines", () => {
        expect(tailThatFits("a\nb\nc\nd", 2, 10)).toBe("…\nc\nd");
        expect(tailThatFits("a\nb\n" + "x".repeat(25), 3, 10)).toBe("…\n" + "x".repeat(25));
    });
    it("shows the end of a single long paragraph", () => {
        expect(tailThatFits("a".repeat(50) + "END", 2, 10)).toBe("…" + "a".repeat(7) + "END");
    });
});
