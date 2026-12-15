// DeepSeek Harness (`dsh`) NDJSON log scanning and terminal event classification.

import * as fs from "node:fs";
import * as path from "node:path";

import { PRIVATE_FILE_MODE, applyPrivateFileMode } from "../../../shared/utils";

type Dict = Record<string, any>;

export interface DshResult {
  sessionId: string | null;
  summary: string;
  failed: boolean;
  /** Human-readable terminal failure kind, or null when the run succeeded. */
  failureReason: string | null;
}

function asDict(value: unknown): Dict | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Dict)
    : null;
}

const MAX_FAILURE_DETAIL_CHARS = 240;

function eventText(event: Dict): string | null {
  const text = event.text ?? event.result;
  return typeof text === "string" && text.trim() ? text : null;
}

function boundedFailureDetail(
  value: string,
  maxLength = MAX_FAILURE_DETAIL_CHARS,
): string {
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned) {
    return "";
  }
  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(1, maxLength - 3)).trimEnd()}...`;
}

function extractErrorMessage(value: unknown, depth = 0): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || null;
  }
  if (depth >= 2) {
    return null;
  }
  const obj = asDict(value);
  if (!obj) {
    return null;
  }
  for (const key of ["message", "detail", "text", "error", "code"] as const) {
    const found = extractErrorMessage(obj[key], depth + 1);
    if (found) {
      return found;
    }
  }
  return null;
}

function eventErrorDetail(event: Dict): string | null {
  const reason = asDict(event.reason);
  if (reason) {
    for (const key of ["message", "error", "detail", "code"] as const) {
      const found = extractErrorMessage(reason[key]);
      if (found) {
        return found;
      }
    }
  }
  for (const key of ["error", "message", "code"] as const) {
    const found = extractErrorMessage(event[key]);
    if (found) {
      return found;
    }
  }
  return null;
}

function reasonKind(value: unknown): string | null {
  const reason = asDict(value);
  if (!reason) {
    return null;
  }
  const kind = reason.kind;
  return typeof kind === "string" ? kind.trim().toLowerCase() : null;
}

const COMPLETED_REASON_KINDS = new Set(["completed", "success", "ok"]);

/** A missing reason is treated as success; only an explicit other kind fails. */
function isCompletedKind(kind: string | null): boolean {
  return kind === null || COMPLETED_REASON_KINDS.has(kind);
}

const DENIAL_DECISION_RE =
  /^(?:denied|deny|rejected|reject|auto_review_denied|auto_review_failed)$/i;
const DENIAL_MARKER_RE = /^(AUTO_REVIEW_DENIED|AUTO_REVIEW_FAILED)\b/;

/**
 * Extract a *real* auto-review denial from one tool_result event.
 *
 * Never stringify the whole event: a normal `npm test` run (or a `cat` of a
 * source file that contains the marker) would otherwise match and turn an
 * exit-0 completed task into `failed`. Only structured verdict fields or a
 * denial marker at the very start of the tool result count.
 */
function reviewDenialReason(event: Dict): string | null {
  if (event.type !== "tool_result") {
    return null;
  }

  // Preferred: a structured review verdict emitted by the harness.
  const review = asDict(event.review);
  const code = review
    ? String(review.code ?? review.reason_code ?? review.marker ?? "").trim()
    : "";
  if (code === "AUTO_REVIEW_DENIED" || code === "AUTO_REVIEW_FAILED") {
    return code;
  }
  if (review) {
    const decision = String(
      review.decision ?? review.status ?? review.verdict ?? "",
    )
      .trim()
      .toLowerCase();
    if (DENIAL_DECISION_RE.test(decision)) {
      if (/auto_review_failed|failed/.test(decision)) {
        return "AUTO_REVIEW_FAILED";
      }
      return "AUTO_REVIEW_DENIED";
    }
  }

  // A bare `status: "denied"` is a recoverable tool-permission rejection, not
  // an auto-review verdict: agents routinely recover and finish cleanly.
  // classifyDshEvents only fails it when the run never reaches a clean final.

  // Fallback: an explicit verdict line at the start of the result text.
  const raw =
    typeof event.result === "string"
      ? event.result
      : typeof event.text === "string"
        ? event.text
        : "";
  const match = DENIAL_MARKER_RE.exec(raw.trimStart());
  return match ? match[1] : null;
}

/**
 * Classify a parsed dsh event stream.
 *
 * Only *terminal* signals count as failure. A rejected tool result (for
 * example a failing test run) is normal mid-run evidence and must not fail an
 * otherwise clean run: agents routinely recover from those and finish with
 * `final.reason.kind === "completed"`. An earlier terminal failure (failed
 * final, fatal review denial) is sticky and is never reset by a later event.
 */
export function classifyDshEvents(events: Dict[]): DshResult {
  let sessionId: string | null = null;
  let summary = "";
  let lastText = "";
  let errorText = "";
  let sawTopLevelError = false;
  let fatalTopLevelError = false;
  let anyFinalFailed = false;
  let finalFailureReason: string | null = null;
  let finalErrorDetail = "";
  let cleanFinalCompleted = false;
  let lastTurnEndFailed = false;
  let lastTurnEndReason: string | null = null;
  let reviewFailure: string | null = null;
  let sawRecoverableDenial = false;

  for (const event of events) {
    const candidateSession =
      typeof event.sessionId === "string"
        ? event.sessionId
        : typeof event.session_id === "string"
          ? event.session_id
          : "";
    if (candidateSession.trim()) {
      sessionId = candidateSession.trim();
    }

    const type = typeof event.type === "string" ? event.type : "";
    if (type === "error") {
      sawTopLevelError = true;
      if (event.fatal === true) {
        fatalTopLevelError = true;
      }
      const text = eventText(event) ?? eventErrorDetail(event);
      if (text) {
        errorText = text;
      }
      continue;
    }
    if (type === "status" && event.phase === "turn_end") {
      const kind = reasonKind(event.reason);
      lastTurnEndFailed = !isCompletedKind(kind);
      const detail = lastTurnEndFailed ? eventErrorDetail(event) : null;
      if (detail) {
        errorText = detail;
      }
      const bounded = detail ? boundedFailureDetail(detail) : "";
      lastTurnEndReason = lastTurnEndFailed
        ? bounded
          ? `turn_end:${kind ?? "error"}: ${bounded}`
          : `turn_end:${kind ?? "error"}`
        : null;
      continue;
    }
    if (type === "final") {
      const kind = reasonKind(event.reason);
      const failed = event.is_error === true || !isCompletedKind(kind);
      cleanFinalCompleted = !failed;
      if (failed) {
        anyFinalFailed = true;
        const label = event.is_error === true ? "is_error" : kind ?? "error";
        finalFailureReason = `final:${label}`;
        const detail = eventErrorDetail(event);
        if (detail) {
          finalErrorDetail = detail;
        }
      }
      const text = eventText(event);
      if (text) {
        summary = text;
      }
      continue;
    }
    if (type === "tool_result") {
      if (String(event.status ?? "").trim().toLowerCase() === "denied") {
        sawRecoverableDenial = true;
      }
      const denial = reviewDenialReason(event);
      if (denial) {
        reviewFailure = denial;
      }
      continue;
    }
    if (type === "text") {
      const text = eventText(event);
      if (text) {
        lastText = text;
      }
    }
  }

  if (!summary) {
    summary = lastText || errorText || finalErrorDetail;
  }

  let failed = false;
  let failureReason: string | null = null;
  if (reviewFailure) {
    failed = true;
    failureReason = reviewFailure;
  } else if (anyFinalFailed) {
    failed = true;
    const detail = boundedFailureDetail(finalErrorDetail || errorText);
    failureReason =
      detail && finalFailureReason
        ? `${finalFailureReason}: ${detail}`
        : finalFailureReason;
  } else if (fatalTopLevelError) {
    failed = true;
    const detail = boundedFailureDetail(errorText);
    failureReason = detail ? `error:${detail}` : "error";
  } else if (lastTurnEndFailed) {
    failed = true;
    failureReason = lastTurnEndReason;
  } else if (sawTopLevelError && !cleanFinalCompleted) {
    // A transient top-level error without a clean completed recovery.
    failed = true;
    const detail = boundedFailureDetail(errorText);
    failureReason = detail ? `error:${detail}` : "error";
  } else if (sawRecoverableDenial && !cleanFinalCompleted) {
    // A permission denial is only fatal when the run never ended cleanly.
    failed = true;
    failureReason = "AUTO_REVIEW_DENIED";
  }

  return { sessionId, summary, failed, failureReason };
}

const FULL_READ_LIMIT_BYTES = 2 * 1024 * 1024;
const HEAD_READ_BYTES = 128 * 1024;
const TAIL_READ_BYTES = 512 * 1024;

function readExact(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const read = fs.readSync(fd, buffer, offset, length - offset, start + offset);
    if (read <= 0) {
      break;
    }
    offset += read;
  }
  return offset === length ? buffer : buffer.subarray(0, offset);
}

function keepCompleteHeadLines(text: string): string {
  const index = text.lastIndexOf("\n");
  return index >= 0 ? text.slice(0, index + 1) : "";
}

function dropPartialFirstLine(text: string): string {
  const index = text.indexOf("\n");
  return index >= 0 ? text.slice(index + 1) : "";
}

/**
 * Read a dsh NDJSON log without slurping multi-megabyte files synchronously.
 * Small logs are read whole; large logs use a bounded head (session event) and
 * a newline-aligned tail (recent tool_result / turn_end / final / text events).
 */
export function readDshLog(stdoutPath: string): string {
  let size: number;
  try {
    size = fs.statSync(stdoutPath).size;
  } catch {
    return "";
  }
  if (size <= FULL_READ_LIMIT_BYTES) {
    try {
      return fs.readFileSync(stdoutPath, "utf8");
    } catch {
      return "";
    }
  }

  let fd: number;
  try {
    fd = fs.openSync(stdoutPath, "r");
  } catch {
    return "";
  }
  try {
    const tailStart = Math.max(0, size - TAIL_READ_BYTES);
    const headLength = Math.min(HEAD_READ_BYTES, tailStart);
    const head = keepCompleteHeadLines(
      readExact(fd, 0, headLength).toString("utf8"),
    );
    const tail = dropPartialFirstLine(
      readExact(fd, tailStart, size - tailStart).toString("utf8"),
    );
    return `${head}${tail}`;
  } catch {
    return "";
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

/** Parse stable session/summary/failure fields from a dsh --json stream. */
export function scanDshResult(stdoutPath: string): DshResult {
  const raw = readDshLog(stdoutPath);
  if (!raw) {
    return { sessionId: null, summary: "", failed: false, failureReason: null };
  }

  const events: Dict[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    try {
      const event = asDict(JSON.parse(line));
      if (event) {
        events.push(event);
      }
    } catch {
      continue;
    }
  }
  return classifyDshEvents(events);
}

/** Structured finalize helper: session id, summary, and semantic failure. */
export function extractDshResultDetailed(
  stdoutPath: string,
  lastMsgPath?: string | null,
): DshResult {
  const result = scanDshResult(stdoutPath);
  if (lastMsgPath && result.summary) {
    try {
      fs.mkdirSync(path.dirname(lastMsgPath), { recursive: true });
      fs.writeFileSync(lastMsgPath, result.summary, {
        encoding: "utf8",
        mode: PRIVATE_FILE_MODE,
      });
      applyPrivateFileMode(lastMsgPath);
    } catch {
      // Summary persistence is best-effort; parsing still returns the value.
    }
  }
  return result;
}

/** Finalize a dsh job: session id + summary, mirroring the Claude helper shape. */
export function extractDshResult(
  stdoutPath: string,
  lastMsgPath?: string | null,
): [string | null, string] {
  const result = extractDshResultDetailed(stdoutPath, lastMsgPath);
  return [result.sessionId, result.summary];
}
