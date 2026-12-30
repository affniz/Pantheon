import { describe, it, expect, vi, afterEach } from "vitest";
import { startChat } from "./chat-harness.js";
import { chatCommand } from "../commands/chat.js";

/** What one message of a chat started with `props` asks of the server */
async function requestFor(props: NonNullable<Parameters<typeof startChat>[0]["props"]>): Promise<Record<string, unknown>> {
    let body: Record<string, unknown> = {};
    const chat = await startChat({
        props,
        onChat: (turn) => {
            body = turn.body;
            turn.send("text", { content: "Done." });
            turn.send("done", { sessionId: "s1", iterations: 1 });
            turn.end();
        },
    });
    try {
        await chat.say("build it");
        await chat.shows("Done.");
        return body;
    } finally {
        await chat.stop();
    }
}

describe("pantheon chat --orchestrate", () => {
    afterEach(() => vi.restoreAllMocks());

    it("asks the server to always, or never, use several agents", async () => {
        expect(await requestFor({ orchestrate: true })).toMatchObject({ orchestrate: true, maxSubTasks: 3 });
        expect(await requestFor({ orchestrate: false })).toMatchObject({ orchestrate: false });
    });

    it("leaves the choice to the server by default, and to --budget low", async () => {
        expect(await requestFor({})).not.toHaveProperty("orchestrate");
        expect(await requestFor({ budget: "low" })).toMatchObject({ orchestrate: false });
    });

    it.each([
        ["--no-tools", [true, undefined, undefined, "medium", false]],
        ["--budget low", [undefined, undefined, undefined, "low", false]],
        ["--consensus", [undefined, undefined, undefined, "medium", true]],
    ] as const)("refuses %s, which works without agents", async (option, [noTools, resume, noSave, budget, consensus]) => {
        vi.spyOn(process, "exit").mockImplementation((code) => { throw new Error(`exit ${code}`); });
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        await expect(chatCommand(undefined, noTools, resume, noSave, budget, consensus, undefined, true)).rejects.toThrow("exit 1");
        expect(error.mock.calls.join()).toContain(`--orchestrate and ${option} cannot be combined`);
    });
});
