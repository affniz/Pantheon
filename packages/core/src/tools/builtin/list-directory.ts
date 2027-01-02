import * as fs from "node:fs";
import * as path from "node:path";
import type { Tool } from "../tool-registry.js";
import type { Sandbox } from "../../sandbox/sandbox.js";

/** The most entries one call returns. */
const MAX_ENTRIES = 1000;
/** And the most characters, which deep paths can reach first. */
const MAX_CHARS = 50_000;

export const listDirectoryTool: Tool = {
    definition: {
        name: "list_directory",
        description:
            "List the contents of a directory. Returns file and directory names. " +
            `Use this to explore the project structure. At most ${MAX_ENTRIES} entries are returned.`,
        parameters: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description:
                        "Path to the directory to list (relative to project root or absolute). " +
                        "Defaults to the project root if omitted.",
                },
                recursive: {
                    type: "boolean",
                    description:
                        "If true, list contents recursively. Defaults to false.",
                },
                maxDepth: {
                    type: "number",
                    description:
                        "Maximum recursion depth (only used when recursive is true). Defaults to 3.",
                },
            },
            required: [],
        },
        safety: "safe",
    },

    async execute(args: Record<string, unknown>, sandbox: Sandbox): Promise<string> {
        const dirPath = typeof args["path"] === "string" ? args["path"] : ".";
        const recursive = args["recursive"] === true;
        const maxDepth = typeof args["maxDepth"] === "number" ? args["maxDepth"] : 3;

        try {
            const resolved = sandbox.resolvePath(dirPath);
            const stat = fs.statSync(resolved);

            if (!stat.isDirectory()) {
                return `Error: "${dirPath}" is not a directory. Use read_file instead.`;
            }

            const entries: string[] = [];
            const complete = listDir(resolved, resolved, 0, maxDepth, recursive, entries);

            if (entries.length === 0) {
                return `Directory "${dirPath}" is empty.`;
            }

            let shown = entries.length;
            let size = 0;
            for (let i = 0; i < entries.length; i++) {
                size += entries[i]!.length + 1;
                if (size > MAX_CHARS) {
                    shown = i;
                    break;
                }
            }
            if (complete && shown === entries.length) return entries.join("\n");
            return (
                entries.slice(0, shown).join("\n") +
                `\n\n--- Only the first ${shown} entries are shown; there are more. List a subdirectory, or use a smaller maxDepth. ---`
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return `Error listing directory: ${message}`;
        }
    },
};

/** Adds to `output` until it is full. Returns false when something had to be left out. */
function listDir(
    basePath: string,
    currentPath: string,
    depth: number,
    maxDepth: number,
    recursive: boolean,
    output: string[]
): boolean {
    let entries: fs.Dirent[];
    try {
        entries = fs.readdirSync(currentPath, { withFileTypes: true });
    } catch (error) {
        if (depth === 0) throw error;
        // One folder that may not be read should not hide all the others
        output.push(`${"  ".repeat(depth)}(cannot be read: ${(error as NodeJS.ErrnoException).code ?? "unknown error"})`);
        return true;
    }

    // Sort: directories first, then files, alphabetically
    entries.sort((a, b) => {
        if (a.isDirectory() && !b.isDirectory()) return -1;
        if (!a.isDirectory() && b.isDirectory()) return 1;
        return a.name.localeCompare(b.name);
    });

    for (const entry of entries) {
        // Skip hidden files and common noise
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        if (output.length >= MAX_ENTRIES) return false;

        const indent = "  ".repeat(depth);
        const relativePath = path.relative(basePath, path.join(currentPath, entry.name));

        if (entry.isDirectory()) {
            output.push(`${indent}📁 ${relativePath}/`);
            if (recursive && depth < maxDepth) {
                const complete = listDir(
                    basePath,
                    path.join(currentPath, entry.name),
                    depth + 1,
                    maxDepth,
                    recursive,
                    output
                );
                if (!complete) return false;
            }
        } else {
            output.push(`${indent}📄 ${relativePath} (${sizeOf(path.join(currentPath, entry.name))})`);
        }
    }
    return true;
}

function sizeOf(file: string): string {
    try {
        return formatSize(fs.statSync(file).size);
    } catch {
        return "broken link"; // what it points to does not exist, or is the link itself
    }
}

function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
