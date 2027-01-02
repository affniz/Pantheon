import React, { useState, useEffect } from "react";
import { Box, Text, useStdout } from "ink";
import type { ChatMessage, RoutingDecision } from "@pantheon/shared";
import { theme, getTierColor } from "./theme.js";

export interface MessageProps {
  message: ChatMessage;
  decision?: RoutingDecision | null;
  outputChars?: number | null;
}

export function Message({
  message,
  decision,
  outputChars,
}: MessageProps) {
  if (message.role === "user") {
    return (
      <Box marginBottom={1}>
        <Text bold color={theme.colors.primary}>
          you ›{" "}
        </Text>
        <Text color={theme.colors.text}>{message.content}</Text>
      </Box>
    );
  }

  const tokens = Math.round((outputChars ?? 0) / 4);

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text bold color={theme.colors.accent}>
        assistant ›
      </Text>
      <Box paddingLeft={2}>
        <Text color={theme.colors.text}>{message.content}</Text>
      </Box>
      {decision && (
        <Box paddingLeft={2}>
          <Text color={theme.colors.textDim}>
            ↳ routed: {decision.selectedModelId} ·{" "}
            <Text color={getTierColor(decision.tier)}>{decision.tier}</Text>
            {" · ~"}
            {tokens} tokens
          </Text>
        </Box>
      )}
    </Box>
  );
}

export interface StreamingMessageProps {
  text: string;
}

/** Lines of the window that the input box, the status bar and a prompt need. */
const RESERVED_ROWS = 16;

/**
 * The end of a text that is still being written, as much as fits in `rows` lines of
 * `columns`. The whole of it is printed when it is complete.
 */
export function tailThatFits(text: string, rows: number, columns: number): string {
  const lines = text.split("\n");
  let used = 0;
  let first = lines.length;
  while (first > 0) {
    used += Math.max(1, Math.ceil(lines[first - 1]!.length / columns));
    if (used > rows) break;
    first--;
  }
  if (first === 0) return text;
  // One paragraph longer than the window: show the end of it
  if (first === lines.length) return "…" + lines[lines.length - 1]!.slice(-(rows - 1) * columns);
  return "…\n" + lines.slice(first).join("\n");
}

export function StreamingMessage({ text: fullText }: StreamingMessageProps) {
  const { stdout } = useStdout();
  const text = stdout.rows
    ? tailThatFits(fullText, Math.max(4, stdout.rows - RESERVED_ROWS), Math.max(20, (stdout.columns ?? 80) - 6))
    : fullText;
  const [showCursor, setShowCursor] = useState(true);

  useEffect(() => {
    const timer = setInterval(() => {
      setShowCursor((prev) => !prev);
    }, 500);
    return () => clearInterval(timer);
  }, []);

  return (
    <Box flexDirection="column" marginBottom={1}>
      <Text bold color={theme.colors.accent}>
        assistant ›
      </Text>
      {/* A column gives the text the full width. In a row, the first text to arrive was
          laid out in the width of the lone cursor: one character per line. */}
      <Box paddingLeft={2} flexDirection="column">
        {/* The cursor always occupies its cell and blinks by colour. Removing it
            emptied the line while waiting for the first token, so the line's
            height toggled and everything below jumped. */}
        <Text color={theme.colors.text}>
          {text}
          {text ? " " : ""}
          <Text color={showCursor ? theme.colors.accent : theme.colors.textMuted}>█</Text>
        </Text>
      </Box>
    </Box>
  );
}
