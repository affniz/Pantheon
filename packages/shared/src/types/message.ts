import type { ToolCall } from "./tool.js";

export type MessageRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
    role: MessageRole;
    content: string;
    timestamp?: Date;
    /** Present when role === "assistant" and the LLM requests tool calls */
    toolCalls?: ToolCall[];
    /** Present when role === "tool" — the ID of the tool call this responds to */
    toolCallId?: string;
    /**
     * What a reasoning model thought before this assistant message. Kept for the rest of
     * the turn, because DeepSeek wants it back with every follow-up request; not stored.
     */
    reasoningContent?: string;
}