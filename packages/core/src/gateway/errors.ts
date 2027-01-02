/**
 * Turns the errors that come back through LiteLLM — a provider's JSON error,
 * wrapped in LiteLLM's exception text, followed by every fallback that also
 * failed — into one short message a person can act on. The raw text is for logs.
 */

export interface DescribedError {
    /** One sentence: what went wrong. */
    message: string;
    /** What to do about it, when there is something to do. */
    hint?: string;
}

const PROVIDERS: Record<string, { name: string; keyVar: string; billing?: string }> = {
    deepseek: { name: "DeepSeek", keyVar: "DEEPSEEK_API_KEY", billing: "https://platform.deepseek.com/top_up" },
    groq: { name: "Groq", keyVar: "GROQ_API_KEY", billing: "https://console.groq.com/settings/billing" },
    anthropic: { name: "Anthropic", keyVar: "ANTHROPIC_API_KEY", billing: "https://console.anthropic.com/settings/billing" },
    openai: { name: "OpenAI", keyVar: "OPENAI_API_KEY", billing: "https://platform.openai.com/settings/organization/billing" },
};

/**
 * The provider that failed first. LiteLLM names it in the exception class
 * ("DeepseekException") before listing the fallbacks it tried afterwards.
 */
function primaryProvider(text: string): { name: string; keyVar: string; billing?: string } | undefined {
    const match = /(Deepseek|Groq|Anthropic|OpenAI)Exception/i.exec(text);
    return match ? PROVIDERS[match[1]!.toLowerCase()] : undefined;
}

/** The part of the message before LiteLLM starts describing fallbacks. */
function firstFailure(text: string): string {
    const cut = text.search(/Received Model Group|Available Model Group|Error doing the fallback/);
    return cut > 0 ? text.slice(0, cut) : text;
}

/** The failing model group LiteLLM reports, e.g. "deepseek-v4-flash". */
function modelGroup(text: string): string | undefined {
    return /Received Model Group=([\w.-]+)/.exec(text)?.[1];
}

/** Kinds of failure that the same request will hit again however often it is sent. */
export type PermanentFailure = "no-credit" | "too-large" | "auth" | "unknown-model";

const NO_CREDIT = /insufficient[_ ]balance|insufficient_quota|credit balance is too low|exceeded your current quota|payment required/i;
const TOO_LARGE = /request too large|context[_ ]length|maximum context|too many tokens/i;
const AUTH = /authentication|invalid[_ ]api[_ ]key|incorrect api key|x-api-key header is required|api key not valid|\b401\b/i;
const UNKNOWN_MODEL = /model_not_found|does not exist|supported API model names/i;

/**
 * Whether the request cannot fit, however long one waits. Both "too large" and "slow down"
 * errors name the per-minute token limit; what tells them apart is whether this request
 * alone exceeds it ("Limit 8000, Used 6500, Requested 2100" only has to wait).
 */
function isTooLarge(text: string): boolean {
    const numbers = /\blimit:?\s+([\d,]+).{0,60}?\brequested:?\s+([\d,]+)/i.exec(text);
    if (numbers) {
        const [limit, requested] = [numbers[1]!, numbers[2]!].map((n) => Number(n.replace(/,/g, "")));
        if (requested! > limit!) return true;
    }
    return TOO_LARGE.test(text);
}

/**
 * How long the provider says to wait before asking again ("Please try again in 4.5s",
 * "in 2m3.5s", "in 850ms"), in milliseconds. Undefined when it does not say.
 */
export function retryAfterMs(err: unknown): number | undefined {
    const first = firstFailure(err instanceof Error ? err.message : String(err));
    const wait = /try again in ((?:[\d.]+\s*(?:ms|h|m|s)\s*)+)/i.exec(first)?.[1];
    if (!wait) return undefined;
    const unit = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };
    let total = 0;
    for (const [, amount, name] of wait.matchAll(/([\d.]+)\s*(ms|h|m|s)/gi)) {
        total += Number.parseFloat(amount!) * unit[name!.toLowerCase() as keyof typeof unit];
    }
    return Number.isFinite(total) ? Math.ceil(total) : undefined;
}

/**
 * Whether retrying this exact request is pointless — no credit, a bad key, an
 * unknown model, a request over the provider's size limit. Returns the kind, or
 * undefined for errors worth retrying (rate limits, 5xx, malformed tool output).
 */
export function permanentFailure(err: unknown): PermanentFailure | undefined {
    const first = firstFailure(err instanceof Error ? err.message : String(err));
    if (NO_CREDIT.test(first)) return "no-credit";
    if (isTooLarge(first)) return "too-large";
    if (AUTH.test(first)) return "auth";
    if (UNKNOWN_MODEL.test(first)) return "unknown-model";
    return undefined;
}

const TOOL_TROUBLE = new RegExp(
    [
        "tool_use_failed", "failed_generation", "failed to call a function", "failed to parse tool", "tool call validation failed",
        "not in request\\.tools",
        "(?:does not|doesn't) support (?:tools?|tool use|tool calling|functions?|function calling)",
        "(?:tools?|tool_choice|parallel_tool_calls|function calling)\\W.{0,20}not supported",
    ].join("|"),
    "i",
);

/**
 * Whether the same request might succeed without its tool definitions: the model
 * cannot produce a well-formed tool call, does not support tools, or the request is
 * too large (the definitions are a good part of it). Outages and rate limits are
 * not such cases.
 */
export function mayWorkWithoutTools(err: unknown): boolean {
    return permanentFailure(err) === "too-large" ||
        TOOL_TROUBLE.test(firstFailure(err instanceof Error ? err.message : String(err)));
}

function waitHint(ms: number | undefined): string {
    if (ms === undefined || ms <= 60_000) return "Wait a minute and try again.";
    const minutes = Math.ceil(ms / 60_000);
    return minutes < 120 ? `Try again in ${minutes} minutes.` : `Try again in about ${Math.ceil(minutes / 60)} hours.`;
}

export function describeModelError(err: unknown): DescribedError {
    const raw = err instanceof Error ? err.message : String(err);
    const first = firstFailure(raw);
    const provider = primaryProvider(first);
    const who = provider?.name ?? "The model provider";
    const model = modelGroup(raw);
    const forModel = model ? ` (model "${model}")` : "";

    if (NO_CREDIT.test(first)) {
        return {
            message: `${who} account is out of credit${forModel}.`,
            hint: provider?.billing
                ? `Top up at ${provider.billing}, or route this tier to another model in ~/.pantheon/config.yml.`
                : "Add credit with the provider, or route this tier to another model in ~/.pantheon/config.yml.",
        };
    }

    if (isTooLarge(first)) {
        return {
            message: `This request is larger than ${who} accepts${forModel}.`,
            hint: "Start a new session, or lower repoMap.maxTokens in ~/.pantheon/config.yml.",
        };
    }

    if (AUTH.test(first)) {
        return {
            message: `${who} rejected the API key${forModel}.`,
            hint: provider ? `Check ${provider.keyVar} in .env, then restart the gateway: docker compose restart litellm` : "Check the API keys in .env.",
        };
    }

    if (/rate[_ ]?limit|\b429\b|too many requests|tokens per (?:minute|day)/i.test(first)) {
        return {
            message: `${who} is rate-limiting requests${forModel}.`,
            hint: waitHint(retryAfterMs(err)),
        };
    }

    if ((UNKNOWN_MODEL.test(first) || /not found/i.test(first)) && provider) {
        return {
            message: `${who} does not recognise the configured model${forModel}.`,
            hint: "Update the model ID in litellm-config.yaml, then: docker compose restart litellm",
        };
    }

    if (/ECONNREFUSED|Connection error|fetch failed|socket hang up|ENOTFOUND/i.test(raw)) {
        return {
            message: "Can't reach the LiteLLM gateway.",
            hint: "Start it with: docker compose up -d litellm",
        };
    }

    if (/\b(5\d\d)\b|overloaded|service unavailable|internal server error/i.test(first)) {
        return {
            message: `${who} is having problems right now${forModel}.`,
            hint: "Try again shortly.",
        };
    }

    // Unknown: the first line of the first failure, without LiteLLM's prefixes
    const plain = first
        .replace(/^\d{3}\s+/, "")
        .replace(/litellm\.\w+:\s*/g, "")
        .split("\n")[0]!
        .trim();
    return { message: plain.length > 200 ? plain.slice(0, 197) + "…" : plain || "The model request failed." };
}
