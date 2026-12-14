// Bounded, objective telemetry for executor jobs.
//
// This module reports evidence only: token usage (input/cached/cache-write/
// output), cache hit rate, turns, tool calls, errors, and cost, plus loop-health
// evaluation and cross-engine review linkage. It never regex-guesses whether a
// `tests`/`typecheck`/`build`/`lint` step "passed" from command strings or
// stdout text, and it does not compute a mandatory verification gate status.
//
// The parse cache is keyed by the file path plus `(size, mtime_ns)` so repeated
// dashboard polls stay a single `stat`. Token accounting normalizes
// `input_tokens` to the *total* prompt input (cached + cache-write + uncached).

import { isTaskResolved, resumedParentIdsOf } from "../jobs/resolution";
import * as fs from "node:fs";
import { fileStatSig, pyString, roundHalfEven } from "../shared/utils";

type Dict = Record<string, any>;

export const MAX_SCAN_BYTES = 16 * 1024 * 1024;
export const SUMMARY_SCAN_BYTES = 256 * 1024;

export const WARN_CONSECUTIVE_ERRORS = 5;
export const WARN_TURNS = 60;
export const WARN_TOTAL_TOKENS = 15_000_000;

const BLOCKING_REVIEW_RE =
  /(?:changes?\s+requested|request(?:ing)?\s+changes|blocking|rejected|cannot\s+approve|not\s+approved|不通过|需修改|无法通过|拒绝)/i;
const NO_BLOCKING_RE = /\bno\s+(?:blocking|critical|major)\s+issues?\b|\bno\s+issues?\s+found\b/i;

const RUNNING_STATUSES = new Set(["running", "queued", "pending", "starting", "in_progress"]);
const FAILED_STATUSES = new Set(["failed", "timed_out", "interrupted", "canceled", "cancelled"]);
const TERMINAL_STATUSES = new Set([...FAILED_STATUSES, "completed"]);

interface CacheEntry {
  size: number;
  mtimeNs: bigint;
  analysis: { telemetry: Dict };
}
const CACHE = new Map<string, CacheEntry>();

// ---------------------------------------------------------------------------
// Normalized shapes
// ---------------------------------------------------------------------------

/** Canonical zeroed telemetry payload. */
export function emptyTelemetry(): Dict {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
    net_new_input_tokens: 0,
    total_tokens: 0,
    cache_hit_rate: null,
    turns: 0,
    tool_calls: 0,
    total_errors: 0,
    consecutive_errors: 0,
    cost_usd: null,
    has_data: false,
  };
}

export function notRequiredReview(): Dict {
  return {
    status: "not_required",
    cross_reviewed: false,
    reviewer_job_id: null,
    reviewer_executor: null,
    summary: null,
  };
}

function emptyAnalysis(): { telemetry: Dict } {
  return { telemetry: emptyTelemetry() };
}

/** Drop the stat-keyed parse cache (tests and long-lived state resets). */
export function clearCache(): void {
  CACHE.clear();
}

// ---------------------------------------------------------------------------
// Bounded, cached log analysis
// ---------------------------------------------------------------------------

function readBounded(filePath: string, maxBytes = MAX_SCAN_BYTES): string {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    const size = stat.size;
    fd = fs.openSync(filePath, "r");
    const length = Math.min(size, maxBytes);
    const start = size > maxBytes ? size - maxBytes : 0;
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, start + offset);
      if (read <= 0) {
        break;
      }
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Return cached objective telemetry for a stdout log.
 *
 * This is deliberately evidence-only: token usage, cache hit rate, turns, tool
 * calls, errors, and cost. It never guesses pass/fail by regex-matching the
 * executor's shell commands or output — exit codes and job status are the
 * authoritative, objective outcome signals.
 */
export function analyzeStdout(path: string, executor: string | null | undefined): { telemetry: Dict } {
  const signature = fileStatSig(path);
  if (!signature) {
    return emptyAnalysis();
  }
  const key = String(path);
  const cached = CACHE.get(key);
  if (cached && cached.size === signature.size && cached.mtimeNs === signature.mtimeNs) {
    return cached.analysis;
  }

  const text = readBounded(path);
  let analysis: { telemetry: Dict };
  if (executor === "claude") {
    analysis = parseClaude(text);
  } else if (executor === "dsh") {
    analysis = parseDsh(text);
  } else if (executor === "codex") {
    analysis = parseCodex(text);
  } else if (executor === "agy") {
    analysis = parseAgy(text);
  } else {
    analysis = parseGeneric();
  }
  CACHE.set(key, { size: signature.size, mtimeNs: signature.mtimeNs, analysis });
  return analysis;
}

export function readTelemetry(path: string, executor: string | null | undefined): Dict {
  return { ...analyzeStdout(path, executor).telemetry };
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

/** Flatten a multi-line summary into one bounded display line. */
function oneLine(value: unknown, limit = 160): string {
  const text = pyString(value).split(/\s+/).filter(Boolean).join(" ");
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, Math.max(0, limit - 3))}...`;
}

function firstTruthy(...values: unknown[]): unknown {
  for (const value of values) {
    if (isPyTruthy(value)) return value;
  }
  return undefined;
}

/** Parse a finite number or integer string, truncate toward zero, and clamp to non-negative. */
function toInt(value: unknown): number {
  if (typeof value === "boolean") {
    return 0;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    return Math.max(0, Number.parseInt(value.trim(), 10));
  }
  return 0;
}

class Accumulator {
  telemetry: Dict = emptyTelemetry();
  liveUncached = 0;
  liveCached = 0;
  liveCreation = 0;
  liveOutput = 0;
  liveTurns = 0;
  finalUsage: Dict | null = null;
  finalTurns: number | null = null;
  costUsd: number | null = null;

  markData(): void {
    this.telemetry.has_data = true;
  }

  addClaudeUsage(usage: Dict, final: boolean): void {
    this.markData();
    const uncached = toInt(usage.input_tokens);
    const cached = toInt(usage.cache_read_input_tokens);
    const creation = toInt(usage.cache_creation_input_tokens);
    const output = toInt(usage.output_tokens);
    if (final) {
      this.finalUsage = { uncached, cached, creation, output };
      return;
    }
    this.liveUncached += uncached;
    this.liveCached += cached;
    this.liveCreation += creation;
    this.liveOutput += output;
  }

  addCodexUsage(usage: Dict): void {
    this.markData();
    this.telemetry.input_tokens += toInt(usage.input_tokens);
    const cached = "cached_input_tokens" in usage ? usage.cached_input_tokens : usage.cache_read_input_tokens;
    this.telemetry.cached_input_tokens += toInt(cached);
    this.telemetry.output_tokens += toInt(usage.output_tokens);
  }

  finalizeClaude(): Dict {
    const tele = this.telemetry;
    let uncached: number;
    let cached: number;
    let creation: number;
    let output: number;
    if (this.finalUsage !== null) {
      uncached = this.finalUsage.uncached;
      cached = this.finalUsage.cached;
      creation = this.finalUsage.creation;
      output = this.finalUsage.output;
    } else {
      uncached = this.liveUncached;
      cached = this.liveCached;
      creation = this.liveCreation;
      output = this.liveOutput;
    }
    tele.input_tokens = uncached + cached + creation;
    tele.cached_input_tokens = cached;
    tele.cache_creation_tokens = creation;
    tele.output_tokens = output;
    tele.turns = this.finalTurns !== null ? this.finalTurns : this.liveTurns;
    tele.cost_usd = this.costUsd;
    return finalizeTelemetry(tele);
  }

  finalizeCodex(turns: number): Dict {
    this.telemetry.turns = turns;
    return finalizeTelemetry(this.telemetry);
  }
}

function finalizeTelemetry(tele: Dict): Dict {
  const inputTokens = tele.input_tokens;
  const cached = tele.cached_input_tokens;
  tele.net_new_input_tokens = Math.max(0, inputTokens - cached);
  tele.total_tokens = inputTokens + tele.output_tokens;
  tele.cache_hit_rate = inputTokens > 0 ? roundHalfEven(cached / inputTokens, 4) : null;
  return tele;
}

function* iterEvents(text: string): Generator<Dict> {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (isDict(event)) {
      yield event;
    }
  }
}

function contentBlocks(message: unknown, fallback?: unknown): unknown[] {
  const content = isDict(message) ? message.content : fallback;
  if (Array.isArray(content)) {
    return content;
  }
  if (content === null || content === undefined) {
    return [];
  }
  return [content];
}

function parseClaude(text: string): { telemetry: Dict } {
  const acc = new Accumulator();

  for (const event of iterEvents(text)) {
    const eventType = event.type;
    if (eventType === "assistant") {
      acc.liveTurns += 1;
      acc.markData();
      const message = event.message;
      if (isDict(message)) {
        const usage = message.usage;
        if (isDict(usage)) {
          acc.addClaudeUsage(usage, false);
        }
      }
      for (const block of contentBlocks(message, event.content)) {
        if (!isDict(block) || block.type !== "tool_use") {
          continue;
        }
        acc.telemetry.tool_calls += 1;
      }
    } else if (eventType === "user") {
      const message = event.message;
      for (const block of contentBlocks(message, event.content)) {
        if (!isDict(block) || block.type !== "tool_result") {
          continue;
        }
        acc.markData();
        const isError = Boolean(block.is_error);
        if (isError) {
          acc.telemetry.total_errors += 1;
          acc.telemetry.consecutive_errors += 1;
        } else {
          acc.telemetry.consecutive_errors = 0;
        }
      }
    } else if (eventType === "result") {
      acc.markData();
      const usage = event.usage;
      if (isDict(usage)) {
        acc.addClaudeUsage(usage, true);
      }
      const numTurns = event.num_turns;
      if (typeof numTurns === "number" && Number.isInteger(numTurns) && numTurns >= 0) {
        acc.finalTurns = numTurns;
      }
      const cost = event.total_cost_usd;
      if (typeof cost === "number" && Number.isFinite(cost)) {
        acc.costUsd = cost;
      }
    }
  }

  return { telemetry: acc.finalizeClaude() };
}

function parseCodex(text: string): { telemetry: Dict } {
  const acc = new Accumulator();
  let turnCompleted = 0;
  let turnStarted = 0;

  for (const event of iterEvents(text)) {
    const eventType = event.type;
    if (eventType === "turn.started") {
      turnStarted += 1;
      acc.markData();
      continue;
    }
    if (eventType === "turn.completed") {
      turnCompleted += 1;
      acc.markData();
      const usage = event.usage;
      if (isDict(usage)) {
        acc.addCodexUsage(usage);
      }
      continue;
    }
    if (eventType === "turn.failed" || eventType === "error") {
      acc.markData();
      acc.telemetry.total_errors += 1;
      acc.telemetry.consecutive_errors += 1;
      continue;
    }
    if (eventType !== "item.started" && eventType !== "item.completed") {
      continue;
    }

    const item = event.item;
    if (!isDict(item)) {
      continue;
    }
    acc.markData();
    const itemType = String(firstTruthy(item.type, ""));
    const status = String(firstTruthy(item.status, "")).trim().toLowerCase();

    if (eventType === "item.completed" && (itemType === "command_execution" || itemType === "mcp_tool_call")) {
      acc.telemetry.tool_calls += 1;
    }

    if (itemType === "error" || ["failed", "error", "cancelled", "canceled"].includes(status)) {
      acc.telemetry.total_errors += 1;
      acc.telemetry.consecutive_errors += 1;
      continue;
    }

    if (itemType === "command_execution" && eventType === "item.completed") {
      const exitCode = item.exit_code;
      if (typeof exitCode === "number" && Number.isInteger(exitCode)) {
        if (exitCode === 0) {
          acc.telemetry.consecutive_errors = 0;
        } else {
          acc.telemetry.total_errors += 1;
          acc.telemetry.consecutive_errors += 1;
        }
      } else if (["completed", "success", "succeeded"].includes(status)) {
        acc.telemetry.consecutive_errors = 0;
      }
    }

    if (itemType === "mcp_tool_call" && eventType === "item.completed") {
      if (["completed", "success", "succeeded"].includes(status) || item.error === null || item.error === undefined) {
        acc.telemetry.consecutive_errors = 0;
      }
    }
  }

  const turns = turnCompleted ? turnCompleted : turnStarted;
  return { telemetry: acc.finalizeCodex(turns) };
}

function dshToolResultFailed(event: Dict): boolean {
  const status = String(firstTruthy(event.status, "")).trim().toLowerCase();
  const resultText = pyString(firstTruthy(event.result, event.output, event.text, ""));
  return (
    (status !== "" && !["completed", "success", "ok"].includes(status)) ||
    Boolean(firstTruthy(event.isError, event.is_error, event.error)) ||
    /\[exit code:\s*[1-9]\d*\]/i.test(resultText)
  );
}

function parseDsh(text: string): { telemetry: Dict } {
  const acc = new Accumulator();
  let turnStarted = 0;
  let turnEnded = 0;

  for (const event of iterEvents(text)) {
    const eventType = event.type;
    if (eventType === "status") {
      const phase = String(firstTruthy(event.phase, "")).trim().toLowerCase();
      if (phase === "turn_start") {
        turnStarted += 1;
        acc.markData();
      } else if (phase === "turn_end") {
        turnEnded += 1;
        acc.markData();
        const reason = isDict(event.reason) ? event.reason.kind : event.reason;
        const kind = String(firstTruthy(reason, "")).trim().toLowerCase();
        if (kind && !["completed", "success", "ok"].includes(kind)) {
          acc.telemetry.total_errors += 1;
          acc.telemetry.consecutive_errors += 1;
        }
      } else if (phase === "step_end") {
        acc.markData();
        const usage = event.usage;
        if (isDict(usage)) {
          const uncached = toInt(firstTruthy(usage.inputTokens, usage.input_tokens, 0));
          const cached = toInt(
            firstTruthy(usage.cacheReadTokens, usage.cache_read_tokens, usage.cached_input_tokens, 0),
          );
          const creation = toInt(
            firstTruthy(
              usage.cacheWriteTokens,
              usage.cache_write_tokens,
              usage.cacheCreationTokens,
              usage.cache_creation_input_tokens,
              usage.cache_creation_tokens,
              0,
            ),
          );
          const output = toInt(firstTruthy(usage.outputTokens, usage.output_tokens, 0));
          acc.liveUncached += uncached;
          acc.liveCached += cached;
          acc.liveCreation += creation;
          acc.liveOutput += output;
        }
      }
      continue;
    }

    if (eventType === "tool_call") {
      acc.markData();
      acc.telemetry.tool_calls += 1;
      continue;
    }

    if (eventType === "tool_result") {
      acc.markData();
      const failed = dshToolResultFailed(event);
      if (failed) {
        acc.telemetry.total_errors += 1;
        acc.telemetry.consecutive_errors += 1;
      } else {
        acc.telemetry.consecutive_errors = 0;
      }
      continue;
    }

    if (eventType === "error") {
      acc.markData();
      acc.telemetry.total_errors += 1;
      acc.telemetry.consecutive_errors += 1;
    }
  }

  const tele = acc.telemetry;
  tele.input_tokens = acc.liveUncached + acc.liveCached + acc.liveCreation;
  tele.cached_input_tokens = acc.liveCached;
  tele.cache_creation_tokens = acc.liveCreation;
  tele.output_tokens = acc.liveOutput;
  tele.turns = turnEnded > 0 ? turnEnded : turnStarted;
  tele.cost_usd = null;
  return { telemetry: finalizeTelemetry(tele) };
}

function parseAgy(text: string): { telemetry: Dict } {
  const acc = new Accumulator();
  const seenToolDone = new Set<number>();

  for (const event of iterEvents(text)) {
    const kind = event.event;
    if (kind === "step_update" && isDict(event.step_update)) {
      const update = event.step_update;
      const stepType = String(firstTruthy(update.step_type, "")).trim().toLowerCase();
      const state = String(firstTruthy(update.state, "")).trim().toUpperCase();
      const stepIndex =
        typeof update.step_index === "number" && Number.isInteger(update.step_index)
          ? update.step_index
          : -1;

      if (stepType === "tool" && (state === "DONE" || state === "COMPLETED" || state === "FAILED" || state === "ERROR")) {
        if (stepIndex < 0 || !seenToolDone.has(stepIndex)) {
          if (stepIndex >= 0) seenToolDone.add(stepIndex);
          acc.markData();
          acc.telemetry.tool_calls += 1;
          const toolInfo = isDict(update.tool_info) ? update.tool_info : {};
          const failed = state === "FAILED" || state === "ERROR" || Boolean(update.error) || Boolean(toolInfo.error);
          if (failed) {
            acc.telemetry.total_errors += 1;
            acc.telemetry.consecutive_errors += 1;
          } else {
            acc.telemetry.consecutive_errors = 0;
          }
        }
        continue;
      }

      if (stepType === "agent_response" && (state === "DONE" || state === "COMPLETED")) {
        acc.liveTurns += 1;
        acc.markData();
        const usage = update.usage;
        if (isDict(usage)) {
          // `agy` reports uncached `input_tokens` separately from `cache_read_tokens`,
          // while `output_tokens` already includes `thinking_tokens`.
          acc.liveUncached += toInt(usage.input_tokens);
          acc.liveCached += toInt(firstTruthy(usage.cache_read_tokens, usage.cached_input_tokens, 0));
          acc.liveOutput += toInt(usage.output_tokens);
        }
        continue;
      }
      continue;
    }

    if (kind === "result" && isDict(event.result)) {
      const result = event.result;
      acc.markData();
      const usage = result.usage;
      if (isDict(usage)) {
        const uncached = toInt(usage.input_tokens);
        const cached = toInt(firstTruthy(usage.cache_read_tokens, usage.cached_input_tokens, 0));
        const output = toInt(usage.output_tokens);
        acc.finalUsage = { uncached, cached, creation: 0, output };
      }
      const numTurns = result.num_turns;
      if (typeof numTurns === "number" && Number.isInteger(numTurns) && numTurns >= 0) {
        acc.finalTurns = numTurns;
      }
      const status = String(firstTruthy(result.status, "")).trim().toUpperCase();
      if (Boolean(result.error) || (status && status !== "SUCCESS")) {
        acc.telemetry.total_errors += 1;
        acc.telemetry.consecutive_errors += 1;
      }
    }
  }

  return { telemetry: acc.finalizeClaude() };
}

function parseGeneric(): { telemetry: Dict } {
  return { telemetry: emptyTelemetry() };
}

function normalizeChangedPath(line: string): string {
  let text = line.replace(/\s+$/, "").replace(/^"+|"+$/g, "");
  if (
    text.length >= 3 &&
    " MADRCU?!".includes(text[0]) &&
    " MADRCU?!".includes(text[1]) &&
    text[2] === " "
  ) {
    text = text.slice(3);
  }
  text = text.trim().replace(/^"+|"+$/g, "");
  const arrow = text.indexOf(" -> ");
  if (arrow >= 0) {
    text = text.slice(arrow + 4).trim();
  }
  return text;
}

function diffScopePaths(changedFiles: string[]): string[] {
  const paths: string[] = [];
  for (const line of changedFiles) {
    if (typeof line !== "string" || !line.trim()) {
      continue;
    }
    const changedPath = normalizeChangedPath(line);
    if (changedPath && !paths.includes(changedPath)) {
      paths.push(changedPath);
    }
  }
  return paths;
}

function matchesPrefix(path: string, prefix: string): boolean {
  const cleaned = prefix.trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned === ".") {
    return true;
  }
  return path === cleaned || path.startsWith(`${cleaned}/`);
}

export interface DiffScope {
  files_changed: number;
  insertions: number;
  deletions: number;
  outside_allowed_paths: string[];
}

export function buildDiffScope(
  changedFiles: string[] | null | undefined,
  filesChanged: number | null | undefined,
  diffStat: string,
  allowedPaths: string[] | null | undefined,
): DiffScope {
  const paths = diffScopePaths(changedFiles ?? []);
  const stat = diffStat || "";
  const statFiles = /(\d+)\s+files?\s+changed/.exec(stat);
  const insertions = /(\d+)\s+insertions?\(\+\)/.exec(stat);
  const deletions = /(\d+)\s+deletions?\(-\)/.exec(stat);

  let fileCount = filesChanged;
  if (fileCount === null || fileCount === undefined || fileCount < 0) {
    fileCount = paths.length;
  }
  if (statFiles) {
    fileCount = Math.max(fileCount, Number.parseInt(statFiles[1], 10));
  }

  const outside: string[] = [];
  const prefixes = (allowedPaths ?? []).filter((p) => typeof p === "string" && p.trim());
  if (prefixes.length > 0) {
    for (const path of paths) {
      if (!prefixes.some((prefix) => matchesPrefix(path, prefix))) {
        outside.push(path);
      }
    }
  }

  return {
    files_changed: fileCount,
    insertions: insertions ? Number.parseInt(insertions[1], 10) : 0,
    deletions: deletions ? Number.parseInt(deletions[1], 10) : 0,
    outside_allowed_paths: outside,
  };
}

export interface VerificationFactsInput {
  diffScope: DiffScope;
  review: Dict | null | undefined;
}

/**
 * Materialize the objective verification facts for one job.
 *
 * This is intentionally NOT a gate: there is no `passed`/`warning`/`failed`
 * verdict, no forced state machine, and no regex guess about whether tests,
 * typecheck, or build "passed" inside an executor's stdout. What remains is
 * evidence a reviewer can read directly:
 *
 * - `diff_scope`: files changed, insertions, deletions, and any paths outside
 *   the caller's `allowed_paths` (informational, never a blocking gate),
 * - `review`: cross-engine review linkage (who reviewed whom, if a reviewer was
 *   dispatched) as optional context.
 *
 * The authoritative outcome lives in `status`, `exit_code`, and `last_message`,
 * and health lives in `telemetry` / `loop_health`.
 */
export function buildVerification(input: VerificationFactsInput): Dict {
  return {
    diff_scope: input.diffScope,
    review: input.review || notRequiredReview(),
  };
}

// ---------------------------------------------------------------------------
// Cross-review linkage
// ---------------------------------------------------------------------------

function peerSummary(meta: Dict): string {
  const rawPath = meta.last_msg_path;
  if (typeof rawPath !== "string" || !rawPath) {
    return "";
  }
  return readBounded(rawPath, SUMMARY_SCAN_BYTES).trim();
}

function reviewIsBlocking(summary: string): boolean {
  if (!summary) {
    return false;
  }
  if (NO_BLOCKING_RE.test(summary)) {
    return false;
  }
  return BLOCKING_REVIEW_RE.test(summary);
}

/** Resolve whether a reviewer job in the same batch approved this job. */
export function computeReview(jobMeta: Dict, peers: Dict[] | null | undefined): Dict {
  const jobId = jobMeta.job_id;
  const batchId = jobMeta.batch_id;
  const peerList = (peers ?? []).filter((peer): peer is Dict => isDict(peer));
  const byId = new Map<string, Dict>();
  for (const peer of peerList) {
    const id = typeof peer.job_id === "string" ? peer.job_id : "";
    if (id) byId.set(id, peer);
  }

  // A reviewer retry chain is one logical reviewer. Dependencies may have been
  // recorded only on an earlier attempt, while the latest attempt owns the
  // verdict, so group attempts by chain root before matching targets.
  const chainRoot = (peer: Dict): string => {
    const startId = typeof peer.job_id === "string" ? peer.job_id : "";
    let current = peer;
    const seen = new Set<string>([startId]);
    while (true) {
      const parentId =
        typeof current.parent_job_id === "string" ? current.parent_job_id : "";
      if (!parentId || seen.has(parentId)) break;
      const parent = byId.get(parentId);
      if (!parent) break;
      seen.add(parentId);
      current = parent;
    }
    const explicit =
      (typeof current.root_job_id === "string" && current.root_job_id) ||
      (typeof peer.root_job_id === "string" && peer.root_job_id) ||
      "";
    return explicit && byId.has(explicit)
      ? explicit
      : typeof current.job_id === "string"
        ? current.job_id
        : "";
  };

  const attemptsByChain = new Map<string, Dict[]>();
  for (const peer of peerList) {
    if (peer.job_id === jobId || peer.role !== "reviewer") continue;
    const chainId = chainRoot(peer);
    if (!chainId) continue;
    const attempts = attemptsByChain.get(chainId) ?? [];
    attempts.push(peer);
    attemptsByChain.set(chainId, attempts);
  }

  const createdAt = (item: Dict): number => {
    const value = Number(item.created_at || 0);
    return Number.isFinite(value) ? value : 0;
  };

  const candidates: Array<{ latest: Dict; dependsOn: Set<string> }> = [];
  for (const attempts of attemptsByChain.values()) {
    const ordered = [...attempts].sort(
      (left, right) => createdAt(left) - createdAt(right),
    );
    const latest = ordered[ordered.length - 1];
    const dependsOn = new Set<string>();
    for (const attempt of ordered) {
      if (Array.isArray(attempt.depends_on)) {
        for (const dep of attempt.depends_on) dependsOn.add(String(dep));
      }
    }
    if (!dependsOn.has(String(jobId))) continue;
    const peerBatch = latest.batch_id;
    if (batchId && peerBatch && peerBatch !== batchId) {
      continue;
    }
    candidates.push({ latest, dependsOn });
  }

  if (candidates.length === 0) {
    return notRequiredReview();
  }

  // Ties keep the earliest candidate: a strict `>` preserves the first maximum.
  let candidate = candidates[0];
  for (const entry of candidates.slice(1)) {
    if (createdAt(entry.latest) > createdAt(candidate.latest)) {
      candidate = entry;
    }
  }
  const reviewer = candidate.latest;
  const reviewerStatus = String(reviewer.status ?? "").trim().toLowerCase().replace(/-/g, "_");
  const summary = peerSummary(reviewer);
  const exitCode = reviewer.exit_code;
  const exitedNonzero = typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode !== 0;

  let status: string;
  if (RUNNING_STATUSES.has(reviewerStatus)) {
    status = "pending";
  } else if (reviewerStatus === "completed") {
    status = exitedNonzero || reviewIsBlocking(summary) ? "changes_requested" : "approved";
  } else if (FAILED_STATUSES.has(reviewerStatus)) {
    status = "changes_requested";
  } else {
    status = "pending";
  }

  const reviewerExecutor = reviewer.executor;
  return {
    status,
    cross_reviewed: Boolean(
      reviewerExecutor && jobMeta.executor && reviewerExecutor !== jobMeta.executor,
    ),
    reviewer_job_id: reviewer.job_id ?? null,
    reviewer_executor: reviewerExecutor ?? null,
    summary: oneLine(summary, 300) || null,
  };
}

// ---------------------------------------------------------------------------
// Loop health and rollups
// ---------------------------------------------------------------------------

export interface LoopHealthOptions {
  status?: string | null;
  timeoutReason?: string | null;
  persisted?: string | null;
}

/** Return `[loop_health, loop_warning_reason]` from telemetry + persisted state. */
export function evaluateLoopHealth(
  telemetry: Dict | null | undefined,
  options: LoopHealthOptions = {},
): [string, string | null] {
  if (options.timeoutReason === "loop_guard" || options.persisted === "tripped") {
    return ["tripped", "循环熔断：达到硬性循环/预算上限"];
  }

  const tele = telemetry || {};
  const normalized = String(options.status ?? "").trim().toLowerCase().replace(/-/g, "_");
  const consecutive = toInt(tele.consecutive_errors);
  const turns = toInt(tele.turns);
  const totalTokens = toInt(tele.total_tokens);

  if (TERMINAL_STATUSES.has(normalized)) {
    if (normalized !== "completed" && consecutive >= WARN_CONSECUTIVE_ERRORS) {
      return ["warning", `连续工具错误 ${consecutive} 次，任务未正常完成`];
    }
    return ["ok", null];
  }

  const reasons: string[] = [];
  if (consecutive >= WARN_CONSECUTIVE_ERRORS) {
    reasons.push(`连续工具错误 ${consecutive} 次，可能在反复试错`);
  }
  if (turns >= WARN_TURNS) {
    reasons.push(`轮次偏多（${turns} 轮）`);
  }
  if (totalTokens >= WARN_TOTAL_TOKENS) {
    reasons.push(`token 消耗偏高（约 ${(totalTokens / 1_000_000).toFixed(1)}M）`);
  }
  if (reasons.length > 0) {
    return ["warning", `${reasons.join("；")}，建议关注或适时干预`];
  }
  return ["ok", null];
}

function telemetryOf(job: Dict): Dict {
  return isDict(job.telemetry) ? job.telemetry : emptyTelemetry();
}

function hotspot(jobs: Dict[]): [string | null, string | null] {
  const resumedParents = resumedParentIdsOf(jobs);
  let best: Dict | null = null;
  let bestScore = 0;
  let bestReason: string | null = null;
  for (const job of jobs) {
    if (isTaskResolved(job, jobs, resumedParents)) continue;
    const loopHealth = String(job.loop_health ?? "");
    const status = String(job.status ?? "").trim().toLowerCase().replace(/-/g, "_");
    const idleState = String(job.idle_state ?? "");
    const tele = telemetryOf(job);
    const consecutive = toInt(tele.consecutive_errors);
    const totalErrors = toInt(tele.total_errors);
    let reason: string | null = null;
    let score = 0;
    if (loopHealth === "tripped" || job.timeout_reason === "loop_guard") {
      score = 4;
      reason = "loop_guard";
    } else if (loopHealth === "warning") {
      score = 3;
      reason = "loop_warning";
    } else if (idleState === "stalled") {
      score = 3;
      reason = "stalled";
    } else if (idleState === "warn") {
      score = 2;
      reason = "idle_warning";
    } else if (status === "failed") {
      score = 2;
      reason = "job_failed";
    } else if (status === "running" && (consecutive > 0 || totalErrors > 0)) {
      score = 1;
      reason = "job_errors";
    }
    if (score > bestScore) {
      best = job;
      bestScore = score;
      bestReason = reason;
    }
  }
  if (best === null) {
    return [null, null];
  }
  return [best.job_id ?? null, bestReason];
}

/**
 * Aggregate objective telemetry and loop health across jobs.
 *
 * No `gate_*` counters: the dashboard reports measured tokens, cache hit rate,
 * errors, cost, and loop-health hotspots rather than a coarse per-job
 * verification verdict.
 */
export function summarizeHealth(jobs: Dict[]): Dict {
  const resumedParents = resumedParentIdsOf(jobs);
  const totals: Dict = {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_creation_tokens: 0,
    output_tokens: 0,
    net_new_input_tokens: 0,
    total_tokens: 0,
    total_turns: 0,
    total_errors: 0,
  };
  const costs: number[] = [];
  const counts: Dict = {
    running_jobs: 0,
    completed_jobs: 0,
    failed_jobs: 0,
    warning_jobs: 0,
    loop_tripped_jobs: 0,
  };
  for (const job of jobs) {
    const tele = telemetryOf(job);
    for (const key of Object.keys(totals)) {
      const source = key === "total_turns" ? "turns" : key;
      totals[key] += toInt(tele[source]);
    }
    const cost = tele.cost_usd;
    if (typeof cost === "number" && Number.isFinite(cost)) {
      costs.push(cost);
    }

    const status = String(job.status ?? "").trim().toLowerCase();
    if (status === "running") {
      counts.running_jobs += 1;
    } else if (status === "completed") {
      counts.completed_jobs += 1;
    } else if (status === "failed" && !isTaskResolved(job, jobs, resumedParents)) {
      counts.failed_jobs += 1;
    }

    const loopHealth = String(job.loop_health ?? "");
    if (loopHealth === "warning" && !isTaskResolved(job, jobs, resumedParents)) {
      counts.warning_jobs += 1;
    }
    if (
      (loopHealth === "tripped" || job.timeout_reason === "loop_guard") &&
      !isTaskResolved(job, jobs, resumedParents)
    ) {
      counts.loop_tripped_jobs += 1;
    }

  }

  const inputTokens = totals.input_tokens;
  const [hotspotJobId, hotspotReason] = hotspot(jobs);
  return {
    total_jobs: jobs.length,
    ...counts,
    ...totals,
    cache_hit_rate: inputTokens > 0 ? roundHalfEven(totals.cached_input_tokens / inputTokens, 4) : null,
    cost_usd: costs.length > 0 ? roundHalfEven(costs.reduce((sum, value) => sum + value, 0), 6) : null,
    hotspot_job_id: hotspotJobId,
    hotspot_reason: hotspotReason,
  };
}
