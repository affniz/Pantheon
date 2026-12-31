/**
 * Two-tier permission system for tool execution.
 *
 * - Destructive tools: always prompt [y/n] before every execution
 * - Safe tools: first-use prompt with [a] allow once / [A] always allow / [n] deny
 *
 * "Always allow" lasts for the chat session, until the process exits.
 */

export type PermissionDecision = "allow_once" | "always_allow" | "deny";

/** Check a decision that came from outside the process (an HTTP body, a plugin). */
export function isPermissionDecision(value: unknown): value is PermissionDecision {
    return value === "allow_once" || value === "always_allow" || value === "deny";
}

/**
 * Thrown by a PermissionCallback when nobody answered in time. An error rather than another
 * decision, so that code which overlooks it stops instead of taking it for a yes.
 */
export class PermissionUnansweredError extends Error {
    constructor(readonly afterSeconds: number) {
        super(`Nobody answered the approval request within ${afterSeconds} seconds.`);
        this.name = "PermissionUnansweredError";
    }
}

/**
 * Callback that prompts the user for a permission decision.
 * The UI layer (CLI/Ink) provides this implementation.
 * @throws PermissionUnansweredError when it gives up waiting for an answer
 */
export type PermissionCallback = (
    toolName: string,
    args: Record<string, unknown>,
    safety: "safe" | "destructive"
) => Promise<PermissionDecision>;

export class PermissionManager {
    /** Tools the user has "always allow"-ed for this session */
    private alwaysAllowed = new Set<string>();

    /**
     * @param promptUser  Callback that prompts the user for a permission decision.
     * @param autoApprove Tool names to pre-approve for the entire session (no prompts).
     *                    Only use for safe tools — destructive tools always prompt regardless.
     * @param sessionGrants Where "always allow" answers are kept when they should outlive this
     *                    instance: the server makes one per message, and passes the same set
     *                    for every message of a session. Shared with forks.
     */
    constructor(
        private promptUser: PermissionCallback,
        autoApprove: string[] = [],
        private sessionGrants?: Set<string>
    ) {
        for (const name of autoApprove) {
            this.alwaysAllowed.add(name);
        }
    }

    /**
     * Check if a tool call is permitted.
     *
     * - Destructive tools: always prompt (only accept allow_once or deny)
     * - Safe tools: check alwaysAllowed set first, prompt if not found
     *
     * @returns true if the tool call is approved, false if denied
     * @throws PermissionUnansweredError if nobody answered
     */
    async check(
        toolName: string,
        args: Record<string, unknown>,
        safety: "safe" | "destructive"
    ): Promise<boolean> {
        if (safety === "destructive") {
            // Destructive tools always prompt — no "always allow" shortcut
            const decision = await this.promptUser(toolName, args, safety);
            // Named approvals only: anything unexpected is a refusal, not a yes
            return decision === "allow_once" || decision === "always_allow";
        }

        // Safe tools — check if already always-allowed
        if (this.isAlwaysAllowed(toolName)) {
            return true;
        }

        const decision = await this.promptUser(toolName, args, safety);

        switch (decision) {
            case "always_allow":
                (this.sessionGrants ?? this.alwaysAllowed).add(toolName);
                return true;
            case "allow_once":
                return true;
            default:
                return false;
        }
    }

    /** Reset all session permissions */
    reset(): void {
        this.alwaysAllowed.clear();
        this.sessionGrants?.clear();
    }

    /** Check if a tool has been always-allowed (useful for testing/UI) */
    isAlwaysAllowed(toolName: string): boolean {
        return this.alwaysAllowed.has(toolName) || (this.sessionGrants?.has(toolName) ?? false);
    }

    /**
     * Create a child PermissionManager pre-seeded with this session's grants.
     *
     * Used by the Orchestrator so that each concurrent sub-agent in a wave
     * gets its own isolated permission state — preventing shared mutable state
     * and TUI prompt races when multiple agents run in parallel.
     *
     * The child inherits all current `alwaysAllowed` entries (so previously
     * approved tools don't re-prompt), but new grants in the child do NOT
     * propagate back to the parent — unless there are session grants: an "always
     * allow" given to any agent then holds for the whole session.
     */
    fork(): PermissionManager {
        const child = new PermissionManager(this.promptUser, [], this.sessionGrants);
        for (const name of this.alwaysAllowed) {
            child.alwaysAllowed.add(name);
        }
        return child;
    }
}
