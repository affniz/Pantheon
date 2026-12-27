import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installPlugin, loadPlugin } from "../loader.js";
import { Sandbox } from "../../sandbox/sandbox.js";

const SOURCE = fileURLToPath(new URL("../../../../../plugins/web-search", import.meta.url));

describe("the bundled web-search plugin", () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-search-")); });
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

    it("installs and loads, with a tool name the model providers accept", async () => {
        const plugin = await loadPlugin(await installPlugin(SOURCE, dir), Sandbox.create(dir));
        expect(plugin.status).toBe("active");
        expect(plugin.tools.map((t) => t.definition.name)).toEqual(["web-search_search"]);
    });

    // Vitest resolves "./x.js" to "x.ts" and compiles it, so a handler that only exists
    // as TypeScript loads here and fails for users. Ask Node itself.
    it("has a handler that plain Node can import and run", async () => {
        const installed = await installPlugin(SOURCE, dir);
        const manifest = JSON.parse(fs.readFileSync(path.join(installed, "pantheon-plugin.json"), "utf-8")) as { tools: Array<{ handler: string; exportName: string }> };
        const { handler, exportName } = manifest.tools[0]!;
        const script = `
            globalThis.fetch = async (url, init) => Response.json({ results: [{ title: "Hit", url: "https://example.com", content: JSON.parse(init.body).query + "!" }] });
            const handler = await import(${JSON.stringify(pathToFileURL(path.join(installed, handler)).href)});
            console.log(await handler[${JSON.stringify(exportName)}]({ query: "pantheon" }));
        `;
        const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
            encoding: "utf-8", cwd: dir, env: { PATH: process.env["PATH"], TAVILY_API_KEY: "test" },
        });
        expect(output).toContain('Web search results for: "pantheon"');
        expect(output).toContain("1. **Hit**\n   URL: https://example.com\n   pantheon!");
    });
});
