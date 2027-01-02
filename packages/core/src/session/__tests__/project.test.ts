import { it, expect } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { projectRootOf } from "../project.js";

it("is the root of the repository, or the directory itself outside of one", () => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-")));
    try {
        fs.mkdirSync(path.join(base, "repo/src/deep"), { recursive: true });
        fs.mkdirSync(path.join(base, "plain/sub"), { recursive: true });
        fs.writeFileSync(path.join(base, "repo/.git"), "gitdir: elsewhere"); // a file, as in a worktree
        expect(projectRootOf(path.join(base, "repo/src/deep"))).toBe(path.join(base, "repo"));
        expect(projectRootOf(path.join(base, "repo"))).toBe(path.join(base, "repo"));
        expect(projectRootOf(path.join(base, "plain/sub"))).toBe(path.join(base, "plain/sub"));
    } finally {
        fs.rmSync(base, { recursive: true, force: true });
    }
});
