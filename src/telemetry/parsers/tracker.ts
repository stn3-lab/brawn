// Unified single-pass JSONL stream decoder (steps + objective telemetry) and
// shared `(size, mtimeNs)` stat cache for Claude, Codex, DSH, and AGY logs.

import * as fs from "node:fs";
import { fileStatSig, parseIsoTimestamp, roundHalfEven } from "../../shared/utils";
import { unwrapCommand } from "./commands";
import {
  DETAIL_LIMIT,
  MAX_SCAN_BYTES,
  type Dict,
  clip,
  contentBlocks,
  dshToolResultFailed,
  firstTruthy,
  formatValue,
  isDict,
  itemStatus,
  iterJsonEvents,
  oneLine,
  readBounded,
  toInt,
  toStr,
  toTitleCase,
} from "./helpers";

export const MAX_STEPS = 40;
const KNOWN_TELEMETRY_EXECUTORS = new Set(["claude", "codex", "dsh", "agy"]);

export interface Step extends Dict {
  index: number;
  kind: string;
  label: string;
  status: string;
  detail: string;
  timestamp: number;
}

export interface Snapshot {
  steps: Step[];
  steps_total: number;
  current_step: string | null;
  session_id: string | null;
  last_event: string | null;
  last_text: string;
  is_error: boolean;
}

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

class TelemetryAcc {
  telemetry: Dict = emptyTelemetry();
  liveUncached = 0;
  liveCached = 0;
  liveCreation = 0;
  liveOutput = 0;
  liveTurns = 0;
  turnStarted = 0;
  turnCompleted = 0;
  finalUsage: { uncached: number; cached: number; creation: number; output: number } | null = null;
  finalTurns: number | null = null;
  costUsd: number | null = null;
  seenAgyToolDone = new Set<number>();

  markData(): void {
    this.telemetry.has_data = true;
  }

  recordError(): void {
    this.telemetry.total_errors += 1;
    this.telemetry.consecutive_errors += 1;
  }

  recordSuccess(): void {
    this.telemetry.consecutive_errors = 0;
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

  finalize(executor: string | null): Dict {
    const tele = this.telemetry;
    if (executor === "claude" || executor === "agy") {
      const src = this.finalUsage ?? {
        uncached: this.liveUncached,
        cached: this.liveCached,
        creation: this.liveCreation,
        output: this.liveOutput,
      };
      tele.input_tokens = src.uncached + src.cached + src.creation;
      tele.cached_input_tokens = src.cached;
      tele.cache_creation_tokens = src.creation;
      tele.output_tokens = src.output;
      tele.turns = this.finalTurns !== null ? this.finalTurns : this.liveTurns;
      tele.cost_usd = this.costUsd;
    } else if (executor === "dsh") {
      tele.input_tokens = this.liveUncached + this.liveCached + this.liveCreation;
      tele.cached_input_tokens = this.liveCached;
      tele.cache_creation_tokens = this.liveCreation;
      tele.output_tokens = this.liveOutput;
      tele.turns = this.turnCompleted > 0 ? this.turnCompleted : this.turnStarted;
      tele.cost_usd = null;
    } else if (executor === "codex") {
      tele.turns = this.turnCompleted ? this.turnCompleted : this.turnStarted;
    }
    const input = tele.input_tokens;
    const cached = tele.cached_input_tokens;
    tele.net_new_input_tokens = Math.max(0, input - cached);
    tele.total_tokens = input + tele.output_tokens;
    tele.cache_hit_rate = input > 0 ? roundHalfEven(cached / input, 4) : null;
    return tele;
  }
}

function eventTimestamp(event: Dict): number {
  for (const key of ["timestamp", "created_at", "time"]) {
    const value = event[key];
    if (typeof value === "number" && !Number.isNaN(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = parseIsoTimestamp(value.trim());
      if (parsed !== null) return parsed;
    }
  }
  return Date.now() / 1000;
}

function toolTarget(toolInput: unknown): string {
  if (!isDict(toolInput)) return "";
  for (const key of ["command", "file_path", "path", "pattern", "query", "url"]) {
    const value = toolInput[key];
    if (typeof value === "string" && value.trim()) {
      return oneLine(key === "command" ? unwrapCommand(value) : value, 80);
    }
  }
  return "";
}

function codexItemFields(item: Dict, status: string): [string, string, string] {
  const itemType = toStr(firstTruthy(item.type, "item"));
  if (itemType === "reasoning") {
    return ["reasoning", "Reasoning", formatValue(firstTruthy(item.text, item.reasoning, item.summary))];
  }
  if (itemType === "agent_message") {
    return ["agent_message", "Message", formatValue(firstTruthy(item.text, item.message))];
  }
  if (itemType === "command_execution") {
    const command = unwrapCommand(item.command);
    const detail =
      status === "completed" && item.exit_code != null ? `${command} (exit ${item.exit_code})` : command;
    return ["command_execution", `Command: ${oneLine(command, 100)}`, detail];
  }
  if (itemType === "file_change") {
    const changes = item.changes;
    const detail = Array.isArray(changes)
      ? changes
          .map((change) =>
            isDict(change)
              ? `${firstTruthy(change.kind, change.type, "change")} ${firstTruthy(change.path, change.file, "")}`.trim()
              : formatValue(change),
          )
          .join("\n")
      : formatValue(firstTruthy(changes, item.path));
    return ["file_change", "File change", detail];
  }
  if (itemType === "mcp_tool_call") {
    const label =
      [String(firstTruthy(item.server, item.server_name, "")), String(firstTruthy(item.tool, item.tool_name, ""))]
        .filter(Boolean)
        .join(".") || "tool";
    return ["mcp_tool_call", `MCP: ${oneLine(label, 100)}`, formatValue(item.arguments)];
  }
  return [
    itemType,
    oneLine(toTitleCase(itemType.replace(/_/g, " ")), 100),
    formatValue(firstTruthy(item.text, item.message, item.error, item)),
  ];
}

export interface StreamTrackerOptions {
  /** Executor hint (or `"*"` to accumulate all known executors) for inline telemetry. */
  executor?: string | null;
  /** Disable step tracking for telemetry-only scans. Defaults to `true`. */
  trackSteps?: boolean;
}

/** Incrementally consume CLI stream events and expose a bounded step snapshot + telemetry. */
export class StreamTracker {
  private steps: Step[] = [];
  private stepsTotal = 0;
  private toolSteps = new Map<string, Step>();
  private toolDetails = new Map<string, string>();
  private codexItems = new Map<string, Step>();
  private agySteps = new Map<number, Step>();
  private agyTextBuffers = new Map<number, string>();
  private readonly trackSteps: boolean;
  private readonly executor: string | null;
  private readonly accs = new Map<string, TelemetryAcc>();
  sessionId: string | null = null;
  lastEvent: string | null = null;
  lastText = "";
  isError = false;
  sawEvent = false;

  constructor(options: StreamTrackerOptions = {}) {
    this.trackSteps = options.trackSteps !== false;
    const normalized = typeof options.executor === "string" ? options.executor.trim().toLowerCase() : "";
    if (normalized === "*") {
      this.executor = "*";
      for (const name of KNOWN_TELEMETRY_EXECUTORS) this.accs.set(name, new TelemetryAcc());
    } else if (KNOWN_TELEMETRY_EXECUTORS.has(normalized)) {
      this.executor = normalized;
      this.accs.set(normalized, new TelemetryAcc());
    } else {
      this.executor = null;
    }
  }

  private accFor(executor: string): TelemetryAcc | undefined {
    return this.accs.get(executor);
  }

  private addStep(kind: string, label: string, status: string, detail: unknown, timestamp: number): Step | null {
    if (!this.trackSteps) return null;
    const step: Step = {
      index: this.stepsTotal,
      kind,
      label: oneLine(label, DETAIL_LIMIT),
      status,
      detail: clip(formatValue(detail)),
      timestamp,
    };
    this.stepsTotal += 1;
    this.steps.push(step);
    if (this.steps.length > MAX_STEPS) this.steps.shift();
    return step;
  }

  private updateStep(
    step: Step,
    options: { kind?: string; label?: string; status?: string | null; detail?: unknown; timestamp?: number | null },
  ): void {
    if (options.kind !== undefined) step.kind = options.kind;
    if (options.label !== undefined) step.label = oneLine(options.label, DETAIL_LIMIT);
    if (options.status != null) step.status = options.status;
    if (options.detail !== undefined) step.detail = clip(formatValue(options.detail));
    if (options.timestamp != null) step.timestamp = options.timestamp;
  }

  private upsertToolStep(toolId: string, label: string, detail: unknown, timestamp: number): void {
    if (!this.trackSteps) return;
    const existing = toolId ? this.toolSteps.get(toolId) : undefined;
    if (!existing) {
      const step = this.addStep("tool_use", label, "in_progress", detail, timestamp);
      if (step && toolId) {
        this.toolSteps.set(toolId, step);
        this.toolDetails.set(toolId, clip(formatValue(detail)));
      }
    } else {
      this.updateStep(existing, { label, detail, timestamp });
    }
  }

  private resolveToolStep(toolId: string, status: string, resultText: unknown, timestamp: number): void {
    if (!this.trackSteps) return;
    const step = toolId ? this.toolSteps.get(toolId) : undefined;
    if (step) {
      const prefix = this.toolDetails.get(toolId) ?? "";
      const combined = prefix ? `${prefix} | result: ${formatValue(resultText)}` : resultText;
      this.updateStep(step, { status, detail: combined, timestamp });
    } else {
      this.addStep("tool_result", "Tool result", status, resultText, timestamp);
    }
  }

  feedLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (isDict(event)) this.feedEvent(event);
  }

  feedEvent(event: Dict): void {
    this.sawEvent = true;
    const eventType = event.type;
    const subtype = event.subtype;
    const timestamp = this.trackSteps ? eventTimestamp(event) : 0;

    if (this.trackSteps) {
      const sessionId = firstTruthy(
        event.session_id,
        event.sessionId,
        event.thread_id,
        event.conversation_id,
        isDict(event.step_update) ? event.step_update.conversation_id : null,
        isDict(event.result) ? event.result.conversation_id : null,
      );
      if (typeof sessionId === "string") this.sessionId = sessionId;
    }

    // --- Antigravity CLI (`agy --output-format stream-json`) ---
    const agyEvent = typeof event.event === "string" ? event.event : null;
    if (agyEvent !== null && this.feedAgyEvent(agyEvent, event, timestamp)) return;

    // --- DSH (`dsh --json`) & shared session/status/tool events ---
    if (eventType === "thread.started") {
      this.lastEvent = "thread.started";
      if (typeof event.thread_id === "string") this.sessionId = event.thread_id;
      return;
    }
    if (eventType === "session") {
      this.lastEvent = "session";
      if (typeof event.sessionId === "string" && event.sessionId.trim()) {
        this.sessionId = event.sessionId.trim();
      }
      this.addStep("system", "Session started", "completed", firstTruthy(event.cwd, event.model, ""), timestamp);
      return;
    }
    if (eventType === "status") {
      this.feedDshStatus(event, timestamp);
      return;
    }
    if (eventType === "thinking") {
      this.lastEvent = "thinking";
      this.addStep("thinking", "Thinking", "completed", firstTruthy(event.text, event.thinking, ""), timestamp);
      return;
    }
    if (eventType === "tool_call") {
      this.lastEvent = "tool_call";
      const dshAcc = this.accFor("dsh");
      if (dshAcc) {
        dshAcc.markData();
        dshAcc.telemetry.tool_calls += 1;
      }
      const toolName = toStr(firstTruthy(event.tool, event.name, "tool"));
      const toolId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const target = toolTarget(event.input);
      this.upsertToolStep(toolId, `Tool: ${toolName}${target ? ` (${target})` : ""}`, event.input, timestamp);
      return;
    }
    if (eventType === "tool_result") {
      this.lastEvent = "tool_result";
      const failed = dshToolResultFailed(event);
      const dshAcc = this.accFor("dsh");
      if (dshAcc) {
        dshAcc.markData();
        failed ? dshAcc.recordError() : dshAcc.recordSuccess();
      }
      const toolId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const resultText = firstTruthy(event.result, event.text, event.output, "");
      this.resolveToolStep(toolId, failed ? "failed" : "completed", resultText, timestamp);
      return;
    }
    if (eventType === "text") {
      const text = toStr(event.text);
      this.lastEvent = "text";
      if (text.trim()) this.lastText = text;
      this.addStep("text", "Assistant message", "completed", text, timestamp);
      return;
    }
    if (eventType === "final") {
      this.lastEvent = "final";
      const reason = toStr(firstTruthy(isDict(event.reason) ? event.reason.kind : null)).toLowerCase();
      this.isError = Boolean(reason) && !["completed", "success", "ok"].includes(reason);
      const text = toStr(firstTruthy(event.text, event.result, ""));
      if (text.trim()) this.lastText = text;
      this.addStep("result", "Final result", this.isError ? "failed" : "completed", text || reason, timestamp);
      return;
    }

    // --- Codex (`codex exec --json`) ---
    if (eventType === "turn.started") {
      this.lastEvent = "turn.started";
      const codexAcc = this.accFor("codex");
      if (codexAcc) {
        codexAcc.turnStarted += 1;
        codexAcc.markData();
      }
      this.addStep("turn", "Turn started", "in_progress", "", timestamp);
      return;
    }
    if (eventType === "item.started" || eventType === "item.completed") {
      this.feedCodexItem(eventType, event.item, timestamp);
      return;
    }
    if (eventType === "turn.completed") {
      this.lastEvent = "turn.completed";
      const codexAcc = this.accFor("codex");
      if (codexAcc) {
        codexAcc.turnCompleted += 1;
        codexAcc.markData();
        if (isDict(event.usage)) {
          codexAcc.telemetry.input_tokens += toInt(event.usage.input_tokens);
          const cached =
            "cached_input_tokens" in event.usage
              ? event.usage.cached_input_tokens
              : event.usage.cache_read_input_tokens;
          codexAcc.telemetry.cached_input_tokens += toInt(cached);
          codexAcc.telemetry.output_tokens += toInt(event.usage.output_tokens);
        }
      }
      this.addStep("turn", "Turn completed", "completed", "", timestamp);
      return;
    }
    if (eventType === "turn.failed" || eventType === "error") {
      this.lastEvent = eventType;
      this.isError = true;
      for (const name of eventType === "error" ? ["codex", "dsh"] : ["codex"]) {
        const errAcc = this.accFor(name);
        if (errAcc) {
          errAcc.markData();
          errAcc.recordError();
        }
      }
      const rawErr = isDict(event.error) ? firstTruthy(event.error.message, event.error) : event.error;
      if (eventType === "turn.failed") {
        if (rawErr) this.lastText = formatValue(rawErr);
        this.addStep("error", "Turn failed", "failed", rawErr || "Turn failed", timestamp);
      } else {
        const message = firstTruthy(rawErr, event.message, "Error");
        if (typeof message === "string") this.lastText = message;
        this.addStep("error", "Error", "failed", message, timestamp);
      }
      return;
    }

    // --- Claude Code (`claude --output-format stream-json`) ---
    if (eventType === "system") {
      this.lastEvent = subtype ? `system:${subtype}` : "system";
      if (subtype === "init") {
        this.addStep("system", "Session initialized", "completed", firstTruthy(event.model, event.cwd, ""), timestamp);
      }
      return;
    }
    if (eventType === "assistant") {
      this.feedClaudeAssistant(event, timestamp);
      return;
    }
    if (eventType === "user") {
      const claudeAcc = this.accFor("claude");
      for (const block of contentBlocks(event.message, event.content)) {
        if (!isDict(block) || block.type !== "tool_result") continue;
        const isError = Boolean(block.is_error);
        if (claudeAcc) {
          claudeAcc.markData();
          isError ? claudeAcc.recordError() : claudeAcc.recordSuccess();
        }
        this.resolveToolStep(toStr(block.tool_use_id), isError ? "failed" : "completed", block.content, timestamp);
        this.lastEvent = "user:tool_result";
      }
      return;
    }
    if (eventType === "result" || typeof event.result === "string") {
      this.lastEvent = "result";
      const claudeAcc = eventType === "result" ? this.accFor("claude") : undefined;
      if (claudeAcc) {
        claudeAcc.markData();
        if (isDict(event.usage)) claudeAcc.addClaudeUsage(event.usage, true);
        if (typeof event.num_turns === "number" && Number.isInteger(event.num_turns) && event.num_turns >= 0) {
          claudeAcc.finalTurns = event.num_turns;
        }
        if (typeof event.total_cost_usd === "number" && Number.isFinite(event.total_cost_usd)) {
          claudeAcc.costUsd = event.total_cost_usd;
        }
      }
      const resultText = event.result;
      if (typeof resultText === "string") this.lastText = resultText;
      this.isError =
        Boolean(event.is_error) ||
        ["error", "error_during_execution", "error_max_turns"].includes(toStr(subtype));
      const detail = (typeof resultText === "string" ? resultText : event.error) || (event.errors ? formatValue(event.errors) : "");
      this.addStep("result", "Result", this.isError ? "failed" : "completed", detail, timestamp);
      return;
    }
    if (typeof eventType === "string") this.lastEvent = eventType;
  }

  private feedAgyEvent(agyEvent: string, event: Dict, timestamp: number): boolean {
    if (agyEvent === "init") {
      this.lastEvent = "agy:init";
      const init = isDict(event.init) ? event.init : {};
      this.addStep("system", "Session initialized", "completed", firstTruthy(init.model, init.cwd, ""), timestamp);
      return true;
    }
    if (agyEvent === "step_update" && isDict(event.step_update)) {
      const update = event.step_update;
      const stepType = toStr(update.step_type).trim().toLowerCase();
      const rawState = toStr(update.state).trim().toUpperCase();
      const stepIndex =
        typeof update.step_index === "number" && Number.isInteger(update.step_index) ? update.step_index : -1;
      const isDone = rawState === "DONE" || rawState === "COMPLETED";
      const isFailState = rawState === "ERROR" || rawState === "FAILED";
      const status = isFailState ? "failed" : isDone ? "completed" : "in_progress";

      if (stepType === "tool") {
        const toolInfo = isDict(update.tool_info) ? update.tool_info : {};
        const failed = isFailState || Boolean(update.error) || Boolean(toolInfo.error);
        const agyAcc = this.accFor("agy");
        if (agyAcc && (isDone || isFailState)) {
          if (stepIndex < 0 || !agyAcc.seenAgyToolDone.has(stepIndex)) {
            if (stepIndex >= 0) agyAcc.seenAgyToolDone.add(stepIndex);
            agyAcc.markData();
            agyAcc.telemetry.tool_calls += 1;
            failed ? agyAcc.recordError() : agyAcc.recordSuccess();
          }
        }
        const toolName = toStr(firstTruthy(update.tool_name, toolInfo.name, "tool"));
        this.lastEvent = `agy:tool:${toolName}`;
        if (this.trackSteps) {
          const params = toolInfo.parameters;
          const target = toolTarget(params);
          const label = `Tool: ${toolName}${target ? ` (${target})` : ""}`;
          const detail =
            toolInfo.output !== undefined ? `${clip(formatValue(params))} | result: ${formatValue(toolInfo.output)}` : params;
          const existing = stepIndex >= 0 ? this.agySteps.get(stepIndex) : undefined;
          if (!existing) {
            const step = this.addStep("tool_use", label, failed ? "failed" : status, detail, timestamp);
            if (step && stepIndex >= 0) this.agySteps.set(stepIndex, step);
          } else {
            this.updateStep(existing, { label, status: failed ? "failed" : status, detail, timestamp });
          }
        }
        return true;
      }
      if (stepType === "agent_response") {
        this.lastEvent = "agy:agent_response";
        const agyAcc = this.accFor("agy");
        if (agyAcc && isDone) {
          agyAcc.liveTurns += 1;
          agyAcc.markData();
          if (isDict(update.usage)) {
            agyAcc.liveUncached += toInt(update.usage.input_tokens);
            agyAcc.liveCached += toInt(firstTruthy(update.usage.cache_read_tokens, update.usage.cached_input_tokens, 0));
            agyAcc.liveOutput += toInt(update.usage.output_tokens);
          }
        }
        if (this.trackSteps) {
          const delta = typeof update.text_delta === "string" ? update.text_delta : "";
          if (stepIndex >= 0) {
            const merged = `${this.agyTextBuffers.get(stepIndex) ?? ""}${delta}`;
            this.agyTextBuffers.set(stepIndex, merged);
            if (merged.trim()) this.lastText = merged.trim();
            if (isDone) {
              const existing = this.agySteps.get(stepIndex);
              if (!existing) {
                const step = this.addStep("text", "Assistant message", "completed", merged.trim(), timestamp);
                if (step) this.agySteps.set(stepIndex, step);
              } else {
                this.updateStep(existing, { status: "completed", detail: merged.trim(), timestamp });
              }
            }
          } else if (delta.trim()) {
            this.lastText = delta.trim();
          }
        }
        return true;
      }
      if (stepType === "thinking" || stepType === "thought") {
        this.lastEvent = "agy:thinking";
        const text = firstTruthy(update.text_delta, update.text, "");
        if (this.trackSteps && (isDone || text)) {
          const existing = stepIndex >= 0 ? this.agySteps.get(stepIndex) : undefined;
          if (!existing) {
            const step = this.addStep("thinking", "Thinking", status, text, timestamp);
            if (step && stepIndex >= 0) this.agySteps.set(stepIndex, step);
          } else {
            this.updateStep(existing, { status, detail: text || undefined, timestamp });
          }
        }
        return true;
      }
      if (stepType === "user_input") {
        this.lastEvent = "agy:user_input";
        return true;
      }
      return false;
    }
    if (agyEvent === "result" && isDict(event.result)) {
      const res = event.result;
      this.lastEvent = "agy:result";
      const statusText = toStr(res.status).trim().toUpperCase();
      const failed = Boolean(res.error) || (Boolean(statusText) && statusText !== "SUCCESS");
      const agyAcc = this.accFor("agy");
      if (agyAcc) {
        agyAcc.markData();
        if (isDict(res.usage)) {
          agyAcc.finalUsage = {
            uncached: toInt(res.usage.input_tokens),
            cached: toInt(firstTruthy(res.usage.cache_read_tokens, res.usage.cached_input_tokens, 0)),
            creation: 0,
            output: toInt(res.usage.output_tokens),
          };
        }
        if (typeof res.num_turns === "number" && Number.isInteger(res.num_turns) && res.num_turns >= 0) {
          agyAcc.finalTurns = res.num_turns;
        }
        if (failed) agyAcc.recordError();
      }
      this.isError = failed;
      const response = firstTruthy(res.response, res.error, "");
      if (typeof response === "string" && response.trim()) this.lastText = response.trim();
      this.addStep("result", "Final result", failed ? "failed" : "completed", response || statusText, timestamp);
      return true;
    }
    return false;
  }

  private feedDshStatus(event: Dict, timestamp: number): void {
    const phase = toStr(event.phase).trim().toLowerCase();
    const dshAcc = this.accFor("dsh");
    this.lastEvent = `status:${phase || "unknown"}`;
    if (phase === "turn_start") {
      if (dshAcc) {
        dshAcc.turnStarted += 1;
        dshAcc.markData();
      }
      this.addStep("turn", `Turn ${toStr(event.turn) || "?"} started`, "in_progress", "", timestamp);
    } else if (phase === "step_start") {
      const detail = [event.turn, event.step].filter((v) => v != null && v !== "").join(".");
      this.addStep("step", `Step ${toStr(event.step) || "?"} started`, "in_progress", detail ? `turn ${detail}` : "", timestamp);
    } else if (phase === "step_end") {
      if (dshAcc) {
        dshAcc.markData();
        if (isDict(event.usage)) {
          const u = event.usage;
          dshAcc.liveUncached += toInt(firstTruthy(u.inputTokens, u.input_tokens, 0));
          dshAcc.liveCached += toInt(firstTruthy(u.cacheReadTokens, u.cache_read_tokens, u.cached_input_tokens, 0));
          dshAcc.liveCreation += toInt(
            firstTruthy(u.cacheWriteTokens, u.cache_write_tokens, u.cacheCreationTokens, u.cache_creation_input_tokens, u.cache_creation_tokens, 0),
          );
          dshAcc.liveOutput += toInt(firstTruthy(u.outputTokens, u.output_tokens, 0));
        }
      }
      this.addStep("step", "Step completed", "completed", "", timestamp);
    } else if (phase === "turn_end") {
      const reasonRaw = isDict(event.reason) ? event.reason.kind : event.reason;
      const kind = toStr(reasonRaw).trim().toLowerCase();
      const failedKind = Boolean(kind) && !["completed", "success", "ok"].includes(kind);
      if (dshAcc) {
        dshAcc.turnCompleted += 1;
        dshAcc.markData();
        if (failedKind) dshAcc.recordError();
      }
      const stepReason = toStr(firstTruthy(isDict(event.reason) ? event.reason.kind : null)).toLowerCase();
      const stepFailed = Boolean(stepReason) && !["completed", "success", "ok"].includes(stepReason);
      this.addStep(
        stepFailed ? "error" : "turn",
        stepFailed ? "Turn failed" : "Turn completed",
        stepFailed ? "failed" : "completed",
        stepFailed ? stepReason : "",
        timestamp,
      );
    } else {
      this.addStep("status", toTitleCase(phase || "Status"), "completed", "", timestamp);
    }
  }

  private feedCodexItem(eventType: string, item: unknown, timestamp: number): void {
    if (!isDict(item)) return;
    const itemType = toStr(firstTruthy(item.type, ""));
    const codexAcc = this.accFor("codex");
    if (codexAcc) {
      codexAcc.markData();
      const rawStatus = toStr(firstTruthy(item.status, "")).trim().toLowerCase();
      if (eventType === "item.completed" && (itemType === "command_execution" || itemType === "mcp_tool_call")) {
        codexAcc.telemetry.tool_calls += 1;
      }
      if (itemType === "error" || ["failed", "error", "cancelled", "canceled"].includes(rawStatus)) {
        codexAcc.recordError();
      } else if (itemType === "command_execution" && eventType === "item.completed") {
        const exitCode = item.exit_code;
        if (typeof exitCode === "number" && Number.isInteger(exitCode)) {
          exitCode === 0 ? codexAcc.recordSuccess() : codexAcc.recordError();
        } else if (["completed", "success", "succeeded"].includes(rawStatus)) {
          codexAcc.recordSuccess();
        }
      } else if (itemType === "mcp_tool_call" && eventType === "item.completed") {
        if (["completed", "success", "succeeded"].includes(rawStatus) || item.error == null) {
          codexAcc.recordSuccess();
        }
      }
    }
    if (!this.trackSteps) return;
    const labelType = itemType || "item";
    this.lastEvent = `${eventType}:${labelType}`;
    const itemId = toStr(item.id);
    const status = itemStatus(eventType, item);
    const [kind, label, detail] = codexItemFields(item, status);
    const existing = itemId ? this.codexItems.get(itemId) : undefined;
    if (!existing) {
      const step = this.addStep(kind, label, status, detail, timestamp);
      if (step && itemId) this.codexItems.set(itemId, step);
    } else {
      this.updateStep(existing, { kind, label, status, detail, timestamp });
    }
    if (labelType === "agent_message") {
      const text = firstTruthy(item.text, item.message);
      if (typeof text === "string" && text.trim()) this.lastText = text;
    }
  }

  private feedClaudeAssistant(event: Dict, timestamp: number): void {
    const message = event.message;
    const claudeAcc = this.accFor("claude");
    if (claudeAcc) {
      claudeAcc.liveTurns += 1;
      claudeAcc.markData();
      if (isDict(message) && isDict(message.usage)) claudeAcc.addClaudeUsage(message.usage, false);
    }
    contentBlocks(message, event.content).forEach((block, position) => {
      if (!isDict(block)) {
        if (this.trackSteps && typeof block === "string" && block.trim()) {
          this.lastEvent = "assistant:text";
          this.lastText = block;
          this.addStep("text", "Assistant message", "completed", block, timestamp);
        }
        return;
      }
      const blockType = toStr(firstTruthy(block.type, "text"));
      if (blockType === "tool_use") {
        if (claudeAcc) claudeAcc.telemetry.tool_calls += 1;
        if (!this.trackSteps) return;
        const toolName = toStr(firstTruthy(block.name, "tool"));
        const toolId = String(firstTruthy(block.id, `claude-tool-${this.stepsTotal}-${position}`));
        const target = toolTarget(block.input);
        this.upsertToolStep(toolId, `Tool: ${toolName}${target ? ` (${target})` : ""}`, block.input, timestamp);
        this.lastEvent = "assistant:tool_use";
      } else if (!this.trackSteps) {
        return;
      } else if (blockType === "thinking") {
        this.lastEvent = "assistant:thinking";
        this.addStep("thinking", "Thinking", "completed", firstTruthy(block.thinking, block.text, ""), timestamp);
      } else if (blockType === "text") {
        const text = toStr(block.text);
        this.lastEvent = "assistant:text";
        if (text.trim()) this.lastText = text;
        this.addStep("text", "Assistant message", "completed", text, timestamp);
      } else {
        this.lastEvent = `assistant:${blockType}`;
        this.addStep(blockType, oneLine(toTitleCase(blockType.replace(/_/g, " "))), "completed", block, timestamp);
      }
    });
  }

  snapshot(): Snapshot {
    const steps = this.steps.map((step) => ({ ...step }));
    return {
      steps,
      steps_total: this.stepsTotal,
      current_step: steps.length ? steps[steps.length - 1].label : null,
      session_id: this.sessionId,
      last_event: this.lastEvent,
      last_text: this.lastText,
      is_error: this.isError,
    };
  }

  telemetry(): Dict {
    if (!this.executor || this.executor === "*") return emptyTelemetry();
    const acc = this.accs.get(this.executor);
    return acc ? acc.finalize(this.executor) : emptyTelemetry();
  }

  telemetryEntries(): Array<[string, { telemetry: Dict }]> {
    const out: Array<[string, { telemetry: Dict }]> = [];
    for (const [exec, acc] of this.accs) {
      out.push([exec, { telemetry: acc.finalize(exec) }]);
    }
    return out;
  }
}

/** Parse a complete stdout log into a step snapshot (and optional telemetry in one pass). */
function parseStream(
  raw: string,
  options: { executor?: string | null; trackSteps?: boolean; allowWholeJson?: boolean } = {},
): { snapshot: Snapshot; telemetry: Dict; telemetryEntries: Array<[string, { telemetry: Dict }]> } {
  const tracker = new StreamTracker({
    executor: options.executor,
    trackSteps: options.trackSteps,
  });
  const stripped = raw.trim();
  if (!stripped) {
    return {
      snapshot: tracker.snapshot(),
      telemetry: tracker.telemetry(),
      telemetryEntries: tracker.telemetryEntries(),
    };
  }
  let parsedWhole = false;
  if (options.allowWholeJson !== false) {
    try {
      const whole = JSON.parse(stripped);
      parsedWhole = true;
      if (Array.isArray(whole)) {
        for (const event of whole) {
          if (isDict(event)) tracker.feedEvent(event);
        }
      } else if (isDict(whole)) {
        tracker.feedEvent(whole);
      }
    } catch {
      parsedWhole = false;
    }
  }
  if (!parsedWhole) {
    for (const event of iterJsonEvents(stripped)) tracker.feedEvent(event);
  }
  if (!tracker.sawEvent) tracker.lastText = stripped;
  return {
    snapshot: tracker.snapshot(),
    telemetry: tracker.telemetry(),
    telemetryEntries: tracker.telemetryEntries(),
  };
}

/** Parse a complete stdout log, including pretty-printed single JSON results. */
export function parseText(raw: string): Snapshot {
  return parseStream(raw, { trackSteps: true, allowWholeJson: true }).snapshot;
}

/** Parse objective telemetry for one executor from raw JSONL text in a single pass. */
export function parseTelemetryText(raw: string, executor: string | null | undefined): { telemetry: Dict } {
  const normalized = typeof executor === "string" ? executor.trim().toLowerCase() : "";
  if (!KNOWN_TELEMETRY_EXECUTORS.has(normalized)) {
    return { telemetry: emptyTelemetry() };
  }
  return { telemetry: parseStream(raw, { executor: normalized, trackSteps: false, allowWholeJson: false }).telemetry };
}

// ---------------------------------------------------------------------------
// Unified `(size, mtimeNs)` stat cache shared by `parseStdout` and `analyzeStdout`
// ---------------------------------------------------------------------------

interface StdoutCacheEntry {
  size: number;
  mtimeNs: bigint;
  snapshot?: Snapshot;
  telemetryByExecutor: Map<string, { telemetry: Dict }>;
}

const STDOUT_CACHE = new Map<string, StdoutCacheEntry>();
const STDOUT_CACHE_LIMIT = 512;

function getOrCreateCacheEntry(
  key: string,
  sig: { size: number; mtimeNs: bigint },
): StdoutCacheEntry {
  const existing = STDOUT_CACHE.get(key);
  if (existing && existing.size === sig.size && existing.mtimeNs === sig.mtimeNs) {
    return existing;
  }
  if (!existing && STDOUT_CACHE.size >= STDOUT_CACHE_LIMIT) {
    const oldest = STDOUT_CACHE.keys().next();
    if (!oldest.done) STDOUT_CACHE.delete(oldest.value);
  }
  const fresh: StdoutCacheEntry = {
    size: sig.size,
    mtimeNs: sig.mtimeNs,
    telemetryByExecutor: new Map(),
  };
  STDOUT_CACHE.set(key, fresh);
  return fresh;
}

function cloneSnapshot(snapshot: Snapshot): Snapshot {
  return { ...snapshot, steps: snapshot.steps.map((step) => ({ ...step })) };
}

/** Drop all memoized stdout snapshots and telemetry parses. */
export function clearSnapshotCache(): void {
  STDOUT_CACHE.clear();
}

function populateEntryFromRaw(
  entry: StdoutCacheEntry,
  raw: string,
  size: number,
  executor?: string | null,
): Snapshot {
  const normalized = typeof executor === "string" ? executor.trim().toLowerCase() : "";
  const trackTelemetry = size <= MAX_SCAN_BYTES;
  const parsed = parseStream(raw, {
    executor: trackTelemetry
      ? KNOWN_TELEMETRY_EXECUTORS.has(normalized)
        ? normalized
        : "*"
      : null,
    trackSteps: true,
    allowWholeJson: true,
  });
  entry.snapshot = parsed.snapshot;
  if (trackTelemetry) {
    for (const [exec, analysis] of parsed.telemetryEntries) {
      entry.telemetryByExecutor.set(exec, analysis);
    }
  }
  return parsed.snapshot;
}

/** Seed both the snapshot and telemetry cache from an already-read log in a single pass. */
export function seedSnapshotCache(
  stdoutPath: string,
  raw: string,
  signature: { size: number; mtimeNs: bigint },
  executor?: string | null,
): void {
  const entry = getOrCreateCacheEntry(stdoutPath, signature);
  populateEntryFromRaw(entry, raw, signature.size, executor);
}

/** Read and parse a job stdout log; caches telemetry in the same single pass when `size <= MAX_SCAN_BYTES`. */
export function parseStdout(stdoutPath: string, executor?: string | null): Snapshot {
  const signature = fileStatSig(stdoutPath);
  if (!signature) return new StreamTracker().snapshot();
  const entry = getOrCreateCacheEntry(stdoutPath, signature);
  if (entry.snapshot) return cloneSnapshot(entry.snapshot);
  let raw: string;
  try {
    raw = fs.readFileSync(stdoutPath, "utf8");
  } catch {
    return new StreamTracker().snapshot();
  }
  return cloneSnapshot(populateEntryFromRaw(entry, raw, signature.size, executor));
}

/** Return cached objective telemetry for a stdout log via the shared `(size, mtimeNs)` cache. */
export function analyzeStdoutCached(
  filePath: string,
  executor: string | null | undefined,
  preloadedText?: string,
): { telemetry: Dict } {
  const signature = fileStatSig(filePath);
  if (!signature) return { telemetry: emptyTelemetry() };
  const key = String(filePath);
  const normalized = typeof executor === "string" ? executor.trim().toLowerCase() : "";
  const execKey = KNOWN_TELEMETRY_EXECUTORS.has(normalized) ? normalized : "generic";
  const entry = getOrCreateCacheEntry(key, signature);
  const cached = entry.telemetryByExecutor.get(execKey);
  if (cached) return cached;
  const analysis =
    execKey === "generic"
      ? { telemetry: emptyTelemetry() }
      : parseTelemetryText(preloadedText !== undefined ? preloadedText : readBounded(filePath), execKey);
  entry.telemetryByExecutor.set(execKey, analysis);
  return analysis;
}
