import { it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuthStore, closeDb, initDb } from "@pantheon/core";
import { authUsersList, authUsersRemove } from "../commands/auth.js";

let dir: string;
let output: string;
const saved = process.env["PANTHEON_DB_PATH"];
beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "users-"));
    process.env["PANTHEON_DB_PATH"] = path.join(dir, "p.db");
    output = "";
    vi.spyOn(console, "log").mockImplementation((text: string) => { output += text + "\n"; });
    vi.spyOn(console, "error").mockImplementation((text: string) => { output += text + "\n"; });
    vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("exit"); });
    await initDb();
    const store = new AuthStore();
    await store.upsertUser({ email: "ann@example.com", provider: "github", providerUserId: "1" });
    await store.upsertUser({ email: "ben@example.com", provider: "github", providerUserId: "2" });
    await closeDb();
});
afterEach(() => {
    vi.restoreAllMocks();
    if (saved === undefined) delete process.env["PANTHEON_DB_PATH"];
    else process.env["PANTHEON_DB_PATH"] = saved;
    fs.rmSync(dir, { recursive: true, force: true });
});

it("lists users and removes one by e-mail address", async () => {
    await authUsersRemove("Ben@example.com", { yes: true });
    expect(output).toContain("Removed ben@example.com");
    output = "";
    await authUsersList();
    expect(output).toContain("ann@example.com");
    expect(output).not.toContain("ben@example.com");
});

it("says so when there is no such user, and keeps the owner", async () => {
    await expect(authUsersRemove("eve@example.com", { yes: true })).rejects.toThrow("exit");
    expect(output).toContain("There is no user eve@example.com");
    await expect(authUsersRemove("ann@example.com", { yes: true })).rejects.toThrow("exit");
    expect(output).toContain("is the owner of this instance");
});
