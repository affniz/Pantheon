import type {
    ChatMessage,
    RoutingDecision,
    ToolCall,
    ToolResult,
    AgentRole,
} from "@pantheon/shared";
import type { Gateway } from "../gateway/gateway.js";
import type { ToolRegistry } from "../tools/tool-registry.js";
import type { Sandbox } from "../sandbox/sandbox.js";
import { PermissionUnansweredError, type PermissionManager } from "../sandbox/permission-manager.js";
import { createHash } from "node:crypto";
import { permanentFailure } from "../gateway/errors.js";
import { CUT_OFF_NOTE } from "../gateway/gateway.js";
import { Tracer } from "../tracing/tracer.js";
import { limitToolOutput } from "../tools/limit-output.js";

/** Source files whose changes can alter the repo map (it indexes exported TS/JS symbols). */
const REPO_MAP_SOURCE = /\.(tsx?|jsx?|mts|cts|mjs|cjs)$/i;

/** Marks a tool result whose content was dropped to keep the context within bounds. */
const PRUNED = "[Context pruned]";

/** Short, stable identifier for a system prompt — recorded on traces for A/B attribution. */
export function hashPrompt(prompt: string): string {
    return createHash("sha256").update(prompt).digest("hex").slice(0, 12);
}

const BASE_SYSTEM_PROMPT = `You are Pantheon, an AI assistant with access to tools for interacting with the local filesystem and shell.

When you need to read files, write files, list directories, or run commands, use the available tools.
Always prefer tools over guessing — if the user asks about a file, read it first.
When using tools, explain what you're doing and why.

IMPORTANT — tool discipline:
- ONLY call tools from the list provided in this conversation. NEVER invent or guess tool names.
- If a tool call is denied by the user, respect their decision immediately. Do NOT attempt alternative tools or shell workarounds to access the same resource — instead, ask the user what they would like you to do.
- If you cannot complete a task with the available tools, say so clearly rather than trying unlisted tools.
- File paths are relative to the project root unless specified as absolute.
- Keep tool output concise — summarize large outputs instead of repeating them verbatim.

IMPORTANT — file editing discipline:
- To MODIFY an existing file: use \`edit_file\` with the exact targetContent to replace. Never rewrite the full file just to change a few lines.
- To CREATE a new file: use \`write_file\`.
- Always read a file with \`read_file\` before editing it if you are not 100% certain of its current content.

IMPORTANT — codebase search discipline:
- Use the \`grep\` tool to search for symbols, patterns, or text across files. It is auto-approved and fast.
- Avoid using \`shell\` with grep/find for codebase searches — the \`grep\` tool is purpose-built and does not require a permission prompt.`;


export interface AgentConfig {
    /** Maximum tool-call iterations per turn. Default: 10 */
    maxIterations: number;
    /** System prompt prepended to all conversations. Supplements (not replaces) the default. */
    systemPrompt?: string;
    /** Filesystem/shell sandbox */
    sandbox: Sandbox;
    /** Two-tier permission enforcement */
    permissionManager: PermissionManager;
    /** Called when the agent requests a tool call (for UI rendering) */
    onToolCall?: (call: ToolCall, safety: "safe" | "destructive") => void;
    /** Called when a tool returns a result (for UI rendering) */
    onToolResult?: (result: ToolResult) => void;
    /**
     * Receives the assistant's text as it is generated — both the commentary it
     * writes before calling tools and the final answer. When set, every character
     * of `AgentTurnResult.response` is guaranteed to have passed through here, so a
     * caller that streams must not send the response again afterwards.
     */
    onText?: (delta: string) => void;
    /**
     * Optional traceId to associate this agent turn with an existing trace.
     * If provided, spans from this turn are recorded under that traceId.
     */
    traceId?: string;
    /**
     * Optional sessionId to attach to spans for cross-referencing with sessions.
     */
    sessionId?: string;
    /** Unique identifier for this agent instance (for multi-agent tracing) */
    agentId?: string;
    /** Role this agent plays in the orchestration graph */
    agentRole?: AgentRole;
    /**
     * If set, the agent joins this existing trace context instead of creating
     * a new trace. Used by sub-agents so their spans appear as children of the
     * orchestrator's trace.
     */
    joinTrace?: boolean;
    /**
     * Pre-built codebase symbol map produced by buildRepoMap().
     * When provided, injected into the system prompt as a `## Codebase Map` section
     * so the agent starts every session with structural awareness of the codebase.
     */
    repoMap?: string;
    /**
     * Rebuilds the repo map. When provided, the runtime calls it after any iteration
     * in which the agent created or edited a source file, and swaps the fresh map
     * into the system prompt — so symbols added mid-turn are visible to later steps
     * instead of only after the next request.
     */
    refreshRepoMap?: () => Promise<string>;
    /**
     * Maximum total character count of all messages in workingMessages before
     * mid-turn pruning is triggered. When exceeded, the oldest tool-result
     * messages are compressed into a single summary via an LLM call.
     * Default: 80,000 characters (~20,000 tokens for typical code content).
     */
    maxContextChars?: number;
    /**
     * Aborting it ends the turn: no further model calls or tools are started (a tool
     * that is already running finishes), and `run()` rejects with TurnInterruptedError.
     */
    signal?: AbortSignal;
}

/** Thrown by `run()` when its signal was aborted. Carries what the turn had done by then. */
export class TurnInterruptedError extends Error {
    /** Like AgentTurnResult.messages, without a final answer. Every tool call has its result. */
    readonly messages: ChatMessage[];

    constructor(reason: unknown, messages: ChatMessage[]) {
        super(reason instanceof Error ? reason.message : "The turn was stopped.", { cause: reason });
        this.name = "TurnInterruptedError";
        this.messages = messages;
    }
}

/**
 * Thrown by `run()` when something failed after the turn had done work. Says what failed in
 * the words of the original error (its `cause`), and carries what was done by then.
 */
export class TurnFailedError extends Error {
    /** Like AgentTurnResult.messages, without a final answer. Every tool call has its result. */
    readonly messages: ChatMessage[];

    constructor(cause: unknown, messages: ChatMessage[]) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
        this.name = "TurnFailedError";
        this.messages = messages;
    }
}

const NOT_RUN = "Not run: the turn was stopped before this tool call.";

/** `messages` with a result for every tool call, as providers demand of a conversation. */
function withAllResults(messages: ChatMessage[]): ChatMessage[] {
    const answered = new Set(messages.map((m) => m.toolCallId));
    const open = messages.flatMap((m) => m.toolCalls ?? []).filter((call) => !answered.has(call.id));
    return [
        ...messages,
        ...open.map((call): ChatMessage => ({ role: "tool", content: NOT_FINISHED, toolCallId: call.id, timestamp: new Date() })),
    ];
}
const NOT_FINISHED = "No result: the turn failed during or before this tool call.";

export interface AgentTurnResult {
    /** The final assistant text response */
    response: string;
    /** All tool calls made during this turn */
    toolCalls: ToolCall[];
    /** All tool results received during this turn */
    toolResults: ToolResult[];
    /** The routing decision used (may differ from the initial decision if escalated) */
    decision: RoutingDecision;
    /** Number of loop iterations used */
    iterations: number;
    /** Whether the model was escalated mid-turn due to repeated errors */
    escalated: boolean;
    /** Token usage summed across every LLM call made during this turn */
    usage: { inputTokens: number; outputTokens: number };
    /**
     * Everything this turn added to the conversation, in order: assistant messages
     * with their tool calls, the tool results, and the final assistant message.
     * Persist these (not just `response`) so a follow-up turn can see what the
     * agent read and did.
     */
    messages: ChatMessage[];
}

export interface AgentRunOptions {
    /**
     * A routing decision that was already resolved by the caller (e.g. the chat
     * route classifies once to decide on orchestration). When provided, the
     * runtime uses it instead of calling the classifier again, which avoids a
     * second LLM round-trip and keeps the model consistent with what was reported.
     */
    decision?: RoutingDecision;
}

/**
 * ReAct-style agent runtime.
 *
 * Orchestrates the observe→think→act loop:
 * 1. Send messages + tool definitions to LLM
 * 2. If LLM returns tool_calls → check permissions → execute → append results → loop
 * 3. If LLM returns text (no tool_calls) → return final response
 * 4. If max iterations reached → force a text response
 */
export class AgentRuntime {
    private gateway: Gateway;
    private toolRegistry: ToolRegistry;
    private config: AgentConfig;

    constructor(
        gateway: Gateway,
        toolRegistry: ToolRegistry,
        config: AgentConfig
    ) {
        this.gateway = gateway;
        this.toolRegistry = toolRegistry;
        this.config = config;
    }

    /**
     * Run a single agent turn. Handles the full ReAct loop.
     * Wraps the entire turn in an "agent.turn" span; each tool execution
     * gets a child "tool.<name>" span.
     */
    async run(
        messages: ChatMessage[],
        modelId?: string,
        options: AgentRunOptions = {}
    ): Promise<AgentTurnResult> {
        let systemPromptHash = "";
        let repoMapRefreshes = 0;
        const signal = this.config.signal;
        /** Messages produced during this turn (returned as AgentTurnResult.messages). */
        const transcript: ChatMessage[] = [];

        const runFn = async (): Promise<AgentTurnResult> => {
            // Resolve routing once for the entire turn (or reuse the caller's decision)
            const decision = options.decision ?? await this.gateway.resolveRouting(messages, modelId);

            const usage = { inputTokens: 0, outputTokens: 0 };
            const complete = async (
                msgs: ChatMessage[],
                model: string,
                tools?: ReturnType<ToolRegistry["toOpenAITools"]>,
            ) => {
                const result = await this.gateway.complete(msgs, model, tools);
                usage.inputTokens += result.usage?.inputTokens ?? 0;
                usage.outputTokens += result.usage?.outputTokens ?? 0;
                return result;
            };

            // Like complete(), but the assistant's text is forwarded to onText as it
            // arrives. If the gateway produced the message without streaming (a mock,
            // or a provider fallback), the text is forwarded in one piece instead, so
            // onText always sees the whole message exactly once.
            let textEmitted = false; // anything sent to onText so far this turn
            const completeLive = async (
                msgs: ChatMessage[],
                model: string,
                tools?: ReturnType<ToolRegistry["toOpenAITools"]>,
            ) => {
                const onText = this.config.onText;
                if (!onText) return complete(msgs, model, tools);

                let streamed = "";
                const result = await this.gateway.complete(msgs, model, tools, {
                    onToken: (delta) => {
                        // Separate this message from text of an earlier iteration
                        if (streamed === "" && textEmitted) onText("\n\n");
                        streamed += delta;
                        textEmitted = true;
                        onText(delta);
                    },
                });
                usage.inputTokens += result.usage?.inputTokens ?? 0;
                usage.outputTokens += result.usage?.outputTokens ?? 0;

                const content = result.message.content ?? "";
                if (streamed === "" && content !== "") {
                    if (textEmitted) onText("\n\n");
                    textEmitted = true;
                    onText(content);
                }
                if (result.cutOff && !result.message.toolCalls?.length) onText(CUT_OFF_NOTE);
                return result;
            };

            const finish = (response: string, extra: Omit<AgentTurnResult, "response" | "messages" | "usage" | "toolCalls" | "toolResults">): AgentTurnResult => {
                transcript.push({ role: "assistant", content: response, timestamp: new Date() });
                return { response, toolCalls: allToolCalls, toolResults: allToolResults, usage, messages: transcript, ...extra };
            };

            const systemPromptBase = this.config.systemPrompt
                ? `${BASE_SYSTEM_PROMPT}\n\n${this.config.systemPrompt}`
                : BASE_SYSTEM_PROMPT;

            // Append the codebase repo map if provided (built at session start,
            // refreshed below whenever the agent changes a source file)
            const withRepoMap = (map: string | undefined) =>
                map ? `${systemPromptBase}\n\n## Codebase Map\n${map}` : systemPromptBase;
            const systemPrompt = withRepoMap(this.config.repoMap);
            // Hash of the instructions only: the repo map changes with every edit and
            // would make otherwise-identical prompt versions look different.
            systemPromptHash = hashPrompt(systemPromptBase);

            // Build the working message list with system prompt
            const workingMessages: ChatMessage[] = [
                { role: "system", content: systemPrompt },
                ...messages,
            ];

            const allToolCalls: ToolCall[] = [];
            const allToolResults: ToolResult[] = [];
            const tools = this.toolRegistry.toOpenAITools();

            let iterations = 0;
            let errorIterations = 0; // consecutive iterations ending in tool errors/denials
            const ESCALATION_THRESHOLD = 3; // escalate after this many error iterations
            let escalated = false;
            let currentDecision = decision; // may be updated mid-turn on escalation
            let repoMapDirty = false; // a source file was written since the map was built

            const MAX_CONTEXT_CHARS = this.config.maxContextChars ?? 80_000;

            while (iterations < this.config.maxIterations) {
                signal?.throwIfAborted();
                iterations++;

                // ── Context window pruning ─────────────────────────────────────────
                // Guard against hitting model context limits silently on long turns.
                // When workingMessages exceeds maxContextChars, the oldest tool results
                // are replaced by a summary from the fast model. The messages themselves
                // stay: providers reject a conversation in which a tool call has no result.
                const totalChars = workingMessages.reduce(
                    (sum, m) => sum + (m.content?.length ?? 0),
                    0,
                );
                if (totalChars > MAX_CONTEXT_CHARS) {
                    // Skipped: the first 3 messages (system prompt + initial user message +
                    // first assistant reply), results already pruned or too small to matter,
                    // and the results of the latest step, which the model has yet to read.
                    const PRESERVE_HEAD = 3;
                    const lastStep = workingMessages.map((m) => m.role).lastIndexOf("assistant");
                    const pruneTargets = workingMessages
                        .map((m, i) => ({ m, i }))
                        .filter(({ m, i }) =>
                            i >= PRESERVE_HEAD && i < lastStep &&
                            m.role === "tool" && m.content.length > 200 && !m.content.startsWith(PRUNED));

                    if (pruneTargets.length > 0) {
                        // Collect the oldest half for compression
                        const toCompress = pruneTargets.slice(0, Math.max(1, Math.floor(pruneTargets.length / 2)));

                        // Cap the input to the summary call, giving every result a share of it
                        const share = Math.floor(8_000 / toCompress.length);
                        const combinedContent = toCompress
                            .map(({ m }) => m.content.slice(0, share))
                            .join("\n---\n");

                        let summary: string;
                        try {
                            const summaryResp = await complete(
                                [
                                    {
                                        role: "system",
                                        content:
                                            "You are a summarizer. Condense the following tool results " +
                                            "into 1-3 sentences preserving key facts (file paths, errors, values). " +
                                            "Be extremely concise.",
                                    },
                                    { role: "user", content: combinedContent },
                                ],
                                // The general-tier model: fast and cheap is what a summary needs
                                this.gateway.getRoutingConfig().tiers.general,
                            );
                            summary = `${PRUNED} ${summaryResp.message.content}`;
                        } catch {
                            summary = `${PRUNED} Output too large to retain; call the tool again if you need it.`;
                        }

                        toCompress.forEach(({ m, i }, k) => {
                            workingMessages[i] = {
                                ...m,
                                content: k === 0 ? summary : `${PRUNED} Covered by the summary in the first pruned result.`,
                            };
                        });
                        process.stderr.write(
                            `[agent] context pruned: compressed ${toCompress.length} tool results (total was ${totalChars} chars)\n`,
                        );
                    }
                }
                // ──────────────────────────────────────────────────────────────────

                // Mid-turn escalation: if repeated errors, re-route to the complex tier
                if (!escalated && errorIterations >= ESCALATION_THRESHOLD) {
                    try {
                        // Only escalate if the complex tier gives us a different (better) model
                        const complexModelId = this.gateway.getRoutingConfig().tiers.complex;
                        if (complexModelId && complexModelId !== currentDecision.selectedModelId) {
                            currentDecision = {
                                tier: "complex",
                                selectedModelId: complexModelId,
                                reason: `auto-escalated after ${errorIterations} error iterations`,
                            };
                            escalated = true;
                            process.stderr.write(
                                `[agent] escalating to ${complexModelId} after ${errorIterations} error iterations\n`
                            );
                        }
                    } catch {
                        // If escalation routing fails, continue with current model
                    }
                    errorIterations = 0; // reset counter after escalation attempt
                }

                // Send to LLM with tool definitions
                let message: ChatMessage;
                let cutOff: boolean;
                try {
                    const result = await completeLive(
                        workingMessages,
                        currentDecision.selectedModelId,
                        tools.length > 0 ? tools : undefined
                    );
                    message = result.message;
                    cutOff = result.cutOff ?? false;
                } catch (apiError) {
                    // Nothing done yet, or a failure the next request will hit as well (no
                    // credit, bad key, …): report it instead of asking the model again.
                    const nothingToReport = transcript.length === 0 && !textEmitted;
                    if (nothingToReport || permanentFailure(apiError)) throw apiError;

                    // Work was done before the model call failed. Ask once, without tools,
                    // for an account of it. This has to be a user message: a tool message
                    // that answers no tool call is itself rejected by the provider.
                    const errMsg = apiError instanceof Error ? apiError.message : String(apiError);
                    workingMessages.push({
                        role: "user",
                        content:
                            `[Automatic message] The last model request failed (${errMsg.slice(0, 500)}), so the turn has to end here. ` +
                            "Without calling any more tools, say that the task was interrupted by an error, what was completed so far, and what is left to do.",
                    });
                    let account: string;
                    try {
                        const result = await completeLive(workingMessages, currentDecision.selectedModelId);
                        account = result.message.content + (result.cutOff ? CUT_OFF_NOTE : "");
                    } catch {
                        throw apiError; // the original failure is the one worth reporting
                    }
                    return finish(account, { decision: currentDecision, iterations, escalated });
                }

                // If no tool calls → this is the final response
                if (!message.toolCalls || message.toolCalls.length === 0) {
                    return finish(message.content + (cutOff ? CUT_OFF_NOTE : ""), { decision: currentDecision, iterations, escalated });
                }

                // LLM wants to call tools — add the assistant message to history
                workingMessages.push(message);
                transcript.push({ ...message, timestamp: new Date() });

                // Track whether this iteration produced any errors
                let iterationHadErrors = false;

                // Execute each tool call
                for (const toolCall of message.toolCalls) {
                    allToolCalls.push(toolCall);

                    const tool = this.toolRegistry.get(toolCall.name);
                    if (!tool || toolCall.argumentsError) {
                        // Cannot be run — tell the LLM why
                        const result: ToolResult = {
                            toolCallId: toolCall.id,
                            name: toolCall.name,
                            content: tool
                                ? `Error: "${toolCall.name}" was not run, because the arguments you sent could not be read: ${toolCall.argumentsError}. ` +
                                  "Send the call again with one complete JSON object. If the arguments were cut off, do the work in smaller steps."
                                : `Error: Unknown tool "${toolCall.name}". Available tools: ${this.toolRegistry.list().map((t) => t.definition.name).join(", ")}`,
                            isError: true,
                        };
                        allToolResults.push(result);
                        this.config.onToolResult?.(result);
                        workingMessages.push({
                            role: "tool",
                            content: result.content,
                            toolCallId: toolCall.id,
                        });
                        transcript.push({ role: "tool", content: result.content, toolCallId: toolCall.id, timestamp: new Date() });
                        iterationHadErrors = true;
                        continue;
                    }

                    const safety = tool.safetyFor?.(toolCall.arguments, this.config.sandbox) ?? tool.definition.safety;

                    // Notify UI about the tool call
                    this.config.onToolCall?.(toolCall, safety);

                    // Check permissions
                    let permitted = false;
                    let refusal = "Tool call denied by user. Please try a different approach or ask the user for guidance.";
                    try {
                        permitted = !signal?.aborted && await this.config.permissionManager.check(
                            toolCall.name,
                            toolCall.arguments,
                            safety
                        ) && !signal?.aborted;
                    } catch (err) {
                        if (!(err instanceof PermissionUnansweredError)) throw err;
                        refusal =
                            `Not run: ${err.message} The user has not refused it; they may be away. Do not repeat the call or work around it now. ` +
                            "Finish what you can without it, then say what still needs their approval.";
                    }

                    if (!permitted) {
                        // Denied or unanswered — tell the LLM
                        const result: ToolResult = {
                            toolCallId: toolCall.id,
                            name: toolCall.name,
                            content: signal?.aborted ? NOT_RUN : refusal,
                            isError: true,
                        };
                        allToolResults.push(result);
                        this.config.onToolResult?.(result);
                        workingMessages.push({
                            role: "tool",
                            content: result.content,
                            toolCallId: toolCall.id,
                        });
                        transcript.push({ role: "tool", content: result.content, toolCallId: toolCall.id, timestamp: new Date() });
                        iterationHadErrors = true;
                        continue;
                    }

                    // Execute the tool through the sandbox — wrapped in a tracing span
                    let content: string;
                    let isError = false;
                    await Tracer.startSpan(
                        `tool.${toolCall.name}`,
                        "tool",
                        async (toolSpan) => {
                            toolSpan.attributes.toolName = toolCall.name;
                            toolSpan.attributes.safety = safety;
                            toolSpan.attributes.args = toolCall.arguments;
                            try {
                                const output = await tool.execute(toolCall.arguments, this.config.sandbox);
                                toolSpan.attributes.outputLength = output.length;
                                // One huge result would make this and every later request of the turn fail
                                content = limitToolOutput(output);
                                // Builtin tools return error messages as strings (e.g.
                                // "Error writing file: ...") instead of throwing. Detect
                                // them here so isError is set correctly and the model gets
                                // an accurate signal to retry or report the failure.
                                if (content.startsWith("Error:") || content.startsWith("Error ")) {
                                    isError = true;
                                    toolSpan.attributes["error"] = content;
                                }
                            } catch (error) {
                                content = limitToolOutput(`Error executing tool: ${error instanceof Error ? error.message : String(error)}`);
                                isError = true;
                                throw error; // Let Tracer mark span as error
                            }
                        }
                    ).catch(() => {
                        // Error already captured in span; isError already set
                    });

                    const result: ToolResult = {
                        toolCallId: toolCall.id,
                        name: toolCall.name,
                        content: content!,
                        isError,
                    };

                    if (isError) iterationHadErrors = true;

                    if (
                        !isError &&
                        (toolCall.name === "write_file" || toolCall.name === "edit_file") &&
                        typeof toolCall.arguments["path"] === "string" &&
                        REPO_MAP_SOURCE.test(toolCall.arguments["path"])
                    ) {
                        repoMapDirty = true;
                    }

                    allToolResults.push(result);
                    this.config.onToolResult?.(result);

                    // Add tool result to message history for the next LLM turn
                    workingMessages.push({
                        role: "tool",
                        content: result.content,
                        toolCallId: toolCall.id,
                    });
                    transcript.push({ role: "tool", content: result.content, toolCallId: toolCall.id, timestamp: new Date() });
                }

                // ── Repo map refresh ───────────────────────────────────────────────
                // The map is a snapshot. If this iteration created or edited source
                // files, rebuild it before the next LLM call.
                if (this.config.refreshRepoMap && repoMapDirty) {
                    repoMapDirty = false;
                    try {
                        const fresh = await this.config.refreshRepoMap();
                        workingMessages[0] = { role: "system", content: withRepoMap(fresh) };
                        repoMapRefreshes++;
                    } catch (e) {
                        // Non-fatal — keep working with the previous map
                        process.stderr.write(
                            `[agent] repo map refresh failed: ${e instanceof Error ? e.message : String(e)}\n`,
                        );
                    }
                }

                // Track consecutive error iterations for escalation
                if (iterationHadErrors) {
                    errorIterations++;
                } else {
                    errorIterations = 0; // reset on a clean iteration
                }
            }

            // Max iterations reached — ask the LLM for a final summary
            workingMessages.push({
                role: "user",
                content:
                    "You have reached the maximum number of tool-call iterations. " +
                    "Please provide your final response based on the information gathered so far.",
            });

            const { message: finalMessage, cutOff: finalCutOff } = await completeLive(
                workingMessages,
                currentDecision.selectedModelId
                // No tools — force a text response
            );

            return finish(finalMessage.content + (finalCutOff ? CUT_OFF_NOTE : ""), { decision: currentDecision, iterations, escalated });
        }; // end runFn


        // Wrap the entire agent turn in a trace context + root span.
        // Sub-agents (joinTrace=true) use startSpan directly so their spans
        // appear as children of the orchestrator's existing trace.
        const wrapInSpan = async (): Promise<AgentTurnResult> => {
            return Tracer.startSpan(
                "agent.turn",
                "agent",
                async (span) => {
                    span.attributes.modelId = modelId ?? "auto";
                    if (this.config.agentId) span.attributes.agentId = this.config.agentId;
                    if (this.config.agentRole) span.attributes.agentRole = this.config.agentRole;
                    const result = await runFn().catch((err: unknown) => {
                        // Whatever failed after the signal, failed because of it
                        if (signal?.aborted) throw new TurnInterruptedError(signal.reason, transcript);
                        throw transcript.length > 0 ? new TurnFailedError(err, withAllResults(transcript)) : err;
                    });
                    span.attributes.iterations = result.iterations;
                    span.attributes.toolCallCount = result.toolCalls.length;
                    span.attributes.selectedModelId = result.decision.selectedModelId;
                    span.attributes.routingTier = result.decision.tier;
                    span.attributes.escalated = result.escalated;
                    span.attributes.inputTokens = result.usage.inputTokens;
                    span.attributes.outputTokens = result.usage.outputTokens;
                    // Prompt versioning: lets A/B and consensus results be attributed
                    // to the exact instructions that produced them.
                    span.attributes.systemPromptHash = systemPromptHash;
                    if (repoMapRefreshes > 0) span.attributes.repoMapRefreshes = repoMapRefreshes;
                    return result;
                }
            );
        };

        if (this.config.joinTrace) {
            // Sub-agent: join the existing trace context (set by the orchestrator)
            return wrapInSpan();
        }

        // Top-level agent: create a new trace
        return Tracer.startTrace(
            this.config.sessionId,
            async (_traceId) => wrapInSpan()
        );
    }
}
