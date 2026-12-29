import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, saveConfig, saveDefaultModel } from "../loader.js";
import { Sandbox } from "../../sandbox/sandbox.js";

const ENV = ["HOME", "LITELLM_MASTER_KEY", "LITELLM_BASE_URL"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
let base: string;
let globalFile: string;
let localFile: string;

beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pantheon-config-")));
    globalFile = path.join(base, "home", ".pantheon", "config.yml");
    localFile = path.join(base, "project", ".pantheon", "config.yml");
    for (const f of [globalFile, localFile]) fs.mkdirSync(path.dirname(f), { recursive: true });
    process.env["HOME"] = path.join(base, "home");
    process.env["LITELLM_MASTER_KEY"] = "sk-from-env";
    delete process.env["LITELLM_BASE_URL"];
    vi.spyOn(process, "cwd").mockReturnValue(path.join(base, "project"));
});
afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
    for (const k of ENV) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
    }
});
const mode = (f: string) => fs.statSync(f).mode & 0o777;

describe("saveDefaultModel", () => {
    it("creates the global file with nothing but the choice", () => {
        saveDefaultModel("llama-smart");
        expect(fs.readFileSync(globalFile, "utf-8")).toBe('defaultModel: "llama-smart"\n');
        expect(mode(globalFile)).toBe(0o600);
        expect(loadConfig().defaultModel).toBe("llama-smart");
    });

    it("changes one line of a hand-written file and tightens its permissions", () => {
        const before = "# my setup\nrepoMap: { maxTokens: 900 } # small\ndefaultModel: old\nrouting:\n  enabled: false\n";
        fs.writeFileSync(globalFile, before, { mode: 0o644 });
        saveDefaultModel("new");
        expect(fs.readFileSync(globalFile, "utf-8")).toBe(before.replace("defaultModel: old", 'defaultModel: "new"'));
        expect(mode(globalFile)).toBe(0o600);
    });

    it("appends to a file without the setting, even without a final newline", () => {
        fs.writeFileSync(globalFile, "routing:\n  enabled: false");
        saveDefaultModel("m");
        expect(fs.readFileSync(globalFile, "utf-8")).toBe('routing:\n  enabled: false\ndefaultModel: "m"\n');
    });

    it("updates the project's file when that is the one in use", () => {
        fs.writeFileSync(globalFile, "defaultModel: global\n");
        fs.writeFileSync(localFile, "defaultModel: local\n");
        saveDefaultModel("chosen");
        expect(loadConfig().defaultModel).toBe("chosen");
        expect(fs.readFileSync(globalFile, "utf-8")).toBe("defaultModel: global\n");
    });

    it("falls back to rewriting a layout it cannot edit in place", () => {
        fs.writeFileSync(globalFile, "{ defaultModel: old, routing: { enabled: false } }\n");
        saveDefaultModel("new");
        expect(loadConfig()).toMatchObject({ defaultModel: "new", routing: { enabled: false } });
    });
});

describe("saveConfig", () => {
    it("leaves inherited gateway settings out, so the environment stays in charge", () => {
        saveConfig(loadConfig(), true);
        expect(fs.readFileSync(globalFile, "utf-8")).not.toContain("sk-from-env");
        expect(mode(globalFile)).toBe(0o600);
        process.env["LITELLM_MASTER_KEY"] = "sk-rotated";
        expect(loadConfig().gateway.masterKey).toBe("sk-rotated");
    });

    it("keeps gateway settings that were configured explicitly", () => {
        fs.writeFileSync(globalFile, "gateway: { baseUrl: 'http://gw:9', masterKey: sk-mine }\n");
        saveConfig(loadConfig(), true);
        expect(loadConfig().gateway).toMatchObject({ baseUrl: "http://gw:9", masterKey: "sk-mine" });
    });
});

describe("sandbox.execution", () => {
    const savedMode = process.env["PANTHEON_EXEC"];
    beforeEach(() => { delete process.env["PANTHEON_EXEC"]; });
    afterEach(() => {
        if (savedMode === undefined) delete process.env["PANTHEON_EXEC"];
        else process.env["PANTHEON_EXEC"] = savedMode;
    });

    it("runs commands in containers when config.yml says so", () => {
        fs.writeFileSync(globalFile, "sandbox:\n  execution:\n    mode: docker\n    image: python:3.13-slim\n    memory: 1g\n");
        const { sandbox } = loadConfig();
        expect(sandbox?.execution).toEqual({ mode: "docker", image: "python:3.13-slim", memory: "1g" });

        const { executor } = Sandbox.fromConfig(base, sandbox);
        expect(executor.kind).toBe("docker");
        expect(executor.describe()).toContain("python:3.13-slim");
    });

    it("runs them on the host otherwise", () => {
        fs.writeFileSync(globalFile, "sandbox:\n  denyFromDefault: [make]\n");
        expect(Sandbox.fromConfig(base, loadConfig().sandbox).executor.kind).toBe("host");
    });

    it("refuses a mode it does not know instead of falling back to the host", () => {
        fs.writeFileSync(globalFile, "sandbox: { execution: { mode: dokcer } }\n");
        expect(() => Sandbox.fromConfig(base, loadConfig().sandbox)).toThrow(/Unknown execution mode/);
    });
});
