import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { grepTool } from "../builtin/grep.js";
import { Sandbox } from "../../sandbox/sandbox.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";

// Detect whether ripgrep is available in PATH at test startup
let rgAvailable = false;
try { execFileSync('rg', ['--version'], { stdio: 'pipe' }); rgAvailable = true; } catch { /* not installed */ }

describe("grep tool", () => {
    let tmpDir: string;
    let sandbox: Sandbox;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "grep-test-"));
        sandbox = Sandbox.create(tmpDir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("has tool name grep", () => {
        expect(grepTool.definition.name).toBe("grep");
    });

    it("has safety level safe", () => {
        expect(grepTool.definition.safety).toBe("safe");
    });

    it("returns error when pattern is empty", async () => {
        const result = await grepTool.execute({ pattern: "" }, sandbox);
        expect(result).toMatch(/Error:.*pattern.*must be a non-empty string/);
    });

    it("asks before searching a credentials file, and leaves them out of wider searches", async () => {
        const secret = "TOKEN=needle-secret\n";
        fs.mkdirSync(path.join(tmpDir, ".aws"));
        for (const f of [".env", ".env.local", "server.PEM", "credentials.json", ".aws/config"]) fs.writeFileSync(path.join(tmpDir, f), secret);
        fs.writeFileSync(path.join(tmpDir, "app.ts"), "const needle = 1;\n");
        fs.writeFileSync(path.join(tmpDir, "keyboard.json"), '{"needle": 1}\n');

        expect(grepTool.safetyFor!({ pattern: "x", path: ".env" }, sandbox)).toBe("destructive");
        expect(grepTool.safetyFor!({ pattern: "x", path: ".aws" }, sandbox)).toBe("destructive");
        expect(grepTool.safetyFor!({ pattern: "x" }, sandbox)).toBe("safe");
        if (!rgAvailable) return;

        for (const fileGlob of [undefined, ".env*", "**/.env", "*", ".aws/**", "*.PEM"]) {
            const result = await grepTool.execute({ pattern: "needle", ...(fileGlob ? { fileGlob } : {}) }, sandbox);
            expect(result, String(fileGlob)).not.toContain("needle-secret");
        }
        const all = await grepTool.execute({ pattern: "needle" }, sandbox);
        expect(all).toContain("app.ts");
        expect(all).toContain("keyboard.json");
        // Once approved, a search aimed at the file does look inside it
        expect(await grepTool.execute({ pattern: "needle", path: ".env" }, sandbox)).toContain("needle-secret");
    });

    it("finds a pattern in a real file", async () => {
        if (!rgAvailable) return;
        const src = "export function hello() { return 42; }\n";
        fs.writeFileSync(path.join(tmpDir, "sample.ts"), src, "utf-8");
        const result = await grepTool.execute({ pattern: "hello", path: "sample.ts" }, sandbox);
        expect(result).toContain("hello");
        expect(result).toContain("sample.ts");
    });

    it("reports results as project-relative path:line:text", async () => {
        if (!rgAvailable) return;
        fs.mkdirSync(path.join(tmpDir, "src"));
        fs.writeFileSync(path.join(tmpDir, "src", "a.ts"), "const needle = 1;\n", "utf-8");
        const result = await grepTool.execute({ pattern: "needle" }, sandbox);
        expect(result).toMatch(/^(\.[\\/])?src[\\/]a\.ts:1:const needle = 1;$/);
    });

    it("refuses to search outside the project root (absolute path)", async () => {
        const result = await grepTool.execute({ pattern: "root", path: "/etc" }, sandbox);
        expect(result).toMatch(/outside the project root/);
    });

    it("refuses to search outside the project root (../ traversal)", async () => {
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), "grep-outside-"));
        try {
            fs.writeFileSync(path.join(outside, "secret.txt"), "TOP_SECRET_VALUE\n", "utf-8");
            const rel = path.relative(tmpDir, path.join(outside, "secret.txt"));
            const result = await grepTool.execute({ pattern: "TOP_SECRET", path: rel }, sandbox);
            expect(result).toMatch(/outside the project root/);
            expect(result).not.toContain("TOP_SECRET_VALUE");
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });

    it("refuses to follow a symlink that points outside the project root", async () => {
        const outside = fs.mkdtempSync(path.join(os.tmpdir(), "grep-outside-"));
        try {
            fs.writeFileSync(path.join(outside, "secret.txt"), "TOP_SECRET_VALUE\n", "utf-8");
            fs.symlinkSync(outside, path.join(tmpDir, "link"));
            const result = await grepTool.execute({ pattern: "TOP_SECRET", path: "link" }, sandbox);
            expect(result).toMatch(/outside the project root/);
        } finally {
            fs.rmSync(outside, { recursive: true, force: true });
        }
    });

    it("returns No matches found when pattern not present", async () => {
        if (!rgAvailable) return;
        fs.writeFileSync(path.join(tmpDir, "empty.ts"), "const x = 1;\n", "utf-8");
        const result = await grepTool.execute({ pattern: "nothinghere_xyz789", path: "empty.ts" }, sandbox);
        expect(result).toBe("No matches found.");
    });

    it("respects fileGlob — only .ts files matched", async () => {
        if (!rgAvailable) return;
        fs.writeFileSync(path.join(tmpDir, "code.ts"), "export const hello = 1;\n", "utf-8");
        fs.writeFileSync(path.join(tmpDir, "doc.md"), "hello world\n", "utf-8");

        const tsResult = await grepTool.execute({ pattern: "hello", fileGlob: "*.ts" }, sandbox);
        expect(tsResult).toContain("code.ts");

        const mdResult = await grepTool.execute({ pattern: "hello", fileGlob: "*.md" }, sandbox);
        expect(mdResult).not.toContain("code.ts");
    });

    describe("when rg cannot give a complete answer", () => {
        const realPath = process.env["PATH"];
        let binDir: string;

        beforeEach(() => {
            binDir = fs.mkdtempSync(path.join(os.tmpdir(), "grep-bin-"));
            process.env["PATH"] = binDir;
        });
        afterEach(() => {
            process.env["PATH"] = realPath;
            fs.rmSync(binDir, { recursive: true, force: true });
        });

        /** Put a stand-in `rg` on the PATH (and nothing else) */
        const fakeRg = (script: string) =>
            fs.writeFileSync(path.join(binDir, "rg"), `#!/bin/sh\nPATH=/usr/bin:/bin\n${script}\n`, { mode: 0o755 });
        const search = (box = sandbox) => grepTool.execute({ pattern: "needle" }, box);

        it("says that ripgrep is missing", async () => {
            const result = await search();
            expect(result).toMatch(/^Error: nothing was searched.*ripgrep.*not installed/);
            expect(result).not.toContain("No matches");
        });

        it("says that the search timed out, and keeps what was found", async () => {
            const quick = new Sandbox({
                projectRoot: tmpDir, maxOutputSize: 1000, shellTimeout: 1000, allowlist: { enabled: true, entries: [] },
            });
            fakeRg("exec sleep 20");
            expect(await search(quick)).toMatch(/^Error: the search was stopped after 1s/);

            fakeRg("echo 'a.ts:1:needle'; exec sleep 20");
            expect(await search(quick)).toMatch(/^a\.ts:1:needle\n\n\[Incomplete: the search was stopped/);
        });

        it("returns the first matches when there are too many to hold", async () => {
            fakeRg("exec yes 'a.ts:1:needle'");
            const result = await search();
            expect(result).toMatch(/^a\.ts:1:needle\n/);
            expect(result).toMatch(/\[Output truncated — too many matches/);
            expect(result.length).toBeLessThan(51_000);
        });

        it("reports an rg error as an error, or next to the matches it did find", async () => {
            fakeRg("echo 'regex parse error: unclosed group' >&2; exit 2");
            expect(await search()).toBe("Error: the search failed: regex parse error: unclosed group");

            fakeRg("echo 'a.ts:1:needle'; echo 'secret: Permission denied' >&2; exit 2");
            expect(await search()).toBe("a.ts:1:needle\n\n[Incomplete: some files could not be searched: secret: Permission denied]");
        });

        it("still says so when there really are no matches", async () => {
            fakeRg("exit 1");
            expect(await search()).toBe("No matches found.");
        });
    });

    it("returns context lines when contextLines > 0", async () => {
        if (!rgAvailable) return;
        const src = ["line1", "MATCH_THIS", "line3"].join("\n") + "\n";
        fs.writeFileSync(path.join(tmpDir, "ctx.ts"), src, "utf-8");
        const result = await grepTool.execute({ pattern: "MATCH_THIS", contextLines: 1, path: "ctx.ts" }, sandbox);
        expect(result).toContain("line1");
        expect(result).toContain("line3");
    });

    it("caseInsensitive: finds match regardless of case", async () => {
        if (!rgAvailable) return;
        fs.writeFileSync(path.join(tmpDir, "case.ts"), "const Hello = 1;\n", "utf-8");
        const result = await grepTool.execute({ pattern: "hello", caseInsensitive: true, path: "case.ts" }, sandbox);
        expect(result).toContain("Hello");
    });
});
