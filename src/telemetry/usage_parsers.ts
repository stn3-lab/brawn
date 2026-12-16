// Executor-specific stdout JSONL usage parsers and bounded log readers.

import * as fs from "node:fs";
import { roundHalfEven } from "../shared/utils";
import { formatValue, hasNonZeroBracketExitCode } from "./parsers/helpers";

type Dict = Record<string, any>;

export const MAX_SCAN_BYTES = 16 * 1024 * 1024;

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

export function readBounded(filePath: string, maxBytes = MAX_SCAN_BYTES): string {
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

export function isDict(value: unknown): value is Dict {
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

function firstTruthy(...values: unknown[]): unknown {
  for (const value of values) {
    if (isPyTruthy(value)) return value;
  }
  return undefined;
}

/** Parse a finite number or integer string, truncate toward zero, and clamp to non-negative. */
export function toInt(value: unknown): number {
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

export function parseClaude(text: string): { telemetry: Dict } {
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

export function parseCodex(text: string): { telemetry: Dict } {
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
  const resultText = formatValue(firstTruthy(event.result, event.output, event.text, ""));
  return (
    (status !== "" && !["completed", "success", "ok"].includes(status)) ||
    Boolean(firstTruthy(event.isError, event.is_error, event.error)) ||
    hasNonZeroBracketExitCode(resultText)
  );
}

export function parseDsh(text: string): { telemetry: Dict } {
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

export function parseAgy(text: string): { telemetry: Dict } {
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

export function parseGeneric(): { telemetry: Dict } {
  return { telemetry: emptyTelemetry() };
}
