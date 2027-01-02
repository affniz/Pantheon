/**
 * Text that came from a model, made safe to show: characters that move the cursor, erase
 * the line or reverse the reading direction are spelled out, so that what is on screen is
 * what would run. Line breaks stay.
 */
export function visible(text: string): string {
    return text
        .replace(/\r\n/g, "\n")
        .replace(/\t/g, "    ")
        .replace(
            // C0 and C1 controls except \n, zero-width characters, line separators, bidi controls
            // eslint-disable-next-line no-control-regex
            /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g,
            (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
        );
}

/** A long value keeps this many lines at the start and at the end … */
const HEAD_LINES = 14;
const TAIL_LINES = 6;
/** … and this many characters, for text without line breaks. */
const HEAD_CHARS = 1200;
const TAIL_CHARS = 400;

/** The start and end of a long text, saying how much is left out in between. */
function shorten(text: string): string {
    const lines = text.split("\n");
    if (lines.length > HEAD_LINES + TAIL_LINES + 1) {
        const left = lines.length - HEAD_LINES - TAIL_LINES;
        return [
            shortenChars(lines.slice(0, HEAD_LINES).join("\n")),
            `[… ${left.toLocaleString("en-US")} more lines, not shown here …]`,
            shortenChars(lines.slice(-TAIL_LINES).join("\n")),
        ].join("\n");
    }
    return shortenChars(text);
}

function shortenChars(text: string): string {
    const left = text.length - HEAD_CHARS - TAIL_CHARS;
    if (left <= 0) return text;
    return `${text.slice(0, HEAD_CHARS)}\n[… ${left.toLocaleString("en-US")} more characters, not shown here …]\n${text.slice(-TAIL_CHARS)}`;
}

/**
 * Every argument of a tool call, for the person who has to approve it. A command is never
 * shortened: its end can matter more than its start. File contents and other long values
 * are, and say so.
 */
export function argsForApproval(args: Record<string, unknown>): Array<{ name: string; value: string }> {
    return Object.entries(args).map(([name, value]) => {
        const text = visible(typeof value === "string" ? value : JSON.stringify(value) ?? "");
        return { name: visible(name), value: name === "command" ? text : shorten(text) };
    });
}
