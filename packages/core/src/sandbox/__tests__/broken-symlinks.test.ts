import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Sandbox } from "../sandbox.js";
import { writeFileTool } from "../../tools/builtin/write-file.js";

let base: string;
let project: string;
let sandbox: Sandbox;
const link = (target: string, name: string) => fs.symlinkSync(target, path.join(project, name));
const write = (file: string) => writeFileTool.execute({ path: file, content: "x" }, sandbox);

beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "broken-links-")));
    project = path.join(base, "project");
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    sandbox = Sandbox.create(project);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

describe("writing through a symlink whose target does not exist", () => {
    it.each([
        ["absolute", () => link(path.join(base, "new.txt"), "link"), "link"],
        ["relative", () => link("../new.txt", "link"), "link"],
        ["a chain", () => { link("second", "link"); link("../new.txt", "second"); }, "link"],
        ["a folder", () => link("../newdir", "dir"), "dir/new.txt"],
        ["seen from a real folder", () => { link("src", "alias"); link("../../new.txt", "src/link"); }, "alias/link"],
    ])("is refused when it leads outside (%s)", async (_what, setup, file) => {
        setup();
        expect(await write(file)).toMatch(/outside the project root/);
        expect(fs.readdirSync(base)).toEqual(["project"]);
    });

    it("creates the target when that is inside", async () => {
        link("src/real.txt", "link");
        expect(await write("link")).toContain(path.join(project, "src/real.txt"));
        expect(fs.readFileSync(path.join(project, "src/real.txt"), "utf-8")).toBe("x");
        expect(fs.lstatSync(path.join(project, "link")).isSymbolicLink()).toBe(true);
    });

    it("gives up on links that go in a circle", async () => {
        link("b", "a");
        link("a", "b");
        expect(await write("a")).toMatch(/too many symbolic links/);
    });
});
