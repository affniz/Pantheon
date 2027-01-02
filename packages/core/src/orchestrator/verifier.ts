import * as fs from "node:fs";
import * as path from "node:path";
import type { Sandbox } from "../sandbox/sandbox.js";
import { PermissionUnansweredError, type PermissionManager } from "../sandbox/permission-manager.js";

export interface VerificationResult {
    /** True when every check that ran succeeded (also true when nothing was checked). */
    passed: boolean;
    /** False when there was nothing to run, or the user did not want it run. */
    ran: boolean;
    /** One line per check, e.g. "TypeScript compilation: PASSED". */
    notes: string[];
    /** Compiler / test output of the failing checks, trimmed — fed to the fixing agent. */
    failures: string;
}

export interface ProjectCheck {
    /** As it appears in the notes. */
    name: string;
    /** Shell command line, run in the project root. */
    command: string;
    timeoutMs: number;
}

/** Directories from the project root up to the root of its repository (or the root only). */
function searchPath(projectRoot: string, withinProject: boolean): string[] {
    const dirs = [projectRoot];
    if (withinProject) return dirs;
    for (let dir = projectRoot; !fs.existsSync(path.join(dir, ".git")); dir = path.dirname(dir)) {
        if (path.dirname(dir) === dir) return [projectRoot]; // not in a repository
        dirs.push(path.dirname(dir));
    }
    return dirs;
}

/**
 * A tool the project has installed, as a path to run from its root. Running that, rather
 * than `npx` or a package manager, uses what is there and never downloads anything:
 * `npx tsc` in a project without TypeScript fetches an unrelated package called "tsc".
 */
function installedTool(name: string, projectRoot: string, dirs: string[]): string | undefined {
    const dir = dirs.find((d) => fs.existsSync(path.join(d, "node_modules", ".bin", name)));
    if (!dir) return undefined;
    return [path.relative(projectRoot, dir) || ".", "node_modules", ".bin", name].join("/");
}

function readPackageJson(dir: string): { scripts?: Record<string, string>; packageManager?: string } | undefined {
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
        return parsed !== null && typeof parsed === "object" ? parsed : undefined;
    } catch {
        return undefined;
    }
}

const LOCKFILES: Array<[file: string, manager: string]> = [
    ["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["bun.lock", "bun"], ["bun.lockb", "bun"],
    ["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"],
];

/** How to run the project's `test` script with the package manager the project uses. */
function testScriptCommand(dirs: string[]): string {
    let manager = "npm";
    for (const dir of dirs) {
        const declared = /^(npm|pnpm|yarn|bun)@/.exec(readPackageJson(dir)?.packageManager ?? "")?.[1];
        const found = declared ?? LOCKFILES.find(([file]) => fs.existsSync(path.join(dir, file)))?.[1];
        if (found) {
            manager = found;
            break;
        }
    }
    // CI=1: run once, do not watch for changes
    switch (manager) {
        // pnpm would otherwise first reinstall dependencies that it considers out of date
        case "pnpm": return "CI=1 pnpm --config.verify-deps-before-run=false test";
        case "bun": return "CI=1 bun run test"; // plain `bun test` is Bun's own test runner
        default: return `CI=1 ${manager} test`;
    }
}

/**
 * The checks a project has, and a note for each that it lacks:
 * - TypeScript: `tsc --noEmit`, when the root has a tsconfig.json (without one tsc fails
 *   with "No inputs were found") and TypeScript is installed.
 * - Tests: from package.json.
 *
 * @param withinProject Only use tools inside the project root: a container sees nothing else.
 */
export function detectChecks(projectRoot: string, withinProject = false): { checks: ProjectCheck[]; notes: string[] } {
    const checks: ProjectCheck[] = [];
    const notes: string[] = [];
    const dirs = searchPath(projectRoot, withinProject);

    const types = "TypeScript compilation";
    if (!fs.existsSync(path.join(projectRoot, "tsconfig.json"))) {
        notes.push(`${types}: skipped (no tsconfig.json in project root)`);
    } else {
        const tsc = installedTool("tsc", projectRoot, dirs);
        if (tsc) checks.push({ name: types, command: `${tsc} --noEmit`, timeoutMs: 60_000 });
        else notes.push(`${types}: skipped (TypeScript is not installed in this project)`);
    }

    const tests = "Test suite";
    const scripts = readPackageJson(projectRoot)?.scripts ?? {};
    const script = scripts["vitest"] ? "vitest" : scripts["test"];
    const runner = script && (["vitest", "jest"] as const).find((name) => script.includes(name));
    if (!script) {
        notes.push(`${tests}: no test command detected in package.json`);
    } else if (runner) {
        // Directly rather than through the script, which may be set to watch for changes
        const bin = installedTool(runner, projectRoot, dirs);
        const args = runner === "vitest" ? "run" : "--passWithNoTests";
        if (bin) checks.push({ name: tests, command: `${bin} ${args}`, timeoutMs: 120_000 });
        else notes.push(`${tests}: skipped (${runner} is not installed in this project)`);
    } else {
        checks.push({ name: tests, command: testScriptCommand(dirs), timeoutMs: 120_000 });
    }

    return { checks, notes };
}

const MAX_FAILURE_CHARS = 3000;

/** Keep the end of long output: compilers and test runners put the summary last. */
function tail(output: string): string {
    return output.length <= MAX_FAILURE_CHARS ? output : "…\n" + output.slice(-MAX_FAILURE_CHARS);
}

/**
 * Checks that a project still compiles and its tests pass, for one orchestration run.
 *
 * Tests are code like any other, and can do anything: reset a database, call a service.
 * So the user is asked before the first time, and the answer holds for the run. A command
 * that was not part of the question — the run may have added the first test — is asked
 * about when it comes up.
 */
export class ProjectChecks {
    private approved = new Set<string>();
    /** Set when the user said no, or nothing: why no checks run any more. */
    private refusal: string | undefined;

    constructor(
        private readonly sandbox: Sandbox,
        private readonly permissions: PermissionManager,
        private readonly signal?: AbortSignal,
    ) {}

    private async mayRun(checks: ProjectCheck[]): Promise<boolean> {
        if (this.refusal) return false;
        const unasked = checks.map((c) => c.command).filter((command) => !this.approved.has(command));
        if (unasked.length === 0) return true;
        try {
            const allowed = await this.permissions.check(
                "shell",
                {
                    command: unasked.join("; "),
                    purpose: "Check the project before and after the changes of this request (may run several times)",
                },
                "destructive",
            );
            if (!allowed) this.refusal = "the user did not approve running them";
        } catch (err) {
            if (!(err instanceof PermissionUnansweredError)) throw err;
            this.refusal = "nobody answered the request to run them";
        }
        if (this.refusal) return false;
        for (const command of unasked) this.approved.add(command);
        return true;
    }

    /**
     * Run the checks the project has now. The commands are chosen by Pantheon, not by a
     * model, so they skip the shell allowlist — but they run where every other command
     * runs: in the container in docker mode, and without credentials in the environment
     * on the host.
     */
    async run(): Promise<VerificationResult> {
        const { checks, notes } = detectChecks(this.sandbox.projectRoot, this.sandbox.executor.kind === "docker");
        if (checks.length === 0) return { passed: true, ran: false, notes, failures: "" };
        if (!(await this.mayRun(checks))) {
            return { passed: true, ran: false, notes: [`The project's checks were not run: ${this.refusal}`], failures: "" };
        }

        const failures: string[] = [];
        for (const { name, command, timeoutMs } of checks) {
            if (this.signal?.aborted) break;
            const result = await this.sandbox.executor.run({
                command,
                cwd: this.sandbox.projectRoot,
                timeoutMs,
                maxBuffer: 1024 * 512,
                signal: this.signal,
            });
            const success = result.exitCode === 0 && !result.timedOut && !result.spawnError;
            notes.push(`${name}: ${success ? "PASSED" : "FAILED"}`);
            if (!success) {
                const output = [result.stdout, result.stderr, result.spawnError, result.timedOut ? `(timed out after ${timeoutMs}ms)` : ""]
                    .filter(Boolean).join("\n").trim();
                failures.push(`${name} FAILED:\n${tail(output)}`);
            }
        }
        return { passed: failures.length === 0, ran: true, notes, failures: failures.join("\n\n") };
    }
}
