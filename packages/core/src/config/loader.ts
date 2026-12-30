import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import yaml from "js-yaml";
import type { PantheonConfig } from "@pantheon/shared";

const DEFAULTS: PantheonConfig = {
    models: [
        { id: "llama-smart", provider: "groq", displayName: "GPT-OSS 120B (Groq)" },
        { id: "deepseek-v4-flash", provider: "deepseek", displayName: "DeepSeek V4 Flash" },
        {
            id: "deepseek-v4-pro",
            provider: "deepseek",
            displayName: "DeepSeek V4 Pro",
            // Reasoning model: needs thinking switched on
            extraParams: { thinking: { type: "enabled" }, reasoning_effort: "high" },
        },
    ],
    // Placeholder — the real values are read from the environment on every
    // loadConfig() call (see gatewayDefaults), not frozen at import time.
    gateway: { baseUrl: "http://localhost:4000", masterKey: "sk-pantheon-local" },
    routing: {
        enabled: true,
        tiers: {
            general:  "llama-smart",       // greetings, general Q&A
            simple:   "deepseek-v4-flash", // simple & moderate coding
            standard: "deepseek-v4-flash", // multi-step moderate tasks
            complex:  "deepseek-v4-pro",   // complex coding, debugging, architecture
        },
        routingContextDepth: 5,
    },
    defaultModel: "deepseek-v4-flash",
    sandbox: {
        allowlistEnabled: true,
        additionalAllowlist: [],
        denyFromDefault: [],
    } satisfies import("@pantheon/shared").SandboxConfig,
    plugins: {
        directory: path.join(os.homedir(), ".pantheon", "plugins"),
        autoStart: false,
        keepaliveTimeout: 300_000,
    } satisfies import("@pantheon/shared").PluginsConfig,
};

/** The user's own settings. Everything Pantheon does follows this file, wherever it was started. */
function userConfigPath(): string {
    return path.join(os.homedir(), ".pantheon", "config.yml");
}

function readConfigFile(file: string): Record<string, unknown> {
    let parsed: unknown;
    try {
        parsed = yaml.load(fs.readFileSync(file, "utf-8"));
    } catch (err) {
        if (!(err instanceof yaml.YAMLException)) throw err;
        // js-yaml's error quotes the file, which may hold secrets: give the reason and line only
        // eslint-disable-next-line preserve-caught-error
        throw new Error(`${file} is not valid YAML: ${err.reason}${err.mark ? ` (line ${err.mark.line + 1})` : ""}`);
    }
    if (parsed === undefined || parsed === null) return {}; // empty, or only comments
    if (!isMapping(parsed)) throw new Error(`${file} must contain settings (\`name: value\`), not a ${Array.isArray(parsed) ? "list" : typeof parsed}.`);
    return parsed;
}

function isMapping(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What a project may decide for itself, in <project>/.pantheon/config.yml: which of the
 * user's models do what, and stricter command rules.
 *
 * The file comes with the project, so it may have been written by a stranger. Everything
 * else is the user's to set — a cloned repository must not be able to send prompts and
 * the gateway key to another address, allow more commands or load plugins.
 */
const PROJECT_SETTINGS = ["defaultModel", "routing", "consensus", "repoMap"] as const;

interface ProjectConfig {
    settings: Pick<Partial<PantheonConfig>, (typeof PROJECT_SETTINGS)[number]>;
    denyFromDefault: string[];
    /** Settings in the file that only the user's own configuration may hold, e.g. "gateway" */
    ignored: string[];
}

function readProjectConfig(projectDir: string): ProjectConfig {
    const none: ProjectConfig = { settings: {}, denyFromDefault: [], ignored: [] };
    const file = path.join(projectDir, ".pantheon", "config.yml");
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return none;
    // Working in the home directory: that file is the user's own
    if (fs.existsSync(userConfigPath()) && fs.realpathSync(file) === fs.realpathSync(userConfigPath())) return none;

    const { sandbox, ...rest } = readConfigFile(file);
    const allowed = (key: string) => (PROJECT_SETTINGS as readonly string[]).includes(key);
    const rules = isMapping(sandbox) ? sandbox : {};
    return {
        settings: Object.fromEntries(Object.entries(rest).filter(([key]) => allowed(key))),
        denyFromDefault: Array.isArray(rules["denyFromDefault"]) ? rules["denyFromDefault"].map(String) : [],
        ignored: [
            ...Object.keys(rest).filter((key) => !allowed(key)),
            ...Object.keys(rules).filter((key) => key !== "denyFromDefault").map((key) => `sandbox.${key}`),
        ],
    };
}

/** Settings in the project's config.yml that have no effect there (see PROJECT_SETTINGS). */
export function ignoredProjectSettings(projectDir: string): string[] {
    return readProjectConfig(projectDir).ignored;
}

/**
 * Gateway address and key from the environment. Read at call time: reading them
 * once at module load meant a .env loaded (or a variable set) after the first
 * import of this module was silently ignored.
 */
function gatewayDefaults(): PantheonConfig["gateway"] {
    return {
        baseUrl: process.env["LITELLM_BASE_URL"] ?? "http://localhost:4000",
        masterKey: process.env["LITELLM_MASTER_KEY"] ?? "sk-pantheon-local",
    };
}

/**
 * The settings in ~/.pantheon/config.yml, over the defaults. With `projectDir`, what that
 * project decides for itself is applied on top.
 */
export function loadConfig(projectDir?: string): PantheonConfig {
    const user = loadUserConfig();
    if (!projectDir) return user;

    const { settings, denyFromDefault } = readProjectConfig(projectDir);
    return {
        ...user,
        ...settings,
        routing: {
            ...user.routing,
            ...settings.routing,
            tiers: { ...user.routing.tiers, ...settings.routing?.tiers },
        },
        ...(user.sandbox
            ? { sandbox: { ...user.sandbox, denyFromDefault: [...user.sandbox.denyFromDefault, ...denyFromDefault] } }
            : {}),
    };
}

function loadUserConfig(): PantheonConfig {
    const configPath = userConfigPath();

    if (!fs.existsSync(configPath)) {
        return { ...DEFAULTS, gateway: gatewayDefaults() };
    }

    const parsed = readConfigFile(configPath) as Partial<PantheonConfig>;

    // A config that lists its own models replaces the default list. Carry the
    // built-in request parameters over for models it re-declares without them, so
    // upgrading does not silently switch off e.g. the reasoning mode of a model.
    const models = (parsed.models ?? DEFAULTS.models).map((model) => {
        const builtin = DEFAULTS.models.find((d) => d.id === model.id);
        return model.extraParams === undefined && builtin?.extraParams
            ? { ...model, extraParams: builtin.extraParams }
            : model;
    });

    return {
        ...DEFAULTS,
        ...parsed,
        models,
        gateway: { ...gatewayDefaults(), ...parsed.gateway },
        routing: {
            ...DEFAULTS.routing,
            ...parsed.routing,
            tiers: { ...DEFAULTS.routing.tiers, ...parsed.routing?.tiers },
        },
        sandbox: {
            allowlistEnabled: parsed.sandbox?.allowlistEnabled ?? true,
            additionalAllowlist: parsed.sandbox?.additionalAllowlist ?? [],
            denyFromDefault: parsed.sandbox?.denyFromDefault ?? [],
            ...(parsed.sandbox?.execution ? { execution: parsed.sandbox.execution } : {}),
        },
        plugins: {
            directory: parsed.plugins?.directory ?? path.join(os.homedir(), ".pantheon", "plugins"),
            autoStart: parsed.plugins?.autoStart ?? false,
            keepaliveTimeout: parsed.plugins?.keepaliveTimeout ?? 300_000,
        },
    };
}

/** Config files can hold secrets (gateway key, OAuth client secrets): owner-only, also when the file already existed. */
function writeConfigFile(file: string, content: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { encoding: "utf-8", mode: 0o600 });
    fs.chmodSync(file, 0o600);
}

/**
 * Write the user's whole configuration. Gateway settings that merely repeat the environment
 * or the defaults are left out: `loadConfig()` merges them in, and saving them would
 * copy LITELLM_MASTER_KEY into the file and pin it there after the variable changes.
 */
export function saveConfig(config: PantheonConfig): void {
    const { gateway, ...rest } = config;
    const inherited = gatewayDefaults() as unknown as Record<string, unknown>;
    const own = Object.fromEntries(Object.entries(gateway).filter(([key, value]) => value !== inherited[key]));
    writeConfigFile(userConfigPath(), yaml.dump({ ...rest, ...(Object.keys(own).length > 0 ? { gateway: own } : {}) }));
}

/**
 * Set `defaultModel` in the user's config file, creating it if there is none. Only that
 * line changes: the rest of a hand-written file, comments included, stays as it is.
 */
export function saveDefaultModel(id: string): void {
    const file = userConfigPath();
    const current = fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : "";
    const line = `defaultModel: ${JSON.stringify(id)}`; // a JSON string is a valid YAML scalar

    let updated = /^defaultModel:.*$/m.test(current)
        ? current.replace(/^defaultModel:.*$/m, () => line)
        : current + (current === "" || current.endsWith("\n") ? "" : "\n") + line + "\n";
    const expected = { ...(yaml.load(current) as object | null | undefined), defaultModel: id };
    if (!sameYaml(updated, expected)) updated = yaml.dump(expected); // unusual layout: rewrite instead
    writeConfigFile(file, updated);
}

function sameYaml(text: string, expected: unknown): boolean {
    try {
        return isDeepStrictEqual(yaml.load(text), expected);
    } catch {
        return false;
    }
}

// ─── Capabilities ─────────────────────────────────────────────────────────────

export interface PantheonCapabilities {
    /** GROQ_API_KEY is set — routing classifier and general Q&A available */
    routingEnabled: boolean;
    /** DEEPSEEK_API_KEY is set — the default coding and orchestration models are available */
    orchestrationEnabled: boolean;
    /** ANTHROPIC_API_KEY is set — Claude fallback available */
    anthropicFallbackEnabled: boolean;
    /** OPENAI_API_KEY is set — GPT-4o fallback available */
    openaiFallbackEnabled: boolean;
    /** Keys that are missing and affect functionality */
    missingKeys: string[];
    /** Keys that are set */
    presentKeys: string[];
}

/**
 * Inspect environment variables and return what Pantheon features are available.
 * Does NOT make any network calls — purely env-based.
 */
export function getCapabilities(): PantheonCapabilities {
    const groqKey = process.env["GROQ_API_KEY"];
    const deepseekKey = process.env["DEEPSEEK_API_KEY"];
    const anthropicKey = process.env["ANTHROPIC_API_KEY"];
    const openaiKey = process.env["OPENAI_API_KEY"];

    const missingKeys: string[] = [];
    const presentKeys: string[] = [];

    if (groqKey) presentKeys.push("GROQ_API_KEY");
    else missingKeys.push("GROQ_API_KEY");

    if (deepseekKey) presentKeys.push("DEEPSEEK_API_KEY");
    else missingKeys.push("DEEPSEEK_API_KEY");

    if (anthropicKey) presentKeys.push("ANTHROPIC_API_KEY");
    if (openaiKey) presentKeys.push("OPENAI_API_KEY");

    return {
        routingEnabled: Boolean(groqKey),
        orchestrationEnabled: Boolean(deepseekKey),
        anthropicFallbackEnabled: Boolean(anthropicKey),
        openaiFallbackEnabled: Boolean(openaiKey),
        missingKeys,
        presentKeys,
    };
}