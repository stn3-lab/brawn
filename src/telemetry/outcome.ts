// Best-effort terminal outcome from an executor's own JSONL stream.
//
// Shared by the notifier (recovering a job whose owning server died) and by the
// job manager (a pid that is already gone when the manager looks at it). Both
// must answer the same question the same way: did this worker finish, or was it
// killed mid-turn? Saying "interrupted" about a completed job makes the
// orchestrator redo finished work, which is the expensive failure mode.

import * as fs from "node:fs";
import * as path from "node:path";

import { classifyDshEvents } from "../jobs/dsh";
import { type Dict, isDict, iterJsonEvents, readBounded } from "./parsers/helpers";

/** Read the last chunk of a log without slurping a multi-hundred-MB file. */
export function readLogTail(filePath: string, maxBytes = 96 * 1024): string {
  return readBounded(filePath, maxBytes);
}

export function lastAssistantText(event: Dict): string | null {
  const message = event.message;
  if (!isDict(message)) return null;
  const content = message.content;
  const blocks = Array.isArray(content) ? content : [];
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (isDict(block) && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      return block.text.trim();
    }
  }
  return null;
}

export type InferredOutcomeStatus = "completed" | "failed" | "interrupted";

export interface InferredOutcome {
  status: InferredOutcomeStatus;
  exitCode: number;
}

export interface InferredOutcomeDetails extends InferredOutcome {
  failureReason: string | null;
}

const AGY_INTERRUPTED_ERROR_RE =
  /^(?:error:\s*)?(?:interrupted\b|context canceled\s*$|signal:\s*(?:terminated|killed|interrupt)\b)/i;

const MAX_FAILURE_REASON_CHARS = 240;

const AUTH_HEADER_SECRET_RE =
  /(?<![A-Za-z0-9_-])(["']?)(authorization|x-brawn-token|x-antigravity-[a-z0-9_-]*token|x-api-key|x-auth-token|api[_-]?key|access[_-]?token|secret|password|set[_-]?cookie|cookie)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\r\n;,}"']+)/gi;
const AUTH_SCHEME_TOKEN_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const API_KEY_RE =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[0-9A-Za-z_-]{10,}|xox[baprs]-[0-9A-Za-z-]{8,})\b/g;
const QUERY_SECRET_RE =
  /([?&](?:[a-z0-9_.-]*(?:token|csrf|secret|key|auth|pass|sig)[a-z0-9_.-]*)=)[^&#\s"'<>]+/gi;
const BARE_CSRF_RE =
  /(\bcsrf\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;}"'<>]+)/gi;
const HEX_TOKEN_RE = /\b[0-9a-f]{32,}\b/gi;

function scrubSecretText(value: string): string {
  return value
    .replace(QUERY_SECRET_RE, "$1<redacted>")
    .replace(
      AUTH_HEADER_SECRET_RE,
      (_match, keyQuote: string, key: string, sep: string, rawVal: string) => {
        const quote = rawVal[0] === '"' || rawVal[0] === "'" ? rawVal[0] : "";
        return `${keyQuote}${key}${keyQuote}${sep}${quote}<redacted>${quote}`;
      },
    )
    .replace(AUTH_SCHEME_TOKEN_RE, "$1 <redacted>")
    .replace(BARE_CSRF_RE, "$1<redacted>")
    .replace(API_KEY_RE, "<redacted>")
    .replace(HEX_TOKEN_RE, "<redacted>");
}

function clipReason(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = scrubSecretText(raw.replace(/\s+/g, " ").trim());
  if (!cleaned) return null;
  if (cleaned.length <= MAX_FAILURE_REASON_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_FAILURE_REASON_CHARS - 3).trimEnd()}...`;
}

function extractEventReason(event: Dict): string | null {
  if (isDict(event.error)) {
    const nested = clipReason(event.error.message ?? event.error.detail ?? event.error.error);
    if (nested) return nested;
  }
  return clipReason(event.message ?? event.error ?? event.text);
}

/**
 * Resolve a concise human-readable `failure_reason` for an interrupted/failed
 * termination. Returns `null` when a non-empty `existingReason` is already
 * present so callers keep it verbatim without mutating or truncating it.
 */
export function resolveTerminationFailureReason(options: {
  status: string;
  existingReason?: unknown;
  inferredReason?: string | null;
  timeoutReason?: string | null;
  executor?: string | null;
}): string | null {
  if (typeof options.existingReason === "string" && options.existingReason.trim()) {
    return null;
  }
  const status = String(options.status || "").trim().toLowerCase();
  if (status !== "interrupted" && status !== "failed") return null;
  const inferred = clipReason(options.inferredReason);
  if (inferred) return inferred;
  if (status === "interrupted") {
    if (options.timeoutReason === "worker_pid_reused") {
      return "Process PID was reused after unexpected exit";
    }
    if (options.timeoutReason === "worker_exited") {
      return "Interrupted by host restart or process exit";
    }
    return options.executor === "agy"
      ? "Interrupted before completion (agy worker stopped)"
      : "Interrupted by host restart or process exit";
  }
  return "Worker exited with error";
}

/**
 * Terminal status plus best-effort failure reason from the executor's own
 * stream, or null when the log ends mid-turn (killed, crashed, or not flushed).
 */
export function inferOutcomeDetailsFromLog(
  jobDir: string,
  executor: string | null,
  options: { persistSummary?: boolean } = {},
): InferredOutcomeDetails | null {
  const persistSummary = options.persistSummary !== false;
  const text = readLogTail(path.join(jobDir, "stdout.log"));
  if (!text.trim()) {
    return null;
  }
  const lines = text.split("\n");
  let summary: string | null = null;
  // Only the *last* JSON event may decide. A kill mid-turn leaves a trailing
  // turn.started/item event, which must stay `interrupted` rather than inherit
  // the `turn.completed` of an earlier turn in a multi-turn log.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    let event: Dict;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isDict(event)) break;
    const type = String(event.type ?? "");
    if (executor === "agy") {
      const agyEvent = String(event.event ?? "");
      if (agyEvent === "result" && isDict(event.result)) {
        if (typeof event.result.response === "string" && event.result.response.trim()) {
          summary = event.result.response.trim();
        }
        const status = String(event.result.status ?? "").trim().toUpperCase();
        const errorText = clipReason(event.result.error);
        if (
          status === "INTERRUPTED" ||
          status === "CANCELLED" ||
          status === "CANCELED" ||
          (errorText !== null && AGY_INTERRUPTED_ERROR_RE.test(errorText))
        ) {
          const reason =
            errorText ??
            (status && status !== "INTERRUPTED"
              ? `Interrupted (${status.toLowerCase()})`
              : "Interrupted before completion");
          return finish({ status: "interrupted", exitCode: 1, failureReason: reason });
        }
        const failed = Boolean(event.result.error) || (Boolean(status) && status !== "SUCCESS");
        if (failed) {
          const reason = errorText ?? (status ? `agy ${status.toLowerCase()}` : null);
          return finish({ status: "failed", exitCode: 1, failureReason: reason });
        }
        return finish({ status: "completed", exitCode: 0, failureReason: null });
      }
      // Trailing step_update / init means the worker exited before emitting a result.
      break;
    }
    if (executor === "claude") {
      if (type === "result") {
        if (typeof event.result === "string" && event.result.trim()) {
          summary = event.result.trim();
        }
        const failed =
          event.is_error === true || String(event.subtype ?? "").toLowerCase().includes("error");
        if (failed) {
          const reason = clipReason(event.result) ?? clipReason(event.subtype);
          return finish({ status: "failed", exitCode: 1, failureReason: reason });
        }
        return finish({ status: "completed", exitCode: 0, failureReason: null });
      }
      if (type === "assistant" && !summary) {
        summary = lastAssistantText(event);
      }
      continue;
    }
    if (executor === "dsh") {
      // Reuse the same semantic classifier as live finalization so an orphaned
      // job is judged exactly like a job whose owner was still alive.
      const events = [...iterJsonEvents(text)];
      const lastEvent = events[events.length - 1] ?? null;
      if (!lastEvent) break;
      const lastType = String(lastEvent.type ?? "");
      const terminal =
        lastType === "final" ||
        lastType === "error" ||
        (lastType === "status" && lastEvent.phase === "turn_end");
      // A non-terminal trailing event means the process died mid-turn.
      if (!terminal) break;
      const classified = classifyDshEvents(events);
      if (classified.summary) {
        summary = classified.summary;
      }
      return finish(
        classified.failed
          ? { status: "failed", exitCode: 1, failureReason: clipReason(classified.failureReason) }
          : { status: "completed", exitCode: 0, failureReason: null },
      );
    }
    // codex (and generic JSONL streams that follow its shape)
    if (type === "turn.completed") {
      return finish({ status: "completed", exitCode: 0, failureReason: null });
    }
    if (type === "turn.failed" || type === "error") {
      return finish({ status: "failed", exitCode: 1, failureReason: extractEventReason(event) });
    }
    if (type === "item.completed" && isDict(event.item)) {
      if (event.item.type === "error") {
        return finish({ status: "failed", exitCode: 1, failureReason: extractEventReason(event.item) });
      }
      if (event.item.type === "agent_message" && !summary && typeof event.item.text === "string") {
        summary = event.item.text.trim() || null;
      }
    }
    // A non-terminal trailing event means the process died mid-turn.
    break;
  }
  return null;

  function finish(outcome: InferredOutcomeDetails): InferredOutcomeDetails {
    if (summary && persistSummary) {
      // finalize normally writes this; recovering it keeps the wake-up message
      // useful when the owning server died before it could.
      const target = path.join(jobDir, "last_message.md");
      try {
        if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
          fs.writeFileSync(target, summary, "utf8");
        }
      } catch {
        // Summary is a nicety; never fail the reconciliation over it.
      }
    }
    return outcome;
  }
}

/**
 * Terminal status from the executor's own stream, or null when the log ends
 * mid-turn (killed, crashed, or simply not flushed yet).
 */
export function inferOutcomeFromLog(
  jobDir: string,
  executor: string | null,
  options: { persistSummary?: boolean } = {},
): InferredOutcome | null {
  const detailed = inferOutcomeDetailsFromLog(jobDir, executor, options);
  return detailed ? { status: detailed.status, exitCode: detailed.exitCode } : null;
}

/** Seconds since stdout.log last changed, or null when there is no log. */
export function logQuietSec(jobDir: string, nowSec: number): number | null {
  try {
    return nowSec - fs.statSync(path.join(jobDir, "stdout.log")).mtimeMs / 1000;
  } catch {
    return null;
  }
}
