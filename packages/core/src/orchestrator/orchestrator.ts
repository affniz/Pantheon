import type {
    ChatMessage,
    SubTask,
    TaskPlan,
    AgentNode,
    OrchestrationEvent,
    ToolCall,
    ToolResult,
} from "@pantheon/shared";
import type { Gateway } from "../gateway/gateway.js";
import type { ToolRegistry } from "../tools/tool-registry.js";
import type { Sandbox } from "../sandbox/sandbox.js";
import type { PermissionManager } from "../sandbox/permission-manager.js";
import { Tracer } from "../tracing/tracer.js";
import { OrchestrationStore } from "./store.js";
import { randomUUID } from "node:crypto";
import { PlannerAgent } from "./planner.js";
import { ExecutorAgent } from "./executor.js";
import { CoderAgent } from "./coder.js";
import { DebuggerAgent } from "./debugger.js";
import { ReviewerAgent } from "./reviewer.js";
import { ProjectChecks, type VerificationResult } from "./verifier.js";
import { FileCoordinator } from "../sandbox/file-coordinator.js";
import type { SpecialistCommon } from "./specialist.js";
import { TurnFailedError, TurnInterruptedError, type AgentConfig } from "../agent/agent-runtime.js";

export interface OrchestratorConfig {
    gateway: Gateway;
    toolRegistry: ToolRegistry;
    sandbox: Sandbox;
    permissionManager: PermissionManager;
    sessionId: string;
    /** Model for the planner (reasoning-class). Uses deepseek-v4-pro. */
    plannerModelId: string;
    /**
     * Model for all specialised agents (coder, debugger, executor).
     * Uses deepseek-v4-pro for high-quality code and debug reasoning.
     */
    agentModelId: string;
    /** Model for the reviewer (reasoning-class). Uses deepseek-v4-pro. */
    reviewerModelId: string;
    /** Max concurrent executor agents. Default: 5 */
    maxConcurrency?: number;
    /** Max sub-tasks the Planner may generate. Default: 3. Range: 1–6. */
    maxSubTasks?: number;
    /** Callback for orchestration events (streamed as SSE to the CLI) */
    onEvent?: (event: OrchestrationEvent) => void;
    /** Forwarded to sub-agents for UI rendering */
    onToolCall?: AgentConfig["onToolCall"];
    /** Forwarded to sub-agents for UI rendering */
    onToolResult?: AgentConfig["onToolResult"];
    /** Episodic memory to append to system prompts */
    episodicMemory?: string;
    /** Codebase map handed to every specialist agent (they previously started blind). */
    repoMap?: string;
    /** Rebuilds the map after an agent writes source files. */
    refreshRepoMap?: () => Promise<string>;
    /**
     * After the planned tasks, the project is compiled and tested. When that fails
     * because of this run's changes, a debugger agent is given the failure output
     * and asked to fix it — up to this many times. 0 disables fixing (verification
     * is still reported). Default: 2.
     */
    maxFixRounds?: number;
    /** Receives the reviewer's final answer as it is generated. */
    onText?: (delta: string) => void;
    /** Aborting it stops the running agents and starts no further step; `run()` then rejects. */
    signal?: AbortSignal;
}

export interface OrchestratorResult {
    planId: string;
    plan: TaskPlan;
    agentTree: AgentNode[];
    finalResponse: string;
    reviewApproved: boolean;
    reviewFeedback: string;
    /** Outcome of the final compile/test verification. */
    verification: VerificationResult;
    /** Automatic fix attempts made after verification failed. */
    fixRounds: number;
    /** True when the reviewer's answer was streamed through `onText`. */
    streamed: boolean;
}

/**
 * Top-level multi-agent orchestrator.
 *
 * Lifecycle:
 * 1. Plan  — PlannerAgent (deepseek-v4-pro) decomposes the user prompt into sub-tasks,
 *            each annotated with a taskRole: "code" | "debug" | "general"
 * 2. Schedule — Topological sort produces execution waves by dependency
 * 3. Execute — Role-based dispatch:
 *              "code"    → CoderAgent    (deepseek-v4-pro, coding-optimised prompt)
 *              "debug"   → DebuggerAgent (deepseek-v4-pro, debug-optimised prompt)
 *              "general" → ExecutorAgent (deepseek-v4-pro, generic prompt)
 * 4. Verify — if files were changed: compile and run the tests, with the user's
 *             approval; if this run broke them, a DebuggerAgent is given the
 *             failures and asked to fix them (bounded retries)
 * 5. Review — ReviewerAgent synthesizes all results and the verification outcome
 */
export class Orchestrator {
    private config: OrchestratorConfig;
    private maxConcurrency: number;

    constructor(config: OrchestratorConfig) {
        this.config = config;
        this.maxConcurrency = config.maxConcurrency ?? 5;
    }

    /**
     * @param prompt The request to carry out.
     * @param messages The conversation it belongs to, `prompt` included as the last
     *   message. Planner, agents and reviewer are shown it: "now implement it" means
     *   nothing without what came before.
     */
    async run(prompt: string, messages: ChatMessage[]): Promise<OrchestratorResult> {
        const history = conversationBefore(prompt, messages);
        return Tracer.startTrace(this.config.sessionId, async () => {
            return Tracer.startSpan("orchestrator.run", "orchestrator", async (span) => {
                const store = new OrchestrationStore();
                const orchestratorAgentId = randomUUID();

                // Register the root orchestrator agent node
                await store.startAgent({
                    agentId: orchestratorAgentId,
                    role: "orchestrator",
                    modelId: this.config.plannerModelId,
                    sessionId: this.config.sessionId,
                });

                span.attributes.agentId = orchestratorAgentId;

                // What to tell the conversation if the run fails half-way
                let doneSoFar = (): ChatMessage[] => [];

                try {
                    const maxFixRounds = Math.max(0, this.config.maxFixRounds ?? 2);
                    // Shared by every agent of this run: serialises writes per file and
                    // records which files were touched.
                    const files = new FileCoordinator();

                    // ── 1. Plan ──────────────────────────────────────
                    const planner = new PlannerAgent({
                        gateway: this.config.gateway,
                        plannerModelId: this.config.plannerModelId,
                        sessionId: this.config.sessionId,
                        parentAgentId: orchestratorAgentId,
                        maxSubTasks: this.config.maxSubTasks ?? 3,
                        ...(this.planningContext(history) ? { context: this.planningContext(history)! } : {}),
                    });

                    // The project's checks run before the first change, which tells failures
                    // that were already there from ones this run causes. Waiting for a change
                    // means that a question about the code runs nothing at all.
                    const checks = new ProjectChecks(this.config.sandbox, this.config.permissionManager, this.config.signal);
                    let baseline: VerificationResult | undefined;
                    if (maxFixRounds > 0) {
                        files.beforeFirstWrite = async () => {
                            baseline = await checks.run().catch(() => undefined);
                            this.config.signal?.throwIfAborted();
                        };
                    }

                    const plan = await planner.plan(prompt);

                    this.emit({ type: "plan_created", plan });
                    this.emit({
                        type: "orchestration_start",
                        planId: plan.planId,
                        taskCount: plan.tasks.length,
                    });

                    span.attributes.planId = plan.planId;
                    span.attributes.taskCount = plan.tasks.length;

                    // ── 2. Schedule — topological sort into execution waves ──
                    const waves = this.topologicalSort(plan.tasks);
                    span.attributes.waveCount = waves.length;

                    // ── 3. Execute — run each wave in parallel (role-based dispatch) ──
                    const taskResults = new Map<string, SubTask>();
                    const filesByTask = new Map<string, string[]>();
                    doneSoFar = () => workDone([...taskResults.values()], files.writtenFiles().map((f) => f.path));

                    for (const wave of waves) {
                        this.config.signal?.throwIfAborted();
                        const results = await this.executeWave(
                            wave,
                            plan,
                            history,
                            orchestratorAgentId,
                            taskResults,
                            filesByTask,
                            files,
                        );

                        for (const result of results) {
                            taskResults.set(result.id, result);
                        }
                        // The next wave (and any fix agent) builds on these files
                        files.endPhase();
                    }

                    // Collect final task states
                    const completedTasks = plan.tasks.map((t) =>
                        taskResults.get(t.id) ?? { ...t, status: "cancelled" as const },
                    );

                    // ── 4. Verify, and fix what this run broke ───────
                    this.config.signal?.throwIfAborted();
                    const baselineFailing = failed(baseline);
                    span.attributes.baselineFailing = baselineFailing;
                    let verification = NOTHING_TO_CHECK;
                    if (files.hasWrites) {
                        verification = await checks.run();
                        this.config.signal?.throwIfAborted();
                        this.emitVerification(0, verification, baselineFailing);
                    }

                    let fixRounds = 0;
                    while (
                        !verification.passed &&
                        !baselineFailing &&        // do not "fix" failures that were already there
                        fixRounds < maxFixRounds
                    ) {
                        this.config.signal?.throwIfAborted();
                        fixRounds++;
                        const fixTask = await this.runFixTask(plan, history, verification, fixRounds, orchestratorAgentId, files);
                        completedTasks.push(fixTask);
                        files.endPhase();

                        verification = await checks.run();
                        this.emitVerification(fixRounds, verification, false);
                    }
                    span.attributes.fixRounds = fixRounds;
                    span.attributes.verificationPassed = verification.passed;

                    // ── 5. Review ────────────────────────────────────
                    this.config.signal?.throwIfAborted();
                    let streamed = false;
                    const onText = this.config.onText;
                    const reviewer = new ReviewerAgent({
                        gateway: this.config.gateway,
                        reviewerModelId: this.config.reviewerModelId,
                        sessionId: this.config.sessionId,
                        parentAgentId: orchestratorAgentId,
                        ...(onText
                            ? {
                                onText: (delta: string) => {
                                    streamed = true;
                                    onText(delta);
                                },
                            }
                            : {}),
                    });

                    const reviewResult = await reviewer.review(plan, completedTasks, verification, {
                        baselineFailing,
                        fixRounds,
                        conversation: transcriptOf(history),
                    });

                    this.emit({
                        type: "review_result",
                        approved: reviewResult.approved,
                        feedback: reviewResult.feedback,
                        finalResponse: reviewResult.finalResponse,
                    });

                    await store.completeAgent(orchestratorAgentId, reviewResult.finalResponse);

                    this.emit({
                        type: "orchestration_done",
                        planId: plan.planId,
                        finalResponse: reviewResult.finalResponse,
                    });

                    // Agents that took part in *this* run (a session may be orchestrated many times)
                    const agentTree: AgentNode[] = await store.getAgentTree(orchestratorAgentId);

                    return {
                        planId: plan.planId,
                        plan,
                        agentTree,
                        finalResponse: reviewResult.finalResponse,
                        reviewApproved: reviewResult.approved,
                        reviewFeedback: reviewResult.feedback,
                        verification,
                        fixRounds,
                        streamed,
                    };
                } catch (error) {
                    await store.failAgent(orchestratorAgentId, error);
                    // Work that was done is part of the conversation even if its summary never came
                    const done = doneSoFar();
                    const signal = this.config.signal;
                    if (signal?.aborted) throw new TurnInterruptedError(signal.reason, done);
                    throw done.length > 0 ? new TurnFailedError(error, done) : error;
                }
            });
        });
    }

    /**
     * Execute a wave of tasks in parallel, respecting maxConcurrency.
     * Dispatches each task to the appropriate specialist agent based on taskRole:
     *   "code"    → CoderAgent
     *   "debug"   → DebuggerAgent
     *   "general" → ExecutorAgent (fallback)
     */
    private async executeWave(
        wave: SubTask[],
        plan: TaskPlan,
        history: ChatMessage[],
        orchestratorAgentId: string,
        previousResults: Map<string, SubTask>,
        /** Files each finished task wrote, by task id. Filled here, read by later waves. */
        filesByTask: Map<string, string[]>,
        files: FileCoordinator,
    ): Promise<SubTask[]> {
        // Filter out tasks whose dependencies failed
        const runnableTasks = wave.filter((task) => {
            for (const depId of task.dependencies) {
                const dep = previousResults.get(depId);
                if (!dep || dep.status === "failed" || dep.status === "cancelled") {
                    this.emit({
                        type: "agent_failed",
                        agentId: task.id,
                        error: `Cancelled: dependency "${depId}" was not completed`,
                    });
                    return false;
                }
            }
            return true;
        });

        // Build context from previous task results
        const buildContextSuffix = (): string => {
            if (previousResults.size === 0) return "";

            const lines: string[] = ["\n\nContext from previously completed tasks:"];
            for (const t of previousResults.values()) {
                if (t.status !== "completed") continue;
                lines.push(`\n### Task: ${t.title} [${t.status}]`);
                if (t.result) {
                    lines.push(`Summary: ${t.result}`);
                }
                const writtenFiles = filesByTask.get(t.id) ?? [];
                if (writtenFiles.length > 0) {
                    lines.push(`Files written/modified:\n${writtenFiles.map((f) => `  - ${f}`).join("\n")}`);
                }
            }
            return lines.join("\n");
        };

        const contextSuffix = buildContextSuffix();

        // Execute in batches of maxConcurrency
        const results: SubTask[] = [];
        for (let i = 0; i < runnableTasks.length; i += this.maxConcurrency) {
            const batch = runnableTasks.slice(i, i + this.maxConcurrency);

            const settled = await Promise.allSettled(
                batch.map(async (task) => {
                    const taskRole = task.taskRole ?? "general";

                    this.emit({
                        type: "agent_spawned",
                        agent: {
                            agentId: task.id,
                            role: taskRole === "code" ? "coder" : taskRole === "debug" ? "debugger" : "executor",
                            modelId: this.config.agentModelId,
                            parentAgentId: orchestratorAgentId,
                            sessionId: this.config.sessionId,
                            taskId: task.id,
                            status: "running",
                            startTime: Date.now(),
                        },
                    });

                    // Build context messages for the agent
                    const contextMessages: ChatMessage[] = [
                        ...history,
                        {
                            role: "user",
                            content: plan.originalPrompt + contextSuffix,
                        },
                    ];

                    const commonConfig = this.specialistConfig(orchestratorAgentId, files);

                    let execResult: { taskId: string; agentId: string; result: string; toolCalls: ToolCall[]; toolResults: ToolResult[]; iterations: number };

                    // Role-based dispatch
                    if (taskRole === "code") {
                        const agent = new CoderAgent({ ...commonConfig, coderModelId: this.config.agentModelId });
                        execResult = await agent.execute(task, contextMessages);
                    } else if (taskRole === "debug") {
                        const agent = new DebuggerAgent({ ...commonConfig, debuggerModelId: this.config.agentModelId });
                        execResult = await agent.execute(task, contextMessages);
                    } else {
                        const agent = new ExecutorAgent({ ...commonConfig, executorModelId: this.config.agentModelId });
                        execResult = await agent.execute(task, contextMessages);
                    }

                    filesByTask.set(task.id, filesWrittenBy(execResult.toolCalls, execResult.toolResults));

                    this.emit({
                        type: "agent_completed",
                        agentId: execResult.agentId,
                        taskId: task.id,
                        result: execResult.result,
                    });

                    return {
                        ...task,
                        status: "completed" as const,
                        result: execResult.result,
                        agentId: execResult.agentId,
                    };
                }),
            );

            for (let j = 0; j < settled.length; j++) {
                const settlement = settled[j]!;
                const task = batch[j]!;

                if (settlement.status === "fulfilled") {
                    results.push(settlement.value);
                } else {
                    const errorMessage = settlement.reason instanceof Error
                        ? settlement.reason.message
                        : String(settlement.reason);

                    this.emit({
                        type: "agent_failed",
                        agentId: task.id,
                        error: errorMessage,
                    });

                    results.push({
                        ...task,
                        status: "failed",
                        error: errorMessage,
                    });
                }
            }
        }

        // Include cancelled tasks from failed dependencies
        const cancelledTasks = wave
            .filter((t) => !runnableTasks.includes(t))
            .map((t) => ({
                ...t,
                status: "cancelled" as const,
                error: "Cancelled: dependency not met",
            }));

        const store = new OrchestrationStore();
        for (const task of cancelledTasks) {
            await store.updateSubTask(task.id, { status: "cancelled", error: task.error });
        }

        return [...results, ...cancelledTasks];
    }

    /** Configuration shared by every specialist agent of a run. */
    private specialistConfig(orchestratorAgentId: string, files: FileCoordinator): SpecialistCommon {
        return {
            gateway: this.config.gateway,
            sessionId: this.config.sessionId,
            parentAgentId: orchestratorAgentId,
            sandbox: this.config.sandbox,
            // Each sub-agent gets its own PermissionManager forked from the parent,
            // pre-seeded with the session's existing grants so previously approved
            // tools don't re-prompt — but concurrent agents don't race on shared state.
            permissionManager: this.config.permissionManager.fork(),
            fileCoordinator: files,
            // The session's tools, plugins and MCP servers included; built-ins when empty
            toolRegistry: this.config.toolRegistry,
            ...(this.config.episodicMemory ? { memory: this.config.episodicMemory } : {}),
            ...(this.config.onToolCall ? { onToolCall: this.config.onToolCall } : {}),
            ...(this.config.onToolResult ? { onToolResult: this.config.onToolResult } : {}),
            ...(this.config.repoMap ? { repoMap: this.config.repoMap } : {}),
            ...(this.config.refreshRepoMap ? { refreshRepoMap: this.config.refreshRepoMap } : {}),
            ...(this.config.signal ? { signal: this.config.signal } : {}),
        };
    }

    /** What the planner is told besides the prompt: the conversation, project structure and memory. */
    private planningContext(history: ChatMessage[]): string | undefined {
        const conversation = transcriptOf(history);
        const parts = [
            conversation ? `## Conversation so far\n${conversation}` : "",
            this.config.repoMap ? `## Codebase Map\n${this.config.repoMap.slice(0, 6000)}` : "",
            this.config.episodicMemory ?? "",
        ].filter(Boolean);
        return parts.length > 0 ? parts.join("\n\n") : undefined;
    }

    private emitVerification(round: number, verification: VerificationResult, baselineFailing: boolean): void {
        this.emit({
            type: "verification",
            round,
            passed: verification.passed,
            ...(verification.ran ? {} : { ran: false }),
            summary: verification.notes.join("; "),
            ...(baselineFailing ? { baselineFailing: true } : {}),
        });
    }

    /**
     * Hand the verification failures to a debugger agent. The attempt is recorded
     * as an extra sub-task of the plan, so it shows up in `pantheon agents plan`.
     * A fix agent that itself fails does not abort the run — the failure is
     * reported and the next verification decides what happens.
     */
    private async runFixTask(
        plan: TaskPlan,
        history: ChatMessage[],
        verification: VerificationResult,
        round: number,
        orchestratorAgentId: string,
        files: FileCoordinator,
    ): Promise<SubTask> {
        const changed = files.writtenFiles().map((f) => `  - ${f.path}`).join("\n");
        const task: SubTask = {
            id: `${plan.planId}_fix-${round}`,
            title: `Fix verification failures (round ${round})`,
            description:
                "The changes made for this request broke the project's checks, which passed before. " +
                "Find the cause and fix it with the smallest change that makes the checks pass again. " +
                "Do not weaken, skip or delete tests to get there.\n\n" +
                `Files changed during this request:\n${changed}\n\n` +
                `Failing checks:\n${verification.failures}`,
            dependencies: [],
            status: "pending",
            taskRole: "debug",
        };
        await new OrchestrationStore().addSubTask(plan.planId, task);

        this.emit({
            type: "agent_spawned",
            agent: {
                agentId: task.id,
                role: "debugger",
                modelId: this.config.agentModelId,
                parentAgentId: orchestratorAgentId,
                sessionId: this.config.sessionId,
                taskId: task.id,
                status: "running",
                startTime: Date.now(),
            },
        });

        try {
            const agent = new DebuggerAgent({
                ...this.specialistConfig(orchestratorAgentId, files),
                debuggerModelId: this.config.agentModelId,
            });
            const result = await agent.execute(task, [...history, { role: "user", content: plan.originalPrompt }]);
            this.emit({ type: "agent_completed", agentId: result.agentId, taskId: task.id, result: result.result });
            return { ...task, status: "completed", result: result.result, agentId: result.agentId };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.emit({ type: "agent_failed", agentId: task.id, error: message });
            return { ...task, status: "failed", error: message };
        }
    }

    /**
     * Topological sort of tasks by dependency graph.
     * Produces execution "waves" — all tasks in a wave can run in parallel.
     *
     * When the planner made tasks depend on each other in a circle, one of them has
     * to go first: it runs without the dependencies that cannot be met, and the rest
     * follow in their normal order.
     */
    private topologicalSort(tasks: SubTask[]): SubTask[][] {
        const taskMap = new Map(tasks.map((t) => [t.id, t]));
        const remaining = new Set(tasks.map((t) => t.id));
        const completed = new Set<string>();
        const waves: SubTask[][] = [];

        while (remaining.size > 0) {
            const wave: SubTask[] = [];
            for (const id of remaining) {
                const task = taskMap.get(id)!;
                const depsReady = task.dependencies.every((dep) => completed.has(dep));
                if (depsReady) {
                    wave.push(task);
                }
            }

            if (wave.length === 0) {
                // Every remaining task waits for another. Following unmet dependencies
                // must revisit a task, and that one is on the cycle — unlike tasks that
                // merely wait for it, which should not be the ones to jump the queue.
                const visited = new Set<string>();
                let task = taskMap.get([...remaining][0]!)!;
                while (!visited.has(task.id)) {
                    visited.add(task.id);
                    const next = task.dependencies.find((dep) => remaining.has(dep));
                    if (next === undefined) break; // waits only for a task that does not exist
                    task = taskMap.get(next)!;
                }
                process.stderr.write(`[orchestrator] breaking dependency cycle at ${task.id}\n`);
                wave.push({ ...task, dependencies: task.dependencies.filter((dep) => completed.has(dep)) });
            }

            waves.push(wave);
            for (const task of wave) {
                remaining.delete(task.id);
                completed.add(task.id);
            }
        }

        return waves;
    }

    /** Emit an orchestration event via the configured callback. */
    private emit(event: OrchestrationEvent): void {
        try {
            this.config.onEvent?.(event);
        } catch {
            // Events must never crash the orchestration
        }
    }
}

/** Outcome for a run that changed no files: there is nothing it can have broken. */
const NOTHING_TO_CHECK: VerificationResult = { passed: true, ran: false, notes: [], failures: "" };

/** A function, because the compiler does not see that the baseline is set by a callback. */
function failed(result: VerificationResult | undefined): boolean {
    return result !== undefined && result.ran && !result.passed;
}

/** Characters of earlier conversation passed on; it goes to every agent of a run. */
const MAX_HISTORY_CHARS = 12_000;
/** Longest single message kept whole; pasted logs and long answers are shortened. */
const MAX_HISTORY_MESSAGE_CHARS = 4_000;

/**
 * The most recent user and assistant messages before `prompt`, within a budget and
 * starting with a user message. Tool calls and results are left out: they belong to
 * agents that had those tools, and the answers say what came of them.
 */
function conversationBefore(prompt: string, messages: ChatMessage[]): ChatMessage[] {
    const last = messages.at(-1);
    const earlier = last?.role === "user" && last.content.trim() === prompt.trim() ? messages.slice(0, -1) : messages;

    const kept: ChatMessage[] = [];
    let budget = MAX_HISTORY_CHARS;
    for (const { role, content } of [...earlier].reverse()) {
        if ((role !== "user" && role !== "assistant") || content.trim() === "") continue;
        const text = content.length > MAX_HISTORY_MESSAGE_CHARS
            ? content.slice(0, MAX_HISTORY_MESSAGE_CHARS) + "\n[… shortened]"
            : content;
        if (text.length > budget) break;
        budget -= text.length;
        kept.unshift({ role, content: text });
    }
    while (kept[0]?.role === "assistant") kept.shift();
    return kept;
}

/** The conversation as plain text, for prompts that quote it rather than continue it. */
function transcriptOf(history: ChatMessage[]): string {
    return history.map((m) => `${m.role}: ${m.content}`).join("\n\n");
}

/** What a run that did not finish had done, as a message for the conversation. None if nothing. */
function workDone(tasks: SubTask[], files: string[]): ChatMessage[] {
    const completed = tasks.filter((t) => t.status === "completed");
    if (completed.length === 0 && files.length === 0) return [];
    const parts = [
        ...completed.map((t) => `Finished: ${t.title}\n${(t.result ?? "").slice(0, MAX_TASK_RESULT_CHARS)}`),
        ...(files.length > 0 ? [`Files written or edited:\n${files.map((f) => `  - ${f}`).join("\n")}`] : []),
    ];
    return [{ role: "assistant", content: parts.join("\n\n"), timestamp: new Date() }];
}
/** Longest account of one finished task kept in the message above. */
const MAX_TASK_RESULT_CHARS = 2000;

/** Paths an agent successfully wrote or edited, in order, without duplicates. */
function filesWrittenBy(calls: ToolCall[], results: ToolResult[]): string[] {
    const succeeded = new Set(results.filter((r) => !r.isError).map((r) => r.toolCallId));
    const paths = calls
        .filter((c) => (c.name === "write_file" || c.name === "edit_file") && succeeded.has(c.id))
        .map((c) => c.arguments["path"])
        .filter((p): p is string => typeof p === "string");
    return [...new Set(paths)];
}
