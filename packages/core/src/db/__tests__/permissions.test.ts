import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { closeDatabase, defaultSqlitePath, openDatabase, type DatabaseTarget } from "../client.js";

const realHome = process.env["HOME"];
let home: string;
beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "db-mode-")));
    process.env["HOME"] = home;
});
afterEach(() => {
    process.env["HOME"] = realHome;
    fs.rmSync(home, { recursive: true, force: true });
});

const mode = (file: string) => (fs.statSync(file).mode & 0o777).toString(8);
async function whileOpen(file: string, check: () => void) {
    const db = await openDatabase({ dialect: "sqlite", path: file } satisfies DatabaseTarget);
    try { check(); } finally { await closeDatabase(db); }
}

describe.skipIf(process.platform === "win32")("who may read the database", () => {
    it("only its owner, when it is created", async () => {
        const file = path.join(home, "elsewhere", "my.db");
        await whileOpen(file, () => {
            for (const f of fs.readdirSync(path.dirname(file))) expect(mode(path.join(path.dirname(file), f)), f).toBe("600");
        });
    });

    it("only its owner, also when an earlier version left it open to others", async () => {
        const file = defaultSqlitePath();
        expect(file.startsWith(home)).toBe(true);
        await whileOpen(file, () => {});
        fs.chmodSync(file, 0o644);
        await whileOpen(file, () => expect(mode(file)).toBe("600"));
    });

    it("whoever the user decided, for a file they put somewhere else", async () => {
        const file = path.join(home, "shared.db");
        await whileOpen(file, () => {});
        fs.chmodSync(file, 0o660);
        await whileOpen(file, () => expect(mode(file)).toBe("660"));
    });
});
