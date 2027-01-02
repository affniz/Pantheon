import crypto from "node:crypto";
import { eq, and, desc, count, like, lt, notLike } from "drizzle-orm";
import type { ChatMessage, Session } from "@pantheon/shared";
import { DbStore } from "../db/store.js";
import { TraceCollector } from "../tracing/collector.js";

/** How the id of an unsaved chat (`pantheon chat --no-save`) starts. */
export const UNSAVED_PREFIX = "unsaved-";

export class SessionManager extends DbStore {
    /**
     * Agent runs, plans and consensus runs can only be stored under an existing session,
     * and a turn reads some of them back. A turn of an unsaved chat therefore gets a row
     * while it runs; `delete` it afterwards, and everything stored under it goes too.
     * Nothing about the conversation is in the row itself.
     */
    async openUnsaved(id: string, userId?: string): Promise<void> {
        const { sessions } = this.t;
        const now = new Date().toISOString();
        await this.db
            .insert(sessions)
            // Archived sessions are never resumed or recalled
            .values({ id, title: "Unsaved chat", createdAt: now, updatedAt: now, isArchived: true, ...(userId ? { userId } : {}) })
            .onConflictDoNothing();
    }

    /** Remove what turns of unsaved chats left behind because the server was killed. */
    async purgeUnsaved(): Promise<void> {
        const { sessions } = this.t;
        // Another server on the same database may be in the middle of one: leave recent ones
        const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
        await this.db.delete(sessions).where(and(like(sessions.id, `${UNSAVED_PREFIX}%`), lt(sessions.createdAt, dayAgo)));
    }

    /** @param userId Owner of the session, when created by an authenticated user. */
    async create(title?: string, userId?: string): Promise<string> {
        const { sessions } = this.t;
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        await this.db.insert(sessions).values({
            id,
            title: title ?? "New Session",
            createdAt: now,
            updatedAt: now,
            isArchived: false,
            ...(userId ? { userId } : {}),
        });
        return id;
    }

    /**
     * True when `userId` may access the session: they own it, or it has no owner
     * (created before auth was enabled). Unknown sessions are never accessible.
     */
    async isAccessibleBy(id: string, userId: string): Promise<boolean> {
        const { sessions } = this.t;
        const [row] = await this.db.select({ userId: sessions.userId }).from(sessions).where(eq(sessions.id, id)).limit(1);
        return row !== undefined && (row.userId === null || row.userId === userId);
    }

    /** True when a session with this id exists (cheaper than `get`, no message count). */
    async exists(id: string): Promise<boolean> {
        const { sessions } = this.t;
        const rows = await this.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.id, id)).limit(1);
        return rows.length > 0;
    }

    async get(id: string): Promise<Session | undefined> {
        const { sessions, messages } = this.t;
        const [session] = await this.db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
        if (!session) return undefined;

        const [countResult] = await this.db
            .select({ count: count() })
            .from(messages)
            .where(eq(messages.sessionId, id));

        return {
            id: session.id,
            title: session.title,
            createdAt: session.createdAt,
            updatedAt: session.updatedAt,
            modelId: session.modelId ?? undefined,
            isArchived: session.isArchived,
            ...(session.userId ? { userId: session.userId } : {}),
            messageCount: Number(countResult?.count ?? 0),
        };
    }

    /**
     * Sessions, most recently used first.
     * @param options.userId Only sessions owned by this user.
     */
    async list(options?: { limit?: number; offset?: number; includeArchived?: boolean; userId?: string | undefined }): Promise<Session[]> {
        const { sessions, messages } = this.t;
        const limit = options?.limit ?? 50;
        const offset = options?.offset ?? 0;
        const includeArchived = options?.includeArchived ?? false;

        const rows = await this.db
            .select({
                id: sessions.id,
                title: sessions.title,
                createdAt: sessions.createdAt,
                updatedAt: sessions.updatedAt,
                modelId: sessions.modelId,
                isArchived: sessions.isArchived,
                userId: sessions.userId,
                messageCount: count(messages.id),
            })
            .from(sessions)
            .leftJoin(messages, eq(sessions.id, messages.sessionId))
            .where(and(
                notLike(sessions.id, `${UNSAVED_PREFIX}%`),
                includeArchived ? undefined : eq(sessions.isArchived, false),
                options?.userId ? eq(sessions.userId, options.userId) : undefined,
            ))
            .groupBy(sessions.id)
            // id is a tiebreaker so paging is deterministic when timestamps collide
            .orderBy(desc(sessions.updatedAt), desc(sessions.id))
            .limit(limit)
            .offset(offset);

        return rows.map((row) => ({
            id: row.id,
            title: row.title,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            modelId: row.modelId ?? undefined,
            isArchived: row.isArchived,
            ...(row.userId ? { userId: row.userId } : {}),
            messageCount: Number(row.messageCount),
        }));
    }

    async addMessage(sessionId: string, message: ChatMessage): Promise<void> {
        const { sessions, messages } = this.t;

        // Auto-generate title if it's the first user message and session has default title
        if (message.role === "user") {
            const [session] = await this.db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
            if (session && session.title === "New Session") {
                const newTitle = message.content.substring(0, 80).replace(/\n/g, " ") || "New Session";
                await this.updateTitle(sessionId, newTitle);
            }
        }

        await this.db.insert(messages).values({
            sessionId,
            role: message.role,
            content: message.content,
            toolCalls: message.toolCalls ? JSON.stringify(message.toolCalls) : null,
            toolCallId: message.toolCallId ?? null,
            createdAt: (message.timestamp || new Date()).toISOString(),
        });

        await this.touch(sessionId);
    }

    async getMessages(sessionId: string): Promise<ChatMessage[]> {
        const { messages } = this.t;
        const rows = await this.db
            .select()
            .from(messages)
            .where(eq(messages.sessionId, sessionId))
            .orderBy(messages.id);

        return rows.map((row) => {
            const msg: ChatMessage = {
                role: row.role as ChatMessage["role"],
                content: row.content,
                timestamp: new Date(row.createdAt),
            };
            if (row.toolCalls) {
                try {
                    msg.toolCalls = JSON.parse(row.toolCalls);
                } catch {
                    // A corrupt tool_calls blob must not make the whole session unreadable
                }
            }
            if (row.toolCallId) {
                msg.toolCallId = row.toolCallId;
            }
            return msg;
        });
    }

    async updateTitle(sessionId: string, title: string): Promise<void> {
        const { sessions } = this.t;
        await this.db
            .update(sessions)
            .set({ title, updatedAt: new Date().toISOString() })
            .where(eq(sessions.id, sessionId));
    }

    async touch(sessionId: string): Promise<void> {
        const { sessions } = this.t;
        await this.db
            .update(sessions)
            .set({ updatedAt: new Date().toISOString() })
            .where(eq(sessions.id, sessionId));
    }

    async archive(sessionId: string): Promise<void> {
        const { sessions } = this.t;
        await this.db
            .update(sessions)
            .set({ isArchived: true, updatedAt: new Date().toISOString() })
            .where(eq(sessions.id, sessionId));
    }

    /**
     * Delete a session and everything that quotes it. What it cost stays in the usage
     * statistics, without the text of its prompts.
     */
    async delete(sessionId: string): Promise<void> {
        const { sessions, usageRecords, spans } = this.t;
        // Neither goes with the session by itself: usage is kept, and traces have no foreign key
        await this.db.update(usageRecords).set({ promptPreview: "" }).where(eq(usageRecords.sessionId, sessionId));
        await TraceCollector.flush();
        await this.db.delete(spans).where(eq(spans.sessionId, sessionId));
        await this.db.delete(sessions).where(eq(sessions.id, sessionId));
    }

    async getLatest(): Promise<Session | undefined> {
        const { sessions } = this.t;
        const [row] = await this.db
            .select({ id: sessions.id })
            .from(sessions)
            .where(eq(sessions.isArchived, false))
            .orderBy(desc(sessions.updatedAt))
            .limit(1);

        if (!row) return undefined;
        return this.get(row.id);
    }
}
