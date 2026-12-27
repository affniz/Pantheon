import { describe, it, expect } from "vitest";
import { pluginToolName } from "../tool-names.js";

describe("pluginToolName", () => {
    it("prefixes the tool with the plugin's short name, once", () => {
        expect(pluginToolName("@pantheon-plugins/github", "create_issue")).toBe("github_create_issue");
        expect(pluginToolName("web-search", "search")).toBe("web-search_search");
        expect(pluginToolName("@pantheon-plugins/jira", "jira_get_issue")).toBe("jira_get_issue");
    });

    it("always gives a name the model providers accept", () => {
        const long = "a".repeat(80);
        const names = [["my.plugin", "do/it now"], ["p", `${long}1`], ["p", `${long}2`]].map(([p, t]) => pluginToolName(p!, t!));
        for (const name of names) expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
        expect(new Set(names).size).toBe(3);
    });
});
