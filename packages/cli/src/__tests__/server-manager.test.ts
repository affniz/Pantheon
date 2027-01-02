import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let home: string;
const saved = { HOME: process.env["HOME"], PANTHEON_SERVER_URL: process.env["PANTHEON_SERVER_URL"] };
const children: ChildProcess[] = [];
beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "server-manager-")));
    fs.mkdirSync(path.join(home, ".pantheon"));
    process.env["HOME"] = home; // the module works out its paths when it is loaded
    delete process.env["PANTHEON_SERVER_URL"];
    vi.resetModules();
    vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
    vi.restoreAllMocks();
    for (const child of children.splice(0)) child.kill("SIGKILL");
    for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true });
});

const pidFile = () => path.join(home, ".pantheon", "server.pid");
/** A process that only waits, run from `script` */
async function start(script: string): Promise<ChildProcess> {
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "setInterval(() => {}, 1000); console.log('up');");
    const child = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(child);
    await new Promise((resolve) => child.stdout!.once("data", resolve));
    fs.writeFileSync(pidFile(), String(child.pid));
    return child;
}

describe("ensureServerRunning", () => {
    it("does not start a local server in place of the one the user named", async () => {
        process.env["PANTHEON_SERVER_URL"] = "http://127.0.0.1:1";
        const { ensureServerRunning } = await import("../server-manager.js");
        await expect(ensureServerRunning()).rejects.toThrow(/Could not reach the Pantheon server at http:\/\/127\.0\.0\.1:1, which PANTHEON_SERVER_URL names/);
        expect(fs.readdirSync(path.join(home, ".pantheon"))).toEqual([]);
    });
});

describe("stopServer", () => {
    it("leaves a process alone that took over the number of a server that is gone", async () => {
        const other = await start(path.join(home, "editor.js"));
        const { stopServer } = await import("../server-manager.js");
        stopServer();
        await new Promise((r) => setTimeout(r, 200));
        expect(other.signalCode).toBeNull();
        expect(fs.existsSync(pidFile())).toBe(false);
    });

    it("stops a Pantheon server", async () => {
        const server = await start(path.join(home, "packages/server/dist/index.js"));
        const { stopServer } = await import("../server-manager.js");
        stopServer();
        await expect.poll(() => server.signalCode).toBe("SIGTERM");
    });
});
