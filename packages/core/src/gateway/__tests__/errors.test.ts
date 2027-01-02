import { describe, it, expect } from "vitest";
import { describeModelError, mayWorkWithoutTools, permanentFailure, retryAfterMs } from "../errors.js";

// Error texts as LiteLLM actually returned them (request ids shortened)
const DEEPSEEK_NO_BALANCE_THEN_CLAUDE_NO_KEY =
    `402 litellm.BadRequestError: DeepseekException - {"error":{"message":"Insufficient Balance (request_id: eb27)","type":"insufficient_balance_error","param":null,"code":"invalid_request_error"}}. Received Model Group=deepseek-v4-flash
Available Model Group Fallbacks=['claude-fallback']
Error doing the fallback: litellm.AuthenticationError: AnthropicException - b'{"type":"error","error":{"type":"authentication_error","message":"x-api-key header is required"}}'No fallback model group found for original model_group=claude-fallback.`;

const GROQ_TOO_LARGE =
    `429 litellm.RateLimitError: RateLimitError: GroqException - {"error":{"message":"Request too large for model \`openai/gpt-oss-120b\` in organization \`org_x\` service tier \`on_demand\` on tokens per minute (TPM): Limit 8000, Requested 10605, please reduce your message size and try again.","type":"tokens","code":"rate_limit_exceeded"}}
No fallback model group found for original model_group=llama-smart. Received Model Group=llama-smart`;

const groqRateLimit = (numbers: string, wait: string, per = "tokens per minute (TPM)") =>
    `429 litellm.RateLimitError: RateLimitError: GroqException - {"error":{"message":"Rate limit reached for model \`openai/gpt-oss-120b\` in organization \`org_x\` service tier \`on_demand\` on ${per}: ${numbers}. Please try again in ${wait}. Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing","type":"tokens","code":"rate_limit_exceeded"}}
No fallback model group found for original model_group=llama-smart. Received Model Group=llama-smart`;
const GROQ_BUSY = groqRateLimit("Limit 8000, Used 6500, Requested 2100", "4.5s");

const DEEPSEEK_BAD_MODEL =
    `400 litellm.BadRequestError: DeepseekException - {"error":{"message":"The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed deepseek-chat-v4-0324."}}. Received Model Group=deepseek-v4-flash`;

describe("describeModelError", () => {
    it("names the provider that failed first, not the fallback", () => {
        const d = describeModelError(new Error(DEEPSEEK_NO_BALANCE_THEN_CLAUDE_NO_KEY));
        expect(d.message).toBe('DeepSeek account is out of credit (model "deepseek-v4-flash").');
        expect(d.hint).toContain("platform.deepseek.com");
        expect(d.message).not.toMatch(/Anthropic|litellm|request_id/);
    });

    it("explains a request over the per-minute token limit", () => {
        const d = describeModelError(new Error(GROQ_TOO_LARGE));
        expect(d.message).toBe('This request is larger than Groq accepts (model "llama-smart").');
        expect(d.hint).toContain("repoMap.maxTokens");
    });

    it("does not take a used-up minute for a request that is too large", () => {
        const d = describeModelError(new Error(GROQ_BUSY));
        expect(d.message).toBe('Groq is rate-limiting requests (model "llama-smart").');
        expect(d.hint).toBe("Wait a minute and try again.");
        expect(permanentFailure(new Error(GROQ_BUSY))).toBeUndefined();
        expect(mayWorkWithoutTools(new Error(GROQ_BUSY))).toBe(false);
    });

    it("says how long a daily limit lasts", () => {
        const daily = (wait: string) => describeModelError(new Error(groqRateLimit("Limit 200000, Used 199500, Requested 2100", wait, "tokens per day (TPD)")));
        expect(daily("11m31.2s").hint).toBe("Try again in 12 minutes.");
        expect(daily("5h2m").hint).toBe("Try again in about 6 hours.");
    });

    it("recognises a request that exceeds the limit by itself, however it is worded", () => {
        expect(permanentFailure(new Error(GROQ_TOO_LARGE))).toBe("too-large");
        expect(permanentFailure(new Error(groqRateLimit("Limit 8,000, Used 0, Requested 9,100", "8.2s")))).toBe("too-large");
    });

    it("explains an unknown model ID", () => {
        const d = describeModelError(new Error(DEEPSEEK_BAD_MODEL));
        expect(d.message).toContain("does not recognise the configured model");
        expect(d.hint).toContain("litellm-config.yaml");
    });

    it("explains a missing or wrong API key", () => {
        const d = describeModelError(new Error(`401 litellm.AuthenticationError: GroqException - {"error":{"message":"Invalid API Key"}}`));
        expect(d.message).toBe("Groq rejected the API key.");
        expect(d.hint).toContain("GROQ_API_KEY");
    });

    it("explains an unreachable gateway", () => {
        const d = describeModelError(new Error("Connection error."));
        expect(d.message).toBe("Can't reach the LiteLLM gateway.");
        expect(d.hint).toContain("docker compose up -d litellm");
    });

    it("keeps unknown errors short", () => {
        const d = describeModelError(new Error("400 litellm.BadRequestError: " + "x".repeat(500)));
        expect(d.message.length).toBeLessThanOrEqual(200);
        expect(d.message).not.toContain("litellm.");
        expect(d.hint).toBeUndefined();
    });
});

describe("retryAfterMs", () => {
    it.each([["4.5s", 4500], ["850ms", 850], ["2m3.5s", 123_500], ["1h2m", 3_720_000]])("reads %s", (text, ms) => {
        expect(retryAfterMs(new Error(groqRateLimit("Limit 8000, Used 6500, Requested 2100", text)))).toBe(ms);
    });

    it("is undefined when the provider does not say, and ignores what fallbacks said", () => {
        expect(retryAfterMs(new Error("503 overloaded, please try again later"))).toBeUndefined();
        expect(retryAfterMs(new Error("500 broken. Received Model Group=a\nError doing the fallback: try again in 9s"))).toBeUndefined();
    });
});
