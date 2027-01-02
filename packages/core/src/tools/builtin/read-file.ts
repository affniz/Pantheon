import * as fs from "node:fs";
import type { Tool } from "../tool-registry.js";
import type { Sandbox } from "../../sandbox/sandbox.js";
import { isSensitivePath } from "../../sandbox/sensitive-paths.js";

/** The most one call returns, in characters. A longer file is read in parts. */
const MAX_CHARS = 50_000;
/** Files above this are not read at all: that would take the server's memory for a few lines. */
const MAX_FILE_BYTES = 50 * 1024 * 1024;

export const readFileTool: Tool = {
    definition: {
        name: "read_file",
        description:
            "Read the contents of a file. Returns the file content as text. " +
            "Use this to inspect source code, configuration files, or any text file. " +
            `At most ${MAX_CHARS.toLocaleString("en-US")} characters are returned per call; the result says how to read on.`,
        parameters: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description:
                        "Path to the file to read (relative to project root or absolute).",
                },
                startLine: {
                    type: "number",
                    description: "Line to start at, counting from 1. Omit to start at the beginning.",
                },
                maxLines: {
                    type: "number",
                    description:
                        "Maximum number of lines to return. Omit to read to the end. " +
                        "Use a smaller value for very large files to limit context usage.",
                },
            },
            required: ["path"],
        },
        safety: "safe",
    },

    // .env, private keys and the like: ask every time
    safetyFor: (args, sandbox) => (isSensitivePath(args["path"], sandbox) ? "destructive" : "safe"),

    async execute(args: Record<string, unknown>, sandbox: Sandbox): Promise<string> {
        const filePath = args["path"];
        if (typeof filePath !== "string") {
            return "Error: 'path' argument must be a string.";
        }

        const maxLines = typeof args["maxLines"] === "number" ? Math.max(1, Math.floor(args["maxLines"])) : Infinity;
        const startLine = typeof args["startLine"] === "number" ? Math.max(1, Math.floor(args["startLine"])) : 1;

        try {
            const resolved = sandbox.resolvePath(filePath);
            const stat = fs.statSync(resolved);

            if (stat.isDirectory()) {
                return `Error: "${filePath}" is a directory, not a file. Use list_directory instead.`;
            }

            if (stat.size > MAX_FILE_BYTES) {
                return (
                    `Error: "${filePath}" is too large to read (${Math.round(stat.size / (1024 * 1024))} MB). ` +
                    "Search it with grep, or look at a part with the shell tool (head, tail)."
                );
            }

            return excerpt(fs.readFileSync(resolved, "utf-8"), startLine, maxLines);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return `Error reading file: ${message}`;
        }
    },
};

/** The wanted lines, as far as they fit, with a note about what is not included. */
function excerpt(content: string, startLine: number, maxLines: number): string {
    if (startLine === 1 && maxLines === Infinity && content.length <= MAX_CHARS) return content;

    const lines = content.split("\n");
    if (startLine > lines.length) return `Error: the file has only ${lines.length} lines, so there is no line ${startLine}.`;

    const shown: string[] = [];
    let size = 0;
    for (const line of lines.slice(startLine - 1, startLine - 1 + maxLines)) {
        size += line.length + 1;
        if (size > MAX_CHARS + 1) break;
        shown.push(line);
    }

    if (shown.length === 0) {
        // A single line that does not fit, as in minified files
        const line = lines[startLine - 1]!;
        return (
            line.slice(0, MAX_CHARS) +
            `\n\n--- Line ${startLine} of ${lines.length} has ${line.length.toLocaleString("en-US")} characters; showing the first ${MAX_CHARS.toLocaleString("en-US")}. ` +
            (startLine < lines.length ? `Use startLine: ${startLine + 1} to read on after it. ---` : "Use grep to find something in the rest of it. ---")
        );
    }

    const last = startLine + shown.length - 1;
    const text = shown.join("\n");
    if (startLine === 1 && last === lines.length) return text;
    const range = startLine === 1 ? `first ${last}` : `${startLine}–${last}`;
    return `${text}\n\n--- Showing ${startLine === 1 ? "" : "lines "}${range} of ${lines.length} lines.${last < lines.length ? ` Use startLine: ${last + 1} to read on.` : ""} ---`;
}
