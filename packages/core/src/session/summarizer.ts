import { eq, ne, and, or, desc, inArray, isNull, lt } from "drizzle-orm";
import type { ChatMessage } from "@pantheon/shared";
import type { Gateway } from "../gateway/gateway.js";
import type { PantheonDatabase } from "../db/client.js";
import { DbStore } from "../db/store.js";

const SUMMARY_PROMPT = `Summarize this conversation in 2-3 sentences. Focus on what was discussed and what was accomplished. Be concise and specific.`;

const UPDATE_PROMPT = `Below is the summary of a conversation so far, followed by what was said since. Write a new summary of the whole conversation in 2-3 sentences. Focus on what was discussed and what was accomplished; keep what still matters from the earlier summary. Be concise and specific.`;

/** A summary is renewed once this many messages (about two exchanges) have been added. */
const MESSAGES_PER_UPDATE = 4;

export class SessionSummarizer extends DbStore {
    private gateway: Gateway;
    private modelId: string;

    constructor(gateway: Gateway, modelId: string, db?: PantheonDatabase) {
        super(db);
        this.gateway = gateway;
        this.modelId = modelId;
    }

    /** @param previous Summary of what came before `msgs`, to be carried over into the new one. */
    async summarize(msgs: ChatMessage[], previous?: string): Promise<string> {
        const conversationText = spoken(msgs)
            .map(m => `${m.role}: ${m.content}`)
            .join('\n');

        const summaryMessages: ChatMessage[] = previous === undefined
            ? [
                { role: 'system', content: SUMMARY_PROMPT },
                { role: 'user', content: conversationText },
            ]
            : [
                { role: 'system', content: UPDATE_PROMPT },
                { role: 'user', content: `Summary so far:\n${previous}\n\nSaid since:\n${conversationText}` },
            ];

        const { message } = await this.gateway.complete(summaryMessages, this.modelId);
        return message.content;
    }

    /**
     * Bring the session's summary up to date with `msgs`, its messages so far. Meant to be
     * called after every turn: the model is only asked when there is no summary yet, or
     * enough was said since. An update is given the old summary and the new messages, so
     * its cost does not grow with the conversation.
     *
     * `created_at` holds the time of the last message the summary covers.
     */
    async saveForSession(sessionId: string, msgs: ChatMessage[]): Promise<void> {
        const { sessionSummaries } = this.t;
        const existing = await this.getRow(sessionId);
        const added = existing
            ? spoken(msgs).filter(m => m.timestamp && m.timestamp.toISOString() > existing.createdAt)
            : msgs;
        if (existing && added.length < MESSAGES_PER_UPDATE) return;

        const createdAt = (added.at(-1)?.timestamp ?? new Date()).toISOString();
        const summary = await this.summarize(added, existing?.summary);
        // Summarisations run in the background, so one started a turn earlier can finish
        // later. Whichever covers more of the conversation is kept.
        await this.db
            .insert(sessionSummaries)
            .values({ sessionId, summary, createdAt })
            .onConflictDoUpdate({
                target: sessionSummaries.sessionId,
                set: { summary, createdAt },
                setWhere: lt(sessionSummaries.createdAt, createdAt),
            });
    }

    async getSummary(sessionId: string): Promise<string | undefined> {
        return (await this.getRow(sessionId))?.summary;
    }

    private async getRow(sessionId: string): Promise<{ summary: string; createdAt: string } | undefined> {
        const { sessionSummaries } = this.t;
        const [row] = await this.db
            .select({ summary: sessionSummaries.summary, createdAt: sessionSummaries.createdAt })
            .from(sessionSummaries)
            .where(eq(sessionSummaries.sessionId, sessionId))
            .limit(1);
        return row;
    }

    /**
     * Restricts a query on `sessions` to those `userId` may recall: their own, and
     * ownerless ones from before auth was enabled — the same rule as
     * SessionManager.isAccessibleBy and semantic memory. No user = no restriction.
     */
    private visibleTo(userId: string | undefined) {
        const { sessions } = this.t;
        return userId ? or(eq(sessions.userId, userId), isNull(sessions.userId)) : undefined;
    }

    /**
     * @param userId Only summaries of sessions this user may recall.
     * @param project Only sessions of this project, and older ones that do not say theirs.
     */
    async getRecentSummaries(limit = 5, userId?: string, project?: string): Promise<Array<{ sessionId: string; title: string; summary: string; createdAt: string }>> {
        const { sessionSummaries, sessions } = this.t;
        // Join session_summaries with sessions to get title
        const rows = await this.db
            .select({
                sessionId: sessionSummaries.sessionId,
                title: sessions.title,
                summary: sessionSummaries.summary,
                createdAt: sessionSummaries.createdAt,
            })
            .from(sessionSummaries)
            .innerJoin(sessions, eq(sessionSummaries.sessionId, sessions.id))
            .where(and(this.visibleTo(userId), project ? or(eq(sessions.project, project), isNull(sessions.project)) : undefined))
            .orderBy(desc(sessionSummaries.createdAt))
            .limit(limit);

        return rows.map(r => ({
            sessionId: r.sessionId,
            title: r.title ?? "Untitled",
            summary: r.summary,
            createdAt: r.createdAt,
        }));
    }

    /**
     * Builds the episodic memory context string for injection into the current session's system prompt.
     *
     * Strategy:
     * - Most recent past session → inject its last N raw user+assistant messages (precise context)
     * - Older sessions → inject their LLM-generated summaries (compact history)
     *
     * @param currentSessionId - The current active session (excluded from results)
     * @param options.recentMessageCount - Number of raw messages from the most recent session. Default: 10.
     * @param options.summaryLimit - Max older sessions to summarize. Default: 4.
     * @param options.userId - Only recall sessions this user may see. Pass it whenever auth is required.
     * @param options.project - Only recall sessions of this project (see projectRootOf): what was last
     *   said about another one would only mislead.
     */
    async getEpisodicMemoryContext(
        currentSessionId: string,
        options?: { recentMessageCount?: number; summaryLimit?: number; userId?: string | undefined; project?: string | undefined }
    ): Promise<string> {
        const { sessions, messages } = this.t;
        const recentMessageCount = options?.recentMessageCount ?? 10;
        const summaryLimit = options?.summaryLimit ?? 4;

        const parts: string[] = [];

        // ── 1. Find most recent past session ──────────────────────────────────
        const [lastSession] = await this.db
            .select()
            .from(sessions)
            .where(and(
                eq(sessions.isArchived, false),
                ne(sessions.id, currentSessionId),
                this.visibleTo(options?.userId),
                options?.project ? eq(sessions.project, options.project) : undefined,
            ))
            .orderBy(desc(sessions.updatedAt))
            .limit(1);

        if (lastSession) {
            // Newest-first with a LIMIT, then reversed — avoids loading a long
            // session's entire history just to keep its last few messages.
            const rawMsgs = (await this.db
                .select()
                .from(messages)
                .where(and(eq(messages.sessionId, lastSession.id), inArray(messages.role, ["user", "assistant"])))
                .orderBy(desc(messages.id))
                .limit(recentMessageCount))
                .reverse();

            if (rawMsgs.length > 0) {
                const lines = rawMsgs.map(m => `${m.role}: ${m.content.slice(0, 500)}`);
                parts.push(
                    `## Recent context (last session — "${lastSession.title}")\n${lines.join("\n")}`
                );
            }
        }

        // ── 2. Older session summaries ─────────────────────────────────────────
        // +2: the current session and the "last session" above may both have summaries.
        const allSummaries = await this.getRecentSummaries(summaryLimit + 2, options?.userId, options?.project);
        const olderSummaries = allSummaries.filter(
            s => s.sessionId !== currentSessionId && s.sessionId !== lastSession?.id,
        );

        const cappedOlder = olderSummaries.slice(0, summaryLimit);

        if (cappedOlder.length > 0) {
            const lines = cappedOlder.map(s => `- [${s.createdAt.slice(0, 10)}] "${s.title}" — ${s.summary}`);
            parts.push(`## Past sessions (summaries)\n${lines.join("\n")}`);
        }

        return parts.join("\n\n");
    }
}

/** What was said, without system prompts, tool output and turns that only called tools. */
function spoken(msgs: ChatMessage[]): ChatMessage[] {
    return msgs.filter(m => (m.role === 'user' || m.role === 'assistant') && m.content.trim() !== '');
}
