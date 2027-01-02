import * as fs from "node:fs";
import { isUtf8 } from "node:buffer";
import type { Tool } from "../tool-registry.js";
import type { Sandbox } from "../../sandbox/sandbox.js";

/**
 * The edit was not made. Thrown rather than returned so that `guardWrite` does not
 * record the file as written by this agent; `execute` turns it into the answer.
 */
class EditNotApplied extends Error {}

export const editFileTool: Tool = {
    definition: {
        name: "edit_file",
        description:
            "Make a targeted edit to an existing file by replacing an exact substring. " +
            "`targetContent` must occur exactly once in the file: include enough of the surrounding lines to make it unique, " +
            "or set `replaceAll` to change every occurrence. " +
            "Prefer this over write_file for any modification to an existing file — it avoids full rewrites, " +
            "preserves surrounding content, and prevents accidental deletions. " +
            "Use write_file only when creating a brand-new file.",
        parameters: {
            type: "object",
            properties: {
                path: {
                    type: "string",
                    description:
                        "Path to the file to edit (relative to project root or absolute).",
                },
                targetContent: {
                    type: "string",
                    description:
                        "The exact string to find and replace. Must match the file content exactly " +
                        "(including whitespace and line endings). The edit will fail if this string " +
                        "is not found — read the file first if unsure of the exact content. Must not be empty.",
                },
                replacementContent: {
                    type: "string",
                    description:
                        "The string to substitute in place of targetContent.",
                },
                replaceAll: {
                    type: "boolean",
                    description: "Replace every occurrence of targetContent instead of exactly one. Defaults to false.",
                },
            },
            required: ["path", "targetContent", "replacementContent"],
        },
        safety: "destructive",
    },

    async execute(args: Record<string, unknown>, sandbox: Sandbox): Promise<string> {
        const filePath = args["path"];
        const targetContent = args["targetContent"];
        const replacementContent = args["replacementContent"];

        const replaceAll = args["replaceAll"] === true;

        if (typeof filePath !== "string") {
            return "Error: 'path' argument must be a string.";
        }
        if (typeof targetContent !== "string") {
            return "Error: 'targetContent' argument must be a string.";
        }
        // Every string contains the empty string at position 0, so this would "succeed"
        // by inserting the replacement at the top of the file.
        if (targetContent === "") {
            return (
                "Error: 'targetContent' must not be empty, and the file was not changed. " +
                "To add text, use the existing line next to it as targetContent and repeat that line in replacementContent. " +
                "To fill an empty file, use write_file."
            );
        }
        if (typeof replacementContent !== "string") {
            return "Error: 'replacementContent' argument must be a string.";
        }

        try {
            const resolved = sandbox.resolvePath(filePath);

            // Read-modify-write as one step: during orchestration another agent may be
            // editing the same file, and the two must not interleave.
            return await sandbox.guardWrite(resolved, "edit", () => {
                // Read the file
                let original: Buffer;
                try {
                    original = fs.readFileSync(resolved);
                } catch (readError) {
                    const message = readError instanceof Error ? readError.message : String(readError);
                    throw new EditNotApplied(`Error reading file: ${message}`);
                }

                // Check that targetContent is present
                const target = Buffer.from(targetContent, "utf-8");
                const found: number[] = [];
                for (let i = original.indexOf(target); i !== -1; i = original.indexOf(target, i + target.length)) found.push(i);
                if (found.length === 0) {
                    throw new EditNotApplied(
                        `Error: targetContent not found in ${resolved}. ` +
                        `The string you provided does not exist verbatim in the file. ` +
                        `Use read_file to inspect the current contents and try again.`,
                    );
                }

                const lineOf = (index: number) => original.subarray(0, index).filter((byte) => byte === 0x0a).length + 1;
                if (found.length > 1 && !replaceAll) {
                    const lines = found.slice(0, 10).map(lineOf).join(", ") + (found.length > 10 ? ", …" : "");
                    throw new EditNotApplied(
                        `Error: targetContent occurs ${found.length} times in ${resolved} (lines ${lines}), and the file was not changed. ` +
                        "Include more of the surrounding lines so that it matches only the place you mean, or set replaceAll to change all of them.",
                    );
                }

                // The file is edited as bytes. Decoding and encoding it again would turn everything
                // that is not UTF-8, such as é in a Latin-1 file, into replacement characters.
                // eslint-disable-next-line no-control-regex
                if (!isUtf8(original) && /[^\x00-\x7f]/.test(replacementContent)) {
                    throw new EditNotApplied(
                        `Error: ${resolved} is not a UTF-8 file, so only plain ASCII text can be inserted into it. The file was not changed.`,
                    );
                }
                const replacement = Buffer.from(replacementContent, "utf-8");
                const pieces: Buffer[] = [];
                let end = 0;
                for (const index of found) {
                    pieces.push(original.subarray(end, index), replacement);
                    end = index + target.length;
                }
                pieces.push(original.subarray(end));
                fs.writeFileSync(resolved, Buffer.concat(pieces));

                const oldLines = targetContent.split("\n").length;
                const newLines = replacementContent.split("\n").length;

                return (
                    `Successfully edited ${resolved}: ` +
                    `replaced ${oldLines} line(s) with ${newLines} line(s) at line ${found.map(lineOf).slice(0, 10).join(", ")}` +
                    (found.length > 1 ? ` (${found.length} places).` : ".")
                );
            });
        } catch (error) {
            if (error instanceof EditNotApplied) return error.message;
            const message = error instanceof Error ? error.message : String(error);
            return `Error editing file: ${message}`;
        }
    },
};
