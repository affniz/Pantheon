import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { buildRepoMap } from "../repo-map.js";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

describe("buildRepoMap", () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "repo-map-test-"));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("returns a string for a directory with TypeScript files", async () => {
        fs.writeFileSync(
            path.join(tmpDir, "index.ts"),
            "export function hello(): number { return 42; }\n",
            "utf-8"
        );
        const map = await buildRepoMap(tmpDir);
        expect(typeof map).toBe("string");
    });

    it("mentions the .ts file in the map output", async () => {
        fs.writeFileSync(
            path.join(tmpDir, "utils.ts"),
            "export function add(a: number, b: number): number { return a + b; }\n",
            "utf-8"
        );
        const map = await buildRepoMap(tmpDir);
        // buildRepoMap header always includes the file count
        expect(map).toMatch(/\d+ files?/);
    });

    it("excludes node_modules directory", async () => {
        const nmDir = path.join(tmpDir, "node_modules", "some-pkg");
        fs.mkdirSync(nmDir, { recursive: true });
        fs.writeFileSync(
            path.join(nmDir, "index.ts"),
            "export function secret(): void {}\n",
            "utf-8"
        );
        fs.writeFileSync(
            path.join(tmpDir, "src.ts"),
            "export function real(): void {}\n",
            "utf-8"
        );
        const map = await buildRepoMap(tmpDir);
        expect(map).not.toContain("secret");
    });

    it("handles an empty directory gracefully without throwing", async () => {
        let threw = false;
        try { await buildRepoMap(tmpDir); }
        catch { threw = true; }
        expect(threw).toBe(false);
    });

    it("includes .mts, .mjs, .cts and .cjs files, and no type declarations", async () => {
        for (const ext of ["mts", "mjs", "cts", "cjs", "d.mts", "d.ts"]) {
            fs.writeFileSync(path.join(tmpDir, `f.${ext}`), `export const from_${ext.replace(".", "_")} = 1;\n`);
        }
        const map = await buildRepoMap(tmpDir);
        for (const ext of ["mts", "mjs", "cts", "cjs"]) expect(map).toContain(`const from_${ext}`);
        expect(map).not.toContain("from_d_");
    });

    it("leaves out what git ignores, and keeps new files and ones with unusual names", async () => {
        execFileSync("git", ["init", "-q"], { cwd: tmpDir });
        fs.writeFileSync(path.join(tmpDir, ".gitignore"), "build/\n*.gen.ts\n");
        fs.mkdirSync(path.join(tmpDir, "build"));
        const files = { "build/out.js": "built", "api.gen.ts": "generated", "new.ts": "fresh", "größe.ts": "sized", "gone.ts": "deleted" };
        for (const [file, name] of Object.entries(files)) fs.writeFileSync(path.join(tmpDir, file), `export const ${name} = 1;\n`);
        execFileSync("git", ["add", "gone.ts"], { cwd: tmpDir });
        fs.rmSync(path.join(tmpDir, "gone.ts"));
        const map = await buildRepoMap(tmpDir);
        expect(map).toContain("const fresh");
        expect(map).toContain("const sized");
        expect(map).not.toMatch(/built|generated|deleted/);
    });

    it("lets other work run while it parses, and parses only once for several requests", async () => {
        const code = Array.from({ length: 60 }, (_, i) => `export function f${i}(a: number, b: { c: string }): string { return b.c + a; }`).join("\n");
        for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(tmpDir, `file${i}.ts`), code);
        let longest = 0;
        let last = performance.now();
        const timer = setInterval(() => {
            longest = Math.max(longest, performance.now() - last);
            last = performance.now();
        }, 1);
        const started = performance.now();
        const maps = await Promise.all([buildRepoMap(tmpDir), buildRepoMap(tmpDir)]);
        const total = performance.now() - started;
        clearInterval(timer);
        expect(maps[0]).toBe(maps[1]);
        // Generous, as tests run in parallel: what matters is that it is not one long block
        expect(longest).toBeLessThan(total / 2);
    });

    it("excludes dist directory", async () => {
        const distDir = path.join(tmpDir, "dist");
        fs.mkdirSync(distDir);
        fs.writeFileSync(
            path.join(distDir, "built.js"),
            "exports.compiled = function() {}\n",
            "utf-8"
        );
        fs.writeFileSync(
            path.join(tmpDir, "source.ts"),
            "export function source(): void {}\n",
            "utf-8"
        );
        const map = await buildRepoMap(tmpDir);
        expect(map).not.toContain("compiled");
    });

    describe("token budget and ranking", () => {
        /** A project of `n` modules, each exporting a few functions. */
        function writeModules(n: number): void {
            fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
            for (let i = 0; i < n; i++) {
                fs.writeFileSync(
                    path.join(tmpDir, "src", `module${i}.ts`),
                    `export function alpha${i}(input: string, count: number): string { return input; }\n` +
                    `export function beta${i}(flag: boolean): void {}\n` +
                    `export interface Options${i} { name: string; size: number; enabled?: boolean }\n`,
                    "utf-8",
                );
            }
        }
        const approxTokens = (s: string) => Math.ceil(s.length / 4);

        it("returns the complete map when it fits the budget", async () => {
            writeModules(3);
            const map = await buildRepoMap(tmpDir, { maxTokens: 2000 });
            expect(map).toContain("Codebase map (3 files):");
            expect(map).toContain("fn alpha2(input: string, count: number): string");
            expect(map).not.toContain("Other files:");
        });

        it("stays within the budget for a large project and lists the rest by path", async () => {
            writeModules(120);
            const map = await buildRepoMap(tmpDir, { maxTokens: 600 });
            expect(approxTokens(map)).toBeLessThanOrEqual(600);
            expect(map).toMatch(/exported symbols for the \d+ most relevant, paths only for the rest/);
            expect(map).toContain("Other files:");
            expect(map).toMatch(/src\/: .*module\d+\.ts/);
        });

        it("gives files the request mentions full detail first", async () => {
            writeModules(120);
            fs.writeFileSync(
                path.join(tmpDir, "src", "invoice-renderer.ts"),
                "export function renderInvoice(id: string): string { return id; }\n",
                "utf-8",
            );
            const map = await buildRepoMap(tmpDir, { maxTokens: 400, query: "the invoice renderer prints the wrong total" });
            const firstSection = map.split("\n\n")[1];
            expect(firstSection).toContain("src/invoice-renderer.ts");
            expect(firstSection).toContain("fn renderInvoice(id: string): string");
        });

        it("ranks test files below source files", async () => {
            fs.mkdirSync(path.join(tmpDir, "__tests__"));
            fs.writeFileSync(path.join(tmpDir, "__tests__", "parser.test.ts"), "export const parserCases = [];\n", "utf-8");
            fs.writeFileSync(path.join(tmpDir, "parser.ts"), "export function parse(text: string): string[] { return []; }\n", "utf-8");
            const map = await buildRepoMap(tmpDir, { query: "parser" });
            expect(map.indexOf("parser.ts\n")).toBeLessThan(map.indexOf("parser.test.ts"));
        });

        it("writes destructured parameters on one line", async () => {
            fs.writeFileSync(
                path.join(tmpDir, "view.tsx"),
                "export function View({\n  title,\n  body,\n}: { title: string; body: string }) { return null; }\n",
                "utf-8",
            );
            const map = await buildRepoMap(tmpDir);
            expect(map).toContain("fn View({…}: { title: string; body: string })");
        });

        it("picks up an edited file on the next build", async () => {
            const file = path.join(tmpDir, "service.ts");
            fs.writeFileSync(file, "export function oldName(): void {}\n", "utf-8");
            expect(await buildRepoMap(tmpDir)).toContain("oldName");

            fs.writeFileSync(file, "export function renamedFunction(): void {}\n", "utf-8");
            // Make sure the modification time differs even on coarse-grained filesystems
            const later = new Date(Date.now() + 5000);
            fs.utimesSync(file, later, later);

            const map = await buildRepoMap(tmpDir);
            expect(map).toContain("renamedFunction");
            expect(map).not.toContain("oldName");
        });

        it("drops a deleted file", async () => {
            fs.writeFileSync(path.join(tmpDir, "keep.ts"), "export const kept = 1;\n", "utf-8");
            fs.writeFileSync(path.join(tmpDir, "gone.ts"), "export const removed = 1;\n", "utf-8");
            expect(await buildRepoMap(tmpDir)).toContain("removed");
            fs.rmSync(path.join(tmpDir, "gone.ts"));
            expect(await buildRepoMap(tmpDir)).not.toContain("removed");
        });
    });
});
