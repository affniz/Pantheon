import chalk from "chalk";
import { PantheonApiClient } from "../api-client.js";
import { ensureServerRunning, getServerUrl } from "../server-manager.js";
import { resolveToken } from "../credentials.js";
import { completeId, completeSessionId } from "../short-id.js";

const dim = chalk.hex("#6B7280");
const accent = chalk.hex("#56B6C2");
const brand = chalk.hex("#F5A623");
const muted = chalk.hex("#4B5563");

function timeAgo(isoString: string): string {
    const seconds = Math.floor((Date.now() - new Date(isoString).getTime()) / 1000);
    if (seconds < 60) return "just now";
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days === 1) return "yesterday";
    if (days < 30) return `${days}d ago`;
    return new Date(isoString).toLocaleDateString();
}

function formatDuration(startMs?: number | null, endMs?: number | null): string {
    if (typeof startMs !== "number" || typeof endMs !== "number") return "-";
    const ms = endMs - startMs;
    if (ms < 1000) return `${ms}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Shape of an agent node as returned by GET /api/agents.
 * Mirrors the `agent_nodes` table columns (camelCased by Drizzle).
 */
interface AgentRow {
    agentId: string;
    role: string;
    modelId: string;
    parentAgentId?: string | null;
    sessionId: string;
    taskId?: string | null;
    status: string;
    result?: string | null;
    error?: string | null;
    startTime: number;
    endTime?: number | null;
    createdAt: string;
}

function formatStatus(status: string): string {
    switch (status.toLowerCase()) {
        case "running": return chalk.blue(status);
        case "completed": return chalk.green(status);
        case "failed": return chalk.red(status);
        case "paused": return chalk.yellow(status);
        default: return dim(status);
    }
}

export async function agentsList(opts: { limit?: number }) {
    await ensureServerRunning();
    const client = new PantheonApiClient();
    const limit = opts.limit ?? 20;

    let agents: AgentRow[];
    try {
        agents = (await client.listAgents({ limit })) as AgentRow[];
    } catch (err) {
        console.error(chalk.red(`  Failed to fetch agents: ${err instanceof Error ? err.message : String(err)}`));
        process.exit(1);
    }

    if (agents.length === 0) {
        console.log(dim("\n  No agents found.\n"));
        return;
    }

    console.log("");
    console.log(`  ${brand.bold("◆")} ${chalk.white.bold("Recent Agents")}`);
    console.log(`  ${dim("─".repeat(85))}`);
    console.log(
        `  ${dim("ID".padEnd(10))} ${"ROLE".padEnd(15)} ${"STATUS".padEnd(12)} ${"MODEL".padEnd(20)} ${"STARTED".padEnd(12)} DURATION`
    );
    console.log(`  ${dim("─".repeat(85))}`);

    for (const a of agents) {
        const id = accent(a.agentId.slice(0, 8));
        const role = (a.role || "agent").slice(0, 14).padEnd(15);
        const rawStatus = a.status || "unknown";
        const status = formatStatus(rawStatus) + " ".repeat(Math.max(0, 12 - rawStatus.length));
        const model = (a.modelId || "-").slice(0, 19).padEnd(20);
        const started = (a.createdAt ? timeAgo(a.createdAt) : "-").padEnd(12);
        const duration = formatDuration(a.startTime, a.endTime);

        console.log(`  ${id}  ${role} ${status} ${model} ${dim(started)} ${duration}`);
    }

    console.log(`  ${dim("─".repeat(85))}`);
    console.log("");
}

export async function agentsShow(id: string) {
    await ensureServerRunning();
    const client = new PantheonApiClient();

    const agentId = await completeId("agent", id, async () =>
        ((await client.listAgents({ limit: 500 })) as AgentRow[]).map((a) => a.agentId));
    const agent = (await client.getAgent(agentId)) as AgentRow;

    console.log("");
    console.log(`  ${brand.bold("◆")} ${chalk.white.bold("Agent Details")}`);
    console.log(`  ${dim("─".repeat(60))}`);
    console.log(`  ${dim("ID:")}        ${accent(agent.agentId)}`);
    console.log(`  ${dim("Role:")}      ${agent.role || "agent"}`);
    console.log(`  ${dim("Status:")}    ${formatStatus(agent.status || "unknown")}`);
    console.log(`  ${dim("Session:")}   ${agent.sessionId || "-"}`);
    console.log(`  ${dim("Model:")}     ${agent.modelId || "-"}`);
    if (agent.parentAgentId) console.log(`  ${dim("Parent:")}    ${agent.parentAgentId}`);
    if (agent.taskId) console.log(`  ${dim("Task:")}      ${agent.taskId}`);
    console.log(`  ${dim("Started:")}   ${agent.startTime ? new Date(agent.startTime).toLocaleString() : "-"}`);
    console.log(`  ${dim("Ended:")}     ${agent.endTime ? new Date(agent.endTime).toLocaleString() : "-"}`);
    console.log(`  ${dim("Duration:")}  ${formatDuration(agent.startTime, agent.endTime)}`);

    if (agent.error) {
        console.log(`\n  ${chalk.red.bold("Error:")}`);
        console.log(`  ${chalk.red(agent.error)}`);
    }

    if (agent.result) {
        console.log(`\n  ${dim("Result:")}`);
        const resultPreview = typeof agent.result === "string" 
            ? agent.result 
            : JSON.stringify(agent.result, null, 2);
        
        // Print with indentation
        const lines = resultPreview.split('\n');
        for (const line of lines) {
            console.log(`  ${line}`);
        }
    }

    console.log("");
}

export async function agentsPlan(session: string) {
    await ensureServerRunning();
    const client = new PantheonApiClient();
    const sessionId = await completeSessionId(client, session);

    let agents: AgentRow[];
    try {
        agents = (await client.listAgents({ sessionId, limit: 500 })) as AgentRow[];
    } catch (err) {
        console.error(chalk.red(`  Failed to fetch agents for session "${sessionId}".`));
        process.exit(1);
    }

    const orchestrators = agents.filter(a => a.role === "orchestrator" || a.role === "planner");

    if (orchestrators.length === 0) {
        console.error(chalk.red(`  No orchestrator agent found for session "${sessionId}".`));
        process.exit(1);
    }

    // Default to the most recent orchestrator
    const orchestrator = orchestrators.sort((a, b) => b.startTime - a.startTime)[0]!;

    let plan;
    try {
        plan = await client.getAgentPlan(orchestrator.agentId);
    } catch {
        console.error(chalk.red(`  Failed to fetch plan for agent "${orchestrator.agentId}".`));
        process.exit(1);
    }

    console.log("");
    console.log(`  ${brand.bold("◆")} ${chalk.white.bold(`Task Plan for Session ${accent(sessionId.slice(0, 8))}`)}`);
    console.log(`  ${dim(`Orchestrator Agent: ${orchestrator.agentId}`)}`);
    console.log(`  ${dim("─".repeat(80))}`);

    if (!plan || !plan.tasks || plan.tasks.length === 0) {
        console.log(dim("  No tasks found in plan."));
    } else {
        // Sub-task IDs are stored as `${planId}_${localId}`; show the local part.
        const shortId = (id: string) => id.includes("_") ? id.slice(id.lastIndexOf("_") + 1) : id;
        for (const task of plan.tasks) {
            const status = formatStatus(task.status || "pending");
            const taskId = accent(shortId(task.id));
            const role = task.taskRole ? muted(`[${task.taskRole}] `) : "";
            const desc = task.title || task.description || "Unknown task";

            console.log(`  [${status}] ${taskId}: ${role}${desc}`);

            if (task.dependencies && task.dependencies.length > 0) {
                console.log(`    ${dim("Depends on:")} ${task.dependencies.map(shortId).join(", ")}`);
            }
            if (task.result) {
                const resPreview = typeof task.result === "string" 
                    ? task.result.replace(/\n/g, " ").slice(0, 60) + (task.result.length > 60 ? "…" : "")
                    : JSON.stringify(task.result).slice(0, 60) + "...";
                console.log(`    ${dim("Result:")} ${resPreview}`);
            }
        }
    }

    console.log(`  ${dim("─".repeat(80))}`);
    console.log("");
}

// ── Live feed (v0.9) ─────────────────────────────────────────────────────────

/** One line per event, in the vocabulary of the chat stream. */
function describeEvent(type: string, data: Record<string, unknown>): string | undefined {
    const short = (v: unknown, n = 70) => String(v ?? "").replace(/\s+/g, " ").slice(0, n);
    switch (type) {
        case "routing":
            return `${accent("route")}    ${String(data["tier"])} → ${String(data["selectedModelId"])} ${dim(short(data["reason"], 50))}`;
        case "plan_created": {
            const tasks = ((data["plan"] as { tasks?: unknown[] } | undefined)?.tasks ?? []).length;
            return `${brand("plan")}     ${tasks} sub-task${tasks === 1 ? "" : "s"}`;
        }
        case "agent_spawned": {
            const agent = (data["agent"] ?? {}) as Record<string, unknown>;
            return `${chalk.green("spawn")}    ${String(agent["role"])} ${dim(String(agent["modelId"] ?? ""))}`;
        }
        case "agent_completed":
            return `${chalk.green("done")}     agent ${short(data["agentId"], 8)} ${dim(short(data["result"]))}`;
        case "agent_failed":
            return `${chalk.red("failed")}   agent ${short(data["agentId"], 8)} ${dim(short(data["error"]))}`;
        case "tool_call":
            return `${accent("tool")}     ${String(data["name"])} ${dim(short(JSON.stringify(data["arguments"] ?? {})))}`;
        case "tool_result":
            return `${data["isError"] ? chalk.red("tool err") : dim("tool ok ")} ${dim(short(data["content"]))}`;
        case "tool_permission_required":
            return `${chalk.yellow("approve?")} ${String(data["toolName"])} ${dim("(waiting for the user)")}`;
        case "review_result":
            return `${brand("review")}   ${data["approved"] ? chalk.green("approved") : chalk.yellow("not approved")} ${dim(short(data["feedback"]))}`;
        case "model_fallback":
            return `${chalk.yellow("failover")} ${String(data["from"])} → ${String(data["to"])}`;
        case "warning":
            return `${chalk.yellow("warning")}  ${short(data["message"], 100)}`;
        case "error":
            return `${chalk.red("error")}    ${short(data["message"], 100)}`;
        case "done":
            return `${chalk.green("finished")} ${dim(`${String(data["iterations"] ?? 0)} iteration(s)`)}`;
        case "orchestration_start":
        case "orchestration_done":
        case "consensus_model_start":
        case "consensus_model_done":
        case "consensus_done":
            return `${dim(type)}`;
        default:
            return undefined;
    }
}

/**
 * pantheon agents watch [--session <id>] [--json]
 *
 * Follows live activity over the server's WebSocket feed: routing decisions, tool
 * calls and the agent lifecycle of every session (or one), as they happen — also
 * for chats running in another terminal. Ctrl+C to stop.
 */
export async function agentsWatch(opts: { session?: string; json?: boolean }): Promise<void> {
    await ensureServerRunning();
    const server = getServerUrl();
    const token = resolveToken(server);
    const sessionId = opts.session ? await completeSessionId(new PantheonApiClient(server), opts.session) : undefined;

    const url = new URL(server.replace(/^http/, "ws") + "/api/ws");
    if (sessionId) url.searchParams.set("sessionId", sessionId);
    // The WebSocket API cannot send an Authorization header, hence the query parameter
    if (token) url.searchParams.set("access_token", token);

    const ws = new WebSocket(url);
    let opened = false;

    ws.addEventListener("open", () => {
        opened = true;
        if (!opts.json) {
            console.log("");
            console.log(`  ${brand.bold("◆")} ${chalk.white.bold("Live agent activity")} ${dim(sessionId ? `session ${sessionId.slice(0, 8)}` : "all sessions")}`);
            console.log(`  ${dim("Waiting for events… (Ctrl+C to stop)")}`);
            console.log("");
        }
    });

    ws.addEventListener("message", (evt) => {
        if (opts.json) {
            console.log(String(evt.data));
            return;
        }
        let msg: { type: string; sessionId?: string; timestamp?: number; data?: Record<string, unknown> };
        try {
            msg = JSON.parse(String(evt.data));
        } catch {
            return;
        }
        if (!msg.sessionId) return; // connected / pong / subscribed
        const line = describeEvent(msg.type, msg.data ?? {});
        if (!line) return;
        const time = new Date(msg.timestamp ?? Date.now()).toLocaleTimeString();
        console.log(`  ${dim(time)}  ${dim(msg.sessionId.slice(0, 8))}  ${line}`);
    });

    await new Promise<void>((resolve) => {
        ws.addEventListener("close", (evt) => {
            if (!opened) {
                console.error(
                    chalk.red(`\n  ✗ Could not open the live feed at ${server}`) +
                    dim(token ? "" : " — if the server requires authentication, run `pantheon auth login`.") + "\n",
                );
                process.exitCode = 1;
            } else if (!opts.json) {
                console.log(dim(`\n  Feed closed${evt.reason ? `: ${evt.reason}` : ""}.\n`));
            }
            resolve();
        });
        process.once("SIGINT", () => ws.close());
    });
}
