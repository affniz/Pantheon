import React, { useState } from "react";
import { Box, Text, useInput } from "ink";
import type { PermissionDecision } from "@pantheon/core";
import { theme } from "./theme.js";
import { argsForApproval, visible } from "./format-args.js";

interface ToolPermissionProps {
    toolName: string;
    args: Record<string, unknown>;
    safety: "safe" | "destructive";
    onDecision: (decision: PermissionDecision) => void;
}

/**
 * Two-tier permission prompt for tool calls. Shows everything the answer applies to:
 * every argument, and a command from start to end.
 *
 * Safe tools: [a] allow once  [A] always allow  [n] deny
 * Destructive tools: [y] approve  [n] deny
 */
export function ToolPermission({
    toolName,
    args,
    safety,
    onDecision,
}: ToolPermissionProps) {
    const [answered, setAnswered] = useState(false);

    useInput((input) => {
        if (answered) return;

        if (safety === "destructive") {
            if (input === "y" || input === "Y") {
                setAnswered(true);
                onDecision("allow_once");
            } else if (input === "n" || input === "N") {
                setAnswered(true);
                onDecision("deny");
            }
        } else {
            // Safe tool
            if (input === "a") {
                setAnswered(true);
                onDecision("allow_once");
            } else if (input === "A") {
                setAnswered(true);
                onDecision("always_allow");
            } else if (input === "n" || input === "N") {
                setAnswered(true);
                onDecision("deny");
            }
        }
    });

    if (answered) return null;

    // Reads only ask like this for files that usually hold credentials
    const isRead = toolName === "read_file" || toolName === "grep";

    if (safety === "destructive") {
        return (
            <Box flexDirection="column" marginLeft={4}>
                <Text>
                    <Text color={theme.colors.warning}>⚠ {isRead ? "May contain secrets, which the model provider would see" : "Destructive operation"}</Text>
                    <Text color={theme.colors.textDim}>{" — "}</Text>
                    <Text color={theme.colors.text} bold>{visible(toolName)}</Text>
                </Text>
                <Args args={args} />
                <Text>
                    <Text color={theme.colors.success}> [y]</Text>
                    <Text color={theme.colors.textDim}> approve  </Text>
                    <Text color={theme.colors.error}>[n]</Text>
                    <Text color={theme.colors.textDim}> deny</Text>
                </Text>
            </Box>
        );
    }

    // Safe tool
    return (
        <Box flexDirection="column" marginLeft={4}>
            <Text>
                <Text color={theme.colors.accent}>First use of </Text>
                <Text color={theme.colors.text} bold>{visible(toolName)}</Text>
            </Text>
            <Args args={args} />
            <Text>
                <Text color={theme.colors.success}> [a]</Text>
                <Text color={theme.colors.textDim}> allow once  </Text>
                <Text color={theme.colors.primary}>[A]</Text>
                <Text color={theme.colors.textDim}> always allow, whatever the arguments  </Text>
                <Text color={theme.colors.error}>[n]</Text>
                <Text color={theme.colors.textDim}> deny</Text>
            </Text>
        </Box>
    );
}

function Args({ args }: { args: Record<string, unknown> }) {
    return (
        <Box flexDirection="column" marginLeft={2}>
            {argsForApproval(args).map(({ name, value }) => (
                <Text key={name}>
                    <Text color={theme.colors.textDim}>{name}:{value.includes("\n") ? "\n" : " "}</Text>
                    <Text color={theme.colors.text}>{value}</Text>
                </Text>
            ))}
        </Box>
    );
}
