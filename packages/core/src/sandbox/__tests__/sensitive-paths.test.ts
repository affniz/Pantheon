import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AgentRuntime } from "../../agent/agent-runtime.js";
import type { Gateway } from "../../gateway/gateway.js";
import { readFileTool } from "../../tools/builtin/read-file.js";
import { ToolRegistry } from "../../tools/tool-registry.js";
import { PermissionManager } from "../permission-manager.js";
import { Sandbox } from "../sandbox.js";
import { isSensitivePath } from "../sensitive-paths.js";

let root: string;
let sandbox: Sandbox;
beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sensitive-")));
    fs.writeFileSync(path.join(root, ".env"), "API_KEY=abc123\n");
    fs.writeFileSync(path.join(root, "README.md"), "hello\n");
    fs.symlinkSync(path.join(root, ".env"), path.join(root, "notes.txt"));
    sandbox = Sandbox.create(root);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("isSensitivePath", () => {
    it.each([".env", "./.env", "src/../.env", ".ENV", ".env.local", "apps/web/.env.production", ".envrc", "certs/server.pem", "tls.key", "id_ed25519",
        ".npmrc", ".netrc", "credentials", "config/credentials.json", "secrets.yaml", "service-account-prod.json", ".ssh/config", ".aws/credentials", "notes.txt",
    ])("%s holds credentials", (p) => expect(isSensitivePath(p, sandbox)).toBe(true));

    it.each([".env.example", ".env.sample", "README.md", "src/environment.ts", "src/env.ts", "src/secrets.ts", "keys.ts", "keyboard.json", "tokenizer.py", "../.env/x", undefined, 42,
    ])("%s does not", (p) => expect(isSensitivePath(p, sandbox)).toBe(false));

    it("accepts an absolute path", () => expect(isSensitivePath(path.join(root, ".env"), sandbox)).toBe(true));
});

describe("reading a credentials file in an agent turn", () => {
    /** One turn in which the model reads `file`; returns the prompts shown and what the model was told. */
    async function read(file: string, answer: "allow_once" | "deny") {
        const prompt = vi.fn(async () => answer);
        const complete = vi.fn()
            .mockResolvedValueOnce({ message: { role: "assistant", content: "", toolCalls: [{ id: "c", name: "read_file", arguments: { path: file } }] } })
            .mockResolvedValue({ message: { role: "assistant", content: "done" } });
        const gateway = { complete, resolveRouting: async () => ({ tier: "simple", selectedModelId: "m", reason: "" }) } as unknown as Gateway;
        const tools = new ToolRegistry();
        tools.register(readFileTool);
        // read_file is pre-approved, as in the chat route
        const permissionManager = new PermissionManager(prompt, ["read_file"]);
        const turn = await new AgentRuntime(gateway, tools, { maxIterations: 3, sandbox, permissionManager }).run([{ role: "user", content: "go" }]);
        return { prompts: prompt.mock.calls.length, result: turn.toolResults[0]!.content };
    }

    it("asks although read_file is pre-approved, and a refusal keeps the contents from the model", async () => {
        const denied = await read(".env", "deny");
        expect(denied.prompts).toBe(1);
        expect(denied.result).not.toContain("abc123");
        expect((await read("notes.txt", "deny")).result).not.toContain("abc123");
        expect((await read(".env", "allow_once")).result).toContain("abc123");
    });

    it("does not ask for ordinary files", async () => {
        expect(await read("README.md", "deny")).toEqual({ prompts: 0, result: "hello\n" });
    });
});
