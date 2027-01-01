// Fast bounded head-scan for early session/conversation IDs emitted near the
// start of an executor's stdout stream (before finalization).

import { readHeadBytes } from "../../shared/utils";
import { isDict } from "./helpers";

export const EARLY_SESSION_SCAN_BYTES = 16 * 1024;

function trimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function sessionIdFromEvent(
  event: Record<string, unknown>,
  normalizedExecutor: string,
): string | null {
  if (!normalizedExecutor || normalizedExecutor === "agy") {
    if (event.event === "init") {
      const id =
        trimmedString(event.conversation_id) ??
        (isDict(event.init) ? trimmedString(event.init.conversation_id) : null);
      if (id) return id;
    }
    const agyFallback =
      trimmedString(event.conversation_id) ??
      (isDict(event.step_update) ? trimmedString(event.step_update.conversation_id) : null) ??
      (isDict(event.result) ? trimmedString(event.result.conversation_id) : null);
    if (agyFallback) return agyFallback;
    if (normalizedExecutor === "agy") return null;
  }

  if (!normalizedExecutor || normalizedExecutor === "dsh") {
    if (event.type === "session" || event.type === "final") {
      const id = trimmedString(event.sessionId) ?? trimmedString(event.session_id);
      if (id) return id;
    }
    if (normalizedExecutor === "dsh") return null;
  }

  if (!normalizedExecutor || normalizedExecutor === "codex") {
    if (event.type === "thread.started") {
      const id = trimmedString(event.thread_id) ?? trimmedString(event.session_id);
      if (id) return id;
    }
    if (normalizedExecutor === "codex") return null;
  }

  if (!normalizedExecutor || normalizedExecutor === "claude") {
    if (event.type === "system" && event.subtype === "init") {
      const id = trimmedString(event.session_id) ?? trimmedString(event.sessionId);
      if (id) return id;
    }
    const claudeFallback = trimmedString(event.session_id) ?? trimmedString(event.sessionId);
    if (claudeFallback) return claudeFallback;
    if (normalizedExecutor === "claude") return null;
  }

  return null;
}

/**
 * Scan at most the first 16 KB of `stdout.log` for an executor's session ID.
 *
 * Handles:
 * - `agy`: `init.conversation_id` (and top-level/step_update/result `conversation_id`)
 * - `dsh`: `session.sessionId`
 * - `codex`: `thread.started.thread_id`
 * - `claude`: `system:init.session_id`
 */
export function extractEarlySessionId(
  stdoutPath: string,
  executor?: string | null,
): string | null {
  if (!stdoutPath) return null;
  const head = readHeadBytes(stdoutPath, EARLY_SESSION_SCAN_BYTES);
  if (!head || !head.text) {
    return null;
  }
  const normalizedExecutor =
    typeof executor === "string" ? executor.trim().toLowerCase() : "";
  for (const rawLine of head.text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isDict(parsed)) continue;
    const id = sessionIdFromEvent(parsed, normalizedExecutor);
    if (id) return id;
  }
  return null;
}
