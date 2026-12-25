import { createMiddleware } from "hono/factory";
import { getCookie } from "hono/cookie";
import type { Context } from "hono";
import { AuthStore, TOKEN_PREFIX, type User } from "@pantheon/core";
import { getAuthConfig } from "../auth/config.js";
import { verifySession } from "../auth/jwt.js";

export const SESSION_COOKIE = "pantheon_session";

export type AuthMethod = "token" | "session";

declare module "hono" {
    interface ContextVariableMap {
        /** The authenticated user. Undefined when auth is off or the route is public. */
        user: User | undefined;
        authMethod: AuthMethod | undefined;
    }
}

const store = new AuthStore();

/** Routes reachable without credentials even when auth is required. */
const PUBLIC_ROUTES: Array<{ method?: string; test: (path: string) => boolean }> = [
    { method: "GET", test: (p) => p === "/api/health" || p === "/api/health/" },
    { method: "GET", test: (p) => p === "/api/auth/providers" },
    { method: "GET", test: (p) => p.startsWith("/api/auth/login/") },
    { method: "GET", test: (p) => p.startsWith("/api/auth/callback/") },
    { method: "POST", test: (p) => p === "/api/auth/cli/exchange" },
];

function isPublic(method: string, path: string): boolean {
    return PUBLIC_ROUTES.some((r) => (!r.method || r.method === method) && r.test(path));
}

/**
 * Identify the caller from, in order: an `Authorization: Bearer` API token, a
 * bearer session JWT, the session cookie, or (WebSocket upgrades only, where
 * browsers cannot set headers) an `access_token` query parameter.
 */
export async function authenticate(c: Context): Promise<{ user: User; method: AuthMethod } | undefined> {
    const header = c.req.header("authorization");
    const bearer = header && /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, "").trim() : undefined;
    const isUpgrade = c.req.header("upgrade")?.toLowerCase() === "websocket";
    const presented = bearer ?? (isUpgrade ? c.req.query("access_token") : undefined);

    if (presented) {
        if (presented.startsWith(TOKEN_PREFIX)) {
            const verified = await store.verifyToken(presented);
            return verified ? { user: verified.user, method: "token" } : undefined;
        }
        const claims = await verifySession(presented);
        const user = claims ? await store.getUser(claims.sub) : undefined;
        // An explicit but invalid credential is a failure — do not fall back to the cookie.
        return user ? { user, method: "session" } : undefined;
    }

    const cookie = getCookie(c, SESSION_COOKIE);
    if (cookie) {
        const claims = await verifySession(cookie);
        const user = claims ? await store.getUser(claims.sub) : undefined;
        if (user) return { user, method: "session" };
    }
    return undefined;
}

/** Host (name and non-default port) a URL or Host header value refers to; undefined when malformed. */
function hostOf(value: string): string | undefined {
    try {
        return new URL(value.includes("://") ? value : `http://${value}`).host;
    } catch {
        return undefined;
    }
}

/** The host the client addressed. The WebSocket adapter builds its own URL, so the header comes first. */
function requestHost(c: Context): string | undefined {
    return hostOf(c.req.header("host") ?? c.req.url);
}

/**
 * True when a browser is sending this request on behalf of another website and it
 * could do something: change state, or open the live WebSocket feed.
 *
 * Listening on localhost is no protection here. Any page the user visits can POST
 * to http://localhost:3000 (a "simple" request needs no CORS preflight) and can
 * open a WebSocket to it. Reads need no check: without CORS headers the browser
 * does not let the page see the response. Non-browser clients send no `Origin`.
 */
function crossSiteRequest(c: Context): boolean {
    const isUpgrade = c.req.header("upgrade")?.toLowerCase() === "websocket";
    if (!isUpgrade && ["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return false;

    const origin = c.req.header("origin");
    if (origin === undefined) {
        const site = c.req.header("sec-fetch-site");
        return site === "cross-site" || site === "same-site";
    }
    const { publicUrl } = getAuthConfig();
    if (publicUrl) {
        if (URL.canParse(publicUrl) && origin === new URL(publicUrl).origin) return false;
        // The configured URL is the only accepted origin once other people can sign in
        if (getAuthConfig().mode === "required") return true;
    }
    const from = origin.includes("://") ? hostOf(origin) : undefined; // "null": sandboxed frame, file://
    return from === undefined || from !== requestHost(c);
}

/**
 * With auth off, the `Host` a request names must be one that cannot belong to a
 * website: loopback, an IP address, a single-label name (a Docker service, a
 * machine on the LAN) or the configured public URL. A page on evil.example can
 * re-point its own DNS name at 127.0.0.1 ("DNS rebinding"); its requests are then
 * same-origin to the browser, and only the Host header still gives them away.
 */
function untrustedHost(c: Context): boolean {
    const host = requestHost(c);
    if (host === undefined) return true;
    const { publicUrl } = getAuthConfig();
    if (publicUrl && host === hostOf(publicUrl)) return false;
    const name = new URL(`http://${host}`).hostname;
    const isAddress = name.startsWith("[") || /^\d+(\.\d+){3}$/.test(name);
    return !isAddress && name.includes(".") && !name.endsWith(".localhost");
}

/**
 * Refuses requests other websites make through the user's browser, and enforces
 * authentication when `auth.mode` is `required`.
 * When a valid credential is presented it is attached to the context even in
 * `off` mode, so `/api/auth/me` and session ownership keep working.
 */
export const authMiddleware = createMiddleware(async (c, next) => {
    const { mode } = getAuthConfig();
    const path = c.req.path;

    let identity: Awaited<ReturnType<typeof authenticate>>;
    try {
        identity = await authenticate(c);
    } catch (err) {
        if (mode === "off") {
            identity = undefined;
        } else {
            process.stderr.write(`[auth] credential check failed: ${err instanceof Error ? err.message : String(err)}\n`);
            return c.json({ error: "Authentication is temporarily unavailable." }, 503);
        }
    }

    c.set("user", identity?.user);
    c.set("authMethod", identity?.method);

    if (mode === "required" && !identity && !isPublic(c.req.method, path)) {
        c.header("WWW-Authenticate", 'Bearer realm="pantheon"');
        return c.json({ error: "Authentication required" }, 401);
    }
    // An API token cannot be attached by a browser on its own, so presenting one
    // proves the request was intended.
    if (identity?.method !== "token") {
        if (mode === "off" && untrustedHost(c)) {
            return c.json({ error: "Unrecognised Host header. Set PANTHEON_PUBLIC_URL to use this address." }, 403);
        }
        if (crossSiteRequest(c)) return c.json({ error: "Cross-site request blocked" }, 403);
    }
    return next();
});

/**
 * The user whose data a request may see, or undefined for "everything".
 * Scoping only applies when auth is required — with auth off the instance has a
 * single local user and all sessions are theirs.
 */
export function scopeUserId(c: Context): string | undefined {
    return getAuthConfig().mode === "required" ? c.get("user")?.id : undefined;
}
