#!/usr/bin/env node

import "./env.js";
import { Command } from "commander";
import chalk from "chalk";
import { PANTHEON_VERSION } from "@pantheon/shared";
import { chatCommand } from "./commands/chat.js";
import { listModels, addModel, removeModel, setDefaultModel } from "./commands/models.js";
import { costSummary, costRecent, costReset } from "./commands/cost.js";
import { sessionsList, sessionsShow, sessionsDelete, sessionsArchive } from "./commands/sessions.js";
import { traceList, traceShow, traceClear } from "./commands/trace.js";
import { agentsList, agentsShow, agentsPlan, agentsWatch } from "./commands/agents.js";
import { pluginsList, pluginsInstall, pluginsRemove, pluginsInfo } from "./commands/plugins.js";
import { consensusList, consensusShow } from "./commands/consensus.js";
import { abList, abComparison } from "./commands/ab.js";
import { ensureServerRunning, stopServer, isServerRunning, getServerPid, getServerUrl } from "./server-manager.js";
import { doctorCommand } from "./commands/doctor.js";
import { dbStatus, dbMigrate } from "./commands/db.js";
import { evalCommand } from "./commands/eval.js";
import { memoryStatus, memorySearch, memoryReindex, memoryClear } from "./commands/memory.js";
import { authLogin, authLogout, authStatus, authTokenCreate, authTokenList, authTokenRevoke, authUsersList, authUsersRemove } from "./commands/auth.js";

// Brand colors matching theme.ts
const brand = chalk.hex("#F5A623");
const accent = chalk.hex("#56B6C2");
const dim = chalk.hex("#6B7280");
const muted = chalk.hex("#4B5563");
const border = chalk.hex("#3A3A3A");

const LOGO = [
    ["  ██████╗  █████╗ ███╗   ██╗████████╗██╗  ██╗███████╗ ██████╗ ███╗   ██╗", "#FFD700"],
    ["  ██╔══██╗██╔══██╗████╗  ██║╚══██╔══╝██║  ██║██╔════╝██╔═══██╗████╗  ██║", "#F9BD18"],
    ["  ██████╔╝███████║██╔██╗ ██║   ██║   ███████║█████╗  ██║   ██║██╔██╗ ██║", "#F5A623"],
    ["  ██╔═══╝ ██╔══██║██║╚██╗██║   ██║   ██╔══██║██╔══╝  ██║   ██║██║╚██╗██║", "#E49B20"],
    ["  ██║     ██║  ██║██║ ╚████║   ██║   ██║  ██║███████╗╚██████╔╝██║ ╚████║", "#D5911D"],
    ["  ╚═╝     ╚═╝  ╚═╝╚═╝  ╚═══╝   ╚═╝   ╚═╝  ╚═╝╚══════╝ ╚═════╝ ╚═╝  ╚═══╝", "#C68A1A"],
] as const;

function showWelcome() {
    console.log("");
    for (const [line, color] of LOGO) {
        console.log(chalk.hex(color)(line));
    }
    console.log(chalk.hex("#6B7280")(`                              v${PANTHEON_VERSION}`));
    console.log("");
    console.log(`  ${brand.bold("◆")} ${chalk.white.bold("Multi-model AI agent orchestration system")}`);
    console.log(`  ${border("─".repeat(50))}`);
    console.log("");
    console.log(`  ${accent("chat")}                ${dim("Start an agentic chat session (with tools)")}`);
    console.log(`  ${accent("chat --resume")}       ${dim("Resume the last session")}`);
    console.log(`  ${accent("chat --no-tools")}     ${dim("Chat without tool access")}`);
    console.log(`  ${accent("chat --consensus")}    ${dim("Fan-out to multiple models, synthesize the best answer")}`);
    console.log("");
    console.log(`  ${accent("sessions list")}       ${dim("List recent chat sessions")}`);
    console.log(`  ${accent("sessions show")} ${muted("<id>")}   ${dim("Show session details")}`);
    console.log(`  ${accent("sessions delete")} ${muted("<id>")} ${dim("Delete a session permanently")}`);
    console.log(`  ${accent("sessions archive")} ${muted("<id>")} ${dim("Archive a session")}`);
    console.log("");
    console.log(`  ${accent("agents list")}           ${dim("List recent orchestration runs")}`);
    console.log(`  ${accent("agents show")} ${muted("<id>")}    ${dim("Show agent details")}`);
    console.log(`  ${accent("agents plan")} ${muted("<id>")}    ${dim("Show task plan for a session")}`);
    console.log("");
    console.log(`  ${accent("consensus list")}      ${dim("List recent consensus runs")}`);
    console.log(`  ${accent("consensus show")} ${muted("<id>")} ${dim("Show per-model responses and synthesis")}`);
    console.log("");
    console.log(`  ${accent("ab list")}             ${dim("List A/B experiments")}`);
    console.log(`  ${accent("ab comparison")} ${muted("<id>")} ${dim("View A/B comparison analytics")}`);
    console.log("");
    console.log(`  ${accent("plugins list")}       ${dim("List installed plugins")}`);
    console.log(`  ${accent("plugins install")} ${muted("<src>")} ${dim("Install a plugin")}`);
    console.log(`  ${accent("plugins remove")} ${muted("<name>")} ${dim("Remove a plugin")}`);
    console.log("");
    console.log(`  ${accent("models list")}         ${dim("List configured models")}`);
    console.log(`  ${accent("models default")} ${muted("<id>")} ${dim("Set the default model")}`);
    console.log("");
    console.log(`  ${accent("cost")}                ${dim("Show usage summary")}`);
    console.log(`  ${accent("cost recent")}         ${dim("Show recent calls")}`);
    console.log(`  ${accent("cost reset")}          ${dim("Clear all usage data")}`);
    console.log("");
    console.log(`  ${accent("trace list")}          ${dim("List recent execution traces")}`);
    console.log(`  ${accent("trace show")} ${muted("<id>")}      ${dim("Show trace waterfall")}`);
    console.log(`  ${accent("trace clear")}         ${dim("Clear all trace data")}`);
    console.log("");
    console.log(`  ${accent("server status")}       ${dim("Check if the API server is running")}`);
    console.log(`  ${accent("server stop")}         ${dim("Stop the background API server")}`);
    console.log("");
    console.log(`  ${accent("doctor")}              ${dim("Check prerequisites and API key health")}`);
    console.log("");
    console.log(`  ${dim("Run")} ${accent("pantheon <command> --help")} ${dim("for more info")}`);
    console.log("");
}

const program = new Command();

program
    .name("pantheon")
    .description("Multi-model AI agent pantheon")
    .version(PANTHEON_VERSION)
    .action(() => {
        showWelcome();
    });

program
    .command("chat")
    .description("Start an interactive chat session")
    .option("-m, --model <id>", "Model ID to use (bypasses auto-routing)")
    .option("--no-tools", "Disable tool use (pure chat mode)")
    .option("-r, --resume [sessionId]", "Resume a previous session")
    .option("--no-save", "Do not save this session")
    .option(
        "--budget <level>",
        "Cost/latency budget: low (no orchestration), medium (default, up to 3 sub-tasks), high (up to 6 sub-tasks)",
        "medium"
    )
    .addOption(
        program.createOption("--orchestrate [when]", "Always split the work over several agents, or never: --orchestrate false (default: only for complex prompts)")
            .choices(["true", "false"])
            .preset("true")
    )
    .option("--consensus", "Fan-out to multiple models and synthesize the best answer (v0.8)")
    .option("--experiment <id>", "Route through an A/B experiment (v0.8)")
    .action((opts) => chatCommand(
        opts.model,
        opts.tools === false ? true : undefined,
        opts.resume,
        opts.save === false ? true : undefined,
        opts.budget as "low" | "medium" | "high",
        opts.consensus ?? false,
        opts.experiment,
        opts.orchestrate === undefined ? undefined : opts.orchestrate === "true",
    ));

// ── Models ────────────────────────────────────────────────────────────────────

const modelsCmd = program.command("models").description("Manage models");

modelsCmd
    .command("list", { isDefault: true })
    .description("List configured models")
    .action(listModels);

modelsCmd
    .command("add")
    .description("Add a model (edit ~/.pantheon/config.yml directly in v0.5)")
    .requiredOption("--id <id>", "Model ID")
    .requiredOption("--provider <provider>", "Provider name")
    .option("--name <name>", "Display name")
    .action((opts) => addModel(opts.id, opts.provider, opts.name));

modelsCmd
    .command("remove")
    .description("Remove a model (edit ~/.pantheon/config.yml directly in v0.5)")
    .argument("<id>", "Model ID to remove")
    .action(removeModel);

modelsCmd
    .command("default")
    .description("Set the default model")
    .argument("<id>", "Model ID to set as default")
    .action(setDefaultModel);

// ── Cost ──────────────────────────────────────────────────────────────────────

const costCmd = program.command("cost").description("View usage and cost stats");

costCmd
    .command("summary", { isDefault: true })
    .description("Show total usage summary (default)")
    .option("-s, --session <id>", "Only usage from this session")
    .action((opts) => costSummary(opts));

costCmd
    .command("recent")
    .description("Show last 10 calls")
    .option("-n, --num <n>", "Number of calls to show", "10")
    .option("-s, --session <id>", "Only calls from this session")
    .action((opts) => costRecent(Number(opts.num), opts.session));

costCmd
    .command("reset")
    .description("Clear all usage data")
    .action(costReset);

// ── Sessions ──────────────────────────────────────────────────────────────────

const sessionsCmd = program.command("sessions").description("Manage chat sessions");

sessionsCmd
    .command("list", { isDefault: true })
    .description("List recent sessions")
    .option("-n, --num <n>", "Number of sessions to show", "10")
    .option("-a, --all", "Include archived sessions")
    .action((opts) => sessionsList(opts));

sessionsCmd
    .command("show")
    .description("Show session details")
    .argument("<id>", "Session ID, or its first characters")
    .action(sessionsShow);

sessionsCmd
    .command("delete")
    .description("Delete a session permanently")
    .argument("<id>", "Session ID, or its first characters")
    .action(sessionsDelete);

sessionsCmd
    .command("archive")
    .description("Archive a session")
    .argument("<id>", "Session ID, or its first characters")
    .action(sessionsArchive);

// ── Agents ────────────────────────────────────────────────────────────────────

const agentsCmd = program.command("agents").description("Manage orchestration agents");

agentsCmd
    .command("list", { isDefault: true })
    .description("List recent orchestration runs")
    .option("-n, --limit <n>", "Number of agents to show", "20")
    .action((opts) => agentsList({ limit: Number(opts.limit) }));

agentsCmd
    .command("show")
    .description("Show agent details")
    .argument("<id>", "Agent ID, or its first characters")
    .action(agentsShow);

agentsCmd
    .command("watch")
    .description("Follow live agent activity (routing, tool calls, agent lifecycle) as it happens")
    .option("-s, --session <id>", "Only this session")
    .option("--json", "Print raw events, one JSON object per line")
    .action((opts) => agentsWatch(opts));

agentsCmd
    .command("plan")
    .description("Show task plan for a session")
    .argument("<sessionId>", "Session ID, or its first characters")
    .action(agentsPlan);

// ── Plugins ───────────────────────────────────────────────────────────────────

const pluginsCmd = program.command("plugins").description("Manage Pantheon plugins");

pluginsCmd
    .command("list", { isDefault: true })
    .description("List installed plugins")
    .action(pluginsList);

pluginsCmd
    .command("install")
    .description("Install a plugin from a local path or npm package")
    .argument("<source>", "Local directory path or npm package name")
    .action(pluginsInstall);

pluginsCmd
    .command("remove")
    .description("Uninstall a plugin by name")
    .argument("<name>", "Plugin name (e.g. @pantheon-plugins/github)")
    .action(pluginsRemove);

pluginsCmd
    .command("info")
    .description("Show detailed info about a plugin")
    .argument("<name>", "Plugin name")
    .action(pluginsInfo);

// ── Trace ─────────────────────────────────────────────────────────────────────

const traceCmd = program.command("trace").description("View execution traces");

traceCmd
    .command("list", { isDefault: true })
    .description("List recent traces")
    .option("-n, --limit <n>", "Number of traces to show", "20")
    .action((opts) => traceList({ limit: Number(opts.limit) }));

traceCmd
    .command("show")
    .description("Show trace waterfall for a trace ID")
    .argument("<id>", "Trace ID")
    .action(traceShow);

traceCmd
    .command("clear")
    .description("Clear all trace data")
    .action(traceClear);

// ── Consensus (v0.8) ──────────────────────────────────────────────────────────

const consensusCmd = program.command("consensus").description("View multi-model consensus runs (v0.8)");

consensusCmd
    .command("list", { isDefault: true })
    .description("List recent consensus runs")
    .option("-n, --limit <n>", "Number of runs to show", "20")
    .action((opts) => consensusList({ limit: Number(opts.limit) }));

consensusCmd
    .command("show")
    .description("Show per-model responses and synthesized answer for a consensus run")
    .argument("<id>", "Consensus run ID, or its first characters")
    .action(consensusShow);

// ── A/B (v0.8) ───────────────────────────────────────────────────────────────

const abCmd = program.command("ab").description("A/B model testing and analytics (v0.8)");

abCmd
    .command("list", { isDefault: true })
    .description("List configured A/B experiments")
    .action(abList);

abCmd
    .command("comparison")
    .description("View A/B comparison analytics for an experiment")
    .argument("<id>", "Experiment ID")
    .action(abComparison);

// ── Server ────────────────────────────────────────────────────────────────────

const serverCmd = program.command("server").description("Manage the Pantheon API server");

serverCmd
    .command("start")
    .description("Start the Pantheon API server in the background")
    .action(async () => {
        try {
            await ensureServerRunning();
            console.log(chalk.green(`  ✓ Pantheon server is running on ${getServerUrl()}`));
        } catch (err) {
            console.error(chalk.red(`  ✗ ${err instanceof Error ? err.message : String(err)}`));
            process.exit(1);
        }
    });

serverCmd
    .command("stop")
    .description("Stop the background Pantheon API server")
    .action(() => stopServer());

serverCmd
    .command("status")
    .description("Check if the Pantheon API server is running")
    .action(async () => {
        const running = await isServerRunning();
        const pid = getServerPid();
        if (running) {
            console.log(chalk.green(`  ✓ Pantheon server is running on ${getServerUrl()}${pid ? ` (PID ${pid})` : ""}`));
        } else {
            console.log(dim("  Pantheon server is not running. Use `pantheon server start` or `pantheon chat`."));
        }
    });

// ── Eval ──────────────────────────────────────────────────────────────────────

program
    .command("eval")
    .description("Run repeatable end-to-end tasks against the real model and check the results")
    .argument("[location]", "Directory of task files (*.yml) or a single task (default: ./evals)")
    .option("--only <name...>", "Run only tasks whose name contains one of these")
    .option("--report <file>", "Write a JSON report")
    .option("--compare <file>", "Compare with an earlier report: show regressions and fixes")
    .option("--keep", "Keep each task's project directory for inspection")
    .action((location, opts) => evalCommand(location, opts));

// ── Memory (v0.9) ─────────────────────────────────────────────────────────────

const memoryCmd = program.command("memory").description("Semantic memory over past conversations");

memoryCmd
    .command("status", { isDefault: true })
    .description("Show whether semantic memory is enabled and what is indexed")
    .action(memoryStatus);

memoryCmd
    .command("search")
    .description("Find passages from past conversations similar to a query")
    .argument("<query...>", "What to look for")
    .option("-n, --num <n>", "Number of results", "5")
    .action((query: string[], opts) => memorySearch(query.join(" "), opts));

memoryCmd
    .command("reindex")
    .description("Embed all messages that are not indexed yet")
    .action(memoryReindex);

memoryCmd
    .command("clear")
    .description("Delete the semantic index (conversations are kept)")
    .action(memoryClear);

// ── Auth (v0.9) ───────────────────────────────────────────────────────────────

const authCmd = program.command("auth").description("Sign in to a Pantheon server and manage API tokens");

authCmd
    .command("login")
    .description("Sign in through the browser (OAuth) and save an API token")
    .option("-p, --provider <name>", "Sign-in provider: github or google (default: the server's first)")
    .option("--server <url>", "Pantheon server to sign in to (default: the local server)")
    .action((opts) => authLogin(opts));

authCmd
    .command("logout")
    .description("Revoke and remove the saved API token")
    .option("--server <url>", "Pantheon server to sign out of")
    .action((opts) => authLogout(opts));

authCmd
    .command("status", { isDefault: true })
    .description("Show the server's auth mode and who you are signed in as")
    .option("--server <url>", "Pantheon server to check")
    .action((opts) => authStatus(opts));

const authUsersCmd = authCmd.command("users").description("Manage who has an account (run on the server's machine)");

authUsersCmd
    .command("list", { isDefault: true })
    .description("List the users of this instance")
    .action(authUsersList);

authUsersCmd
    .command("remove")
    .description("Remove a user with their API tokens and sessions")
    .argument("<email>", "E-mail address of the user")
    .option("-y, --yes", "Do not ask for confirmation")
    .action((email, opts) => authUsersRemove(email, opts));

const authTokenCmd = authCmd.command("token").description("Manage API tokens");

authTokenCmd
    .command("create")
    .description("Create an API token directly in the database (no OAuth needed; run on the server's machine)")
    .option("-n, --name <name>", "Label for the token")
    .option("-e, --email <email>", "User the token belongs to (created if missing)")
    .option("--expires <days>", "Expire the token after this many days")
    .option("--no-save", "Print the token without saving it to ~/.pantheon/credentials")
    .action((opts) => authTokenCreate(opts));

authTokenCmd
    .command("list")
    .description("List your API tokens")
    .option("--server <url>", "Pantheon server")
    .action((opts) => authTokenList(opts));

authTokenCmd
    .command("revoke")
    .description("Revoke one of your API tokens")
    .argument("<id>", "Token id (or its first characters) from `pantheon auth token list`")
    .option("--server <url>", "Pantheon server")
    .action((id, opts) => authTokenRevoke(id, opts));

// ── Database (v0.9) ───────────────────────────────────────────────────────────

const dbCmd = program.command("db").description("Inspect and migrate the storage backend (SQLite / PostgreSQL)");

dbCmd
    .command("status", { isDefault: true })
    .description("Show the active database, its schema version and row counts")
    .option("--url <location>", "Inspect this database instead (postgres://… or a SQLite file path)")
    .action((opts) => dbStatus(opts));

dbCmd
    .command("migrate")
    .description("Copy all data to another database (e.g. SQLite → PostgreSQL)")
    .requiredOption("--to <location>", "Destination: postgres://user:pass@host/db or a SQLite file path")
    .option("--from <location>", "Source (default: the database Pantheon is currently using)")
    .option("-y, --yes", "Do not prompt when the destination already contains data")
    .action((opts) => dbMigrate(opts));

// ── Doctor ────────────────────────────────────────────────────────────────────

program
    .command("doctor")
    .description("Check prerequisites, API key health, and gateway reachability")
    .action(doctorCommand);

// parseAsync + a single catch: command handlers are async, and a rejected one used
// to surface as a raw stack trace ("file:///…/api-client.js:29 … Node.js v22").
program.parseAsync().catch((err: unknown) => {
    console.error(chalk.red(`\n  ✗ ${err instanceof Error ? err.message : String(err)}\n`));
    if (process.env["PANTHEON_DEBUG"] && err instanceof Error && err.stack) console.error(dim(err.stack));
    process.exit(1);
});
