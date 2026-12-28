import { randomUUID } from "node:crypto";
import { UNSAVED_PREFIX, type SessionManager } from "@pantheon/core";
import type { ChatMessage } from "@pantheon/shared";

/** The oldest conversation is dropped beyond this many. */
const MAX_CONVERSATIONS = 200;

interface Conversation {
    userId: string | undefined;
    messages: ChatMessage[];
}

/**
 * The conversations of `pantheon chat --no-save`: kept in this process's memory, so that
 * they can go on from message to message, and nowhere else.
 */
class UnsavedChats implements Pick<SessionManager, "getMessages" | "addMessage"> {
    private conversations = new Map<string, Conversation>();

    begin(userId: string | undefined): string {
        const id = UNSAVED_PREFIX + randomUUID();
        this.conversations.set(id, { userId, messages: [] });
        if (this.conversations.size > MAX_CONVERSATIONS) this.conversations.delete(this.conversations.keys().next().value!);
        return id;
    }

    isAccessibleBy(id: string, userId: string | undefined): boolean {
        const conversation = this.conversations.get(id);
        if (!conversation || conversation.userId !== userId) return false;
        // Used last, dropped last
        this.conversations.delete(id);
        this.conversations.set(id, conversation);
        return true;
    }

    async getMessages(id: string): Promise<ChatMessage[]> {
        return [...(this.conversations.get(id)?.messages ?? [])];
    }

    async addMessage(id: string, message: ChatMessage): Promise<void> {
        this.conversations.get(id)?.messages.push(message);
    }
}

export const unsavedChats = new UnsavedChats();

export function isUnsaved(sessionId: string | undefined): boolean {
    return sessionId?.startsWith(UNSAVED_PREFIX) ?? false;
}
