import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { listDirectoryTool } from "../builtin/list-directory.js";
import { Sandbox } from "../../sandbox/sandbox.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

describe("list_directory tool", () => {
    let tmpDir: string;
    let sandbox: Sandbox;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "list-dir-test-"));
        sandbox = Sandbox.create(tmpDir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("has tool name list_directory", () => {
        expect(listDirectoryTool.definition.name).toBe("list_directory");
    });

    it("lists a flat directory", async () => {
        fs.writeFileSync(path.join(tmpDir, "a.txt"), "hello");
        fs.writeFileSync(path.join(tmpDir, "b.txt"), "world");

        const result = await listDirectoryTool.execute({ path: "." }, sandbox);
        expect(result).toContain("a.txt");
        expect(result).toContain("b.txt");
    });

    it("lists recursively", async () => {
        fs.mkdirSync(path.join(tmpDir, "dir"));
        fs.writeFileSync(path.join(tmpDir, "dir/a.txt"), "hello");

        const result = await listDirectoryTool.execute({ path: ".", recursive: true }, sandbox);
        expect(result).toContain("dir/");
        expect(result).toContain("dir/a.txt");
    });

    it("stops at a limit, and says that there is more", async () => {
        for (let d = 0; d < 12; d++) {
            fs.mkdirSync(path.join(tmpDir, `dir${d}`));
            for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(tmpDir, `dir${d}`, `file${i}`), "");
        }
        const result = await listDirectoryTool.execute({ recursive: true }, sandbox);
        expect(result.split("\n").filter((line) => /📁|📄/u.test(line))).toHaveLength(1000);
        expect(result).toContain("Only the first 1000 entries are shown; there are more");
        // Exactly at the limit nothing is missing, and nothing is said
        for (const d of [9, 10, 11]) fs.rmSync(path.join(tmpDir, `dir${d}`), { recursive: true });
        for (let i = 0; i < 91; i++) fs.writeFileSync(path.join(tmpDir, `z${i}`), "");
        const full = await listDirectoryTool.execute({ recursive: true }, sandbox);
        expect(full.split("\n")).toHaveLength(1000);
        expect(full).not.toContain("there are more");
    });

    it("stops earlier when the names are long", async () => {
        for (let i = 0; i < 400; i++) fs.writeFileSync(path.join(tmpDir, `${i}`.padEnd(200, "x")), "");
        const result = await listDirectoryTool.execute({}, sandbox);
        expect(result.length).toBeLessThan(50_300);
        expect(result).toContain("there are more");
    });

    it("lists the rest when a symlink is broken or a folder cannot be read", async () => {
        fs.symlinkSync("gone", path.join(tmpDir, "broken"));
        fs.symlinkSync("loop", path.join(tmpDir, "loop"));
        fs.writeFileSync(path.join(tmpDir, "real.txt"), "hello");
        fs.mkdirSync(path.join(tmpDir, "locked"), { mode: 0o000 });
        try {
            const result = await listDirectoryTool.execute({ recursive: true }, sandbox);
            expect(result).toContain("broken (broken link)");
            expect(result).toContain("loop (broken link)");
            expect(result).toContain("real.txt (5 B)");
            expect(result).toContain("locked/");
        } finally {
            fs.chmodSync(path.join(tmpDir, "locked"), 0o755);
        }
    });

    it("returns message for empty directory", async () => {
        const result = await listDirectoryTool.execute({ path: "." }, sandbox);
        expect(result).toMatch(/is empty/);
    });

    it("returns error if not a directory", async () => {
        fs.writeFileSync(path.join(tmpDir, "file.txt"), "content");
        const result = await listDirectoryTool.execute({ path: "file.txt" }, sandbox);
        expect(result).toMatch(/not a directory/);
    });

    it("enforces sandbox jail", async () => {
        const result = await listDirectoryTool.execute({ path: "../" }, sandbox);
        expect(result).toMatch(/Error listing directory:.*Access denied/);
    });
});
