import { createElement } from "react";
import { EventEmitter } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { render } from "ink";
import { ChatApp } from "../commands/chat.js";

/** A terminal for Ink: records what is drawn and lets a test press keys. */
class FakeStdout extends EventEmitter {
    columns = 120;
    frame = "";
    write = (text: string) => { this.frame = text; };
}
class FakeStdin extends EventEmitter {
    isTTY = true;
    private pending: string | null = null;
    setEncoding() {}
    setRawMode() {}
    resume() {}
    pause() {}
    ref() {}
    unref() {}
    read = () => {
        const data = this.pending;
        this.pending = null;
        return data;
    };
    press(keys: string) {
        this.pending = keys;
        this.emit("readable");
        this.emit("data", keys);
    }
}

export interface ChatRequest { body: Record<string, unknown>; send: (event: string, data: unknown) => void; end: () => void }

/**
 * The real chat screen, talking over HTTP to a scripted Pantheon server.
 * `onChat` plays the server's part of each turn; `onRespond` gives the status with
 * which an approval is answered.
 */
export async function startChat(options: {
    props?: Partial<Parameters<typeof ChatApp>[0]>;
    onChat: (request: ChatRequest) => void;
    onRespond?: (body: { toolCallId: string; decision: string }) => number;
}) {
    const server = http.createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
        if (req.url === "/api/models") return void json(200, { models: [], defaultModel: null });
        if (req.url === "/api/chat/respond") {
            const status = options.onRespond?.(JSON.parse(raw)) ?? 200;
            return void json(status, status === 200 ? { ok: true } : { error: "No pending permission request" });
        }
        if (req.url === "/api/chat") {
            res.writeHead(200, { "content-type": "text/event-stream" });
            return options.onChat({
                body: JSON.parse(raw) as Record<string, unknown>,
                send: (event, data) => void res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
                end: () => void res.end(),
            });
        }
        json(404, { error: `not scripted: ${req.url}` });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const savedUrl = process.env["PANTHEON_SERVER_URL"];
    process.env["PANTHEON_SERVER_URL"] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const stdout = new FakeStdout();
    const stdin = new FakeStdin();
    const app = render(createElement(ChatApp, options.props ?? {}), {
        stdout: stdout as unknown as NodeJS.WriteStream,
        stdin: stdin as unknown as NodeJS.ReadStream,
        debug: true, // draw whole frames
        exitOnCtrlC: false,
        patchConsole: false,
    });

    const until = async (condition: () => boolean, what: string) => {
        const deadline = Date.now() + 5000;
        while (!condition()) {
            if (Date.now() > deadline) throw new Error(`${what} — screen:\n${stdout.frame}`);
            await new Promise((r) => setTimeout(r, 10));
        }
    };
    const shows = (text: string) => until(() => stdout.frame.includes(text), `never showed "${text}"`);
    /** Ink subscribes to keys just after it has drawn, so what is on screen may not listen yet */
    const press = async (keys: string) => {
        await new Promise((r) => setTimeout(r, 50));
        stdin.press(keys);
    };
    return {
        screen: () => stdout.frame,
        press,
        shows,
        hides: (text: string) => until(() => !stdout.frame.includes(text), `still shows "${text}"`),
        /** Type a message and send it, once the previous turn is over */
        async say(message: string) {
            await shows("type a message...");
            await press(message);
            // On a busy machine the keys can come before the input box listens. While it still
            // shows its placeholder nothing was typed, so they can be pressed again.
            const retype = setInterval(() => { if (stdout.frame.includes("type a message...")) stdin.press(message); }, 500);
            try {
                await shows(message);
            } finally {
                clearInterval(retype);
            }
            // On a busy machine Enter can arrive before the input box has taken in the text it
            // shows, and is ignored; pressing it again after a message was sent does nothing.
            const enter = setInterval(() => stdin.press("\r"), 250);
            try {
                await press("\r");
                await shows("streaming...");
            } finally {
                clearInterval(enter);
            }
        },
        async stop() {
            app.unmount();
            server.closeAllConnections();
            await new Promise((r) => server.close(r));
            if (savedUrl === undefined) delete process.env["PANTHEON_SERVER_URL"];
            else process.env["PANTHEON_SERVER_URL"] = savedUrl;
        },
    };
}
