import type { ChatMessage, ModelConfig, Session, UsageRecord, Span, Trace } from "@pantheon/shared";
import type { PermissionDecision } from "@pantheon/core";
import { getServerUrl } from "./server-manager.js";
import { resolveToken } from "./credentials.js";

export interface CostSummary {
    totalCalls: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCostUsd: number;
}

export interface ChatRequestOptions {
    sessionId?: string;
    prompt: string;
    model?: string;
    noTools?: boolean;
    workingDir?: string;
    /** "auto" (default) = orchestrate complex tasks; true = always; false = never */
    orchestrate?: boolean | "auto";
    /** Max sub-tasks for planner (budget control). 1-6. */
    maxSubTasks?: number;
    /** v0.8: Fan-out to multiple models and synthesize the best answer */
    consensus?: boolean;
    /** v0.8: Route through this A/B experiment ID */
    experimentId?: string;
    /** false: the server stores nothing of this conversation */
    save?: boolean;
}

/** Union of all SSE event payloads the chat endpoint can emit */
export type ChatSSEEvent =
    | { event: "routing"; data: { tier: string; selectedModelId: string; reason: string; confidence?: number } }
    | { event: "text"; data: { content: string } }
    | { event: "tool_call"; data: { id: string; name: string; arguments: Record<string, unknown>; safety: "safe" | "destructive" } }
    | { event: "tool_permission_required"; data: { toolCallId: string; toolName: string; args: Record<string, unknown>; safety: "safe" | "destructive" } }
    | { event: "tool_permission_expired"; data: { toolCallId: string; toolName: string; afterSeconds: number } }
    | { event: "tool_result"; data: { toolCallId: string; content: string; isError: boolean } }
    | { event: "done"; data: { sessionId: string; iterations: number; orchestrated?: boolean; planId?: string; consensus?: boolean } }
    | { event: "error"; data: { message: string; hint?: string; sessionNotFound?: boolean; sessionId?: string } }
    // v0.6 orchestration events
    | { event: "orchestration_start"; data: { type: string; planId: string; taskCount: number } }
    | { event: "agent_spawned"; data: { type: string; agent: Record<string, unknown> } }
    | { event: "agent_completed"; data: { type: string; agentId: string; result: string } }
    | { event: "agent_failed"; data: { type: string; agentId: string; error: string } }
    | { event: "plan_created"; data: { type: string; plan: Record<string, unknown> } }
    | { event: "review_result"; data: { type: string; approved: boolean; feedback: string; finalResponse: string } }
    | { event: "orchestration_done"; data: { type: string; planId: string; finalResponse: string } }
    // v0.9: compile/test verification after orchestration (round ≥ 1 follows a fix attempt)
    | { event: "verification"; data: { type: string; round: number; passed: boolean; ran?: boolean; summary: string; baselineFailing?: boolean } }
    // v0.7 additions
    | { event: "warning"; data: { message: string } }
    // v0.8 additions
    | { event: "consensus_model_start"; data: { modelId: string } }
    | { event: "consensus_model_done"; data: { modelId: string; latencyMs: number; error?: string } }
    | { event: "consensus_done"; data: { runId: string; responses: unknown[]; synthesizedContent: string; synthesisLatencyMs: number } }
    | { event: "model_fallback"; data: { from: string; to: string; reason: string } };


/**
 * Typed HTTP client for the Pantheon API server.
 * All CLI commands use this instead of importing @pantheon/core directly.
 */
export class PantheonApiClient {
    private baseUrl: string;
    private token: string | undefined;

    /**
     * @param baseUrl Defaults to the running server's address (which is not always
     *   :3000 — the CLI picks the next free port when 3000 is taken).
     * @param token   API token; defaults to PANTHEON_API_TOKEN or the saved credentials.
     */
    constructor(baseUrl: string = getServerUrl(), token?: string) {
        this.baseUrl = baseUrl.replace(/\/+$/, "");
        this.token = token ?? resolveToken(this.baseUrl);
    }

    /** Headers for every request: JSON body type (when sending one) and the bearer token. */
    private headers(json = false): Record<string, string> {
        return {
            ...(json ? { "Content-Type": "application/json" } : {}),
            ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        };
    }

    private async fail(res: Response): Promise<never> {
        const body = await res.json().catch(() => ({})) as { error?: string };
        if (res.status === 401) {
            throw new Error(
                (body.error ?? "Authentication required") +
                " — run `pantheon auth login` (or set PANTHEON_API_TOKEN).",
            );
        }
        throw new Error(body.error ?? `HTTP ${res.status}`);
    }

    private url(path: string): string {
        return `${this.baseUrl}${path}`;
    }

    private async get<T>(path: string, params?: Record<string, string | number | boolean>): Promise<T> {
        const url = new URL(this.url(path));
        if (params) {
            for (const [k, v] of Object.entries(params)) {
                url.searchParams.set(k, String(v));
            }
        }
        const res = await fetch(url.toString(), { headers: this.headers() });
        if (!res.ok) return this.fail(res);
        return res.json() as Promise<T>;
    }

    private async send<T>(method: "POST" | "PUT", path: string, body?: unknown): Promise<T> {
        const res = await fetch(this.url(path), {
            method,
            headers: this.headers(true),
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        if (!res.ok) return this.fail(res);
        return res.json() as Promise<T>;
    }

    private post<T>(path: string, body?: unknown): Promise<T> {
        return this.send<T>("POST", path, body);
    }

    private put<T>(path: string, body?: unknown): Promise<T> {
        return this.send<T>("PUT", path, body);
    }

    private async del<T>(path: string): Promise<T> {
        const res = await fetch(this.url(path), { method: "DELETE", headers: this.headers() });
        if (!res.ok) return this.fail(res);
        return res.json() as Promise<T>;
    }

    // ── Health ───────────────────────────────────────────────────────────────

    async health(): Promise<{ status: string; version: string }> {
        return this.get("/api/health");
    }

    // ── Sessions ─────────────────────────────────────────────────────────────

    async listSessions(opts?: { limit?: number; all?: boolean }): Promise<Session[]> {
        const result = await this.get<{ sessions: Session[] }>("/api/sessions", {
            ...(opts?.limit ? { limit: opts.limit } : {}),
            ...(opts?.all ? { all: true } : {}),
        });
        return result.sessions;
    }

    async getSession(id: string): Promise<Session> {
        const result = await this.get<{ session: Session }>(`/api/sessions/${id}`);
        return result.session;
    }

    async getSessionMessages(id: string): Promise<ChatMessage[]> {
        const result = await this.get<{ messages: ChatMessage[] }>(`/api/sessions/${id}/messages`);
        return result.messages;
    }

    async archiveSession(id: string): Promise<void> {
        await this.post(`/api/sessions/${id}/archive`);
    }

    async deleteSession(id: string): Promise<void> {
        await this.del(`/api/sessions/${id}`);
    }

    // ── Models ───────────────────────────────────────────────────────────────

    async listModels(): Promise<{ models: ModelConfig[]; defaultModel: string | null }> {
        return this.get("/api/models");
    }

    async setDefaultModel(id: string): Promise<void> {
        // The route is PUT; this used to POST and therefore always failed with 404.
        await this.put("/api/models/default", { id });
    }

    // ── Cost ─────────────────────────────────────────────────────────────────

    async getCostSummary(sessionId?: string): Promise<{ summary: CostSummary; byModel: Record<string, unknown> }> {
        return this.get("/api/cost", sessionId ? { sessionId } : undefined);
    }

    async getCostRecent(n = 10, sessionId?: string): Promise<UsageRecord[]> {
        const result = await this.get<{ records: UsageRecord[] }>("/api/cost/recent", { n, ...(sessionId ? { sessionId } : {}) });
        return result.records;
    }

    async resetCost(): Promise<void> {
        await this.del("/api/cost");
    }

    // ── Traces ───────────────────────────────────────────────────────────────

    async listTraces(limit = 20): Promise<Trace[]> {
        const result = await this.get<{ traces: Trace[] }>("/api/traces", { limit });
        return result.traces;
    }

    async getTrace(traceId: string): Promise<Span[]> {
        const result = await this.get<{ spans: Span[] }>(`/api/traces/${traceId}`);
        return result.spans;
    }

    async clearTraces(): Promise<void> {
        await this.del("/api/traces");
    }

    // ── Agents ───────────────────────────────────────────────────────────────

    async listAgents(opts?: { limit?: number; sessionId?: string }): Promise<any[]> {
        const result = await this.get<{ agents: any[] }>("/api/agents", {
            ...(opts?.limit ? { limit: opts.limit } : {}),
            ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        });
        return result.agents;
    }

    async getAgent(id: string): Promise<any> {
        const result = await this.get<{ agent: any }>(`/api/agents/${id}`);
        return result.agent;
    }

    async getAgentPlan(id: string): Promise<any> {
        const result = await this.get<{ plan: any }>(`/api/agents/${id}/plan`);
        return result.plan;
    }

    // ── Chat (SSE) ───────────────────────────────────────────────────────────

    /**
     * Opens a chat SSE stream and yields typed events.
     * The caller answers tool_permission_required events with respondToToolPermission().
     * Keep iterating meanwhile: other events can arrive before the answer, among them
     * tool_permission_expired, after which an answer is no longer accepted.
     * @param signal Aborting it closes the connection, which also ends the turn on the server.
     */
    async *chat(opts: ChatRequestOptions, signal?: AbortSignal): AsyncGenerator<ChatSSEEvent> {
        const res = await fetch(this.url("/api/chat"), {
            method: "POST",
            headers: this.headers(true),
            body: JSON.stringify(opts),
            ...(signal ? { signal } : {}),
        });

        if (!res.ok || !res.body) return this.fail(res);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        // Declared outside the read loop: an "event:" line and its "data:" line can
        // arrive in different network chunks, and resetting this per chunk dropped
        // such events.
        let currentEvent = "";

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? ""; // Keep the incomplete last line

            for (const line of lines) {
                if (line.startsWith("event: ")) {
                    currentEvent = line.slice(7).trim();
                } else if (line.startsWith("data: ") && currentEvent) {
                    const data = JSON.parse(line.slice(6));
                    yield { event: currentEvent, data } as ChatSSEEvent;
                    currentEvent = "";
                }
            }
        }
    }

    /** Send a tool permission decision mid-turn. */
    async respondToToolPermission(toolCallId: string, decision: PermissionDecision): Promise<void> {
        await this.post("/api/chat/respond", { toolCallId, decision });
    }
}
