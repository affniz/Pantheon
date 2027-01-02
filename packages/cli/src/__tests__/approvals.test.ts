import { describe, it, expect, afterEach } from "vitest";
import { startChat, type ChatRequest } from "./chat-harness.js";

let chat: Awaited<ReturnType<typeof startChat>>;
afterEach(() => chat.stop());

const ask = (turn: ChatRequest, toolCallId: string, toolName: string) =>
    turn.send("tool_permission_required", { toolCallId, toolName, args: { path: `${toolName}.txt` }, safety: "destructive" });
const finish = (turn: ChatRequest, text: string) => {
    turn.send("text", { content: text });
    turn.send("done", { sessionId: "s1", iterations: 1 });
    turn.end();
};

describe("approval prompts in the chat", () => {
    it("sends the answer and carries on", async () => {
        const answers: unknown[] = [];
        let turn!: ChatRequest;
        chat = await startChat({
            onChat: (t) => { turn = t; ask(t, "p1", "write_file"); },
            onRespond: (body) => { answers.push(body); finish(turn, "Written."); return 200; },
        });
        await chat.say("write it");
        await chat.shows("[y] approve");
        await chat.press("y");
        await chat.shows("Written.");
        expect(answers).toEqual([{ toolCallId: "p1", decision: "allow_once" }]);
        expect(chat.screen()).not.toContain("[y] approve");
    });

    it("shows the whole command and every argument before asking", async () => {
        const command = "npm run build --workspaces --if-present && npm test -- --run --reporter dot && node scripts/deploy.js --env production --force";
        chat = await startChat({
            onChat: (t) => {
                t.send("tool_call", { id: "c1", name: "shell", arguments: { command, timeout: 90000 }, safety: "destructive" });
                t.send("tool_permission_required", { toolCallId: "p1", toolName: "shell", args: { command, timeout: 90000 }, safety: "destructive" });
            },
        });
        await chat.say("ship it");
        await chat.shows("[y] approve");
        // The terminal wraps long lines; what counts is that nothing is missing
        expect(chat.screen().replace(/\s+/g, " ")).toContain(`command: ${command} timeout: 90000`);
    });

    it("shows the arguments of a tool on its first use too", async () => {
        chat = await startChat({
            onChat: (t) => t.send("tool_permission_required", { toolCallId: "p1", toolName: "jira_search", args: { project: "ABC", query: "open bugs" }, safety: "safe" }),
        });
        await chat.say("find bugs");
        await chat.shows("[a] allow once");
        expect(chat.screen()).toContain("project: ABC");
        expect(chat.screen()).toContain("query: open bugs");
    });

    it("takes the prompt down when the server stopped waiting, and the next message works", async () => {
        const turns: ChatRequest[] = [];
        chat = await startChat({ onChat: (t) => { turns.push(t); if (turns.length === 1) ask(t, "p1", "write_file"); else finish(t, "Second answer."); } });
        await chat.say("write it");
        await chat.shows("[y] approve");
        turns[0]!.send("tool_permission_expired", { toolCallId: "p1", toolName: "write_file", afterSeconds: 60 });
        await chat.hides("[y] approve");
        finish(turns[0]!, "I could not write it.");
        await chat.shows("I could not write it.");
        expect(chat.screen()).toContain("write_file was not run: no answer within 60 seconds");

        await chat.say("never mind");
        await chat.shows("Second answer.");
    });

    it("survives an answer that arrives too late", async () => {
        let turn!: ChatRequest;
        chat = await startChat({ onChat: (t) => { turn = t; ask(t, "p1", "write_file"); }, onRespond: () => 404 });
        await chat.say("write it");
        await chat.shows("[y] approve");
        await chat.press("y");
        await chat.shows("Your answer for write_file was not accepted: No pending permission request");
        finish(turn, "Moving on.");
        await chat.shows("Moving on.");
        await chat.shows("type a message...");
    });

    it("asks one thing at a time when parallel agents ask together", async () => {
        const answers: unknown[] = [];
        chat = await startChat({
            onChat: (t) => { ask(t, "p1", "write_file"); ask(t, "p2", "edit_file"); },
            onRespond: (body) => { answers.push(body); return 200; },
        });
        await chat.say("do both");
        await chat.shows("write_file.txt");
        expect(chat.screen()).not.toContain("edit_file.txt");
        await chat.press("y");
        await chat.shows("edit_file.txt");
        await chat.press("n");
        await chat.hides("edit_file.txt");
        await expect.poll(() => answers).toEqual([{ toolCallId: "p1", decision: "allow_once" }, { toolCallId: "p2", decision: "deny" }]);
    });
});
