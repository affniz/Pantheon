import { describe, it, expect } from "vitest";
import { startChat } from "./chat-harness.js";

describe("a first message that fails", () => {
    it("does not cost the conversation: the next one continues it", async () => {
        const sessions: unknown[] = [];
        const chat = await startChat({
            onChat: (turn) => {
                sessions.push(turn.body["sessionId"]);
                if (sessions.length === 1) turn.send("error", { message: "The model is having problems.", sessionId: "s1" });
                else {
                    turn.send("text", { content: "Here it is." });
                    turn.send("done", { sessionId: "s1", iterations: 1 });
                }
                turn.end();
            },
        });
        try {
            await chat.say("write a haiku");
            await chat.shows("The model is having problems.");
            await chat.say("try again");
            await chat.shows("Here it is.");
            expect(sessions).toEqual([undefined, "s1"]);
        } finally {
            await chat.stop();
        }
    });
});
