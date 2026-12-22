// Text shaping and log-tail helpers for job summaries and failure reports.
//
// The byte/character caps here are part of the wire contract: a giant JSONL
// event must never bloat an MCP reply, and truncation markers are asserted by
// tests.

import * as fs from "node:fs";
import * as path from "node:path";

import { BENIGN_SUCCESS_STDERR } from "../../shared/benign_stderr";
import { readTailBytes } from "../shared/utils";
import { ROLE_TITLES, type Dict } from "./types";
import { cpLength, cpSlice } from "./helpers";

export function truncateText(text: string, limit: number): [string, boolean] {
  if (cpLength(text) <= limit) {
    return [text, false];
  }
  return [
    cpSlice(text, 0, limit) + `\n... [truncated ${cpLength(text) - limit} chars; full output saved to log]`,
    true,
  ];
}

/**
 * Read a summary file without loading multi-megabyte stream logs into memory.
 *
 * `truncateText` keeps the head of the answer, so the window is generous;
 * anything beyond it is reported as truncated from the start, matching the
 * "full output saved to log" contract.
 */
const SUMMARY_READ_BYTES = 256 * 1024;

export function readSummaryText(filePath: string, limit = 6000): string {
  const head = readTailBytes(filePath, SUMMARY_READ_BYTES);
  if (head === null) {
    return "";
  }
  if (head.truncatedFromStart > 0) {
    return `[truncated ${head.truncatedFromStart} bytes from start]\n${head.text.trim()}`;
  }
  return head.text.trim().slice(0, Math.max(limit * 4, limit));
}

export function readTail(filePath: string, lines: number): string {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
  const split = content.split(/\r?\n/);
  if (split.length > 0 && split[split.length - 1] === "") {
    split.pop();
  }
  return split.slice(-lines).join("\n");
}

/** Per-line / total byte caps so one giant JSONL event cannot bloat a reply. */
const LOG_LINE_CHAR_CAP = 600;
export const STDOUT_TOTAL_BYTE_CAP = 8 * 1024;
export const STDERR_TOTAL_BYTE_CAP = 4 * 1024;

export interface BoundedTail {
  text: string;
  truncated: boolean;
}

/**
 * Read the last `lines` of a log, clipping each line to `LOG_LINE_CHAR_CAP`
 * characters and the joined result to `totalByteCap` UTF-8 bytes. The *tail*
 * is preserved (most recent output) when the total budget is exceeded.
 */
export function readBoundedTail(filePath: string, lines: number, totalByteCap: number): BoundedTail {
  const raw = readTail(filePath, lines);
  if (!raw) return { text: "", truncated: false };
  let truncated = false;
  const clipped = raw.split(/\r?\n/).map((line) => {
    if (line.length <= LOG_LINE_CHAR_CAP) return line;
    truncated = true;
    return `${line.slice(0, LOG_LINE_CHAR_CAP)}… [line truncated]`;
  });
  let text = clipped.join("\n");
  if (Buffer.byteLength(text, "utf8") > totalByteCap) {
    truncated = true;
    // Keep the tail within the byte budget without splitting a code point.
    let slice = text.slice(-totalByteCap);
    while (Buffer.byteLength(slice, "utf8") > totalByteCap && slice.length > 0) {
      slice = slice.slice(Math.ceil(slice.length * 0.05));
    }
    text = `... [earlier output truncated]\n${slice}`;
  }
  return { text, truncated };
}

/** True when a line is known self-healed CLI noise (safe to fold on success). */
export function isBenignStderrLine(line: string): boolean {
  return BENIGN_SUCCESS_STDERR.some((pattern) => pattern.test(line));
}

/** Filter self-healed internal stderr noise only for successful jobs. */
export function filterBenignStderr(text: string, succeeded: boolean): string {
  if (!succeeded || !text) return text;
  return text
    .split(/\r?\n/)
    .filter((line) => !isBenignStderrLine(line))
    .join("\n")
    .trim();
}

export function clipText(text: string, limit: number): string {
  const trimmed = text.trim();
  if (cpLength(trimmed) <= limit) {
    return trimmed;
  }
  return cpSlice(trimmed, 0, Math.max(0, limit - 3)) + "...";
}

export type FailureCode =
  | "timed_out"
  | "idle_timeout"
  | "loop_guard"
  | "failed"
  | "cancelled"
  | null;

const FAILURE_DETAIL_MAX = 240;

/** First meaningful, non-stack line of an error string (clipped safely). */
export function conciseFailureDetail(value: unknown, cockpit = false): string | null {
  const raw =
    typeof value === "string"
      ? value
      : cockpit && (typeof value === "number" || typeof value === "boolean")
        ? String(value)
        : "";
  const line = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((entry) => entry.trim())
    .find(
      (entry) =>
        Boolean(entry) &&
        !/^(at\s|traceback\b|file\s+"|caused by:)/i.test(entry),
    );
  if (!line) return null;
  const flattened = line.replace(/\s+/g, " ");
  return cockpit
    ? flattened.length > FAILURE_DETAIL_MAX
      ? `${flattened.slice(0, FAILURE_DETAIL_MAX - 1)}…`
      : flattened
    : clipText(flattened, FAILURE_DETAIL_MAX);
}

export function classifyFailureCode(
  statusText: string,
  timeoutReason: string,
  loop: string,
): FailureCode {
  if (
    statusText === "loop_guard" ||
    loop === "tripped" ||
    timeoutReason === "loop_guard"
  ) {
    return "loop_guard";
  }
  if (statusText === "idle_timeout" || timeoutReason === "idle_timeout") {
    return "idle_timeout";
  }
  if (statusText === "timed_out" || statusText === "timeout") {
    return timeoutReason === "idle" ? "idle_timeout" : "timed_out";
  }
  if (statusText === "cancelled" || statusText === "canceled") {
    return "cancelled";
  }
  if (["failed", "interrupted", "error"].includes(statusText)) {
    return "failed";
  }
  return null;
}

export function failureCodeFor(
  status: string,
  meta: Dict,
  loopHealth: string | null | undefined,
): FailureCode {
  return classifyFailureCode(
    String(status ?? "").trim().toLowerCase().replace(/-/g, "_"),
    String(meta.timeout_reason ?? "").trim().toLowerCase(),
    String(loopHealth ?? meta.loop_health ?? "").trim().toLowerCase(),
  );
}

export function conciseTitleFromPrompt(prompt: string): string {
  let text = prompt.replace(/^\s+/, "");
  if (text.startsWith("[Role:") || text.startsWith("[Execution")) {
    const parts = text.split("\n\n");
    text = parts.length > 1 ? parts.slice(1).join("\n\n") : "";
  }
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("[Role:") || line.startsWith("[Execution")) {
      continue;
    }
    line = line
      .replace(/^[#>\-*0-9. \t]+/, "")
      .replace(/`/g, "")
      .trim();
    if (line) {
      return clipText(line, 52);
    }
  }
  return "";
}

export function jobTitle(meta: Dict): string {
  const explicit = meta.task_title;
  if (typeof explicit === "string" && explicit.trim()) {
    return explicit.trim();
  }

  let prompt = meta.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) {
    const stdoutPath = meta.stdout_path;
    if (typeof stdoutPath === "string" && stdoutPath) {
      try {
        prompt = fs.readFileSync(path.join(path.dirname(stdoutPath), "prompt.txt"), "utf8");
      } catch {
        prompt = "";
      }
    } else {
      prompt = "";
    }
  }
  const label = conciseTitleFromPrompt(typeof prompt === "string" ? prompt : "");
  if (label) {
    return label;
  }

  const role = String(meta.role ?? "").trim().toLowerCase();
  return ROLE_TITLES[role] ?? "协作任务";
}
