import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { unknownModel } from "../commands/chat.js";

describe("--model", () => {
    const client = (ids: string[] | Error) => ({
        listModels: async () => {
            if (ids instanceof Error) throw ids;
            return { models: ids.map((id) => ({ id, provider: "p" })), defaultModel: null };
        },
    }) as never;

    it("is refused when there is no such model, naming those there are", async () => {
        expect(await unknownModel(client(["llama-smart", "deepseek-v4-pro"]), "deepsek-v4-pro"))
            .toBe('There is no model "deepsek-v4-pro". Configured: llama-smart, deepseek-v4-pro.');
        expect(await unknownModel(client(["llama-smart"]), "llama-smart")).toBeUndefined();
    });

    it("says why it could not be checked", async () => {
        expect(await unknownModel(client(new Error("Authentication required")), "x")).toContain("Authentication required");
    });
});

it("--budget is refused when it is not one of the levels", () => {
    const tsx = fileURLToPath(new URL("../../../server/node_modules/.bin/tsx", import.meta.url));
    const cli = fileURLToPath(new URL("../index.ts", import.meta.url));
    const { status, stderr } = spawnSync(tsx, [cli, "chat", "--budget", "hihg"], { encoding: "utf-8" });
    expect(stderr).toContain("Allowed choices are low, medium, high");
    expect(status).toBe(1);
});
