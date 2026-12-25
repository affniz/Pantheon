import * as path from "node:path";
import type { Sandbox } from "./sandbox.js";

/** File names that usually hold credentials. `.env.example` and friends are templates, not secrets. */
const SENSITIVE_FILES = [
    /^\.env(?!\.(example|sample|template|dist|defaults)$)(\..+)?$/,
    /^\.envrc$/,
    /\.(pem|key|p12|pfx|jks|keystore|kdbx)$/,
    /^id_(rsa|dsa|ecdsa|ed25519)$/,
    /^\.(npmrc|netrc|pgpass|pypirc|git-credentials|htpasswd)$/,
    /^(credentials|secrets?)(\.(json|ya?ml|toml))?$/,
    /^service[-_]account.*\.json$/,
];
const SENSITIVE_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);

/** The same files as ripgrep exclusions, for searches that were not aimed at one of them. */
export const SENSITIVE_GLOBS = [
    ".env", ".env.*", ".envrc", "*.{pem,key,p12,pfx,jks,keystore,kdbx}", "id_{rsa,dsa,ecdsa,ed25519}",
    ".{npmrc,netrc,pgpass,pypirc,git-credentials,htpasswd}", "{credentials,secret,secrets}", "{credentials,secret,secrets}.{json,yml,yaml,toml}",
    "service{-,_}account*.json", ...[...SENSITIVE_DIRS].map((d) => `**/${d}/**`),
];

function looksSensitive(relativePath: string): boolean {
    const parts = relativePath.toLowerCase().split(/[\\/]/).filter(Boolean);
    const name = parts.at(-1) ?? "";
    return parts.some((p) => SENSITIVE_DIRS.has(p)) || SENSITIVE_FILES.some((re) => re.test(name));
}

/**
 * True when a tool's `path` argument names a file that usually holds credentials.
 * Reading one sends its contents to the model provider, so it needs the user's
 * consent even though reading is otherwise pre-approved. Symlinks are followed: a
 * harmless name pointing at `.env` counts.
 */
export function isSensitivePath(inputPath: unknown, sandbox: Sandbox): boolean {
    if (typeof inputPath !== "string") return false;
    const relative = (absolute: string) => path.relative(sandbox.projectRoot, absolute);
    if (looksSensitive(relative(path.resolve(sandbox.projectRoot, inputPath)))) return true;
    try {
        return looksSensitive(relative(sandbox.resolvePath(inputPath)));
    } catch {
        return false; // outside the project: the tool itself refuses it
    }
}
