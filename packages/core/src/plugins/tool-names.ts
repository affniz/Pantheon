import { createHash } from "node:crypto";

/** Longest function name the OpenAI-compatible APIs accept. */
const MAX_LENGTH = 64;

/**
 * The name the model calls a plugin's tool by: the plugin's short name, then the
 * tool's own, e.g. "@pantheon-plugins/github" + "create_issue" → "github_create_issue".
 * The prefix keeps two plugins with a tool of the same name apart.
 *
 * Providers accept only letters, digits, "_" and "-" in a function name, and reject
 * the whole request (every tool in it) over a single bad one.
 */
export function pluginToolName(pluginName: string, toolName: string): string {
    const prefix = `${pluginName.split("/").pop()!}_`;
    // Some servers already prefix their tools: "jira" + "jira_get_issue"
    const full = toolName.startsWith(prefix) ? toolName : prefix + toolName;
    const name = full.replace(/[^a-zA-Z0-9_-]/g, "_");
    if (name.length <= MAX_LENGTH) return name;
    // Two long names may differ only at the end, so mark each with a hash of the whole
    const hash = createHash("sha256").update(full).digest("hex").slice(0, 8);
    return `${name.slice(0, MAX_LENGTH - hash.length - 1)}_${hash}`;
}
