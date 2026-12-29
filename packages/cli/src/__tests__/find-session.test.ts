import { describe, it, expect } from "vitest";
import type { Session } from "@pantheon/shared";
import { findSession } from "../find-session.js";

const session = (id: string) => ({ id, title: id }) as Session;
const A = session("aaaaaaaa-1111-4111-8111-111111111111");
const A2 = session("aaaaaaaa-2222-4222-8222-222222222222");
const B = session("bbbbbbbb-3333-4333-8333-333333333333");

/** Sessions in the order the server lists them: used last first */
const client = (sessions: Session[], failure?: string) => ({
    listSessions: async (opts?: { limit?: number }) => sessions.slice(0, opts?.limit),
    getSession: async (id: string) => {
        const found = sessions.find((s) => s.id === id);
        if (failure || !found) throw new Error(failure ?? "Session not found");
        return found;
    },
});

describe("findSession", () => {
    it("without an id: the first of the list, or none", async () => {
        expect(await findSession(client([B, A]), true)).toBe(B);
        expect(await findSession(client([]), true)).toBeUndefined();
    });

    it("finds a session by its id or by how the id starts", async () => {
        expect(await findSession(client([B, A]), A.id)).toBe(A);
        expect(await findSession(client([B, A]), "aaaaaaaa")).toBe(A);
        expect(await findSession(client([B, A]), "BBBB")).toBe(B);
        expect(await findSession(client([B, A]), "cccc")).toBeUndefined();
        expect(await findSession(client([B]), A.id)).toBeUndefined();
    });

    it("does not guess between several, nor take a failure for a missing session", async () => {
        await expect(findSession(client([A, A2]), "aaaa")).rejects.toThrow('2 sessions start with "aaaa"');
        await expect(findSession(client([A], "Authentication required"), A.id)).rejects.toThrow("Authentication required");
    });
});
