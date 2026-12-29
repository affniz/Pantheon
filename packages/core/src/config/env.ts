import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The Pantheon checkout this code runs from: packages/core/{src,dist}/config → four levels up. */
const PANTHEON_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** Pantheon's own `.env`, next to its docker-compose.yml, which reads the same file. */
export function envFilePath(root = PANTHEON_ROOT): string {
    return path.join(root, ".env");
}

/**
 * Load Pantheon's `.env`. Variables that are already set win.
 *
 * Not the one in the current directory: that belongs to whichever project the user is
 * working on, and its DATABASE_URL, for one, would have Pantheon create its tables in
 * the project's database.
 */
export function loadPantheonEnv(root?: string): void {
    const file = envFilePath(root);
    if (fs.existsSync(file)) process.loadEnvFile(file);
}
