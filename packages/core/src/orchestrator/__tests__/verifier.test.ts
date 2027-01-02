import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ProjectChecks, detectChecks } from "../verifier.js";
import { Sandbox } from "../../sandbox/sandbox.js";
import { PermissionManager } from "../../sandbox/permission-manager.js";

let repo: string;
beforeEach(() => { repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "verifier-"))); });
afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

function put(file: string, content: string | object = "", mode?: number) {
    const target = path.join(repo, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content), mode ? { mode } : {});
}
const commands = (dir = repo, withinProject = false) => detectChecks(dir, withinProject).checks.map((c) => c.command);
const notes = (dir = repo) => detectChecks(dir).notes.join("; ");

describe("detectChecks", () => {
    it.each([
        ["package-lock.json", "CI=1 npm test"],
        ["yarn.lock", "CI=1 yarn test"],
        ["bun.lock", "CI=1 bun run test"],
        ["pnpm-lock.yaml", "CI=1 pnpm --config.verify-deps-before-run=false test"],
        ["README.md", "CI=1 npm test"],
    ])("uses the package manager that %s belongs to", (file, command) => {
        put("package.json", { scripts: { test: "node check.js" } });
        put(file);
        expect(commands()).toEqual([command]);
    });

    it("goes by the packageManager field first", () => {
        put("package.json", { scripts: { test: "node check.js" }, packageManager: "yarn@4.5.0" });
        put("package-lock.json");
        expect(commands()).toEqual(["CI=1 yarn test"]);
    });

    it("runs the tools the project has installed, and never fetches one", () => {
        put("tsconfig.json", {});
        put("package.json", { scripts: { test: "vitest --watch" } });
        expect(commands()).toEqual([]);
        expect(notes()).toContain("TypeScript is not installed");
        expect(notes()).toContain("vitest is not installed");

        put("node_modules/.bin/tsc");
        put("node_modules/.bin/vitest");
        expect(commands()).toEqual(["./node_modules/.bin/tsc --noEmit", "./node_modules/.bin/vitest run"]);
    });

    it("finds them at the root of a monorepo, unless the project is all a container sees", () => {
        put(".git/HEAD");
        put("pnpm-lock.yaml");
        put("node_modules/.bin/jest");
        put("packages/a/package.json", { scripts: { test: "jest" } });
        put("packages/b/package.json", { scripts: { test: "node check.js" } });
        expect(commands(path.join(repo, "packages/a"))).toEqual(["../../node_modules/.bin/jest --passWithNoTests"]);
        expect(commands(path.join(repo, "packages/b"))[0]).toContain("pnpm");
        expect(commands(path.join(repo, "packages/a"), true)).toEqual([]);
    });
});

describe("ProjectChecks", () => {
    const checksWith = (answer: "allow_once" | "deny", asked: unknown[] = [], signal?: AbortSignal) =>
        new ProjectChecks(Sandbox.create(repo), new PermissionManager(async (_t, args) => { asked.push(args["command"]); return answer; }), signal);

    it("leaves an npm project as it was", async () => {
        put("package.json", { name: "p", version: "1.0.0", scripts: { test: "node check.js" }, dependencies: { "left-pad": "1.3.0" } });
        put("package-lock.json", {});
        put("check.js", "process.exit(0)");
        put("node_modules/marker");
        const before = fs.readdirSync(repo, { recursive: true }).sort();
        expect(await checksWith("allow_once").run()).toMatchObject({ ran: true, passed: true });
        expect(fs.readdirSync(repo, { recursive: true }).sort()).toEqual(before);
    }, 30_000);

    it("asks again only about a command that is new", async () => {
        const asked: unknown[] = [];
        const checks = checksWith("allow_once", asked);
        put("tsconfig.json", {});
        put("node_modules/.bin/tsc", "#!/bin/sh\nexit 0\n", 0o755);
        await checks.run();
        await checks.run();
        put("package.json", { scripts: { test: "vitest" } });
        put("node_modules/.bin/vitest", "#!/bin/sh\necho broken\nexit 1\n", 0o755);
        const result = await checks.run();
        expect(asked).toEqual(["./node_modules/.bin/tsc --noEmit", "./node_modules/.bin/vitest run"]);
        expect(result).toMatchObject({ ran: true, passed: false, failures: "Test suite FAILED:\nbroken" });
    });

    it("stops a running check when the turn is stopped", async () => {
        put("tsconfig.json", {});
        put("node_modules/.bin/tsc", "#!/bin/sh\ntouch started\nsleep 30\n", 0o755);
        const leave = new AbortController();
        const started = Date.now();
        const run = checksWith("allow_once", [], leave.signal).run();
        await expect.poll(() => fs.existsSync(path.join(repo, "started")), { timeout: 5000 }).toBe(true);
        leave.abort();
        await run;
        expect(Date.now() - started).toBeLessThan(10_000);
    }, 15_000);
});
