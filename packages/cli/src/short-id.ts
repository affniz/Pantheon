import { findSession } from "./find-session.js";
import type { PantheonApiClient } from "./api-client.js";

/** Length of a complete id (a UUID). Lists show the first 8 characters. */
const FULL_ID_LENGTH = 36;

/**
 * The complete id for `wanted`, which may be just its beginning. `ids` gives the ones a
 * list can show, and is asked only when `wanted` is not complete already.
 * @throws when none, or several, start with it
 */
export async function completeId(kind: string, wanted: string, ids: () => Promise<string[]>): Promise<string> {
    if (wanted.length >= FULL_ID_LENGTH) return wanted;
    const matches = (await ids()).filter((id) => id.startsWith(wanted.toLowerCase()));
    if (matches.length === 0) throw new Error(`No ${kind} "${wanted}".`);
    if (matches.length > 1) throw new Error(`${matches.length} ${kind}s start with "${wanted}". Give more of the id.`);
    return matches[0]!;
}

/** `completeId` for sessions, archived ones included. */
export async function completeSessionId(client: Pick<PantheonApiClient, "listSessions" | "getSession">, wanted: string): Promise<string> {
    if (wanted.length >= FULL_ID_LENGTH) return wanted;
    const session = await findSession(client, wanted);
    if (!session) throw new Error(`No session "${wanted}". See \`pantheon sessions list --all\`.`);
    return session.id;
}
