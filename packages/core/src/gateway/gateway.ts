import OpenAI from "openai";
import type { ChatMessage, RoutingConfig, RoutingDecision, ToolCall } from "@pantheon/shared";
import type { ModelRegistry } from "../registry/model-registry.js";
import type { OpenAITool } from "../tools/tool-registry.js";
import { Classifier } from "../router/classifier.js";
import { CostTracker } from "../cost/tracker.js";
import { Tracer } from "../tracing/tracer.js";
import { mayWorkWithoutTools, permanentFailure, retryAfterMs } from "./errors.js";

/** Fallback models tried, in order, after the complex-tier model when no chain is configured. */
const DEFAULT_FALLBACK_MODELS = ["claude-fallback", "gpt-fallback"] as const;

/** Per-call options for `complete()`. */
export interface CompleteOptions {
    /**
     * Receive the assistant's text as it is generated. The request is then made in
     * streaming mode; the returned message is identical to the non-streaming one.
     */
    onToken?: (delta: string) => void;
}

/** The slice of a chat-completion response `complete()` consumes — same shape streamed or not. */
interface CompletionResponse {
    /** The model that answered. LiteLLM gives another one than was asked for after a fallback. */
    model?: string;
    choices: Array<{
        finish_reason?: string | null;
        message: {
            content?: string | null;
            reasoning_content?: string | null;
            tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> | null;
        };
    }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

/** Added to an answer that ends where the model ran out of output tokens, not where it was done. */
export const CUT_OFF_NOTE = "\n\n[The answer was cut off here: the model reached its output limit. Ask it to continue.]";

/** Marks an error raised after text had already been streamed to the caller. */
class PartialStreamError extends Error {
    constructor(cause: unknown) {
        super(cause instanceof Error ? cause.message : String(cause));
        this.name = "PartialStreamError";
    }
}

/** Callback invoked when the gateway falls back to a different model. */
export type ModelFallbackCallback = (from: string, to: string, reason: string) => void;

export interface GatewayOptions {
    /**
     * Base delay between retry attempts of a single model call. Attempt N waits
     * `retryBaseDelayMs * N`. Default: 500ms. Tests pass 0 to avoid real sleeps.
     */
    retryBaseDelayMs?: number;
    /**
     * Chat session this gateway is serving. Stamped on every usage record so cost
     * can be broken down per session. When omitted, the session of the active
     * trace (if any) is used.
     */
    sessionId?: string;
    /** Record usage without the text of the prompt (for chats that are not saved). */
    withoutPrompts?: boolean;
    /** Aborting it cancels the model request in flight and refuses further ones. */
    signal?: AbortSignal;
}

/** Number of attempts made against a single model before giving up on it. */
const MAX_ATTEMPTS = 3;

/** Longest wait a provider may ask for before a retry. Beyond it, fail over or tell the user. */
const MAX_RETRY_WAIT_MS = 30_000;
/** Added to the wait a provider asks for, so as not to be a moment too early. */
const RETRY_WAIT_MARGIN_MS = 250;

export class Gateway {
    private client: OpenAI;
    private registry: ModelRegistry;
    private classifier: Classifier;
    private tracker: CostTracker;
    private onModelFallback?: ModelFallbackCallback;
    private retryBaseDelayMs: number;
    private sessionId: string | undefined;
    private withoutPrompts: boolean;
    private signal: AbortSignal | undefined;

    constructor(registry: ModelRegistry, onModelFallback?: ModelFallbackCallback, options: GatewayOptions = {}) {
        this.registry = registry;
        if (onModelFallback !== undefined) this.onModelFallback = onModelFallback;
        this.retryBaseDelayMs = options.retryBaseDelayMs ?? 500;
        this.sessionId = options.sessionId;
        this.withoutPrompts = options.withoutPrompts ?? false;
        this.signal = options.signal;
        const { baseUrl, masterKey } = registry.getGatewayConfig();

        this.client = new OpenAI({ baseURL: baseUrl, apiKey: masterKey });

        this.tracker = new CostTracker();
        // Routing calls cost tokens too — they were previously missing from `pantheon cost`
        this.classifier = new Classifier(this.client, registry.getRoutingConfig(), (modelId, input, output, prompt) =>
            this.recordUsage(modelId, input, output, [{ role: "user", content: `[routing] ${prompt}` }]),
        );
    }

    /** Returns the correct OpenAI client for the given model id. */
    private clientFor(_modelId: string): OpenAI {
        return this.client;
    }

    /** Returns the real upstream model name for the given model id. */
    private upstreamModelName(modelId: string): string {
        const model = this.registry.get(modelId);
        return model?.modelName ?? modelId;
    }

    /**
     * Embed texts with `modelId` through the gateway's OpenAI-compatible
     * `/embeddings` endpoint. Returns one vector per input, in input order.
     */
    async embed(texts: string[], modelId: string): Promise<number[][]> {
        if (texts.length === 0) return [];
        return Tracer.startSpan("llm.embedding", "llm", async (span) => {
            span.attributes.modelId = modelId;
            span.attributes.inputCount = texts.length;
            const response = await this.clientFor(modelId).embeddings.create({
                model: this.upstreamModelName(modelId),
                input: texts,
            });
            // The API may return items out of order; `index` is authoritative.
            const vectors: number[][] = new Array(texts.length);
            for (const item of response.data) {
                vectors[item.index] = item.embedding;
            }
            if (vectors.some((v) => !Array.isArray(v))) {
                throw new Error(`Embedding model "${modelId}" returned ${response.data.length} vectors for ${texts.length} inputs.`);
            }
            const inputTokens = response.usage?.prompt_tokens ?? 0;
            span.attributes.inputTokens = inputTokens;
            await this.recordUsage(modelId, inputTokens, 0, [{ role: "user", content: `[embedding × ${texts.length}]` }]);
            return vectors;
        });
    }

    /** An `Embedder` bound to one embedding model (for SemanticMemory). */
    embedder(modelId: string): { modelId: string; embed(texts: string[]): Promise<number[][]> } {
        return { modelId, embed: (texts) => this.embed(texts, modelId) };
    }

    /** Routing configuration (tiers, thresholds) from the underlying registry. */
    getRoutingConfig(): RoutingConfig {
        return this.registry.getRoutingConfig();
    }

    /**
     * The application-level failover chain: the configured one, or the complex-tier
     * model followed by the default fallbacks.
     */
    private failoverChain(): string[] {
        return this.registry.getGatewayConfig().failoverChain
            ?? [this.registry.getRoutingConfig().tiers.complex, ...DEFAULT_FALLBACK_MODELS];
    }

    /**
     * Compute the USD cost of a call from the model's configured pricing.
     * Returns 0 when no pricing is configured so usage is still recorded.
     */
    private computeCost(modelId: string, inputTokens: number, outputTokens: number): number {
        const pricing = this.registry.get(modelId)?.pricing;
        if (!pricing) return 0;
        return (inputTokens * pricing.inputPer1M + outputTokens * pricing.outputPer1M) / 1_000_000;
    }

    /**
     * Parse tool-call arguments emitted by the model. Models occasionally emit
     * malformed JSON; instead of failing the whole completion we pass the problem
     * on as `argumentsError`, which the agent loop reports back to the model.
     */
    private parseToolArguments(raw: string): { args: Record<string, unknown>; parseError?: string } {
        if (!raw || raw.trim() === "") return { args: {} };
        try {
            const parsed: unknown = JSON.parse(raw);
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
                return { args: parsed as Record<string, unknown> };
            }
            return { args: {}, parseError: `tool arguments must be a JSON object, got ${Array.isArray(parsed) ? "array" : typeof parsed}` };
        } catch (err) {
            return { args: {}, parseError: err instanceof Error ? err.message : String(err) };
        }
    }

    /** Wait, but no longer than someone is there to wait for it. */
    private pause(ms: number): Promise<void> {
        if (this.signal?.aborted) return Promise.resolve();
        return new Promise((resolve) => {
            const done = () => {
                clearTimeout(timer);
                this.signal?.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            this.signal?.addEventListener("abort", done, { once: true });
        });
    }

    private requestOptions(): [] | [{ signal: AbortSignal }] {
        return this.signal ? [{ signal: this.signal }] : [];
    }

    /** Provider-specific request parameters configured for the model (`models[].extraParams`). */
    private extraParams(modelId: string): Record<string, unknown> {
        return this.registry.get(modelId)?.extraParams ?? {};
    }

    /**
     * DeepSeek thinks by default, and then refuses a request with tools in which an earlier
     * assistant message comes without its `reasoning_content`: a turn would end at its
     * first tool call. Messages that have none — from storage, or written by another model —
     * get a single space, the least it accepts. Other providers may reject the field, so
     * they never see it.
     * https://api-docs.deepseek.com/guides/thinking_mode
     */
    private reasoningFor(message: ChatMessage, modelId: string): { reasoning_content?: string } {
        if (message.role !== "assistant" || this.registry.get(modelId)?.provider !== "deepseek") return {};
        return { reasoning_content: message.reasoningContent || " " };
    }

    /**
     * Issue one chat-completion request. With `onToken`, the request is streamed:
     * text deltas are forwarded as they arrive and tool-call fragments are stitched
     * back together, yielding the same response shape as a non-streaming call.
     */
    private async requestCompletion(
        client: OpenAI,
        params: Record<string, unknown>,
        onToken?: (delta: string) => void,
    ): Promise<CompletionResponse> {
        if (!onToken) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            return (await client.chat.completions.create(params as any, ...this.requestOptions())) as unknown as CompletionResponse;
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const stream = (await (client.chat.completions.create as any)({
            ...params,
            stream: true,
            stream_options: { include_usage: true },
        }, ...this.requestOptions())) as AsyncIterable<{
            choices: Array<{
                finish_reason?: string | null;
                delta?: {
                    content?: string | null;
                    reasoning_content?: string | null;
                    tool_calls?: Array<{ index?: number; id?: string; function?: { name?: string; arguments?: string } }>;
                };
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
            model?: string;
        }>;

        let content = "";
        let reasoning = "";
        let emitted = false;
        const calls: Array<{ id: string; function: { name: string; arguments: string } }> = [];
        let usage: CompletionResponse["usage"];
        let model: string | undefined;
        let finishReason: string | undefined;

        try {
            for await (const chunk of stream) {
                if (chunk.model) model = chunk.model;
                const delta = chunk.choices[0]?.delta;
                if (chunk.choices[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
                if (delta?.reasoning_content) reasoning += delta.reasoning_content;
                if (delta?.content) {
                    content += delta.content;
                    emitted = true;
                    onToken(delta.content);
                }
                for (const fragment of delta?.tool_calls ?? []) {
                    // Fragments of one call share an index; id and name arrive once,
                    // the JSON arguments in pieces.
                    const index = fragment.index ?? calls.length - 1;
                    const call = (calls[index] ??= { id: "", function: { name: "", arguments: "" } });
                    if (fragment.id) call.id = fragment.id;
                    if (fragment.function?.name) call.function.name += fragment.function.name;
                    if (fragment.function?.arguments) call.function.arguments += fragment.function.arguments;
                }
                if (chunk.usage) usage = chunk.usage;
            }
        } catch (err) {
            // Text already reached the user: retrying or failing over would repeat it.
            throw emitted ? new PartialStreamError(err) : err;
        }

        const toolCalls = calls.filter(Boolean).filter((c) => c.function.name);
        return {
            ...(model ? { model } : {}),
            choices: [{ ...(finishReason ? { finish_reason: finishReason } : {}), message: { content, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) } }],
            ...(usage ? { usage } : {}),
        };
    }

    /**
     * Resolve routing decision based on modelId override, auto-routing, or default.
     * Passes previous messages as context so the classifier can judge cumulative complexity.
     * Shared between stream() and complete().
     */
    async resolveRouting(
        messages: ChatMessage[],
        modelId?: string
    ): Promise<RoutingDecision> {
        if (modelId) {
            const model = this.registry.get(modelId);
            if (!model) throw new Error(`Model "${modelId}" not found.`);
            return {
                tier: "standard",
                selectedModelId: modelId,
                reason: "manual override",
            };
        }

        const routingConfig = this.registry.getRoutingConfig();

        if (routingConfig.enabled) {
            // The last user message is the prompt to classify.
            // All earlier messages provide conversation history for context.
            const lastUserIdx = [...messages].map((m, i) => ({ m, i })).reverse().find(({ m }) => m.role === "user")?.i ?? -1;
            const currentPrompt = lastUserIdx >= 0 ? messages[lastUserIdx]!.content : "";
            const recentHistory = lastUserIdx > 0 ? messages.slice(0, lastUserIdx) : [];
            return this.classifier.classify(currentPrompt, recentHistory);
        }

        const model = this.registry.getDefault();
        if (!model) throw new Error("No models configured.");
        return {
            tier: "standard",
            selectedModelId: model.id,
            reason: "routing disabled, using default",
        };
    }

    async stream(
        messages: ChatMessage[],
        modelId?: string
    ): Promise<{ generator: AsyncGenerator<string>; decision: RoutingDecision }> {
        const decision = await this.resolveRouting(messages, modelId);
        const generator = this._streamWithFailover(messages, decision);
        return { generator, decision };
    }

    /**
     * Streaming counterpart of `complete()`'s failover: when the selected model is
     * the head of the failover chain, a stream that fails before producing any
     * output falls back to the next model in the chain (emitting `onModelFallback`).
     * Once content has been yielded we cannot transparently switch models, so the
     * error is propagated instead.
     */
    private async *_streamWithFailover(
        messages: ChatMessage[],
        decision: RoutingDecision
    ): AsyncGenerator<string> {
        const chain = this.failoverChain();
        const candidates =
            chain.indexOf(decision.selectedModelId) === 0 && chain.length > 1
                ? chain
                : [decision.selectedModelId];

        let firstError: unknown;
        for (let i = 0; i < candidates.length; i++) {
            const modelId = candidates[i]!;
            let yielded = false;
            try {
                for await (const chunk of this._streamCompletion(messages, modelId)) {
                    yielded = true;
                    yield chunk;
                }
                return;
            } catch (err) {
                if (yielded || this.signal?.aborted) throw err;
                if (i === 0) firstError = err;
                const reason = err instanceof Error ? err.message : String(err);
                process.stderr.write(`[gateway] stream failover: model "${modelId}" failed: ${reason}\n`);
                const nextModel = candidates[i + 1];
                if (!nextModel) break;
                process.stderr.write(`[gateway] stream failover: trying "${nextModel}"\n`);
                this.onModelFallback?.(modelId, nextModel, reason);
            }
        }
        throw firstError;
    }

    /**
     * Non-streaming completion with optional tool calling support.
     * For complex-tier models, automatically falls back through the configured
     * failover chain on transient 4xx/5xx or network errors.
     * Used by the agent runtime for tool-call turns.
     */
    async complete(
        messages: ChatMessage[],
        modelId: string,
        tools?: OpenAITool[],
        options: CompleteOptions = {},
    ): Promise<{
        message: ChatMessage;
        usage: { inputTokens: number; outputTokens: number };
        /** The model ran out of output tokens before it was done. */
        cutOff?: boolean;
    }> {
        // Only apply failover if the requested model is the head of the chain
        const failoverChain = this.failoverChain();
        return this.completeWithFailover(
            messages,
            failoverChain[0] === modelId ? failoverChain : [modelId],
            tools,
            options,
        );
    }

    /**
     * Walks the failover chain in order, trying each model until one succeeds.
     * Calls onModelFallback when switching models so callers can emit SSE events.
     * When all fail, the error is the first model's: that is the one the user chose, and
     * a fallback often fails only because it was never set up. The log has every error.
     *
     * Every model is tried with the tools first. Only when all have failed, and one of
     * them because of the tools, is that one asked to answer without them — an agent
     * that has lost its tools can no longer do the work, so this is the last resort and
     * is announced like any other fallback.
     */
    async completeWithFailover(
        messages: ChatMessage[],
        chain: string[],
        tools?: OpenAITool[],
        options: CompleteOptions = {},
    ): Promise<{
        message: ChatMessage;
        usage: { inputTokens: number; outputTokens: number };
        /** The model ran out of output tokens before it was done. */
        cutOff?: boolean;
    }> {
        let firstError: unknown;
        let toolTrouble: { modelId: string; error: unknown } | undefined;
        for (let i = 0; i < chain.length; i++) {
            const modelId = chain[i]!;
            try {
                const result = await this._completeSingleModel(messages, modelId, tools, options);
                return result;
            } catch (err) {
                // Part of the answer was already streamed — another model would repeat it.
                if (err instanceof PartialStreamError || this.signal?.aborted) throw err;
                if (i === 0) firstError = err;
                if (tools && tools.length > 0 && mayWorkWithoutTools(err)) toolTrouble ??= { modelId, error: err };
                const reason = err instanceof Error ? err.message : String(err);
                process.stderr.write(`[gateway] failover: model "${modelId}" failed: ${reason}\n`);

                const nextModel = chain[i + 1];
                if (nextModel) {
                    process.stderr.write(`[gateway] failover: trying "${nextModel}"\n`);
                    this.onModelFallback?.(modelId, nextModel, reason);
                }
            }
        }

        if (toolTrouble) {
            const { modelId, error } = toolTrouble;
            process.stderr.write(`[gateway] failover: asking "${modelId}" to answer without tools\n`);
            this.onModelFallback?.(modelId, `${modelId} (without tools)`, error instanceof Error ? error.message : String(error));
            const note: ChatMessage = {
                role: "user",
                content:
                    "[Automatic message] Your tools are unavailable for this reply because of a technical problem. " +
                    "Say so, help as far as you can without them, and do not claim to have read, changed or run anything you have not.",
            };
            try {
                return await this._completeSingleModel([...messages, note], modelId, undefined, options);
            } catch (err) {
                throw err instanceof PartialStreamError ? err : firstError;
            }
        }
        throw firstError;
    }

    /**
     * Internal: single-model completion with 3-attempt retry on transient errors.
     */
    private async _completeSingleModel(
        messages: ChatMessage[],
        modelId: string,
        tools?: OpenAITool[],
        options: CompleteOptions = {},
    ): Promise<{
        message: ChatMessage;
        usage: { inputTokens: number; outputTokens: number };
        /** The model ran out of output tokens before it was done. */
        cutOff?: boolean;
    }> {
        return Tracer.startSpan(
            "llm.completion",
            "llm",
            async (span) => {
                span.attributes.model = modelId;
                span.attributes.toolCount = tools?.length ?? 0;
                span.attributes.messageCount = messages.length;

                const openaiMessages = messages.map((m) => {
                    if (m.role === "tool") {
                        return {
                            role: "tool" as const,
                            content: m.content,
                            tool_call_id: m.toolCallId ?? "",
                        };
                    }
                    if (m.role === "assistant" && m.toolCalls && m.toolCalls.length > 0) {
                        return {
                            role: "assistant" as const,
                            content: m.content || null,
                            ...this.reasoningFor(m, modelId),
                            tool_calls: m.toolCalls.map((tc) => ({
                                id: tc.id,
                                type: "function" as const,
                                function: {
                                    name: tc.name,
                                    arguments: JSON.stringify(tc.arguments),
                                },
                            })),
                        };
                    }
                    return {
                        role: m.role as "system" | "user" | "assistant",
                        content: m.content,
                        ...this.reasoningFor(m, modelId),
                    };
                });

                const requestParams: Record<string, unknown> = {
                    model: modelId,
                    messages: openaiMessages,
                    // Provider-specific parameters from the model's config
                    ...this.extraParams(modelId),
                };

                if (tools && tools.length > 0) {
                    requestParams["tools"] = tools;
                    requestParams["tool_choice"] = "auto";
                    // Force one tool call per turn. Some Groq Llama variants produce
                    // malformed JSON when generating multiple tool calls simultaneously.
                    requestParams["parallel_tool_calls"] = false;
                }

                let response: CompletionResponse | undefined;
                let lastError: unknown;
                // Retry up to 3 times total. Groq/Llama models occasionally generate
                // malformed tool-call output that causes a 400; retrying usually succeeds.
                const client = this.clientFor(modelId);
                const upstreamModel = this.upstreamModelName(modelId);
                for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
                    this.signal?.throwIfAborted(); // no retries for someone who has left
                    try {
                        response = await this.requestCompletion(
                            client,
                            { ...requestParams, model: upstreamModel },
                            options.onToken,
                        );
                        break; // success
                    } catch (err) {
                        if (err instanceof PartialStreamError) throw err; // never retry over streamed text
                        // No credit, a bad key, a request over the size limit: the same request
                        // fails the same way, and each retry also re-runs LiteLLM's fallbacks.
                        if (permanentFailure(err)) throw err;
                        lastError = err;
                        const msg = err instanceof Error ? err.message : String(err);
                        process.stderr.write(`[gateway] attempt ${attempt} failed: ${msg}\n`);
                        // A rate limit that lifts in a few seconds is worth waiting for; asking
                        // sooner only uses up the attempts.
                        const wanted = retryAfterMs(err);
                        if (wanted !== undefined && wanted > MAX_RETRY_WAIT_MS) break;
                        if (attempt < MAX_ATTEMPTS && this.retryBaseDelayMs > 0) {
                            const backoff = this.retryBaseDelayMs * attempt;
                            await this.pause(wanted === undefined ? backoff : Math.max(backoff, wanted + RETRY_WAIT_MARGIN_MS));
                        }
                    }
                }

                if (!response) throw lastError;

                const choice = response.choices[0];
                if (!choice) throw new Error("No response from model.");

                const inputTokens = response.usage?.prompt_tokens ?? 0;
                const outputTokens = response.usage?.completion_tokens ?? 0;

                // Capture token usage in span attributes
                span.attributes.inputTokens = inputTokens;
                span.attributes.outputTokens = outputTokens;

                // Parse tool calls from the response
                let toolCalls: ToolCall[] | undefined;
                if (choice.message.tool_calls && choice.message.tool_calls.length > 0) {
                    const parseErrors: string[] = [];
                    toolCalls = choice.message.tool_calls.map((tc) => {
                        const { args, parseError } = this.parseToolArguments(tc.function.arguments);
                        if (parseError) {
                            parseErrors.push(`${tc.function.name}: ${parseError}`);
                            process.stderr.write(
                                `[gateway] malformed tool arguments for "${tc.function.name}": ${parseError}\n`
                            );
                        }
                        return { id: tc.id, name: tc.function.name, arguments: args, ...(parseError ? { argumentsError: parseError } : {}) };
                    });
                    span.attributes.returnedToolCalls = toolCalls.map((tc) => tc.name);
                    if (parseErrors.length > 0) span.attributes.toolArgumentParseErrors = parseErrors;
                }

                const message: ChatMessage = {
                    role: "assistant",
                    content: choice.message.content ?? "",
                    ...(toolCalls ? { toolCalls } : {}),
                    ...(choice.message.reasoning_content ? { reasoningContent: choice.message.reasoning_content } : {}),
                };

                const servedBy = this.servedBy(modelId, response.model);
                if (servedBy !== modelId) span.attributes.servedBy = servedBy;
                await this.recordUsage(servedBy, inputTokens, outputTokens, messages);

                const cutOff = choice.finish_reason === "length";
                if (cutOff) span.attributes.cutOff = true;
                return { message, usage: { inputTokens, outputTokens }, ...(cutOff ? { cutOff } : {}) };
            }
        );
    }


    private async *_streamCompletion(
        messages: ChatMessage[],
        modelId: string
    ): AsyncGenerator<string> {
        const client = this.clientFor(modelId);
        const upstreamModel = this.upstreamModelName(modelId);

        const extraParams = this.extraParams(modelId);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const stream = (await (client.chat.completions.create as any)({
            model: upstreamModel,
            messages: plainConversation(messages),
            stream: true,
            stream_options: { include_usage: true },
            ...extraParams,
        }, ...this.requestOptions())) as import("openai/streaming").Stream<import("openai/resources").ChatCompletionChunk>;

        let inputTokens = 0;
        let outputTokens = 0;
        let servedModel: string | undefined;

        for await (const chunk of stream) {
            if (chunk.model) servedModel = chunk.model;
            const delta = chunk.choices[0]?.delta?.content;
            if (delta) yield delta;
            if (chunk.choices[0]?.finish_reason === "length") yield CUT_OFF_NOTE;

            if (chunk.usage) {
                inputTokens = chunk.usage.prompt_tokens;
                outputTokens = chunk.usage.completion_tokens;
            }
        }

        await this.recordUsage(this.servedBy(modelId, servedModel), inputTokens, outputTokens, messages);
    }

    /**
     * Who to put the usage of a request for `modelId` down to: LiteLLM may have passed it on
     * to a fallback model, whose price is another. Prefers the id from the configuration;
     * providers also answer with more exact names of the same model (gpt-4o-2024-08-06).
     */
    private servedBy(modelId: string, answeredAs: string | undefined): string {
        const plain = (name: string) => name.slice(name.lastIndexOf("/") + 1);
        if (!answeredAs) return modelId;
        const answered = plain(answeredAs);
        // "gpt-4" also answers as "gpt-4-0613", but "gpt-4o" is another model
        const isRequested = (name: string) => answered === name || (answered.startsWith(name) && /^[-:@]/.test(answered.slice(name.length)));
        if ([modelId, this.upstreamModelName(modelId)].some((name) => isRequested(plain(name)))) return modelId;
        const configured = this.registry.list().find((m) => m.id === answeredAs || plain(m.modelName ?? m.id) === answered);
        return configured?.id ?? answeredAs;
    }

    /**
     * Persist token usage and cost for one LLM call. Best-effort: a database
     * problem must never turn a successful model response into a failed request.
     */
    private async recordUsage(
        modelId: string,
        inputTokens: number,
        outputTokens: number,
        messages: ChatMessage[],
    ): Promise<void> {
        const record = {
            timestamp: new Date().toISOString(),
            modelId,
            inputTokens,
            outputTokens,
            costUsd: this.computeCost(modelId, inputTokens, outputTokens),
            promptPreview: this.withoutPrompts ? "" : messages.at(-1)?.content.slice(0, 200) ?? "",
        };
        const sessionId = this.sessionId ?? Tracer.currentSessionId();
        try {
            if (sessionId) {
                try {
                    await this.tracker.record({ ...record, sessionId });
                    return;
                } catch {
                    // The session row may not exist (unsaved chat, deleted mid-turn).
                    // Losing the attribution is acceptable; losing the usage is not.
                }
            }
            await this.tracker.record(record);
        } catch (err) {
            process.stderr.write(
                `[gateway] failed to record usage for ${modelId}: ${err instanceof Error ? err.message : String(err)}\n`,
            );
        }
    }
}

/**
 * Messages for a tool-less completion. Persisted sessions also contain tool-call
 * and tool-result messages; without the matching tool definitions a provider
 * rejects those, so only the conversational turns with actual text are sent.
 */
function plainConversation(messages: ChatMessage[]): Array<{ role: "system" | "user" | "assistant"; content: string }> {
    return messages
        .filter((m) => m.role !== "tool" && m.content.trim() !== "")
        .map((m) => ({ role: m.role as "system" | "user" | "assistant", content: m.content }));
}
