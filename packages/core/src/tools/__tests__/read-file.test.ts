import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileTool } from "../builtin/read-file.js";
import { Sandbox } from "../../sandbox/sandbox.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

describe("read_file tool", () => {
    let tmpDir: string;
    let sandbox: Sandbox;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "read-file-test-"));
        sandbox = Sandbox.create(tmpDir);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("has tool name read_file", () => {
        expect(readFileTool.definition.name).toBe("read_file");
    });

    it("reads an existing file", async () => {
        const filePath = path.join(tmpDir, "test.txt");
        fs.writeFileSync(filePath, "hello world", "utf-8");

        const result = await readFileTool.execute({ path: "test.txt" }, sandbox);
        expect(result).toBe("hello world");
    });

    it("returns error message for missing file", async () => {
        const result = await readFileTool.execute({ path: "missing.txt" }, sandbox);
        expect(result).toMatch(/Error reading file:/);
    });

    it("returns error message when reading a directory", async () => {
        const dirPath = path.join(tmpDir, "dir");
        fs.mkdirSync(dirPath);

        const result = await readFileTool.execute({ path: "dir" }, sandbox);
        expect(result).toMatch(/is a directory, not a file/);
    });

    it("caps output using maxLines", async () => {
        const filePath = path.join(tmpDir, "lines.txt");
        const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
        fs.writeFileSync(filePath, lines, "utf-8");

        const result = await readFileTool.execute({ path: "lines.txt", maxLines: 5 }, sandbox);
        expect(result).toContain("line 5");
        expect(result).not.toContain("line 6");
        expect(result).toContain("Showing first 5 of 10 lines");
    });

    describe("files that are too large to return whole", () => {
        const read = (args: Record<string, unknown>) => readFileTool.execute({ path: "big.txt", ...args }, sandbox);
        const put = (content: string) => fs.writeFileSync(path.join(tmpDir, "big.txt"), content);

        it("come in parts that fit together, each saying where the next begins", async () => {
            const content = Array.from({ length: 20_000 }, (_, i) => `line ${i + 1}`).join("\n");
            put(content);
            const parts: string[] = [];
            let startLine: number | undefined = 1;
            while (startLine) {
                const result: string = await read(startLine === 1 ? {} : { startLine });
                expect(result.length).toBeLessThan(50_200);
                const [text, note] = result.split("\n\n--- ");
                parts.push(text!);
                const next: RegExpExecArray | null = /startLine: (\d+)/.exec(note!);
                startLine = next ? Number(next[1]) : undefined;
            }
            expect(parts.length).toBeGreaterThan(2);
            expect(parts.join("\n")).toBe(content);
        });

        it("are cut within a line when one line is too long", async () => {
            put("x".repeat(2_000_000));
            const result = await read({});
            expect(result.length).toBeLessThan(50_300);
            expect(result).toContain("Line 1 of 1 has 2,000,000 characters");
        });

        it("are refused when reading them would take too much memory", async () => {
            put("");
            fs.truncateSync(path.join(tmpDir, "big.txt"), 60 * 1024 * 1024); // sparse: takes no space
            expect(await read({})).toMatch(/^Error: "big.txt" is too large to read \(60 MB\)/);
        });

        it("can be read from any line", async () => {
            put("a\nb\nc\nd");
            expect(await read({ startLine: 2, maxLines: 2 })).toBe("b\nc\n\n--- Showing lines 2–3 of 4 lines. Use startLine: 4 to read on. ---");
            expect(await read({ startLine: 4 })).toBe("d\n\n--- Showing lines 4–4 of 4 lines. ---");
            expect(await read({ startLine: 9 })).toBe("Error: the file has only 4 lines, so there is no line 9.");
        });
    });

    it("enforces sandbox path (path outside jail)", async () => {
        const result = await readFileTool.execute({ path: "../outside.txt" }, sandbox);
        expect(result).toMatch(/Error reading file:.*Access denied/);
    });
});
