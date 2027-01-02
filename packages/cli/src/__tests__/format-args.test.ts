import { describe, it, expect } from "vitest";
import { argsForApproval, visible } from "../ui/format-args.js";

const shown = (args: Record<string, unknown>) => argsForApproval(args).map(({ name, value }) => `${name}=${value}`).join("\n");

describe("argsForApproval", () => {
    it("never shortens a command", () => {
        const command = `${"npm run build && ".repeat(400)}node scripts/deploy.js --force`;
        expect(shown({ command })).toBe(`command=${command}`);
    });

    it("shows every argument, not only the first", () => {
        expect(shown({ path: "a.ts", targetContent: "x", replacementContent: "y", options: { force: true } }))
            .toBe('path=a.ts\ntargetContent=x\nreplacementContent=y\noptions={"force":true}');
    });

    it("shows the start and end of a long file, and says what is missing", () => {
        const content = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join("\n");
        const text = shown({ path: "a.ts", content });
        expect(text).toContain("line 14\n[… 80 more lines, not shown here …]\nline 95");
        expect(text).toMatch(/line 100$/);
    });

    it("does the same for text without line breaks", () => {
        const text = shown({ content: "a".repeat(5000) + "END" });
        expect(text).toContain("[… 3,403 more characters, not shown here …]");
        expect(text).toMatch(/END$/);
    });
});

describe("visible", () => {
    it("spells out characters that could hide part of a command", () => {
        // Erase the line, go back to its start, reverse the reading direction
        expect(visible("rm -rf src\u001b[2K\rls")).toBe("rm -rf src\\u001b[2K\\u000dls");
        expect(visible("a\u202eb\u200bc")).toBe("a\\u202eb\\u200bc");
    });

    it("leaves ordinary text alone", () => {
        expect(visible("grüße 日本 🎉\nsecond\tline\r\nthird")).toBe("grüße 日本 🎉\nsecond    line\nthird");
    });
});
