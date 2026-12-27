import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { filterEnv } from "../sandbox/executor.js";
import { RPC_ERROR_CODES } from "./protocol.js";
import type { JSONRPCRequest, JSONRPCResponse, JSONRPCNotification } from "./protocol.js";

export interface StdioTransportConfig {
    command: string;
    args?: string[];
    /**
     * Variables for the server, on top of this process's own environment without its
     * credentials: a server gets the secrets it is configured with, not everyone's.
     */
    env?: Record<string, string>;
    /** Directory the server runs in. Default: this process's */
    cwd?: string;
}

const REQUEST_TIMEOUT_MS = 30_000;

export type MessageHandler = (message: JSONRPCResponse | JSONRPCNotification) => void;

/**
 * MCP transport over stdio — spawns an MCP server as a child process
 * and communicates via JSON-RPC 2.0 over stdin/stdout.
 * Each line of stdout is expected to be a complete JSON-RPC message.
 */
export class StdioTransport {
    private process: ChildProcess | null = null;
    private messageHandlers = new Map<number | string, (response: JSONRPCResponse) => void>();
    private notificationHandler: ((notification: JSONRPCNotification) => void) | null = null;
    private config: StdioTransportConfig;
    private connected = false;
    /** The end of what the server wrote to stderr — usually why it stopped */
    private stderrTail = "";

    constructor(config: StdioTransportConfig) {
        this.config = config;
    }

    /** Start the MCP server subprocess and establish communication */
    async connect(): Promise<void> {
        if (this.connected) return;

        const { command, args = [], env = {}, cwd } = this.config;

        const child = spawn(command, args, {
            stdio: ["pipe", "pipe", "pipe"],
            env: { ...filterEnv(process.env), ...env },
            ...(cwd ? { cwd } : {}),
        });
        this.process = child;

        // Writing to a server that has just died is reported here as well as by "exit";
        // without a listener it would take this process down.
        child.stdin.on("error", () => {});

        // Pipe stderr to our stderr for debugging
        child.stderr.on("data", (chunk: Buffer) => {
            const text = chunk.toString();
            this.stderrTail = (this.stderrTail + text).slice(-2000);
            process.stderr.write(`[mcp:${command}] ${text}`);
        });

        child.on("exit", (code, signal) => {
            if (!this.connected) return;
            this.connected = false;
            const reason = `exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`})`;
            process.stderr.write(`[mcp:${command}] ${reason}\n`);
            // Its last output may still be in the pipes. "close" says it has all been
            // read, but never comes if something the server started keeps them open.
            const fail = () => this.failPending([reason, this.stderrTail.trim()].filter(Boolean).join(": "));
            const timer = setTimeout(fail, 500);
            child.once("close", () => {
                clearTimeout(timer);
                fail();
            });
        });

        // Read JSON-RPC messages from stdout line by line
        const rl = createInterface({ input: child.stdout });
        rl.on("line", (line) => {
            const trimmed = line.trim();
            if (!trimmed) return;

            try {
                const message = JSON.parse(trimmed) as JSONRPCRequest | JSONRPCResponse | JSONRPCNotification;

                if ("id" in message && message.id !== undefined && "method" in message) {
                    // The server asks us something. Its ids are its own, so this must not be
                    // taken for the answer to a request of ours that has the same id.
                    this.answer(message);
                } else if ("id" in message && message.id !== undefined) {
                    // This is a response to a request
                    const handler = this.messageHandlers.get((message as JSONRPCResponse).id);
                    if (handler) {
                        this.messageHandlers.delete((message as JSONRPCResponse).id);
                        handler(message as JSONRPCResponse);
                    }
                } else {
                    // This is a server notification
                    this.notificationHandler?.(message as JSONRPCNotification);
                }
            } catch {
                process.stderr.write(
                    `[mcp:${command}] Failed to parse message: ${line.slice(0, 200)}\n`
                );
            }
        });

        // Started, as far as the system is concerned. Whether it is an MCP server that
        // works shows in its answer to `initialize`, which MCPClient sends next.
        await new Promise<void>((resolve, reject) => {
            child.once("spawn", resolve);
            child.on("error", (err) => reject(new Error(`Failed to start MCP server "${command}": ${err.message}`)));
        });

        this.connected = true;
    }

    /** Answer whoever is still waiting for a server that is gone */
    private failPending(reason: string): void {
        const handlers = [...this.messageHandlers];
        this.messageHandlers.clear();
        for (const [id, handler] of handlers) {
            handler({ jsonrpc: "2.0", id, error: { code: -32000, message: `MCP server "${this.config.command}" ${reason}` } });
        }
    }

    /**
     * Answer a request from the server, which may be waiting for it. `ping` is the only
     * one we support: we declare no capabilities that would allow any other.
     */
    private answer(request: JSONRPCRequest): void {
        const response: JSONRPCResponse = {
            jsonrpc: "2.0",
            id: request.id,
            ...(request.method === "ping"
                ? { result: {} }
                : { error: { code: RPC_ERROR_CODES.METHOD_NOT_FOUND, message: `"${request.method}" is not supported` } }),
        };
        this.process?.stdin?.write(JSON.stringify(response) + "\n");
    }

    /** Send a JSON-RPC request and wait for the response */
    async send(request: JSONRPCRequest, timeoutMs = REQUEST_TIMEOUT_MS): Promise<JSONRPCResponse> {
        if (!this.connected || !this.process?.stdin) {
            throw new Error("StdioTransport is not connected. Call connect() first.");
        }

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                this.messageHandlers.delete(request.id);
                reject(new Error(`MCP request "${request.method}" timed out after ${timeoutMs / 1000}s`));
            }, timeoutMs);

            this.messageHandlers.set(request.id, (response) => {
                clearTimeout(timeout);
                resolve(response);
            });

            const line = JSON.stringify(request) + "\n";
            this.process!.stdin!.write(line);
        });
    }

    /** Send a JSON-RPC notification (no response expected) */
    sendNotification(notification: JSONRPCNotification): void {
        if (!this.connected || !this.process?.stdin) return;
        const line = JSON.stringify(notification) + "\n";
        this.process.stdin.write(line);
    }

    /** Register a handler for server-sent notifications */
    onNotification(handler: (notification: JSONRPCNotification) => void): void {
        this.notificationHandler = handler;
    }

    /** Disconnect and kill the subprocess */
    async close(): Promise<void> {
        this.connected = false;
        const child = this.process;
        this.process = null;
        this.failPending("was stopped");
        // No pid: it never started. An exit code or signal: it is already gone.
        if (!child || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;

        child.stdin?.end();
        await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
                child.kill("SIGKILL");
                resolve();
            }, 3000);
            child.once("exit", () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    get isConnected(): boolean {
        return this.connected;
    }
}
