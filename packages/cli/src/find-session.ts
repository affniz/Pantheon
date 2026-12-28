import type { Session } from "@pantheon/shared";
import type { PantheonApiClient } from "./api-client.js";

/**
 * The session `--resume` means: the one used last (`true`), or the one with this id or
 * beginning of an id — `pantheon sessions list` shows the first 8 characters.
 * Undefined when there is none.
 * @throws when several sessions start with `wanted`
 */
export async function findSession(
    client: Pick<PantheonApiClient, "listSessions" | "getSession">,
    wanted: string | true,
): Promise<Session | undefined> {
    if (wanted === true) return (await client.listSessions({ limit: 1 }))[0];

    // A complete id also finds a session that is not among the 500 most recent
    if (wanted.length >= 36) {
        try {
            return await client.getSession(wanted);
        } catch (err) {
            if (err instanceof Error && err.message === "Session not found") return undefined;
            throw err;
        }
    }
    const matches = (await client.listSessions({ limit: 500, all: true })).filter((s) => s.id.startsWith(wanted.toLowerCase()));
    if (matches.length > 1) throw new Error(`${matches.length} sessions start with "${wanted}". Give more of the id.`);
    return matches[0];
}
