import * as fs from "node:fs";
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
            "Finds the FIRST occurrence of `targetContent` in the file and replaces it with `replacementContent`. " +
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
            },
            required: ["path", "targetContent", "replacementContent"],
        },
        safety: "destructive",
    },

    async execute(args: Record<string, unknown>, sandbox: Sandbox): Promise<string> {
        const filePath = args["path"];
        const targetContent = args["targetContent"];
        const replacementContent = args["replacementContent"];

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
                let original: string;
                try {
                    original = fs.readFileSync(resolved, "utf-8");
                } catch (readError) {
                    const message = readError instanceof Error ? readError.message : String(readError);
                    throw new EditNotApplied(`Error reading file: ${message}`);
                }

                // Check that targetContent is present
                const idx = original.indexOf(targetContent);
                if (idx === -1) {
                    throw new EditNotApplied(
                        `Error: targetContent not found in ${resolved}. ` +
                        `The string you provided does not exist verbatim in the file. ` +
                        `Use read_file to inspect the current contents and try again.`,
                    );
                }

                // Replace the first occurrence
                const edited =
                    original.slice(0, idx) +
                    replacementContent +
                    original.slice(idx + targetContent.length);

                fs.writeFileSync(resolved, edited, "utf-8");

                const oldLines = targetContent.split("\n").length;
                const newLines = replacementContent.split("\n").length;

                return (
                    `Successfully edited ${resolved}: ` +
                    `replaced ${oldLines} line(s) with ${newLines} line(s) at position ${idx}.`
                );
            });
        } catch (error) {
            if (error instanceof EditNotApplied) return error.message;
            const message = error instanceof Error ? error.message : String(error);
            return `Error editing file: ${message}`;
        }
    },
};
