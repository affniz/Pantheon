import type { InitializeResult, JSONRPCRequest, JSONRPCResponse, JSONRPCNotification } from "./protocol.js";

export interface SSETransportConfig {
    /** URL of the MCP server's endpoint */
    url: string;
    /** Additional headers (e.g. Authorization) */
    headers?: Record<string, string>;
    /** Request timeout in ms. Default: 30000 */
    requestTimeout?: number;
}

/**
 * MCP over HTTP ("Streamable HTTP"): every message is a POST to one URL, answered with a
 * JSON object or a stream of server-sent events that ends with the response.
 *
 * Servers up to protocol version 2025-11-25 may open a session when the client
 * initializes, and then expect its id with everything that follows.
 * https://modelcontextprotocol.io/specification/2025-11-25/basic/transports
 */
export class SSETransport {
    private config: SSETransportConfig;
    private connected = false;
    private sessionId: string | undefined;
    private protocolVersion: string | undefined;
    private closing = new AbortController();

    constructor(config: SSETransportConfig) {
        this.config = config;
    }

    /** Nothing to do yet: the first request shows whether the server is there. */
    async connect(): Promise<void> {
        this.connected = true;
    }

    private async post(message: JSONRPCRequest | JSONRPCNotification, timeout: number): Promise<Response> {
        return fetch(this.config.url, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                // Servers refuse a client that does not take both
                Accept: "application/json, text/event-stream",
                ...this.sessionHeaders(),
                ...this.config.headers,
            },
            body: JSON.stringify(message),
            signal: AbortSignal.any([this.closing.signal, AbortSignal.timeout(timeout)]),
        });
    }

    private sessionHeaders(): Record<string, string> {
        return {
            ...(this.protocolVersion ? { "MCP-Protocol-Version": this.protocolVersion } : {}),
            ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}),
        };
    }

    async send(request: JSONRPCRequest, timeoutMs?: number): Promise<JSONRPCResponse> {
        if (!this.connected) {
            throw new Error("Not connected to the MCP server.");
        }
        const timeout = timeoutMs ?? this.config.requestTimeout ?? 30_000;

        try {
            const response = await this.post(request, timeout);
            if (!response.ok) await this.fail(response);

            const message = (response.headers.get("content-type") ?? "").includes("text/event-stream")
                ? await readResponse(response, request.id)
                : ((await response.json()) as JSONRPCResponse);

            if (request.method === "initialize" && message.result) {
                this.sessionId = response.headers.get("mcp-session-id") ?? undefined;
                this.protocolVersion = (message.result as InitializeResult).protocolVersion;
            }
            return message;
        } catch (error) {
            if (error instanceof Error && error.name === "TimeoutError") {
                throw new Error(`MCP request "${request.method}" to ${this.origin()} timed out after ${timeout / 1000}s`, { cause: error });
            }
            // fetch says only "fetch failed"; the reason is in its cause
            if (error instanceof TypeError && error.cause instanceof Error) {
                throw new Error(`Could not reach the MCP server at ${this.origin()}: ${error.cause.message}`, { cause: error });
            }
            throw error;
        }
    }

    private async fail(response: Response): Promise<never> {
        const body = (await response.text().catch(() => "")).slice(0, 200);
        if (response.status === 404 && this.sessionId) {
            // The session is over, e.g. because the server was restarted. The next use opens another.
            this.connected = false;
            throw new Error("The MCP server has ended the session. Try again.");
        }
        const hint = response.status === 401 || response.status === 403
            ? " Check the credentials that the plugin's `headers` use."
            : "";
        throw new Error(`MCP server at ${this.origin()} returned HTTP ${response.status}${body ? `: ${body}` : ""}.${hint}`);
    }

    /** The URL may contain a key, so messages name only this part of it. */
    private origin(): string {
        return URL.canParse(this.config.url) ? new URL(this.config.url).origin : "the configured URL";
    }

    sendNotification(notification: JSONRPCNotification): void {
        this.post(notification, this.config.requestTimeout ?? 30_000)
            .then((response) => response.body?.cancel())
            .catch(() => {
                // Notifications are best-effort
            });
    }

    async close(): Promise<void> {
        if (!this.connected) return;
        this.connected = false;
        this.closing.abort(new Error("The connection to the MCP server was closed."));
        if (!this.sessionId) return;
        // Tell the server that it can forget the session; it may not support that
        await fetch(this.config.url, {
            method: "DELETE",
            headers: { ...this.sessionHeaders(), ...this.config.headers },
            signal: AbortSignal.timeout(2000),
        }).then((response) => response.body?.cancel()).catch(() => {});
    }

    get isConnected(): boolean {
        return this.connected;
    }
}

/**
 * The response to request `id` from an event stream. Other messages may come before it, and
 * the server may leave the stream open after it, so it is read only as far as needed.
 */
async function readResponse(response: Response, id: JSONRPCRequest["id"]): Promise<JSONRPCResponse> {
    if (!response.body) throw new Error("The MCP server sent an empty event stream.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let data: string[] = [];
    try {
        for (;;) {
            const { done, value } = await reader.read();
            buffer += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r\n|\n|\r(?!$)/);
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                if (line.startsWith("data:")) {
                    data.push(line.slice(5).replace(/^ /, ""));
                } else if (line === "" && data.length > 0) {
                    const message = parse(data.join("\n"));
                    data = [];
                    if (message && message.id === id && ("result" in message || "error" in message)) return message;
                }
            }
            if (done) throw new Error("The MCP server ended the event stream without an answer.");
        }
    } finally {
        await reader.cancel().catch(() => {});
    }
}

function parse(text: string): JSONRPCResponse | undefined {
    try {
        return JSON.parse(text) as JSONRPCResponse;
    } catch {
        return undefined; // not a message
    }
}
