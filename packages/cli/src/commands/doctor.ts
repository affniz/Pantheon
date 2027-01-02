import { execSync, execFileSync } from "node:child_process";
import chalk from "chalk";
import {
    getCapabilities,
    loadConfig,
    envFilePath,
    openDatabase,
    closeDatabase,
    getDatabaseStatus,
    resolveDatabaseTarget,
    describeTarget,
} from "@pantheon/core";

const brand = chalk.hex("#F5A623");
const dim = chalk.hex("#6B7280");
const ok = chalk.green("  ✓");
const warn = chalk.yellow("  ⚠");
const fail = chalk.red("  ✗");

interface CheckResult {
    label: string;
    passed: boolean;
    warning?: boolean | undefined;
    value?: string | undefined;
    hint?: string | undefined;
}

function checkNodeVersion(): CheckResult {
    const version = process.version;
    const major = parseInt(version.slice(1).split(".")[0]!, 10);
    return {
        label: "Node.js",
        passed: major >= 20,
        value: version,
        ...(major < 20 ? { hint: "Node.js v20+ is required. Install at https://nodejs.org/" } : {}),
    };
}

function checkPnpm(): CheckResult {
    try {
        const out = execFileSync("pnpm", ["--version"], { encoding: "utf-8" }).trim();
        const major = parseInt(out.split(".")[0]!, 10);
        return {
            label: "pnpm",
            passed: major >= 9,
            value: "v" + out,
            ...(major < 9 ? { hint: "pnpm v9+ required. Run: npm install -g pnpm" } : {}),
        };
    } catch {
        return {
            label: "pnpm",
            passed: false,
            warning: true,
            hint: "pnpm not found. Install at https://pnpm.io/ or use npm.",
        };
    }
}

/** The agent's `grep` tool runs `rg`; without it the agent cannot search the project. */
function checkRipgrep(): CheckResult {
    try {
        const out = execFileSync("rg", ["--version"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
        return { label: "ripgrep", passed: true, value: "v" + (out.split("\n")[0] ?? "").replace(/^ripgrep\s+/, "") };
    } catch {
        return {
            label: "ripgrep",
            passed: false,
            warning: true,
            hint: "rg not found, so the agent's code search does not work. Run: brew install ripgrep (or apt install ripgrep)",
        };
    }
}

function checkDocker(): CheckResult {
    try {
        execSync("docker info", { stdio: "pipe", timeout: 5000 });
        return { label: "Docker", passed: true, value: "running" } as CheckResult;
    } catch {
        return {
            label: "Docker",
            passed: false,
            hint: "Docker daemon not running. Start Docker Desktop or sudo systemctl start docker.",
        };
    }
}

/** Exported for tests */
export async function checkGateway(gatewayUrl: string): Promise<CheckResult> {
    const start = Date.now();
    try {
        const res = await fetch(gatewayUrl + "/health/liveliness", { signal: AbortSignal.timeout(5000) });
        const ms = Date.now() - start;
        return {
            label: "LiteLLM gateway",
            passed: res.ok,
            value: res.ok ? "healthy at " + gatewayUrl + " (" + ms + "ms)" : res.status + " at " + gatewayUrl,
            ...(!res.ok ? { hint: "Gateway returned an error. Run: docker compose up -d" } : {}),
        };
    } catch {
        return {
            label: "LiteLLM gateway",
            passed: false,
            hint: "Could not reach " + gatewayUrl + ". Start it with: docker compose up -d",
        };
    }
}

/** Connect to the configured database, apply pending migrations, and report where it lives. */
async function checkDatabase(): Promise<CheckResult> {
    let where = "";
    try {
        const target = resolveDatabaseTarget();
        where = target.dialect + " · " + describeTarget(target);
        const db = await openDatabase(target);
        try {
            const status = await getDatabaseStatus(db);
            return {
                label: "Database",
                passed: true,
                value: where + " (schema v" + status.schemaVersion + ", " + (status.tables["sessions"] ?? 0) + " sessions)",
            };
        } finally {
            await closeDatabase(db);
        }
    } catch (err) {
        return {
            label: "Database",
            passed: false,
            ...(where ? { value: where } : {}),
            hint:
                (err instanceof Error ? err.message : String(err)) +
                " — check DATABASE_URL / PANTHEON_DB_PATH, or unset them to use the default SQLite file.",
        };
    }
}

/** Exported for tests */
export async function checkApiKey(
    { baseUrl: gatewayUrl, masterKey }: { baseUrl: string; masterKey: string },
    envVar: string,
    label: string,
    modelId: string,
    required: boolean
): Promise<CheckResult> {
    const key = process.env[envVar];
    if (!key) {
        return {
            label,
            passed: false,
            warning: !required,
            hint: required
                ? `${envVar} not set. Add it to ${envFilePath()} and restart.`
                : `${envVar} not set — orchestration and coding agents disabled. Add it to ${envFilePath()} to enable.`,
        };
    }

    const start = Date.now();
    try {
        const res = await fetch(gatewayUrl + "/chat/completions", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Authorization": "Bearer " + masterKey },
            body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "hi" }], max_tokens: 1 }),
            signal: AbortSignal.timeout(10_000),
        });
        const ms = Date.now() - start;
        if (res.ok) {
            return { label, passed: true, value: "set and reachable (" + ms + "ms)" };
        }
        const body = await res.text().catch(() => "");
        return {
            label,
            passed: false,
            warning: !required,
            hint: envVar + " set but gateway returned " + res.status + ": " + body.slice(0, 100),
        };
    } catch {
        return {
            label,
            passed: false,
            warning: !required,
            hint: envVar + " set but could not reach model — is the gateway running?",
        };
    }
}

export async function doctorCommand(): Promise<void> {
    const caps = getCapabilities();

    console.log("");
    console.log("  " + brand.bold("◆") + " " + chalk.white.bold("Pantheon Doctor"));
    console.log("  " + dim("Checking prerequisites..."));
    console.log("");

    const results: CheckResult[] = [];

    results.push(checkNodeVersion());
    results.push(checkPnpm());
    results.push(checkRipgrep());
    results.push(checkDocker());
    results.push(await checkDatabase());
    // The gateway that Pantheon itself would use, and the models the configuration routes to
    const config = loadConfig(process.cwd());
    const { gateway, routing: { tiers } } = config;
    const upstream = (id: string) => config.models.find((m) => m.id === id)?.modelName ?? id;
    results.push(await checkGateway(gateway.baseUrl));
    results.push(await checkApiKey(gateway, "GROQ_API_KEY", "GROQ_API_KEY (routing)", upstream(tiers.general), true));
    results.push(await checkApiKey(gateway, "DEEPSEEK_API_KEY", "DEEPSEEK_API_KEY (coding agents)", upstream(tiers.simple), false));

    if (!caps.anthropicFallbackEnabled && !caps.openaiFallbackEnabled) {
        results.push({
            label: "Fallback providers",
            passed: false,
            warning: true,
            hint: "No fallback keys set (ANTHROPIC_API_KEY / OPENAI_API_KEY). Add at least one for reliability.",
        });
    } else {
        const names: string[] = [];
        if (caps.anthropicFallbackEnabled) names.push("Anthropic");
        if (caps.openaiFallbackEnabled) names.push("OpenAI");
        results.push({ label: "Fallback providers", passed: true, value: names.join(", ") });
    }

    let passed = 0;
    let warnings = 0;
    let failures = 0;

    for (const r of results) {
        if (r.passed) {
            console.log(ok + " " + chalk.white(r.label) + (r.value ? "  " + dim(r.value) : ""));
            passed++;
        } else if (r.warning) {
            console.log(warn + " " + chalk.yellow(r.label) + (r.value ? "  " + dim(r.value) : ""));
            if (r.hint) console.log("     " + dim(r.hint));
            warnings++;
        } else {
            console.log(fail + " " + chalk.red(r.label) + (r.value ? "  " + dim(r.value) : ""));
            if (r.hint) console.log("     " + dim(r.hint));
            failures++;
        }
    }

    console.log("");
    console.log("  " + dim("─".repeat(55)));

    const total = results.length;
    if (failures === 0 && warnings === 0) {
        console.log("  " + chalk.green.bold("All checks passed") + " " + dim("(" + passed + "/" + total + ")") + " — Pantheon is fully operational.");
    } else if (failures === 0) {
        console.log("  " + chalk.yellow.bold(passed + "/" + total + " checks passed") + " — Pantheon is functional with limited capabilities.");
    } else {
        console.log("  " + chalk.red.bold(failures + " critical issue" + (failures > 1 ? "s" : "") + " found") + " — " + passed + " passed, " + warnings + " warnings, " + failures + " failed.");
        console.log("  " + dim("Fix the issues above and run `pantheon doctor` again."));
    }

    console.log("");
    if (failures > 0) process.exit(1);
}
