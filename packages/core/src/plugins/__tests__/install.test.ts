import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { discoverPlugins, installPlugin, uninstallPlugin } from "../loader.js";
import { Sandbox } from "../../sandbox/sandbox.js";

let dir: string;
let pluginsDir: string;
beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "install-")));
    pluginsDir = path.join(dir, "plugins");
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
});
afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
});

const TOOL = { description: "d", parameters: { type: "object", properties: {}, required: [] }, safety: "safe" };

/** A plugin whose only tool says what `text.mjs`, a file it imports, exports. */
function source(version: string, files: Record<string, string> = {}): string {
    const target = path.join(dir, `source-${version}`);
    const all: Record<string, string> = {
        "pantheon-plugin.json": JSON.stringify({ name: "@acme/hello", version, description: "d", tools: [{ ...TOOL, name: "say", handler: "handler.mjs" }] }),
        "handler.mjs": 'import { text } from "./text.mjs";\nexport const execute = async () => text;\n',
        "text.mjs": `export const text = "version ${version}";\n`,
        ...files,
    };
    for (const [name, content] of Object.entries(all)) {
        fs.mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
        fs.writeFileSync(path.join(target, name), content);
    }
    return target;
}
async function installed() {
    const sandbox = Sandbox.create(dir);
    const plugins = await discoverPlugins(pluginsDir, sandbox);
    return Promise.all(plugins.map(async (p) => ({ version: p.manifest.version, error: p.error, says: await p.tools[0]?.execute({}, sandbox) })));
}

describe("installing a plugin again", () => {
    it("runs the new version's code at once, back and forth", async () => {
        for (const version of ["1.0.0", "2.0.0", "1.0.0"]) {
            await installPlugin(source(version), pluginsDir);
            expect(await installed()).toEqual([{ version, says: `version ${version}` }]);
        }
        expect(fs.readdirSync(pluginsDir)).toHaveLength(1);
    });

    it("works from the directory it is installed in", async () => {
        const first = await installPlugin(source("1.0.0"), pluginsDir);
        const second = await installPlugin(first, pluginsDir);
        expect(fs.existsSync(path.join(second, "handler.mjs"))).toBe(true);
        expect(await installed()).toEqual([{ version: "1.0.0", says: "version 1.0.0" }]);
    });

    it("leaves the installed version alone when the new one is unusable", async () => {
        await installPlugin(source("1.0.0"), pluginsDir);
        await expect(installPlugin(source("2.0.0", { "pantheon-plugin.json": "{}" }), pluginsDir)).rejects.toThrow("Invalid plugin manifest");
        expect(await installed()).toEqual([{ version: "1.0.0", says: "version 1.0.0" }]);
        expect(fs.readdirSync(pluginsDir)).toHaveLength(1);
    });

    it("does not touch another plugin whose name gives the same directory", async () => {
        await installPlugin(source("1.0.0"), pluginsDir);
        const other = source("3.0.0");
        fs.writeFileSync(path.join(other, "pantheon-plugin.json"), fs.readFileSync(path.join(other, "pantheon-plugin.json"), "utf-8").replace("@acme/hello", "acmehello"));
        await installPlugin(other, pluginsDir);
        expect((await installed()).map((p) => p.version).sort()).toEqual(["1.0.0", "3.0.0"]);
        uninstallPlugin("@acme/hello", pluginsDir);
        expect((await installed()).map((p) => p.version)).toEqual(["3.0.0"]);
    });
});

it("installs the dependencies of a plugin from npm, without running their scripts", async () => {
    // Packages on disk stand in for the registry
    const dep = path.join(dir, "dep");
    fs.mkdirSync(dep);
    fs.writeFileSync(path.join(dep, "package.json"), JSON.stringify({
        name: "acme-dep", version: "1.0.0", type: "module", main: "index.js",
        scripts: { install: `node -e "require('fs').writeFileSync('${path.join(dir, "ran")}', '')"` },
    }));
    fs.writeFileSync(path.join(dep, "index.js"), 'export const text = "from the dependency";\n');
    const plugin = source("1.0.0", {
        "package.json": JSON.stringify({ name: "acme-hello", version: "1.0.0", dependencies: { "acme-dep": `file:${dep}` } }),
        "text.mjs": 'export { text } from "acme-dep";\n',
    });
    await installPlugin(`file:${plugin}`, pluginsDir);
    expect(await installed()).toEqual([{ version: "1.0.0", says: "from the dependency" }]);
    expect(fs.existsSync(path.join(dir, "ran"))).toBe(false);
}, 60_000);
