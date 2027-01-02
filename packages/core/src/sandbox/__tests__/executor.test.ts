import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, type execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DockerExecutor, HostExecutor, filterEnv } from "../executor.js";
import { Sandbox } from "../sandbox.js";
import { shellTool } from "../../tools/builtin/shell.js";
import { ProjectChecks } from "../../orchestrator/verifier.js";
import { PermissionManager } from "../permission-manager.js";

const TSX = fileURLToPath(new URL("../../../../server/node_modules/.bin/tsx", import.meta.url));

type ExecFile = typeof execFile;
interface Call { bin: string; args: string[]; options: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv } }

/** A stand-in for child_process.execFile that records calls and returns scripted results. */
function fakeExec(respond: (call: Call) => { error?: Partial<NodeJS.ErrnoException> & { killed?: boolean }; stdout?: string; stderr?: string }) {
    const calls: Call[] = [];
    const exec = ((bin: string, args: string[], options: Call["options"], callback: (e: unknown, out: string, err: string) => void) => {
        const call = { bin, args, options };
        calls.push(call);
        const r = respond(call);
        callback(r.error ? Object.assign(new Error(r.error.message ?? "failed"), r.error) : null, r.stdout ?? "", r.stderr ?? "");
    }) as unknown as ExecFile;
    return { exec, calls };
}

describe("filterEnv", () => {
    it("removes credential-looking variables and keeps ordinary ones", () => {
        const filtered = filterEnv({
            PATH: "/usr/bin", HOME: "/home/u", NODE_ENV: "test", LANG: "C",
            GROQ_API_KEY: "a", GITHUB_TOKEN: "b", PANTHEON_GITHUB_CLIENT_SECRET: "c", DB_PASSWORD: "d",
            PANTHEON_JWT_SECRET: "e", DATABASE_URL: "postgres://u:pw@h/db", SENTRY_DSN: "f",
            SSH_PRIVATE_KEY: "g", GOOGLE_APPLICATION_CREDENTIALS: "h", PANTHEON_API_TOKEN: "i",
        });
        expect(Object.keys(filtered).sort()).toEqual(["HOME", "LANG", "NODE_ENV", "PATH"]);
    });
});

describe("HostExecutor", () => {
    let tmpDir: string;
    beforeEach(() => {
        tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "exec-host-")));
    });
    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it("runs a real command in the given directory and reports output and exit code", async () => {
        const result = await new HostExecutor().run({ command: "pwd && echo oops >&2 && exit 3", cwd: tmpDir, timeoutMs: 5000 });
        expect(result).toEqual({ stdout: tmpDir + "\n", stderr: "oops\n", exitCode: 3, timedOut: false });
    });

    it("does not expose credentials to the command", async () => {
        process.env["PANTHEON_TEST_API_KEY"] = "super-secret-value";
        try {
            const result = await new HostExecutor().run({ command: "env", cwd: tmpDir, timeoutMs: 5000 });
            expect(result.stdout).not.toContain("super-secret-value");
            expect(result.stdout).toContain("PATH=");
        } finally {
            delete process.env["PANTHEON_TEST_API_KEY"];
        }
    });

    it("reports a timeout", async () => {
        const result = await new HostExecutor().run({ command: "sleep 5", cwd: tmpDir, timeoutMs: 100 });
        expect(result.timedOut).toBe(true);
        expect(result.exitCode).not.toBe(0);
    });

    it("reports a missing shell as a spawn error instead of throwing", async () => {
        const result = await new HostExecutor("/no/such/sh").run({ command: "ls", cwd: tmpDir, timeoutMs: 1000 });
        expect(result.spawnError).toContain("ENOENT");
        expect(result.exitCode).toBe(1);
    });

    const isRunning = (pid: number) => {
        try { process.kill(pid, 0); return true; } catch { return false; }
    };
    const pidIn = (file: string) => Number(fs.readFileSync(path.join(tmpDir, file), "utf-8"));

    it("stops everything the command started when it times out", async () => {
        // A grandchild, as in `npm test` → vitest. The trailing `true` keeps sh from exec'ing it.
        const result = await new HostExecutor().run({
            command: `echo started; sh -c 'echo $$ > child.pid; sleep 30; true'; true`, cwd: tmpDir, timeoutMs: 500,
        });
        expect(result).toMatchObject({ stdout: "started\n", timedOut: true });
        expect(result.exitCode).not.toBe(0);
        await vi.waitFor(() => expect(isRunning(pidIn("child.pid"))).toBe(false));
    });

    it("kills a command that ignores the request to stop", async () => {
        const started = Date.now();
        const result = await new HostExecutor().run({
            command: `sh -c 'trap "" TERM; echo $$ > child.pid; while :; do sleep 1; done'; true`, cwd: tmpDir, timeoutMs: 500,
        });
        expect(result.timedOut).toBe(true);
        expect(Date.now() - started).toBeLessThan(10_000);
        await vi.waitFor(() => expect(isRunning(pidIn("child.pid"))).toBe(false));
    });

    it("stops a command that prints without end, and does not call that a timeout", async () => {
        const result = await new HostExecutor().run({
            command: "sh -c 'echo $$ > child.pid; yes'; true", cwd: tmpDir, timeoutMs: 20_000, maxBuffer: 1000,
        });
        expect(result.stdout).toHaveLength(1000);
        expect(result).toMatchObject({ timedOut: false, outputLimitExceeded: true });
        expect(result.exitCode).not.toBe(0);
        await vi.waitFor(() => expect(isRunning(pidIn("child.pid"))).toBe(false));
    });

    it("leaves no command running when Pantheon itself exits", async () => {
        const script = path.join(tmpDir, "run.ts");
        const executor = new URL("../executor.ts", import.meta.url).href;
        fs.writeFileSync(script, `
            import { HostExecutor } from ${JSON.stringify(executor)};
            void new HostExecutor().run({ command: "sh -c 'echo $$ > child.pid; sleep 30; true'; true", cwd: ${JSON.stringify(tmpDir)}, timeoutMs: 60_000 });
            setTimeout(() => process.exit(0), 1000);
        `);
        execFileSync(TSX, [script], { stdio: "ignore" });
        await vi.waitFor(() => expect(isRunning(pidIn("child.pid"))).toBe(false));
    });
});

describe("commands that read standard input", () => {
    it.each(["cat", "grep foo", "wc -c", "sort"])("%s ends at once instead of waiting for input", async (command) => {
        const started = Date.now();
        const result = await new HostExecutor().run({ command, cwd: os.tmpdir(), timeoutMs: 10_000 });
        expect(result.timedOut).toBe(false);
        expect(Date.now() - started).toBeLessThan(5000);
    });

    it("still get it from a pipe", async () => {
        expect(await new HostExecutor().run({ command: "echo hello | cat", cwd: os.tmpdir(), timeoutMs: 10_000 })).toMatchObject({ stdout: "hello\n", exitCode: 0 });
    });
});

describe("DockerExecutor", () => {
    const cwd = "/srv/projects/app";

    it("builds an isolated, unprivileged, resource-limited `docker run`", () => {
        const args = new DockerExecutor().buildArgs("npm test", cwd, "pantheon-exec-x");
        const joined = args.join(" ");

        expect(args[0]).toBe("run");
        expect(args).toContain("--rm");
        expect(joined).toContain("--network none");
        expect(joined).toContain("--cap-drop ALL");
        expect(joined).toContain("--security-opt no-new-privileges");
        expect(joined).toContain("--read-only");
        expect(joined).toContain("--pids-limit 512");
        expect(joined).toContain("--memory 2g");
        expect(joined).toContain("--cpus 2");
        expect(joined).toContain("--name pantheon-exec-x");
        // Only the project is mounted, at the same path, and it is the working directory
        expect(args.filter((a) => a === "--volume")).toHaveLength(1);
        expect(joined).toContain(`--volume ${cwd}:${cwd} --workdir ${cwd}`);
        // Never privileged, never the docker socket, never the host network or pid namespace
        expect(joined).not.toMatch(/--privileged|docker\.sock|--network host|--pid[= ]|--cap-add/);
        // Runs as the server's (non-root in production) uid:gid
        expect(joined).toContain(`--user ${process.getuid!()}:${process.getgid!()}`);
        // image, then the command as a single argument to sh -c
        expect(args.slice(-4)).toEqual(["node:22-slim", "sh", "-c", "npm test"]);
    });

    it("passes the command as one argument — it is never interpolated into the docker command line", () => {
        const nasty = `echo "; docker run --privileged -v /:/host evil" && true`;
        const args = new DockerExecutor().buildArgs(nasty, cwd, "n");
        expect(args.at(-1)).toBe(nasty);
        expect(args.filter((a) => a === "--privileged")).toEqual([]);
    });

    it("honours options: image, network, limits and a read-only project", () => {
        const args = new DockerExecutor({ image: "rust:1", network: "bridge", memory: "256m", cpus: 0.5, pidsLimit: 32, readOnlyProject: true })
            .buildArgs("cargo test", cwd, "n").join(" ");
        expect(args).toContain("--network bridge");
        expect(args).toContain("--memory 256m");
        expect(args).toContain("--cpus 0.5");
        expect(args).toContain("--pids-limit 32");
        expect(args).toContain(`--volume ${cwd}:${cwd}:ro`);
        expect(args).toContain(" rust:1 sh -c cargo test");
    });

    it("runs through docker and gives the container none of the server's environment", async () => {
        process.env["PANTHEON_TEST_API_KEY"] = "super-secret-value";
        try {
            const { exec, calls } = fakeExec(() => ({ stdout: "ok\n" }));
            const result = await new DockerExecutor({}, exec).run({ command: "ls", cwd, timeoutMs: 4000 });

            expect(result).toEqual({ stdout: "ok\n", stderr: "", exitCode: 0, timedOut: false });
            expect(calls).toHaveLength(1);
            expect(calls[0]!.bin).toBe("docker");
            expect(calls[0]!.options.timeout).toBe(4000);
            // Neither the docker client's environment nor the container's --env flags carry secrets
            expect(JSON.stringify(calls[0]!.options.env)).not.toContain("super-secret-value");
            const envFlags = calls[0]!.args.filter((_, i, all) => all[i - 1] === "--env");
            expect(envFlags).toEqual(["HOME=/tmp", "CI=1"]);
        } finally {
            delete process.env["PANTHEON_TEST_API_KEY"];
        }
    });

    it("propagates the command's own exit code and output", async () => {
        const { exec } = fakeExec(() => ({ error: { code: 2 as unknown as string }, stdout: "partial", stderr: "tests failed" }));
        const result = await new DockerExecutor({}, exec).run({ command: "npm test", cwd, timeoutMs: 1000 });
        expect(result).toEqual({ stdout: "partial", stderr: "tests failed", exitCode: 2, timedOut: false });
    });

    it("kills the container by name when the command times out", async () => {
        const { exec, calls } = fakeExec((call) => (call.args[0] === "run" ? { error: { killed: true } } : {}));
        const result = await new DockerExecutor({}, exec).run({ command: "sleep 999", cwd, timeoutMs: 50 });

        expect(result.timedOut).toBe(true);
        expect(calls).toHaveLength(2);
        const name = calls[0]!.args[calls[0]!.args.indexOf("--name") + 1];
        expect(name).toMatch(/^pantheon-exec-[0-9a-f-]{36}$/);
        expect(calls[1]!.args).toEqual(["kill", name]);
    });

    it("explains a missing docker binary", async () => {
        const { exec } = fakeExec(() => ({ error: { code: "ENOENT", message: "spawn docker ENOENT" } }));
        const result = await new DockerExecutor({}, exec).run({ command: "ls", cwd, timeoutMs: 1000 });
        expect(result.spawnError).toMatch(/Docker is not available/);
    });

    it("reports docker's own failures (daemon down, image missing) distinctly from the command's", async () => {
        const { exec } = fakeExec(() => ({
            error: { code: 125 as unknown as string },
            stderr: "Unable to find image 'nope:latest' locally\ndocker: Error response from daemon: pull access denied for nope.",
        }));
        const result = await new DockerExecutor({ image: "nope:latest" }, exec).run({ command: "ls", cwd, timeoutMs: 1000 });
        expect(result.spawnError).toMatch(/Docker could not run the command: .*pull access denied/);
    });

    it("gives every command its own container name", async () => {
        const { exec, calls } = fakeExec(() => ({}));
        const docker = new DockerExecutor({}, exec);
        await Promise.all([docker.run({ command: "a", cwd, timeoutMs: 1 }), docker.run({ command: "b", cwd, timeoutMs: 1 })]);
        const names = calls.map((c) => c.args[c.args.indexOf("--name") + 1]);
        expect(new Set(names).size).toBe(2);
    });
});

describe("shell tool with an executor", () => {
    let tmpDir: string;
    beforeEach(() => {
        tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "exec-shell-")));
    });
    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function dockerSandbox(exec: ExecFile) {
        return new Sandbox({
            projectRoot: tmpDir,
            maxOutputSize: 50_000,
            shellTimeout: 30_000,
            allowlist: { enabled: true, entries: [{ command: "ls", description: "ls" }, { command: "echo", description: "echo" }] },
            executor: new DockerExecutor({}, exec),
        });
    }

    it("runs allowed commands inside the container, mounted at the project root", async () => {
        const { exec, calls } = fakeExec(() => ({ stdout: "file.txt\n" }));
        const output = await shellTool.execute({ command: "ls -la" }, dockerSandbox(exec));

        expect(output).toContain("file.txt");
        expect(output).toContain("Exit code: 0");
        expect(calls[0]!.bin).toBe("docker");
        expect(calls[0]!.args.join(" ")).toContain(`--volume ${tmpDir}:${tmpDir}`);
        expect(calls[0]!.args.at(-1)).toBe("ls -la");
    });

    it("still enforces the allowlist before anything reaches docker", async () => {
        const { exec, calls } = fakeExec(() => ({}));
        const output = await shellTool.execute({ command: "ls; rm -rf /" }, dockerSandbox(exec));
        expect(output).toMatch(/Error: .*not on the allowlist/);
        expect(calls).toHaveLength(0);
    });

    it("surfaces an unavailable docker as an error the model can read", async () => {
        const { exec } = fakeExec(() => ({ error: { code: "ENOENT", message: "spawn docker ENOENT" } }));
        const output = await shellTool.execute({ command: "ls" }, dockerSandbox(exec));
        expect(output).toMatch(/^Error: .*Docker is not available/);
    });

    it("reports timeouts and non-zero exits", async () => {
        const timedOut = fakeExec((call) => (call.args[0] === "run" ? { error: { killed: true }, stdout: "partial" } : {}));
        expect(await shellTool.execute({ command: "ls", timeout: 10 }, dockerSandbox(timedOut.exec))).toContain("Process killed (timeout after 10ms)");

        const failed = fakeExec(() => ({ error: { code: 7 as unknown as string }, stderr: "nope" }));
        const output = await shellTool.execute({ command: "ls" }, dockerSandbox(failed.exec));
        expect(output).toContain("STDERR:\nnope");
        expect(output).toContain("Exit code: 7");
    });
});

describe("the project's own checks use the executor", () => {
    it("runs tsc and the tests where every other command runs, not directly on the host", async () => {
        const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "exec-checks-")));
        try {
            fs.writeFileSync(path.join(tmpDir, "tsconfig.json"), "{}");
            fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
            fs.mkdirSync(path.join(tmpDir, "node_modules", ".bin"), { recursive: true });
            for (const bin of ["tsc", "vitest"]) fs.writeFileSync(path.join(tmpDir, "node_modules", ".bin", bin), "");
            const run = vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0, timedOut: false });
            const sandbox = new Sandbox({
                projectRoot: tmpDir,
                maxOutputSize: 1000,
                shellTimeout: 1000,
                allowlist: { enabled: true, entries: [] }, // the checks are not subject to the model's allowlist
                executor: { kind: "docker", run, describe: () => "fake" },
            });
            const result = await new ProjectChecks(sandbox, new PermissionManager(async () => "allow_once")).run();

            expect(result).toMatchObject({ ran: true, passed: true });
            expect(run.mock.calls.map((c) => c[0].command)).toEqual(["./node_modules/.bin/tsc --noEmit", "./node_modules/.bin/vitest run"]);
            expect(run.mock.calls.every((c) => c[0].cwd === tmpDir)).toBe(true);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});

describe("a command whose turn is stopped", () => {
    it("ends at once on the host, with everything it started", async () => {
        const leave = new AbortController();
        const started = Date.now();
        const run = new HostExecutor().run({ command: "echo first; sleep 30 & sleep 30", cwd: os.tmpdir(), timeoutMs: 60_000, signal: leave.signal });
        setTimeout(() => leave.abort(), 200);
        expect(await run).toMatchObject({ aborted: true, timedOut: false, stdout: "first\n" });
        expect(Date.now() - started).toBeLessThan(5000);
        expect(await new HostExecutor().run({ command: "echo no", cwd: os.tmpdir(), timeoutMs: 1000, signal: leave.signal })).toMatchObject({ aborted: true, stdout: "" });
    });

    it("has its container killed", async () => {
        const leave = new AbortController();
        const { exec, calls } = fakeExec((call) => {
            if (call.args[0] !== "run") return {};
            leave.abort();
            return { error: { code: "ABORT_ERR", message: "The operation was aborted" } };
        });
        const result = await new DockerExecutor({}, exec).run({ command: "sleep 999", cwd: "/project", timeoutMs: 60_000, signal: leave.signal });
        expect(result).toMatchObject({ aborted: true });
        expect(result.spawnError).toBeUndefined();
        expect(calls[1]!.args[0]).toBe("kill");
    });
});
