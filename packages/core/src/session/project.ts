import * as fs from "node:fs";
import * as path from "node:path";

/**
 * What identifies the project a directory belongs to: the root of its git repository, or
 * the directory itself outside of one. So a chat started in `src/` is about the same
 * project as one started at the top.
 */
export function projectRootOf(directory: string): string {
    for (let dir = directory; ; dir = path.dirname(dir)) {
        if (fs.existsSync(path.join(dir, ".git"))) return dir;
        if (path.dirname(dir) === dir) return directory;
    }
}
