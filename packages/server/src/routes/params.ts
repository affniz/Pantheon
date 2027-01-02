import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

/**
 * Parse a numeric query parameter, falling back to `dflt` for missing or
 * non-numeric input and clamping to [min, max]. Without this, `?limit=abc`
 * reached the database as NaN and `?limit=1e9` as an unbounded scan.
 */
export function intParam(raw: string | undefined, dflt: number, min: number, max: number): number {
    const n = Math.trunc(Number(raw));
    if (raw === undefined || raw.trim() === "" || !Number.isFinite(n)) return dflt;
    return Math.min(Math.max(n, min), max);
}

/**
 * The JSON object in a request's body. Anything else is the client's mistake, and answered
 * with 400 by the error handler.
 */
export async function jsonObject<T extends object>(c: Context): Promise<T> {
    const body: unknown = await c.req.json().catch(() => undefined);
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new HTTPException(400, { message: "The request body must be a JSON object." });
    }
    return body as T;
}

/** Refuse a body in which one of these fields is there but not of the type it should have. */
export function expectTypes<T extends object>(body: T, types: { [K in keyof T]?: "string" | "number" | "boolean" }): void {
    for (const [field, type] of Object.entries(types) as Array<[keyof T & string, string]>) {
        const value = body[field];
        if (value !== undefined && value !== null && typeof value !== type) {
            throw new HTTPException(400, { message: `"${field}" must be a ${type}.` });
        }
    }
}
