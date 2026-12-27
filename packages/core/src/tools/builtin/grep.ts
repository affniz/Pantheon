import { execFile, type ExecFileException } from "node:child_process";
import * as path from "node:path";
import type { Tool } from "../tool-registry.js";
import type { Sandbox } from "../../sandbox/sandbox.js";
import { SENSITIVE_GLOBS, isSensitivePath } from "../../sandbox/sensitive-paths.js";

export const grepTool: Tool = {
    definition: {
        name: "grep",
        description:
            "Search for a pattern across files using ripgrep (rg). " +
            "Returns matching lines with file paths and line numbers. " +
            "This tool is auto-approved and does not require a permission prompt. " +
            "Use it for codebase search instead of shell grep to avoid permission prompts.",
        parameters: {
            type: "object",
            properties: {
                pattern: {
                    type: "string",
                    description: "The search pattern (string or regex).",
                },
                path: {
                    type: "string",
                    description:
                        "Directory or file to search (relative to project root or absolute). " +
                        "Defaults to the project root if omitted.",
                },
                caseInsensitive: {
                    type: "boolean",
                    description: "If true, perform a case-insensitive search. Default: false.",
                },
                contextLines: {
                    type: "number",
                    description:
                        "Number of context lines to include around each match. Default: 0.",
                },
                fileGlob: {
                    type: "string",
                    description:
                        "Glob pattern to restrict search to specific file types, e.g. '*.ts'. " +
                        "Optional.",
                },
            },
            required: ["pattern"],
        },
        // safe: auto-approved, no permission gate, never goes through the shell allowlist
        safety: "safe",
    },

    // Searching inside .env, a key file or ~/.ssh-like directory: ask every time
    safetyFor: (args, sandbox) => (isSensitivePath(args["path"], sandbox) ? "destructive" : "safe"),

    async execute(args: Record<string, unknown>, sandbox: Sandbox): Promise<string> {
        const pattern = args["pattern"];
        const searchPath = typeof args["path"] === "string" ? args["path"] : ".";
        const caseInsensitive = args["caseInsensitive"] === true;
        const contextLines =
            typeof args["contextLines"] === "number" ? Math.max(0, args["contextLines"]) : 0;
        const fileGlob = typeof args["fileGlob"] === "string" ? args["fileGlob"] : undefined;

        if (typeof pattern !== "string" || pattern.trim() === "") {
            return "Error: 'pattern' argument must be a non-empty string.";
        }

        // Resolve the search path inside the sandbox jail. `grep` is auto-approved, so a
        // path that escapes the project root must be refused outright — falling back to
        // an unchecked path here would let the model read any file on the machine
        // (e.g. `grep . /etc/passwd`) without a permission prompt.
        let resolvedSearchPath: string;
        try {
            resolvedSearchPath = sandbox.resolvePath(searchPath);
        } catch {
            return `Error: path "${searchPath}" is outside the project root. Access denied.`;
        }

        // Search relative to the project root so results carry short, stable paths.
        const relative = path.relative(sandbox.projectRoot, resolvedSearchPath);
        const rgTarget = relative === "" ? "." : relative.startsWith("..") ? resolvedSearchPath : relative;

        // Build rg argument list — call rg directly via execFile (NOT via sandbox allowlist)
        const rgArgs: string[] = [
            "--line-number",
            "--no-heading",
            // rg omits the file name when given a single file; always include it so
            // every result line is `path:line:text` regardless of what was searched.
            "--with-filename",
            "--color=never",
        ];

        if (caseInsensitive) {
            rgArgs.push("--ignore-case");
        }

        if (contextLines > 0) {
            rgArgs.push("-C", String(contextLines));
        }

        if (fileGlob) {
            rgArgs.push("--glob", fileGlob);
        }

        // A search that was not aimed at a credentials file (which asks first) must not
        // return lines from one, whatever fileGlob says. Later globs win.
        if (!isSensitivePath(searchPath, sandbox)) {
            for (const glob of SENSITIVE_GLOBS) rgArgs.push("--iglob", `!${glob}`);
        }

        rgArgs.push("--", pattern, rgTarget);

        return new Promise<string>((resolve) => {
            execFile(
                "rg",
                rgArgs,
                {
                    cwd: sandbox.projectRoot,
                    timeout: sandbox.shellTimeout,
                    maxBuffer: 1024 * 1024 * 2, // 2 MB
                    // Strip secrets — consistent with shell tool
                    env: { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" },
                },
                (error, stdout, stderr) => resolve(describeResult(error, stdout.trim(), stderr.trim(), sandbox.shellTimeout)),
            );
        });
    },
};

const MAX_CHARS = 50_000;

/**
 * Turn rg's outcome into the tool's answer. "No matches found." is a statement about
 * the code that the model acts on, so it is only ever said when rg searched everything
 * and found nothing. A search that could not run or did not finish says so instead.
 */
function describeResult(error: ExecFileException | null, stdout: string, stderr: string, timeoutMs: number): string {
    // rg: 0 = matches, 1 = no matches, 2 = an error (possibly with some matches as well)
    if (!error || error.code === 1) return stdout ? limit(stdout) : "No matches found.";

    // The typings only allow a number here, but Node sets a string when rg never ran
    // to completion: the binary could not be started, or printed more than maxBuffer.
    const code: unknown = error.code;

    if (code === "ENOENT") {
        return (
            "Error: nothing was searched, because ripgrep (rg) is not installed or not in PATH. " +
            "Tell the user to install it (macOS: `brew install ripgrep`, Debian/Ubuntu: `apt install ripgrep`, " +
            "others: https://github.com/BurntSushi/ripgrep#installation). Until then, search with `grep -rn` in the shell tool."
        );
    }
    if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return limit(stdout, true);
    if (error.killed) {
        const message = `the search was stopped after ${timeoutMs / 1000}s, before it had finished. Narrow it with \`path\` or \`fileGlob\`.`;
        return stdout ? `${limit(stdout)}\n\n[Incomplete: ${message}]` : `Error: ${message}`;
    }

    const reason = stderr || error.message;
    return stdout
        ? `${limit(stdout)}\n\n[Incomplete: some files could not be searched: ${reason.slice(0, 1000)}]`
        : `Error: the search failed: ${reason.slice(0, 1000)}`;
}

function limit(output: string, alreadyCut = false): string {
    if (output.length <= MAX_CHARS && !alreadyCut) return output;
    return output.slice(0, MAX_CHARS) + "\n\n[Output truncated — too many matches. Narrow your search.]";
}
