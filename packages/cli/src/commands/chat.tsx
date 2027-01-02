import React, { useState, useMemo, useRef, useCallback, useEffect } from "react";
import { render, Box, useInput } from "ink";
import chalk from "chalk";
import os from "node:os";
import { ensureServerRunning, getServerUrl, getServerLogPath } from "../server-manager.js";
import { PantheonApiClient } from "../api-client.js";
import { findSession } from "../find-session.js";
import type { PermissionDecision } from "@pantheon/core";
import { PANTHEON_VERSION } from "@pantheon/shared";
import type { ChatMessage, RoutingDecision, Session, ToolCall, ToolResult } from "@pantheon/shared";
import { Message, StreamingMessage } from "../ui/message.js";
import { InputBox } from "../ui/input-box.js";
import { KeyHints } from "../ui/key-hints.js";
import { StatusBar } from "../ui/status-bar.js";
import { ToolCallDisplay, ToolResultDisplay } from "../ui/tool-call.js";
import { ToolPermission } from "../ui/tool-permission.js";

/** Events rendered inline during an agent turn */
type AgentEvent =
    | { type: "tool_call"; call: ToolCall; safety: "safe" | "destructive" }
    | { type: "tool_result"; result: ToolResult }
    | { type: "permission_prompt"; toolCallId: string; toolName: string; args: Record<string, unknown>; safety: "safe" | "destructive"; resolve: (decision: PermissionDecision) => void };

interface Props {
    modelId?: string;
    noTools?: boolean | undefined;
    /** Id of the session to continue */
    resume?: string | undefined;
    noSave?: boolean | undefined;
    budget?: "low" | "medium" | "high";
    /** true: always use several agents; false: never. Default: the server decides per prompt */
    orchestrate?: boolean | undefined;
    /** v0.8: Enable multi-model consensus fan-out */
    consensus?: boolean;
    /** v0.8: A/B experiment ID to route through */
    experimentId?: string;
}

/** Exported for tests; use `chatCommand` */
export function ChatApp({ modelId: initialModelId, noTools = false, resume, noSave, budget = "medium", orchestrate, consensus = false, experimentId }: Props) {
    const client = useMemo(() => new PantheonApiClient(getServerUrl()), []);

    // Session state
    const [sessionId, setSessionId] = useState<string | null>(null);
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [isInitializing, setIsInitializing] = useState(true);

    // Model selector (kept client-side for display only — routing happens server-side)
    const [modelOptions, setModelOptions] = useState<string[]>(["auto"]);
    const [selectedIndex, setSelectedIndex] = useState(0);

    const [input, setInput] = useState("");
    const [isStreaming, setIsStreaming] = useState(false);
    const [streamedText, setStreamedText] = useState("");
    const [decision, setDecision] = useState<RoutingDecision | null>(null);
    const [lastOutputChars, setLastOutputChars] = useState<number | null>(null);
    const [agentEvents, setAgentEvents] = useState<AgentEvent[]>([]);
    const [completedEvents, setCompletedEvents] = useState<AgentEvent[]>([]);

    const submittingRef = useRef(false);

    // Fetch models and initialize session on mount
    useEffect(() => {
        void (async () => {
            try {
                // Load model list from API
                const { models, defaultModel } = await client.listModels();
                const ids = models.map((m) => m.id);
                setModelOptions(["auto", ...ids]);

                if (initialModelId) {
                    const idx = ["auto", ...ids].indexOf(initialModelId);
                    if (idx >= 0) setSelectedIndex(idx);
                }

                // Resolve session
                if (!noSave) {
                    if (resume) {
                        setSessionId(resume);
                        const msgs = await client.getSessionMessages(resume);
                        // Tool calls and results are part of the stored transcript; show the conversation only
                        setMessages(msgs.filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim() !== ""));
                    }
                    // Session ID will be assigned by the server on first chat call
                }
            } catch (err) {
                // Server not reachable — we'll get an error when submitting
            } finally {
                setIsInitializing(false);
            }
        })();
    }, []);

    const currentOption = modelOptions[selectedIndex] ?? "auto";
    const effectiveModelId = currentOption === "auto" ? undefined : currentOption;
    const isManual = currentOption !== "auto";
    const displayModelId = currentOption;

    useInput((ch, key) => {
        if (key.ctrl && ch.toLowerCase() === "c") process.exit(0);
        if (key.tab && !isStreaming) {
            setSelectedIndex((prev) => (prev + 1) % modelOptions.length);
        }
    });

    const handleSubmit = useCallback(async (value: string) => {
        if (!value.trim() || isStreaming || submittingRef.current || isInitializing) return;
        submittingRef.current = true;

        const userMessage: ChatMessage = {
            role: "user",
            content: value.trim(),
            timestamp: new Date(),
        };

        const updated = [...messages, userMessage];
        setMessages(updated);
        setInput("");
        setIsStreaming(true);
        setStreamedText("");
        setLastOutputChars(null);
        setAgentEvents([]);
        setCompletedEvents([]);

        const removePrompt = (toolCallId: string) =>
            setAgentEvents((prev) => prev.filter((e) => e.type !== "permission_prompt" || e.toolCallId !== toolCallId));

        try {
            let accumulatedText = "";
            let finalSessionId = sessionId;
            let iterations = 1;

            const stream = client.chat({
                ...(sessionId ? { sessionId } : {}),
                ...(noSave ? { save: false } : {}),
                prompt: value.trim(),
                ...(effectiveModelId ? { model: effectiveModelId } : {}),
                ...((noTools) ? { noTools: true } : {}),
                workingDir: process.cwd(),
                // Budget controls
                ...(budget === "low" ? { orchestrate: false } : orchestrate !== undefined ? { orchestrate } : {}),
                ...(budget === "high" ? { maxSubTasks: 6 } : {}),
                ...(budget === "medium" ? { maxSubTasks: 3 } : {}),
                // v0.8 features
                ...(consensus ? { consensus: true } : {}),
                ...(experimentId ? { experimentId } : {}),
            });

            for await (const evt of stream) {
                switch (evt.event) {
                    case "routing":
                        setDecision(evt.data as RoutingDecision);
                        break;

                    case "text":
                        accumulatedText += evt.data.content;
                        setStreamedText(accumulatedText);
                        break;

                    case "tool_call": {
                        const d = evt.data;
                        const call: ToolCall = { id: d.id, name: d.name, arguments: d.arguments };
                        setAgentEvents((prev) => [...prev, { type: "tool_call", call, safety: d.safety }]);
                        break;
                    }

                    case "tool_permission_required": {
                        const d = evt.data;
                        // Show the prompt and keep reading: the server is the one waiting for the
                        // answer, and it says so here when it stops waiting.
                        setAgentEvents((prev) => [
                            ...prev,
                            {
                                type: "permission_prompt",
                                toolCallId: d.toolCallId,
                                toolName: d.toolName,
                                args: d.args,
                                safety: d.safety,
                                resolve: (decision: PermissionDecision) => {
                                    removePrompt(d.toolCallId);
                                    client.respondToToolPermission(d.toolCallId, decision).catch((err: unknown) => {
                                        const reason = err instanceof Error ? err.message : String(err);
                                        accumulatedText += `\n⚠  Your answer for ${d.toolName} was not accepted: ${reason}\n`;
                                        setStreamedText(accumulatedText);
                                    });
                                },
                            },
                        ]);
                        break;
                    }

                    case "tool_permission_expired": {
                        const d = evt.data;
                        removePrompt(d.toolCallId);
                        accumulatedText += `\n⚠  ${d.toolName} was not run: no answer within ${d.afterSeconds} seconds\n`;
                        setStreamedText(accumulatedText);
                        break;
                    }

                    case "tool_result": {
                        const d = evt.data;
                        const result: ToolResult = {
                            toolCallId: d.toolCallId,
                            name: "",
                            content: d.content,
                            isError: d.isError,
                        };
                        setAgentEvents((prev) => [...prev, { type: "tool_result", result }]);
                        break;
                    }

                    case "done":
                        finalSessionId = evt.data.sessionId;
                        iterations = evt.data.iterations;
                        break;

                    case "error":
                        // An unsaved conversation does not survive a restart of the server
                        if (noSave && evt.data.sessionNotFound) finalSessionId = null;
                        // The server has the message: stay in its session, so "try again" makes sense
                        else if (evt.data.sessionId) finalSessionId = evt.data.sessionId;
                        accumulatedText =
                            `✗ ${evt.data.message}` +
                            (evt.data.hint ? `\n  ${evt.data.hint}` : "") +
                            `\n  Full error: ${getServerLogPath().replace(os.homedir(), "~")}`;
                        setStreamedText(accumulatedText);
                        break;

                    case "warning":
                        accumulatedText += `\n⚠  ${evt.data.message}\n`;
                        setStreamedText(accumulatedText);
                        break;


                    case "orchestration_start": {
                        const d = evt.data;
                        const prefix = `\n⚙  Orchestrating with ${d.taskCount} parallel tasks (plan: ${d.planId.slice(0, 8)})\n`;
                        accumulatedText += prefix;
                        setStreamedText(accumulatedText);
                        break;
                    }

                    case "plan_created": {
                        const plan = evt.data.plan as {
                            tasks?: Array<{ id: string; title: string; taskRole?: string }>;
                        };
                        if (plan?.tasks && plan.tasks.length > 0) {
                            const roleIcon = (r?: string) =>
                                r === "code" ? "[code]" : r === "debug" ? "[debug]" : "[general]";
                            const taskList = plan.tasks
                                .map((t, i) => `  ${i + 1}. ${roleIcon(t.taskRole)} ${t.title}`)
                                .join("\n");
                            accumulatedText += `\n◆ Plan (${plan.tasks.length} sub-task${plan.tasks.length !== 1 ? "s" : ""}):\n${taskList}\n`;
                            setStreamedText(accumulatedText);
                        }
                        break;
                    }

                    case "agent_spawned": {
                        const agent = evt.data.agent as { taskId?: string; role?: string };
                        if (agent?.taskId) {
                            // Sub-task IDs are `${planId}_${localId}` — show the local part only
                            const shortTask = agent.taskId.slice(agent.taskId.lastIndexOf("_") + 1);
                            accumulatedText += `\n  ▶ [${agent.role ?? "executor"}] started ${shortTask}`;
                            setStreamedText(accumulatedText);
                        }
                        break;
                    }

                    case "agent_completed": {
                        const d = evt.data;
                        accumulatedText += `\n  ✓ [agent:${String(d.agentId).slice(0, 6)}] completed`;
                        setStreamedText(accumulatedText);
                        break;
                    }

                    case "agent_failed": {
                        const d = evt.data;
                        const label = String(d.agentId);
                        const shortLabel = label.includes("_") ? label.slice(label.lastIndexOf("_") + 1) : label.slice(0, 6);
                        accumulatedText += `\n  ✗ [agent:${shortLabel}] failed: ${d.error}`;
                        setStreamedText(accumulatedText);
                        break;
                    }

                    case "review_result": {
                        const d = evt.data;
                        const icon = d.approved ? "✅" : "⚠️";
                        accumulatedText += `\n\n${icon} Review: ${d.feedback}\n\n`;
                        setStreamedText(accumulatedText);
                        break;
                    }

                    case "verification": {
                        const d = evt.data;
                        const label = d.round === 0 ? "Verification" : `Verification after fix ${d.round}`;
                        const outcome = d.ran === false
                            ? `not run (${d.summary})`
                            : d.passed
                            ? "✓ passed"
                            : d.baselineFailing
                                ? "✗ failing (already failing before this request)"
                                : "✗ failed";
                        accumulatedText += `\n🔎 ${label}: ${outcome}\n`;
                        setStreamedText(accumulatedText);
                        break;
                    }

                    case "orchestration_done":
                        // Final response arrives via the "text" event — nothing extra needed here
                        break;

                    // v0.8 events
                    case "model_fallback": {
                        const d = evt.data;
                        accumulatedText += `\n⚠  Fell back from ${d.from} → ${d.to} (${d.reason})\n`;
                        setStreamedText(accumulatedText);
                        break;
                    }

                    case "consensus_model_start": {
                        const d = evt.data;
                        accumulatedText += `\n  ◆ Querying ${d.modelId}…`;
                        setStreamedText(accumulatedText);
                        break;
                    }

                    case "consensus_model_done": {
                        const d = evt.data;
                        if (d.error) {
                            accumulatedText += `\n  ✗ ${d.modelId} failed: ${d.error}`;
                        } else {
                            accumulatedText += `\n  ✓ ${d.modelId} responded (${d.latencyMs}ms)`;
                        }
                        setStreamedText(accumulatedText);
                        break;
                    }

                    case "consensus_done": {
                        const d = evt.data;
                        const successCount = (d.responses as any[]).filter((r: any) => !r.error).length;
                        accumulatedText += `\n\n◆ Consensus: ${successCount}/${d.responses.length} models responded. Synthesis took ${d.synthesisLatencyMs}ms.\n\n`;
                        setStreamedText(accumulatedText);
                        break;
                    }
                }
            }

            // Update session id from server response
            setSessionId(finalSessionId);

            const assistantMsg: ChatMessage = {
                role: "assistant",
                content: accumulatedText,
                timestamp: new Date(),
            };

            setLastOutputChars(accumulatedText.length);
            setCompletedEvents((current) => current);
            setMessages([...updated, assistantMsg]);
            setAgentEvents([]);

        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            setMessages([
                ...updated,
                { role: "assistant", content: `Error: ${errorMsg}`, timestamp: new Date() },
            ]);
            setAgentEvents([]); // a prompt left over from the failed turn has nobody waiting for it
        }

        setStreamedText("");
        setIsStreaming(false);
        submittingRef.current = false;
    }, [messages, isStreaming, effectiveModelId, client, noTools, sessionId, noSave, isInitializing]);

    return (
        <Box flexDirection="column" padding={1}>
            {/* Message history */}
            {messages.map((msg, i) => {
                const isLastAssistant = msg.role === "assistant" && i === messages.length - 1;
                return (
                    <React.Fragment key={i}>
                        {isLastAssistant && completedEvents.map((event, ei) => {
                            switch (event.type) {
                                case "tool_call":
                                    return <ToolCallDisplay key={`cte-tc-${ei}`} call={event.call} safety={event.safety} />;
                                case "tool_result":
                                    return <ToolResultDisplay key={`cte-tr-${ei}`} result={event.result} />;
                                default:
                                    return null;
                            }
                        })}
                        <Message
                            message={msg}
                            isLast={i === messages.length - 1}
                            decision={msg.role === "assistant" ? decision : null}
                            outputChars={
                                msg.role === "assistant" && i === messages.length - 1
                                    ? lastOutputChars
                                    : null
                            }
                        />
                    </React.Fragment>
                );
            })}

            {/* Live agent events */}
            {agentEvents.map((event, i) => {
                switch (event.type) {
                    case "tool_call":
                        return <ToolCallDisplay key={`tc-${i}`} call={event.call} safety={event.safety} />;
                    case "tool_result":
                        return <ToolResultDisplay key={`tr-${i}`} result={event.result} />;
                    case "permission_prompt":
                        // Agents working in parallel can ask at the same time. One prompt at a
                        // time, or a single key press would answer them all.
                        if (event !== agentEvents.find((e) => e.type === "permission_prompt")) return null;
                        return (
                            <ToolPermission
                                key={event.toolCallId}
                                toolName={event.toolName}
                                args={event.args}
                                safety={event.safety}
                                onDecision={event.resolve}
                            />
                        );
                }
            })}

            {isStreaming && <StreamingMessage text={streamedText} />}

            <InputBox
                value={input}
                onChange={setInput}
                onSubmit={handleSubmit}
                modelId={displayModelId}
                tier={decision?.tier}
                isManual={isManual}
                isStreaming={isStreaming}
            />

            <KeyHints />
            <StatusBar
                modelId={displayModelId}
                isManual={isManual}
                tier={decision?.tier}
            />
        </Box>
    );
}

// Logo printed once before Ink mounts
const LOGO_LINES: readonly [string, string][] = [
    [" ██████╗  █████╗ ███╗   ██╗████████╗██╗  ██╗███████╗ ██████╗ ███╗   ██╗", "#FFD700"],
    [" ██╔══██╗██╔══██╗████╗  ██║╚══██╔══╝██║  ██║██╔════╝██╔═══██╗████╗  ██║", "#F9BD18"],
    [" ██████╔╝███████║██╔██╗ ██║   ██║   ███████║█████╗  ██║   ██║██╔██╗ ██║", "#F5A623"],
    [" ██╔═══╝ ██╔══██║██║╚██╗██║   ██║   ██╔══██║██╔══╝  ██║   ██║██║╚██╗██║", "#E49B20"],
    [" ██║     ██║  ██║██║ ╚████║   ██║   ██║  ██║███████╗╚██████╔╝██║ ╚████║", "#D5911D"],
    [" ╚═╝     ╚═╝  ╚═╝╚═╝  ╚═══╝   ╚═╝   ╚═╝  ╚═╝╚══════╝ ╚═════╝ ╚═╝  ╚═══╝", "#C68A1A"],
];

/** What is wrong with `--model <wanted>`, or undefined. Exported for tests. */
export async function unknownModel(client: Pick<PantheonApiClient, "listModels">, wanted: string): Promise<string | undefined> {
    try {
        const ids = (await client.listModels()).models.map((m) => m.id);
        return ids.includes(wanted) ? undefined : `There is no model "${wanted}". Configured: ${ids.join(", ")}.`;
    } catch (err) {
        return `Could not check the model: ${err instanceof Error ? err.message : String(err)}`;
    }
}

export async function chatCommand(
    modelId?: string,
    noTools?: boolean,
    resume?: string | boolean,
    noSave?: boolean,
    budget?: "low" | "medium" | "high",
    consensus?: boolean,
    experimentId?: string,
    orchestrate?: boolean,
) {
    // Each of these answers without the agents that --orchestrate asks for
    const without = noTools ? "--no-tools" : consensus ? "--consensus" : budget === "low" ? "--budget low" : undefined;
    if (orchestrate && without) {
        console.error(chalk.red(`\n  ✗ --orchestrate and ${without} cannot be combined: ${without} works without multiple agents.\n`));
        process.exit(1);
    }
    if (resume && noSave) {
        console.error(chalk.red("\n  ✗ --resume and --no-save cannot be combined: a resumed session is a saved one.\n"));
        process.exit(1);
    }

    // Auto-start the server if not running
    try {
        await ensureServerRunning();
    } catch (err) {
        console.error(chalk.red(`\n  ✗ Cannot start Pantheon server: ${err instanceof Error ? err.message : String(err)}`));
        console.error(chalk.hex("#6B7280")("  Run `pnpm turbo build` to build the server, then try again.\n"));
        process.exit(1);
    }

    if (modelId) {
        // The chat itself would fall back to automatic routing, and say so only in its status bar
        const problem = await unknownModel(new PantheonApiClient(getServerUrl()), modelId);
        if (problem) {
            console.error(chalk.red(`\n  ✗ ${problem}\n`));
            process.exit(1);
        }
    }

    console.log("");
    for (const [line, color] of LOGO_LINES) {
        console.log(chalk.hex(color)(line));
    }
    console.log(chalk.hex("#6B7280")(`                              v${PANTHEON_VERSION}`));
    console.log("");

    let session: Session | undefined;
    if (resume) {
        try {
            session = await findSession(new PantheonApiClient(getServerUrl()), resume);
        } catch (err) {
            console.error(chalk.red(`  ✗ Cannot resume: ${err instanceof Error ? err.message : String(err)}\n`));
            process.exit(1);
        }
        if (session) {
            console.log(chalk.hex("#56B6C2")(`  Resuming "${session.title}"\n`));
        } else if (typeof resume === "string") {
            // Starting an empty session instead would look like the conversation was lost
            console.error(chalk.red(`  ✗ No session "${resume}". See \`pantheon sessions list --all\`.\n`));
            process.exit(1);
        } else {
            console.log(chalk.hex("#6B7280")("  No earlier session — starting a new one\n"));
        }
    }

    if (noSave) {
        console.log(chalk.hex("#6B7280")("  Not saving — this conversation is gone when you leave\n"));
    }

    if (noTools) {
        console.log(chalk.hex("#6B7280")("  Tools disabled — running in pure chat mode\n"));
    }

    if (budget === "low") {
        console.log(chalk.hex("#6B7280")("  Budget: low — orchestration disabled\n"));
    } else if (budget === "high") {
        console.log(chalk.hex("#6B7280")("  Budget: high — up to 6 parallel sub-tasks\n"));
    }

    if (orchestrate !== undefined) {
        console.log(chalk.hex("#6B7280")(orchestrate
            ? "  Orchestration: always — every prompt goes to multiple agents\n"
            : "  Orchestration: off — a single agent answers\n"));
    }

    if (consensus) {
        console.log(chalk.hex("#56B6C2")("  Consensus mode — fanning out to multiple models\n"));
    }

    if (experimentId) {
        console.log(chalk.hex("#6B7280")(`  A/B experiment: ${experimentId}\n`));
    }

    render(
        <ChatApp
            {...(modelId ? { modelId } : {})}
            noTools={noTools ?? false}
            resume={session?.id}
            noSave={noSave}
            budget={budget ?? "medium"}
            orchestrate={orchestrate}
            {...(consensus ? { consensus: true } : {})}
            {...(experimentId ? { experimentId } : {})}
        />
    );
}