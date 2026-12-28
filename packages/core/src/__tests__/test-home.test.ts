import { it, expect } from "vitest";
import os from "node:os";
import { DEFAULT_PLUGINS_DIR } from "../plugins/index.js";
import { resolveDatabaseTarget, describeTarget } from "../db/client.js";

it("tests run with a home directory of their own, not the developer's", () => {
    const real = os.userInfo().homedir;
    expect(os.homedir()).not.toBe(real);
    // Where Pantheon goes when a test does not say otherwise
    expect(DEFAULT_PLUGINS_DIR.startsWith(`${real}/.pantheon`)).toBe(false);
    if (!process.env["DATABASE_URL"]) expect(describeTarget(resolveDatabaseTarget()).startsWith(`${real}/.pantheon`)).toBe(false);
});
