import { Hono } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import {
    ModelRegistry,
    Gateway,
    Sandbox,
    PermissionManager,
    PermissionUnansweredError,
    isPermissionDecision,
    ToolRegistry,
    registerBuiltinTools,
    AgentRuntime,
    TurnFailedError,
    TurnInterruptedError,
    SessionManager,
    SessionSummarizer,
    Orchestrator,
    Tracer,
    PluginRegistry,
    loadConfig,
    ignoredProjectSettings,
    getCapabilities,
    DEFAULT_PLUGINS_DIR,
    buildRepoMap,
    ConsensusEngine,
    ConsensusFailedError,
    ABRouter,
    ABStore,
    QualityJudge,
    eventBus,
    structuralSignals,
    describeModelError,
    permanentFailure,
} from "@pantheon/core";
import type { ABResolution, PermissionDecision, SemanticMemory } from "@pantheon/core";
import { scopeUserId } from "../middleware/auth.js";
import { getAuthConfig } from "../auth/config.js";
import { resolveWorkingDir } from "../workspace.js";
import { semanticMemory, logMemoryError } from "../semantic.js";
import { isUnsaved, unsavedChats } from "../unsaved-chats.js";
import type { ChatMessage, ConsensusResponse, OrchestrationEvent, RoutingDecision, ToolCall, ToolResult } from "@pantheon/shared";

export const chatRouter = new Hono();

/**
 * Pending tool permission requests, keyed by toolCallId.
 * Each entry holds the resolver and a timeout handle that gives up after
 * PERMISSION_TIMEOUT_MS if the client stays connected but never responds.
 */
const PERMISSION_TIMEOUT_MS = 60_000;
const pendingPermissions = new Map<string, { resolve: (decision: PermissionDecision) => void; timer: NodeJS.Timeout }>();

/**
 * Tools the user chose to "always allow", per session. Kept in memory only: after a
 * restart the user is asked again. The oldest sessions are dropped beyond the limit.
 */
const MAX_SESSIONS_WITH_GRANTS = 1000;
const sessionGrants = new Map<string, Set<string>>();

function grantsFor(sessionId: string, userId: string | undefined): Set<string> {
    // Ownerless sessions can be open to several users; each decides for themself
    const key = `${userId ?? ""}:${sessionId}`;
    const grants = sessionGrants.get(key) ?? new Set<string>();
    sessionGrants.delete(key);
    sessionGrants.set(key, grants); // most recently used last
    if (sessionGrants.size > MAX_SESSIONS_WITH_GRANTS) sessionGrants.delete(sessionGrants.keys().next().value!);
    return grants;
}

/**
 * POST /api/chat — Start an agentic chat turn over SSE.
 *
 * Request body:
 *   { sessionId?, prompt, model?, noTools?, workingDir?, orchestrate?,
 *     consensus?, experimentId?, save? }
 *
 * SSE event stream (existing):
 *   routing  → { tier, selectedModelId, reason, confidence? }
 *   text     → { content: string }
 *   tool_call → { id, name, arguments, safety }
 *   tool_permission_required → { toolCallId, toolName, safety }
 *   tool_permission_expired → { toolCallId, toolName, afterSeconds } (nobody answered: not run)
 *   tool_result → { toolCallId, content, isError }
 *   done     → { sessionId, iterations }
 *   error    → { message, hint?, sessionId? } (send sessionId with the next message to carry on)
 *
 * SSE event stream (v0.6 orchestration):
 *   orchestration_start → { planId, taskCount }
 *   agent_spawned → { agent: AgentNode }
 *   agent_completed → { agentId, result }
 *   agent_failed → { agentId, error }
 *   plan_created → { plan: TaskPlan }
 *   review_result → { approved, feedback, finalResponse }
 *   orchestration_done → { planId, finalResponse }
 *
 * Routing: the prompt is classified exactly once per request. That single
 * RoutingDecision is used for A/B arm assignment, the orchestrate="auto" choice,
 * and the agent run itself (passed via AgentRunOptions.decision).
 *
 * SSE event stream (v0.8 additions):
 *   consensus_model_start → { modelId: string }
 *   consensus_model_done  → { modelId: string; latencyMs: number; error?: string }
 *   consensus_done        → { runId, responses, synthesizedContent, synthesisLatencyMs }
 *   model_fallback        → { from: string; to: string; reason: string }
 */
chatRouter.post("/", async (c) => {
    const body = await c.req.json<{
        sessionId?: string;
        prompt: string;
        model?: string;
        noTools?: boolean;
        workingDir?: string;
        /** "auto" (default) = orchestrate complex tasks; true = always; false = never */
        orchestrate?: boolean | "auto";
        /** Max sub-tasks for the planner. Corresponds to --budget flag. Default: 3 */
        maxSubTasks?: number;
        /** v0.8: Fan-out to multiple models and synthesize the best answer */
        consensus?: boolean;
        /** v0.8: Route through this A/B experiment ID */
        experimentId?: string;
        /**
         * false: store nothing of this conversation. It is kept in the server's memory;
         * continue it by sending the `sessionId` that `done` returned.
         */
        save?: boolean;
    }>();

    const {
        sessionId,
        prompt,
        model,
        noTools = false,
        workingDir = process.env["PANTHEON_WORKSPACE"] ?? process.cwd(),
        orchestrate = "auto",
        maxSubTasks = 3,
        consensus = false,
        experimentId,
        save = true,
    } = body;

    if (!prompt?.trim()) {
        return c.json({ error: "prompt is required" }, 400);
    }
    const unsaved = !save || isUnsaved(sessionId);
    if (unsaved && sessionId && !isUnsaved(sessionId)) {
        return c.json({ error: "A saved session cannot be continued without saving. Leave out sessionId or save: false." }, 400);
    }

    // The working directory is the root of everything the agent's file and shell
    // tools can touch. A local user may point it anywhere; a remote (authenticated)
    // one must stay inside the workspace the operator configured, or "workingDir: /"
    // would hand them the server's whole filesystem.
    const workspace = resolveWorkingDir(workingDir, getAuthConfig().mode === "required");
    if ("error" in workspace) {
        return c.json({ error: workspace.error }, 400);
    }
    const projectDir = workspace.dir;

    const runTurn = async (stream: SSEStreamingApi): Promise<void> => {
        // Set once the session is known; until then there is nothing to attribute events to.
        let liveSessionId: string | undefined;
        let semantic: SemanticMemory | undefined;
        const liveUserId = c.get("user")?.id;

        // The client closing the connection (Ctrl+C, a closed terminal) ends the turn.
        // Without this it ran to completion, spending tokens on an answer nobody sees.
        const turn = new AbortController();
        stream.onAbort(() => turn.abort(new Error("The client disconnected before the turn finished.")));

        const sendEvent = async (event: string, data: unknown) => {
            // Mirror to the event bus first, so observers (WebSocket feed) still see the
            // activity when the requesting client has disconnected mid-turn.
            if (liveSessionId) {
                eventBus.publish({ type: event, sessionId: liveSessionId, userId: liveUserId, data });
            }
            await stream.writeSSE({ event, data: JSON.stringify(data) });
        };

        try {
            const registry = new ModelRegistry(projectDir);
            const sessions = new SessionManager();
            const sm = unsaved ? unsavedChats : sessions; // where the conversation is kept

            // Resolve or create session
            let effectiveSessionId = sessionId;
            const ownerId = scopeUserId(c);
            if (!effectiveSessionId) {
                effectiveSessionId = unsaved ? unsavedChats.begin(liveUserId) : await sessions.create(undefined, liveUserId);
            } else if (unsaved) {
                if (!unsavedChats.isAccessibleBy(effectiveSessionId, liveUserId)) {
                    await sendEvent("error", {
                        message: "This unsaved conversation is gone, because the Pantheon server was restarted. Send your message again to start a new one.",
                        sessionNotFound: true,
                    });
                    return;
                }
            } else if (!(ownerId ? await sessions.isAccessibleBy(effectiveSessionId, ownerId) : await sessions.exists(effectiveSessionId))) {
                // Someone else's session is indistinguishable from a missing one.
                // Previously this surfaced as an opaque foreign-key error from the first insert.
                await sendEvent("error", { message: `Session "${effectiveSessionId}" not found` });
                return;
            }

            liveSessionId = effectiveSessionId;
            if (unsaved) await sessions.openUnsaved(effectiveSessionId, liveUserId);

            // Say it once per conversation rather than leave the user wondering
            const ignored = sessionId ? [] : ignoredProjectSettings(projectDir);
            if (ignored.length > 0) {
                await sendEvent("warning", {
                    message:
                        `This project's .pantheon/config.yml sets ${ignored.join(", ")}, which only your own ~/.pantheon/config.yml can. ` +
                        "Ignored here.",
                });
            }

            // Load existing messages for context
            let messages: ChatMessage[] = await sm.getMessages(effectiveSessionId);

            // Append the new user message
            const userMsg: ChatMessage = { role: "user", content: prompt.trim(), timestamp: new Date() };
            await sm.addMessage(effectiveSessionId, userMsg);
            messages = [...messages, userMsg];

            // Wire gateway with model_fallback SSE event from the start — used everywhere
            const gatewayWithFallback = new Gateway(
                registry,
                (from, to, reason) => {
                    sendEvent("model_fallback", { from, to, reason }).catch(() => {});
                },
                // Every usage record of this request is attributed to the session
                { sessionId: effectiveSessionId, signal: turn.signal, withoutPrompts: unsaved },
            );

            // Build episodic memory context
            const fastModelId = registry.getDefault()?.id ?? registry.list()[0]?.id;
            let episodicMemory = "";
            if (fastModelId && effectiveSessionId) {
                const summarizer = new SessionSummarizer(gatewayWithFallback, fastModelId);
                episodicMemory = await summarizer.getEpisodicMemoryContext(effectiveSessionId, {
                    recentMessageCount: 10,
                    summaryLimit: 4,
                    userId: scopeUserId(c),
                });
            }

            // Semantic memory: passages from past conversations that resemble this
            // prompt, however old. Complements the summaries above; best-effort.
            semantic = semanticMemory(gatewayWithFallback);
            if (semantic) {
                try {
                    const relevant = await semantic.buildContext(prompt.trim(), {
                        excludeSessionId: effectiveSessionId,
                        userId: scopeUserId(c),
                    });
                    if (relevant) episodicMemory = [episodicMemory, relevant].filter(Boolean).join("\n\n");
                } catch (e) {
                    logMemoryError("retrieval", e);
                }
            }

            /**
             * Plain streamed reply: no tools, no repo map, no agent loop. Memory context
             * (episodic + semantic) goes in as a system message. Used for --no-tools and
             * for small talk, which needs none of the agent's ~10k tokens of tool
             * definitions and codebase map (enough on its own to exceed a free-tier
             * provider's per-minute token limit).
             */
            const streamPlainReply = async (decided?: RoutingDecision): Promise<void> => {
                const withMemory: ChatMessage[] = episodicMemory
                    ? [{ role: "system", content: episodicMemory }, ...messages]
                    : messages;
                const { generator, decision } = await gatewayWithFallback.stream(
                    withMemory,
                    decided ? decided.selectedModelId : model,
                );
                await sendEvent("routing", decided ?? decision);

                let accumulated = "";
                for await (const chunk of generator) {
                    accumulated += chunk;
                    await sendEvent("text", { content: chunk });
                }

                const assistantMsg: ChatMessage = { role: "assistant", content: accumulated, timestamp: new Date() };
                await sm.addMessage(effectiveSessionId, assistantMsg);

                await sendEvent("done", { sessionId: effectiveSessionId, iterations: 1 });
            };

            if (noTools) {
                await streamPlainReply();
            } else {
                // ── v0.8: Consensus path ──────────────────────────────────────
                const cfg = loadConfig(projectDir);

                if (consensus) {
                    // Default: one model per distinct routing tier, synthesised by the strongest
                    const tiers = registry.getRoutingConfig().tiers;
                    const consensusConfig = cfg.consensus ?? {
                        models: [...new Set([tiers.simple, tiers.standard, tiers.complex, tiers.general])],
                        synthesisModelId: tiers.complex,
                    };

                    // Emit start events for each model
                    for (const modelId of consensusConfig.models) {
                        await sendEvent("consensus_model_start", { modelId });
                    }

                    const engine = new ConsensusEngine(gatewayWithFallback, consensusConfig);
                    // Stored sessions also hold tool calls and results; the models asked here
                    // have no tools, so they get the conversation only.
                    const conversation = messages.filter(
                        (m) => (m.role === "user" || m.role === "assistant") && m.content.trim() !== "",
                    );
                    // Emit per-model done events
                    const reportModels = async (responses: ConsensusResponse[]) => {
                        for (const r of responses) {
                            await sendEvent("consensus_model_done", {
                                modelId: r.modelId,
                                latencyMs: r.latencyMs,
                                ...(r.error ? { error: describeModelError(new Error(r.error)).message } : {}),
                            });
                        }
                    };
                    const result = await engine.run(conversation, effectiveSessionId).catch(async (err: unknown) => {
                        if (err instanceof ConsensusFailedError && !turn.signal.aborted) await reportModels(err.responses);
                        throw err;
                    });
                    // With one answer in, the engine is content, but the others may be missing
                    // only because the client left
                    turn.signal.throwIfAborted();
                    await reportModels(result.responses);

                    await sendEvent("consensus_done", result);
                    await sendEvent("text", { content: result.synthesizedContent });

                    const assistantMsg: ChatMessage = {
                        role: "assistant",
                        content: result.synthesizedContent,
                        timestamp: new Date(),
                    };
                    await sm.addMessage(effectiveSessionId, assistantMsg);

                    // Async quality scoring — write score back to consensus_runs row
                    const judge = new QualityJudge(gatewayWithFallback, registry.getRoutingConfig().tiers.general);
                    judge.score(prompt.trim(), result.synthesizedContent)
                        .then((score) => (score === null ? undefined : engine.updateQualityScore(result.runId, score)))
                        .catch(() => {});

                    await sendEvent("done", { sessionId: effectiveSessionId, iterations: 0, consensus: true });
                    return;
                }

                // ── Routing — classify exactly once per request ───────────────
                // The same decision drives A/B arm assignment, the orchestration
                // choice, and the agent run itself, so the classifier (an LLM call)
                // is not invoked two or three times with potentially different answers.
                const routingDecision: RoutingDecision = await gatewayWithFallback.resolveRouting(messages, model);

                // ── A/B experiment resolution ─────────────────────────────────
                let abResolution: ABResolution | null = null;
                if (cfg.ab && cfg.ab.experiments.length > 0) {
                    const abRouter = new ABRouter(cfg.ab);
                    abResolution = abRouter.resolveArm(routingDecision, effectiveSessionId, experimentId);
                    if (abResolution) {
                        routingDecision.selectedModelId = abResolution.modelId;
                        routingDecision.reason =
                            `A/B experiment "${abResolution.experimentId}" (${abResolution.arm} arm)`;
                    }
                }

                // Small talk ("hi", "how are you") in a conversation that has been only
                // small talk gets a plain reply. Anything that pins behaviour — a chosen
                // model, an A/B arm, forced orchestration — still goes through the agent.
                const isSmallTalk =
                    !model &&
                    !abResolution &&
                    orchestrate !== true &&
                    messages
                        .filter((m) => m.role === "user")
                        .every((m) => structuralSignals(m.content).smallTalk);
                if (isSmallTalk) {
                    await streamPlainReply(routingDecision);
                    return;
                }

                // Determine if we should use multi-agent orchestration
                let useOrchestration = false;

                if (orchestrate === true) {
                    useOrchestration = true;
                } else if (orchestrate === false) {
                    useOrchestration = false;
                } else if (routingDecision.tier === "complex" && !model && !abResolution) {
                    // "auto" — orchestrate complex prompts (unless the model was pinned).
                    // Only a complex tier served by DeepSeek needs DeepSeek's key; any other
                    // model configured for it is used as configured.
                    const tiers = registry.getRoutingConfig().tiers;
                    const needsDeepseek = registry.get(tiers.complex)?.provider === "deepseek";
                    if (!needsDeepseek || getCapabilities().orchestrationEnabled) {
                        useOrchestration = true;
                    } else {
                        // Warn and fall back to the general tier. The overridden decision is
                        // passed to the agent below, so the fallback model is actually used
                        // (not just reported).
                        await sendEvent("warning", {
                            message:
                                `DEEPSEEK_API_KEY not set — complex task routed to ${tiers.general} instead of ${tiers.complex}. ` +
                                "Add DEEPSEEK_API_KEY to .env to enable full orchestration, or set routing.tiers.complex to another model.",
                        });
                        routingDecision.tier = "general";
                        routingDecision.selectedModelId = tiers.general;
                        routingDecision.reason = "fallback: DEEPSEEK_API_KEY not set";
                    }
                }

                // Emit the routing decision for the CLI
                await sendEvent("routing", routingDecision);

                // Allowlist additions/removals and the execution backend (host or
                // docker) come from the `sandbox:` block of config.yml.
                const sandbox = Sandbox.fromConfig(projectDir, cfg.sandbox);

                // Build codebase map at session start — injected into agent system prompt
                // as a ## Codebase Map section. Gives agents structural awareness without
                // any listDirectory/readFile exploration loops. Held to a token budget and
                // ranked by this prompt. General-tier turns (questions, explanations) get
                // none: it is most of an agent turn's tokens, and the agent can still
                // search the project if the question turns out to need it.
                const wantsRepoMap = useOrchestration || routingDecision.tier !== "general";
                const repoMapOptions = { query: prompt.trim(), ...(cfg.repoMap?.maxTokens ? { maxTokens: cfg.repoMap.maxTokens } : {}) };
                const refreshRepoMap = wantsRepoMap ? () => buildRepoMap(projectDir, repoMapOptions) : undefined;
                let repoMapContent: string | undefined;
                try {
                    if (wantsRepoMap) repoMapContent = await buildRepoMap(projectDir, repoMapOptions);
                } catch (e) {
                    process.stderr.write(
                        `[chat] repo map build failed (non-fatal): ${e instanceof Error ? e.message : String(e)}\n`,
                    );
                }

                const permissionManager = new PermissionManager(
                    (toolName, args, safety) => {
                        return new Promise<PermissionDecision>((resolve, reject) => {
                            const toolCallId = `perm_${Date.now()}_${Math.random().toString(36).slice(2)}`;

                            // Nobody is left to answer once the client has gone
                            const giveUp = () => {
                                clearTimeout(timer);
                                pendingPermissions.delete(toolCallId);
                                resolve("deny");
                            };
                            turn.signal.addEventListener("abort", giveUp, { once: true });

                            const timer = setTimeout(() => {
                                if (pendingPermissions.has(toolCallId)) {
                                    pendingPermissions.delete(toolCallId);
                                    process.stderr.write(
                                        `[chat] permission for "${toolName}" timed out after ${PERMISSION_TIMEOUT_MS / 1000}s — not running it\n`
                                    );
                                    turn.signal.removeEventListener("abort", giveUp);
                                    reject(new PermissionUnansweredError(PERMISSION_TIMEOUT_MS / 1000));
                                    // So that the client can take its prompt down
                                    sendEvent("tool_permission_expired", { toolCallId, toolName, afterSeconds: PERMISSION_TIMEOUT_MS / 1000 }).catch(() => {});
                                }
                            }, PERMISSION_TIMEOUT_MS);
                            timer.unref();

                            pendingPermissions.set(toolCallId, {
                                resolve: (decision) => {
                                    turn.signal.removeEventListener("abort", giveUp);
                                    resolve(decision);
                                },
                                timer,
                            });
                            sendEvent("tool_permission_required", { toolCallId, toolName, args, safety }).catch(() => {});
                        });
                    },
                    // Pre-approve read-only tools — no prompt needed for safe reads (a read
                    // of a file that usually holds credentials is not "safe", and still asks)
                    ["read_file", "list_directory", "grep"],
                    grantsFor(effectiveSessionId, liveUserId),
                );

                const onToolCall = (call: ToolCall, safety: "safe" | "destructive") => {
                    sendEvent("tool_call", { id: call.id, name: call.name, arguments: call.arguments, safety }).catch(() => {});
                };
                const onToolResult = (result: ToolResult) => {
                    sendEvent("tool_result", { toolCallId: result.toolCallId, content: result.content, isError: result.isError }).catch(() => {});
                };

                // Tools for this turn: built-ins plus installed plugins / MCP servers.
                // Built once and used by both paths, so orchestrated sub-agents have the
                // same tools a single agent would (they used to get the built-ins only).
                const toolRegistry = new ToolRegistry();
                registerBuiltinTools(toolRegistry);
                try {
                    await new PluginRegistry(toolRegistry, cfg.plugins?.directory ?? DEFAULT_PLUGINS_DIR).loadFromDirectory(sandbox);
                } catch (e) {
                    process.stderr.write(`[chat] plugin load error: ${e instanceof Error ? e.message : String(e)}\n`);
                }

                // The answer is streamed as it is written (commentary before tool calls
                // included), instead of arriving in one piece when the turn is over.
                const onText = (delta: string) => {
                    sendEvent("text", { content: delta }).catch(() => {});
                };

                if (useOrchestration) {
                    // ── Multi-agent orchestration path ──────────────────────────
                    const routingConfig = registry.getRoutingConfig();

                    const orchestrator = new Orchestrator({
                        gateway: gatewayWithFallback,
                        toolRegistry,
                        sandbox,
                        permissionManager,
                        sessionId: effectiveSessionId,
                        plannerModelId: routingConfig.tiers.complex,   // deepseek-v4-pro
                        agentModelId: routingConfig.tiers.complex,     // deepseek-v4-pro (coder, debugger, executor)
                        reviewerModelId: routingConfig.tiers.complex,  // deepseek-v4-pro
                        maxConcurrency: 5,
                        maxSubTasks: Math.min(6, Math.max(1, maxSubTasks)),
                        ...(episodicMemory ? { episodicMemory } : {}),
                        ...(repoMapContent ? { repoMap: repoMapContent } : {}),
                        ...(refreshRepoMap ? { refreshRepoMap } : {}),
                        signal: turn.signal,
                        onEvent: (event: OrchestrationEvent) => {
                            sendEvent(event.type, event).catch(() => {});
                        },
                        onToolCall,
                        onToolResult,
                        onText,
                    });

                    const result = await orchestrator.run(prompt.trim(), messages);

                    // The reviewer's answer normally arrives through onText; send it whole
                    // only if it did not (e.g. a provider that could not stream).
                    if (!result.streamed) {
                        await sendEvent("text", { content: result.finalResponse });
                    }

                    // Persist assistant message
                    const assistantMsg: ChatMessage = {
                        role: "assistant",
                        content: result.finalResponse,
                        timestamp: new Date(),
                    };
                    await sm.addMessage(effectiveSessionId, assistantMsg);

                    // Background summarization
                    if (fastModelId && !unsaved) {
                        const allMsgs = await sm.getMessages(effectiveSessionId);
                        const turnCount = allMsgs.filter((m) => m.role === "user" || m.role === "assistant").length;
                        if (turnCount >= 4) {
                            const summarizer = new SessionSummarizer(gatewayWithFallback, fastModelId);
                            summarizer.saveForSession(effectiveSessionId, allMsgs).catch(() => {});
                        }
                    }

                    await sendEvent("done", {
                        sessionId: effectiveSessionId,
                        iterations: 0,
                        orchestrated: true,
                        planId: result.planId,
                        verified: result.verification.passed,
                        fixRounds: result.fixRounds,
                    });
                } else {
                    // ── Single-agent path ────────────────────────────────────────
                    const agentRuntime = new AgentRuntime(gatewayWithFallback, toolRegistry, {
                        maxIterations: 20,
                        sandbox,
                        permissionManager,
                        signal: turn.signal,
                        sessionId: effectiveSessionId,
                        ...(episodicMemory ? { systemPrompt: episodicMemory } : {}),
                        ...(repoMapContent ? { repoMap: repoMapContent } : {}),
                        // Rebuilt mid-turn whenever the agent writes a source file
                        ...(refreshRepoMap ? { refreshRepoMap } : {}),
                        onToolCall,
                        onToolResult,
                        onText,
                    });

                    const turnStart = Date.now();
                    const turnResult = await agentRuntime.run(messages, model, { decision: routingDecision });
                    const turnLatencyMs = Date.now() - turnStart;

                    // Routing was already emitted above; only re-emit if the agent escalated mid-turn
                    if (turnResult.escalated) {
                        await sendEvent("routing", turnResult.decision);
                    }
                    // (No final "text" event: onText has already delivered every character.)

                    // Persist the whole turn — tool calls and their results as well as the
                    // answer — so the next turn knows what the agent read and did.
                    for (const message of turnResult.messages) {
                        await sm.addMessage(effectiveSessionId, forStorage(message));
                    }

                    // Background summarization
                    if (fastModelId && !unsaved) {
                        const allMsgs = await sm.getMessages(effectiveSessionId);
                        const turnCount = allMsgs.filter((m) => m.role === "user" || m.role === "assistant").length;
                        if (turnCount >= 4) {
                            const summarizer = new SessionSummarizer(gatewayWithFallback, fastModelId);
                            summarizer.saveForSession(effectiveSessionId, allMsgs).catch(() => {});
                        }
                    }

                    // v0.8: Record A/B run and async quality scoring
                    if (abResolution) {
                        const abStore = new ABStore();
                        const savedRun = await abStore.save({
                            experimentId: abResolution.experimentId,
                            sessionId: effectiveSessionId,
                            promptHash: ABStore.hashPrompt(prompt.trim()),
                            arm: abResolution.arm,
                            modelId: abResolution.modelId,
                            latencyMs: turnLatencyMs,
                            inputTokens: turnResult.usage.inputTokens,
                            outputTokens: turnResult.usage.outputTokens,
                        });
                        const judge = new QualityJudge(gatewayWithFallback, registry.getRoutingConfig().tiers.general);
                        judge.score(prompt.trim(), turnResult.response)
                            .then((score) => (score === null ? undefined : abStore.updateQualityScore(savedRun.id, score)))
                            .catch(() => {});
                    }

                    await sendEvent("done", {
                        sessionId: effectiveSessionId,
                        iterations: turnResult.iterations,
                    });
                }

            }
        } catch (err) {
            if (turn.signal.aborted && liveSessionId) {
                process.stderr.write(`[chat] stopped: client disconnected (session ${liveSessionId})\n`);
                await saveUnfinishedTurn(liveSessionId, err instanceof TurnInterruptedError ? err.messages : [], "was stopped before it finished");
                // Not for the client, which is gone, but for observers of the live feed
                await sendEvent("error", { message: "Stopped: the client disconnected." });
                return;
            }
            // The client gets one readable sentence and a hint; the full provider
            // error (with every fallback LiteLLM tried) goes to the server log.
            process.stderr.write(`[chat] request failed: ${err instanceof Error ? err.message : String(err)}\n`);
            const { message, hint } = describeModelError(err);
            const done = err instanceof TurnFailedError ? err.messages : [];
            if (liveSessionId && done.length > 0) {
                await saveUnfinishedTurn(liveSessionId, done, `ended with an error before it finished: ${message}`);
            }
            // The message is stored, so the conversation can go on. Except in a new session whose
            // first message is too large: every later request would include it, and fail as well.
            // (Not so once work was done: then tool output made the request too large, and that
            // is stored shortened.)
            const resumable = sessionId || done.length > 0 || permanentFailure(err) !== "too-large";
            await sendEvent("error", { message, ...(hint ? { hint } : {}), ...(liveSessionId && resumable ? { sessionId: liveSessionId } : {}) });
        } finally {
            if (unsaved && liveSessionId) {
                await new SessionManager().delete(liveSessionId).catch((e: unknown) => {
                    process.stderr.write(`[chat] could not remove the records of an unsaved turn: ${e instanceof Error ? e.message : String(e)}\n`);
                });
            }
            // Index this turn's messages for future retrieval, off the request path.
            if (semantic && liveSessionId && !unsaved) {
                semantic.indexSession(liveSessionId).catch((e) => logMemoryError("indexing", e));
            }
        }
    };
    return streamSSE(c, (stream) => (unsaved ? Tracer.withoutRecording(() => runTurn(stream)) : runTurn(stream)));
});

/**
 * POST /api/chat/respond — Submit a tool permission decision mid-turn.
 *
 * Body: { toolCallId: string, decision: "allow_once" | "always_allow" | "deny" }
 */
chatRouter.post("/respond", async (c) => {
    const body = await c.req.json<{ toolCallId?: unknown; decision?: unknown } | null>().catch(() => null);
    const { toolCallId, decision } = body ?? {};
    if (typeof toolCallId !== "string" || !isPermissionDecision(decision)) {
        // The request stays pending, so a corrected answer can still be given
        return c.json({ error: 'toolCallId and decision ("allow_once", "always_allow" or "deny") are required' }, 400);
    }

    const entry = pendingPermissions.get(toolCallId);
    if (!entry) {
        return c.json({ error: "No pending permission request for that toolCallId (it may have expired)" }, 404);
    }

    clearTimeout(entry.timer);
    pendingPermissions.delete(toolCallId);
    entry.resolve(decision);
    return c.json({ ok: true });
});

/**
 * Store what a turn without an answer had done, so that the next message in the session
 * does not start from the belief that nothing happened.
 */
async function saveUnfinishedTurn(sessionId: string, messages: ChatMessage[], how: string): Promise<void> {
    const sm = isUnsaved(sessionId) ? unsavedChats : new SessionManager();
    const note: ChatMessage = {
        role: "assistant",
        content: `[This turn ${how}${/[.!?]$/.test(how) ? "" : "."} Changes already made to files remain in place.]`,
        timestamp: new Date(),
    };
    try {
        for (const message of [...messages, note]) await sm.addMessage(sessionId, forStorage(message));
    } catch (e) {
        // e.g. the session was deleted meanwhile
        process.stderr.write(`[chat] could not store the unfinished turn: ${e instanceof Error ? e.message : String(e)}\n`);
    }
}

/** Tool output kept per result when a turn is stored; the head is what later turns need. */
const MAX_STORED_TOOL_OUTPUT = 4000;

/**
 * A turn's message as it should be stored. Tool results can be very large (a file
 * dump, a test log); replaying them in full on every later turn would crowd out
 * the conversation, so they are stored truncated with a marker.
 */
function forStorage(message: ChatMessage): ChatMessage {
    if (message.role !== "tool" || message.content.length <= MAX_STORED_TOOL_OUTPUT) return message;
    return {
        ...message,
        content:
            message.content.slice(0, MAX_STORED_TOOL_OUTPUT) +
            `\n[… ${message.content.length - MAX_STORED_TOOL_OUTPUT} more characters not kept in session history]`,
    };
}
