import { describe, it, expect, afterEach } from "vitest";
import { startChat } from "./chat-harness.js";

let chat: Awaited<ReturnType<typeof startChat>>;
afterEach(() => chat.stop());

describe("pantheon chat --no-save", () => {
    it("asks the server not to save, and stays in one conversation", async () => {
        const bodies: Record<string, unknown>[] = [];
        chat = await startChat({
            props: { noSave: true },
            onChat: (turn) => {
                bodies.push(turn.body);
                if (bodies.length === 3) {
                    turn.send("error", { message: "It is gone.", sessionNotFound: true });
                } else {
                    turn.send("text", { content: `Answer ${bodies.length}.` });
                    turn.send("done", { sessionId: "unsaved-1", iterations: 1 });
                }
                turn.end();
            },
        });
        await chat.say("one");
        await chat.shows("Answer 1.");
        await chat.say("two");
        await chat.shows("Answer 2.");
        await chat.say("three");
        await chat.shows("It is gone.");
        await chat.say("four");
        await chat.shows("Answer 4.");

        expect(bodies.map((b) => [b["prompt"], b["save"], b["sessionId"]])).toEqual([
            ["one", false, undefined],
            ["two", false, "unsaved-1"],
            ["three", false, "unsaved-1"],
            ["four", false, undefined], // the server had lost it: start again
        ]);
    });

    it("a normal chat is saved as before", async () => {
        const bodies: Record<string, unknown>[] = [];
        chat = await startChat({ onChat: (turn) => { bodies.push(turn.body); turn.send("text", { content: `Answer ${bodies.length}.` }); turn.send("done", { sessionId: "s1", iterations: 1 }); turn.end(); } });
        await chat.say("one");
        await chat.shows("Answer 1.");
        await chat.say("two");
        await chat.shows("Answer 2.");
        expect(bodies.map((b) => [b["save"], b["sessionId"]])).toEqual([[undefined, undefined], [undefined, "s1"]]);
    });
});
