/**
 * The most a single tool call may return, in characters (~12,000 tokens). Above what the
 * built-in tools allow themselves, so it concerns plugins and MCP servers.
 */
export const MAX_TOOL_OUTPUT = 60_000;
/** Part of it kept from the end, where logs and reports tend to have their conclusion. */
const TAIL = 10_000;

/** `output`, or its start and end with a note in between that says what is missing. */
export function limitToolOutput(output: string, max = MAX_TOOL_OUTPUT): string {
    if (output.length <= max) return output;
    const tail = Math.min(TAIL, Math.floor(max / 4));
    const head = max - tail;
    return (
        output.slice(0, head) +
        `\n\n[… ${(output.length - max).toLocaleString("en-US")} of ${output.length.toLocaleString("en-US")} characters left out: the result is too large. ` +
        "Ask for less at a time if you need the rest. …]\n\n" +
        output.slice(-tail)
    );
}
