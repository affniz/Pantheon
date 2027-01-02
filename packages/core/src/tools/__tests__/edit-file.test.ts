import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { editFileTool } from "../builtin/edit-file.js";
import { Sandbox } from "../../sandbox/sandbox.js";
import { FileCoordinator } from "../../sandbox/file-coordinator.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

describe("edit_file tool", () => {
    let tmpDir: string;
    let sandbox: Sandbox;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "edit-file-test-"));
        sandbox = Sandbox.create(tmpDir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("has tool name edit_file", () => {
        expect(editFileTool.definition.name).toBe("edit_file");
    });

    it("has safety level destructive", () => {
        expect(editFileTool.definition.safety).toBe("destructive");
    });

    it("replaces targetContent with replacementContent", async () => {
        const filePath = path.join(tmpDir, "test.ts");
        fs.writeFileSync(filePath, `const x = 1;\nconst y = 2;\n`, "utf-8");
        const result = await editFileTool.execute(
            { path: "test.ts", targetContent: "const x = 1;", replacementContent: "const x = 42;" },
            sandbox
        );
        expect(result).toContain("Successfully edited");
        const content = fs.readFileSync(filePath, "utf-8");
        expect(content).toBe(`const x = 42;\nconst y = 2;\n`);
    });

    it("returns error when targetContent is not found", async () => {
        const filePath = path.join(tmpDir, "test.ts");
        fs.writeFileSync(filePath, `const x = 1;\n`, "utf-8");
        const result = await editFileTool.execute(
            { path: "test.ts", targetContent: "const z = 99;", replacementContent: "const z = 0;" },
            sandbox
        );
        expect(result).toMatch(/Error: targetContent not found/);
        expect(fs.readFileSync(filePath, "utf-8")).toBe(`const x = 1;\n`);
    });

    it("does not guess which of several occurrences is meant", async () => {
        const filePath = path.join(tmpDir, "dup.ts");
        fs.writeFileSync(filePath, `foo\nbar\nfoo\n`, "utf-8");
        const edit = { path: "dup.ts", targetContent: "foo", replacementContent: "foo2" };
        const result = await editFileTool.execute(edit, sandbox);
        expect(result).toMatch(/^Error: targetContent occurs 2 times in .*dup\.ts \(lines 1, 3\), and the file was not changed/);
        expect(fs.readFileSync(filePath, "utf-8")).toBe(`foo\nbar\nfoo\n`);

        expect(await editFileTool.execute({ ...edit, targetContent: "bar\nfoo" }, sandbox)).toMatch(/at line 2\.$/);
        expect(fs.readFileSync(filePath, "utf-8")).toBe(`foo\nfoo2\n`);
    });

    it("changes every occurrence with replaceAll", async () => {
        const filePath = path.join(tmpDir, "dup.ts");
        fs.writeFileSync(filePath, `foo\nbar\nfoo\n`, "utf-8");
        const result = await editFileTool.execute({ path: "dup.ts", targetContent: "foo", replacementContent: "foo2", replaceAll: true }, sandbox);
        expect(result).toContain("at line 1, 3 (2 places).");
        expect(fs.readFileSync(filePath, "utf-8")).toBe(`foo2\nbar\nfoo2\n`);
    });

    it("leaves the bytes around the edit alone in a file that is not UTF-8", async () => {
        const filePath = path.join(tmpDir, "latin1.txt");
        fs.writeFileSync(filePath, Buffer.from("café\nport = 1\n", "latin1"));
        const edit = (replacementContent: string) => editFileTool.execute({ path: "latin1.txt", targetContent: "port = 1", replacementContent }, sandbox);
        expect(await edit("port = é")).toMatch(/not a UTF-8 file, so only plain ASCII/);
        expect(await edit("port = 2")).toMatch(/^Successfully edited/);
        expect(fs.readFileSync(filePath).toString("latin1")).toBe("café\nport = 2\n");
    });

    it("edits text with non-ASCII characters in a UTF-8 file", async () => {
        const filePath = path.join(tmpDir, "utf8.txt");
        fs.writeFileSync(filePath, "\ufeffgrüße 🎉\nende\n");
        await editFileTool.execute({ path: "utf8.txt", targetContent: "🎉", replacementContent: "日本" }, sandbox);
        expect(fs.readFileSync(filePath, "utf-8")).toBe("\ufeffgrüße 日本\nende\n");
    });

    it("refuses an empty targetContent instead of inserting at the top of the file", async () => {
        const filePath = path.join(tmpDir, "test.ts");
        for (const original of ["const x = 1;\n", ""]) {
            fs.writeFileSync(filePath, original, "utf-8");
            const result = await editFileTool.execute(
                { path: "test.ts", targetContent: "", replacementContent: "const y = 2;\n" },
                sandbox
            );
            expect(result).toMatch(/^Error: 'targetContent' must not be empty/);
            expect(fs.readFileSync(filePath, "utf-8")).toBe(original);
        }
    });

    it("counts only edits that were made as this agent's writes", async () => {
        const coordinator = new FileCoordinator();
        const agent = sandbox.forAgent("agent-1", coordinator);
        fs.writeFileSync(path.join(tmpDir, "test.ts"), "const x = 1;\n", "utf-8");

        expect(await editFileTool.execute({ path: "test.ts", targetContent: "nope", replacementContent: "y" }, agent)).toMatch(/^Error: targetContent not found/);
        expect(await editFileTool.execute({ path: "gone.ts", targetContent: "x", replacementContent: "y" }, agent)).toMatch(/^Error reading file:/);
        expect(coordinator.writtenFiles()).toEqual([]);

        expect(await editFileTool.execute({ path: "test.ts", targetContent: "x = 1", replacementContent: "x = 2" }, agent)).toMatch(/^Successfully edited/);
        expect(coordinator.writtenFiles()).toEqual([{ path: path.join(sandbox.projectRoot, "test.ts"), agentId: "agent-1" }]);
    });

    it("returns error for missing file", async () => {
        const result = await editFileTool.execute(
            { path: "nonexistent.ts", targetContent: "x", replacementContent: "y" },
            sandbox
        );
        expect(result).toMatch(/Error reading file:/);
    });

    it("enforces sandbox jail", async () => {
        const result = await editFileTool.execute(
            { path: "../outside.ts", targetContent: "x", replacementContent: "y" },
            sandbox
        );
        expect(result).toMatch(/Error/);
    });

    it("returns error when path is not a string", async () => {
        const result = await editFileTool.execute(
            { path: 42, targetContent: "x", replacementContent: "y" },
            sandbox
        );
        expect(result).toMatch(/Error:.*path.*must be a string/);
    });
});
