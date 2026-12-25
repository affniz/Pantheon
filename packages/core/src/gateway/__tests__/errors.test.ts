import { describe, it, expect } from "vitest";
import { describeModelError } from "../errors.js";

// Error texts as LiteLLM actually returned them (request ids shortened)
const DEEPSEEK_NO_BALANCE_THEN_CLAUDE_NO_KEY =
    `402 litellm.BadRequestError: DeepseekException - {"error":{"message":"Insufficient Balance (request_id: eb27)","type":"insufficient_balance_error","param":null,"code":"invalid_request_error"}}. Received Model Group=deepseek-v4-flash
Available Model Group Fallbacks=['claude-fallback']
Error doing the fallback: litellm.AuthenticationError: AnthropicException - b'{"type":"error","error":{"type":"authentication_error","message":"x-api-key header is required"}}'No fallback model group found for original model_group=claude-fallback.`;

const GROQ_TOO_LARGE =
    `429 litellm.RateLimitError: RateLimitError: GroqException - {"error":{"message":"Request too large for model \`openai/gpt-oss-120b\` in organization \`org_x\` service tier \`on_demand\` on tokens per minute (TPM): Limit 8000, Requested 10605, please reduce your message size and try again.","type":"tokens","code":"rate_limit_exceeded"}}
No fallback model group found for original model_group=llama-smart. Received Model Group=llama-smart`;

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
