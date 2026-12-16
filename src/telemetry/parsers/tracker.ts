import * as fs from "node:fs";
import { fileStatSig, parseIsoTimestamp } from "../../shared/utils";
import { unwrapCommand } from "./commands";
import {
  DETAIL_LIMIT,
  type Dict,
  clip,
  firstTruthy,
  formatValue,
  hasNonZeroBracketExitCode,
  isDict,
  itemStatus,
  oneLine,
  toStr,
  toTitleCase,
} from "./helpers";

export const MAX_STEPS = 40;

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

function eventTimestamp(event: Dict): number {
  for (const key of ["timestamp", "created_at", "time"]) {
    const value = event[key];
    if (typeof value === "number" && !Number.isNaN(value)) {
      return value;
    }
    if (typeof value === "string" && value.trim()) {
      const parsed = parseIsoTimestamp(value.trim());
      if (parsed !== null) {
        return parsed;
      }
    }
  }
  return Date.now() / 1000;
}

function toolTarget(toolInput: unknown): string {
  if (!isDict(toolInput)) {
    return "";
  }
  for (const key of ["command", "file_path", "path", "pattern", "query", "url"]) {
    const value = toolInput[key];
    if (typeof value === "string" && value.trim()) {
      const target = key === "command" ? unwrapCommand(value) : value;
      return oneLine(target, 80);
    }
  }
  return "";
}

function codexItemFields(item: Dict, status: string): [string, string, string] {
  const itemType = toStr(firstTruthy(item.type, "item"));
  if (itemType === "reasoning") {
    const detail = formatValue(firstTruthy(item.text, item.reasoning, item.summary));
    return ["reasoning", "Reasoning", detail];
  }
  if (itemType === "agent_message") {
    const detail = formatValue(firstTruthy(item.text, item.message));
    return ["agent_message", "Message", detail];
  }
  if (itemType === "command_execution") {
    const command = unwrapCommand(item.command);
    let detail = command;
    const exitCode = item.exit_code;
    if (status === "completed" && exitCode !== null && exitCode !== undefined) {
      detail = `${command} (exit ${exitCode})`;
    }
    return ["command_execution", `Command: ${oneLine(command, 100)}`, detail];
  }
  if (itemType === "file_change") {
    const changes = item.changes;
    let detail: string;
    if (Array.isArray(changes)) {
      const rendered: string[] = [];
      for (const change of changes) {
        if (isDict(change)) {
          const kind = firstTruthy(change.kind, change.type, "change");
          const filePath = firstTruthy(change.path, change.file, "");
          rendered.push(`${kind} ${filePath}`.trim());
        } else {
          rendered.push(formatValue(change));
        }
      }
      detail = rendered.join("\n");
    } else {
      detail = formatValue(firstTruthy(changes, item.path));
    }
    return ["file_change", "File change", detail];
  }
  if (itemType === "mcp_tool_call") {
    const server = firstTruthy(item.server, item.server_name, "");
    const tool = firstTruthy(item.tool, item.tool_name, "");
    const label = [String(server), String(tool)].filter(Boolean).join(".") || "tool";
    const detail = formatValue(item.arguments);
    return ["mcp_tool_call", `MCP: ${oneLine(label, 100)}`, detail];
  }
  const detail = formatValue(firstTruthy(item.text, item.message, item.error, item));
  const label = oneLine(toTitleCase(itemType.replace(/_/g, " ")), 100);
  return [itemType, label, detail];
}

/** Incrementally consume CLI stream events and expose a bounded step snapshot. */
export class StreamTracker {
  private steps: Step[] = [];
  private stepsTotal = 0;
  private toolSteps = new Map<string, Step>();
  private toolDetails = new Map<string, string>();
  private codexItems = new Map<string, Step>();
  private claudeBlocks = new Map<string, Step>();
  private agySteps = new Map<number, Step>();
  private agyTextBuffers = new Map<number, string>();
  sessionId: string | null = null;
  lastEvent: string | null = null;
  lastText = "";
  isError = false;
  sawEvent = false;

  private addStep(kind: string, label: string, status: string, detail: unknown, timestamp: number): Step {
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
    if (this.steps.length > MAX_STEPS) {
      this.steps.shift();
    }
    return step;
  }

  private updateStep(
    step: Step,
    options: { status?: string | null; detail?: unknown; timestamp?: number | null },
  ): void {
    if (options.status !== null && options.status !== undefined) {
      step.status = options.status;
    }
    if (options.detail !== null && options.detail !== undefined) {
      step.detail = clip(formatValue(options.detail));
    }
    if (options.timestamp !== null && options.timestamp !== undefined) {
      step.timestamp = options.timestamp;
    }
  }

  feedLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      return;
    }
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (isDict(event)) {
      this.feedEvent(event);
    }
  }

  feedEvent(event: Dict): void {
    this.sawEvent = true;
    const eventType = event.type;
    const subtype = event.subtype;
    const timestamp = eventTimestamp(event);

    const sessionId = firstTruthy(
      event.session_id,
      event.sessionId,
      event.thread_id,
      event.conversation_id,
      isDict(event.step_update) ? event.step_update.conversation_id : null,
      isDict(event.result) ? event.result.conversation_id : null,
    );
    if (typeof sessionId === "string") {
      this.sessionId = sessionId;
    }

    // Antigravity CLI (`agy --output-format stream-json`) emits `{ event: "init" | "step_update" | "result", ... }`.
    const agyEvent = typeof event.event === "string" ? event.event : null;
    if (agyEvent === "init") {
      this.lastEvent = "agy:init";
      const init = isDict(event.init) ? event.init : {};
      const detail = firstTruthy(init.model, init.cwd, "");
      this.addStep("system", "Session initialized", "completed", detail, timestamp);
      return;
    }

    if (agyEvent === "step_update" && isDict(event.step_update)) {
      const update = event.step_update;
      const stepType = toStr(update.step_type).trim().toLowerCase();
      const rawState = toStr(update.state).trim().toUpperCase();
      const stepIndex =
        typeof update.step_index === "number" && Number.isInteger(update.step_index)
          ? update.step_index
          : -1;
      const status =
        rawState === "ERROR" || rawState === "FAILED"
          ? "failed"
          : rawState === "DONE" || rawState === "COMPLETED"
            ? "completed"
            : "in_progress";

      if (stepType === "tool") {
        const toolInfo = isDict(update.tool_info) ? update.tool_info : {};
        const toolName = toStr(firstTruthy(update.tool_name, toolInfo.name, "tool"));
        const params = toolInfo.parameters;
        const target = toolTarget(params);
        const label = `Tool: ${toolName}${target ? ` (${target})` : ""}`;
        const failed =
          status === "failed" ||
          Boolean(update.error) ||
          Boolean(toolInfo.error);
        const effectiveStatus = failed ? "failed" : status;
        const detail =
          toolInfo.output !== undefined
            ? `${clip(formatValue(params))} | result: ${formatValue(toolInfo.output)}`
            : params;
        this.lastEvent = `agy:tool:${toolName}`;
        let step = stepIndex >= 0 ? this.agySteps.get(stepIndex) : undefined;
        if (!step) {
          step = this.addStep("tool_use", label, effectiveStatus, detail, timestamp);
          if (stepIndex >= 0) {
            this.agySteps.set(stepIndex, step);
          }
        } else {
          this.updateStep(step, { status: effectiveStatus, detail, timestamp });
          step.label = oneLine(label, DETAIL_LIMIT);
        }
        return;
      }

      if (stepType === "agent_response") {
        this.lastEvent = "agy:agent_response";
        const delta = typeof update.text_delta === "string" ? update.text_delta : "";
        if (stepIndex >= 0) {
          const merged = `${this.agyTextBuffers.get(stepIndex) ?? ""}${delta}`;
          this.agyTextBuffers.set(stepIndex, merged);
          if (merged.trim()) {
            this.lastText = merged.trim();
          }
          if (status === "completed") {
            let step = this.agySteps.get(stepIndex);
            if (!step) {
              step = this.addStep("text", "Assistant message", "completed", merged.trim(), timestamp);
              this.agySteps.set(stepIndex, step);
            } else {
              this.updateStep(step, { status: "completed", detail: merged.trim(), timestamp });
            }
          }
        } else if (delta.trim()) {
          this.lastText = delta.trim();
        }
        return;
      }

      if (stepType === "thinking" || stepType === "thought") {
        this.lastEvent = "agy:thinking";
        const text = firstTruthy(update.text_delta, update.text, "");
        if (status === "completed" || text) {
          let step = stepIndex >= 0 ? this.agySteps.get(stepIndex) : undefined;
          if (!step) {
            step = this.addStep("thinking", "Thinking", status, text, timestamp);
            if (stepIndex >= 0) {
              this.agySteps.set(stepIndex, step);
            }
          } else {
            this.updateStep(step, { status, detail: text || undefined, timestamp });
          }
        }
        return;
      }

      if (stepType === "user_input") {
        this.lastEvent = "agy:user_input";
        return;
      }
    }

    if (agyEvent === "result" && isDict(event.result)) {
      const result = event.result;
      this.lastEvent = "agy:result";
      const statusText = toStr(result.status).trim().toUpperCase();
      const failed = Boolean(result.error) || (Boolean(statusText) && statusText !== "SUCCESS");
      this.isError = failed;
      const response = firstTruthy(result.response, result.error, "");
      if (typeof response === "string" && response.trim()) {
        this.lastText = response.trim();
      }
      this.addStep(
        "result",
        "Final result",
        failed ? "failed" : "completed",
        response || statusText,
        timestamp,
      );
      return;
    }

    if (eventType === "thread.started") {
      this.lastEvent = "thread.started";
      if (typeof event.thread_id === "string") {
        this.sessionId = event.thread_id;
      }
      return;
    }

    if (eventType === "session") {
      this.lastEvent = "session";
      if (typeof event.sessionId === "string" && event.sessionId.trim()) {
        this.sessionId = event.sessionId.trim();
      }
      this.addStep(
        "system",
        "Session started",
        "completed",
        firstTruthy(event.cwd, event.model, ""),
        timestamp,
      );
      return;
    }

    if (eventType === "status") {
      const phase = toStr(event.phase).trim().toLowerCase();
      this.lastEvent = `status:${phase || "unknown"}`;
      if (phase === "turn_start") {
        this.addStep(
          "turn",
          `Turn ${toStr(event.turn) || "?"} started`,
          "in_progress",
          "",
          timestamp,
        );
      } else if (phase === "step_start") {
        const detail = [event.turn, event.step]
          .filter((value) => value !== null && value !== undefined && value !== "")
          .join(".");
        this.addStep(
          "step",
          `Step ${toStr(event.step) || "?"} started`,
          "in_progress",
          detail ? `turn ${detail}` : "",
          timestamp,
        );
      } else if (phase === "step_end") {
        this.addStep("step", "Step completed", "completed", "", timestamp);
      } else if (phase === "turn_end") {
        const reason = toStr(firstTruthy(isDict(event.reason) ? event.reason.kind : null)).toLowerCase();
        const failed = Boolean(reason) && !["completed", "success", "ok"].includes(reason);
        this.addStep(
          failed ? "error" : "turn",
          failed ? "Turn failed" : "Turn completed",
          failed ? "failed" : "completed",
          failed ? reason : "",
          timestamp,
        );
      } else {
        this.addStep("status", toTitleCase(phase || "Status"), "completed", "", timestamp);
      }
      return;
    }

    if (eventType === "thinking") {
      this.lastEvent = "thinking";
      const thinking = firstTruthy(event.text, event.thinking, "");
      this.addStep("thinking", "Thinking", "completed", thinking, timestamp);
      return;
    }

    if (eventType === "tool_call") {
      const toolName = toStr(firstTruthy(event.tool, event.name, "tool"));
      const toolId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const toolInput = event.input;
      const target = toolTarget(toolInput);
      const label = `Tool: ${toolName}${target ? ` (${target})` : ""}`;
      this.lastEvent = "tool_call";
      let step = toolId ? this.toolSteps.get(toolId) : undefined;
      if (!step) {
        step = this.addStep("tool_use", label, "in_progress", toolInput, timestamp);
        if (toolId) {
          this.toolSteps.set(toolId, step);
          this.toolDetails.set(toolId, clip(formatValue(toolInput)));
        }
      } else {
        this.updateStep(step, { detail: toolInput, timestamp });
        step.label = oneLine(label, DETAIL_LIMIT);
      }
      return;
    }

    if (eventType === "tool_result") {
      const toolId = String(firstTruthy(event.callId, event.call_id, event.id, ""));
      const resultText = firstTruthy(event.result, event.text, event.output, "");
      const resultStatus = toStr(event.status).trim().toLowerCase();
      const failed =
        (resultStatus !== "" && !["completed", "success", "ok"].includes(resultStatus)) ||
        Boolean(event.isError) ||
        Boolean(event.is_error) ||
        Boolean(event.error) ||
        hasNonZeroBracketExitCode(resultText);
      this.lastEvent = "tool_result";
      const status = failed ? "failed" : "completed";
      const step = toolId ? this.toolSteps.get(toolId) : undefined;
      if (step) {
        const prefix = toolId ? this.toolDetails.get(toolId) ?? "" : "";
        const combined = prefix ? `${prefix} | result: ${formatValue(resultText)}` : resultText;
        this.updateStep(step, { status, detail: combined, timestamp });
      } else {
        this.addStep("tool_result", "Tool result", status, resultText, timestamp);
      }
      return;
    }

    if (eventType === "text") {
      const text = toStr(event.text);
      this.lastEvent = "text";
      if (text.trim()) {
        this.lastText = text;
      }
      this.addStep("text", "Assistant message", "completed", text, timestamp);
      return;
    }

    if (eventType === "final") {
      this.lastEvent = "final";
      const reason = toStr(firstTruthy(isDict(event.reason) ? event.reason.kind : null)).toLowerCase();
      this.isError = Boolean(reason) && !["completed", "success", "ok"].includes(reason);
      const text = toStr(firstTruthy(event.text, event.result, ""));
      if (text.trim()) {
        this.lastText = text;
      }
      this.addStep(
        "result",
        "Final result",
        this.isError ? "failed" : "completed",
        text || reason,
        timestamp,
      );
      return;
    }

    if (eventType === "turn.started") {
      this.lastEvent = "turn.started";
      this.addStep("turn", "Turn started", "in_progress", "", timestamp);
      return;
    }

    if (eventType === "item.started" || eventType === "item.completed") {
      const item = event.item;
      if (!isDict(item)) {
        return;
      }
      const itemType = toStr(firstTruthy(item.type, "item"));
      this.lastEvent = `${eventType}:${itemType}`;
      const itemId = toStr(item.id);
      const status = itemStatus(String(eventType), item);
      const [kind, label, detail] = codexItemFields(item, status);

      let step = itemId ? this.codexItems.get(itemId) : undefined;
      if (!step) {
        step = this.addStep(kind, label, status, detail, timestamp);
        if (itemId) {
          this.codexItems.set(itemId, step);
        }
      } else {
        this.updateStep(step, { status, detail, timestamp });
        step.kind = kind;
        step.label = oneLine(label, DETAIL_LIMIT);
      }

      if (itemType === "agent_message") {
        const text = firstTruthy(item.text, item.message);
        if (typeof text === "string" && text.trim()) {
          this.lastText = text;
        }
      }
      if (status === "failed") {
        // Reference error/message so the failed branch mirrors the other event branches.
        void firstTruthy(item.error, item.message);
      }
      return;
    }

    if (eventType === "turn.completed") {
      this.lastEvent = "turn.completed";
      this.addStep("turn", "Turn completed", "completed", "", timestamp);
      return;
    }

    if (eventType === "turn.failed") {
      this.lastEvent = "turn.failed";
      this.isError = true;
      let error = event.error;
      if (isDict(error)) {
        error = firstTruthy(error.message, error);
      }
      if (error) {
        this.lastText = formatValue(error);
      }
      this.addStep("error", "Turn failed", "failed", error || "Turn failed", timestamp);
      return;
    }

    if (eventType === "error") {
      this.lastEvent = "error";
      this.isError = true;
      let error = event.error;
      if (isDict(error)) {
        error = firstTruthy(error.message, error);
      }
      const message = firstTruthy(error, event.message, "Error");
      if (typeof message === "string") {
        this.lastText = message;
      }
      this.addStep("error", "Error", "failed", message, timestamp);
      return;
    }

    if (eventType === "system") {
      this.lastEvent = subtype ? `system:${subtype}` : "system";
      if (subtype === "init") {
        const detail = firstTruthy(event.model, event.cwd, "");
        this.addStep("system", "Session initialized", "completed", detail, timestamp);
      }
      return;
    }

    if (eventType === "assistant") {
      const message = event.message;
      const content = isDict(message) ? message.content : event.content;
      const blocks = Array.isArray(content) ? content : content !== null && content !== undefined ? [content] : [];
      blocks.forEach((block, position) => {
        if (!isDict(block)) {
          if (typeof block === "string" && block.trim()) {
            this.lastEvent = "assistant:text";
            this.lastText = block;
            this.addStep("text", "Assistant message", "completed", block, timestamp);
          }
          return;
        }
        const blockType = toStr(firstTruthy(block.type, "text"));
        const blockId = toStr(block.id);
        if (blockType === "thinking") {
          const text = firstTruthy(block.thinking, block.text, "");
          this.lastEvent = "assistant:thinking";
          this.addStep("thinking", "Thinking", "completed", text, timestamp);
        } else if (blockType === "tool_use") {
          const toolName = toStr(firstTruthy(block.name, "tool"));
          const toolId = String(
            firstTruthy(block.id, blockId, `claude-tool-${this.stepsTotal}-${position}`),
          );
          const toolInput = block.input;
          const target = toolTarget(toolInput);
          const label = `Tool: ${toolName}${target ? ` (${target})` : ""}`;
          const detail = toolInput;
          let step = this.toolSteps.get(toolId);
          if (!step) {
            step = this.addStep("tool_use", label, "in_progress", detail, timestamp);
            this.toolSteps.set(toolId, step);
            this.toolDetails.set(toolId, clip(formatValue(detail)));
          } else {
            this.updateStep(step, { detail, timestamp });
            step.label = oneLine(label, DETAIL_LIMIT);
          }
          this.lastEvent = "assistant:tool_use";
        } else if (blockType === "text") {
          const text = toStr(block.text);
          this.lastEvent = "assistant:text";
          if (text.trim()) {
            this.lastText = text;
          }
          this.addStep("text", "Assistant message", "completed", text, timestamp);
        } else {
          this.lastEvent = `assistant:${blockType}`;
          this.addStep(blockType, oneLine(toTitleCase(blockType.replace(/_/g, " "))), "completed", block, timestamp);
        }
      });
      return;
    }

    if (eventType === "user") {
      const message = event.message;
      const content = isDict(message) ? message.content : event.content;
      const blocks = Array.isArray(content) ? content : content !== null && content !== undefined ? [content] : [];
      for (const block of blocks) {
        if (!isDict(block) || block.type !== "tool_result") {
          continue;
        }
        const toolUseId = toStr(block.tool_use_id);
        const isError = Boolean(block.is_error);
        const resultText = block.content;
        const status = isError ? "failed" : "completed";
        const step = this.toolSteps.get(toolUseId);
        if (step) {
          const prefix = this.toolDetails.get(toolUseId) ?? "";
          const combined = prefix ? `${prefix} | result: ${formatValue(resultText)}` : resultText;
          this.updateStep(step, { status, detail: combined, timestamp });
        } else {
          this.addStep("tool_result", "Tool result", status, resultText, timestamp);
        }
        this.lastEvent = "user:tool_result";
      }
      return;
    }

    if (
      eventType === "result" ||
      (typeof event.result === "string" && eventType !== "item.started" && eventType !== "item.completed")
    ) {
      this.lastEvent = "result";
      const resultText = event.result;
      if (typeof resultText === "string") {
        this.lastText = resultText;
      }
      this.isError =
        Boolean(event.is_error) ||
        ["error", "error_during_execution", "error_max_turns"].includes(toStr(subtype));
      const status = this.isError ? "failed" : "completed";
      let detail: unknown = typeof resultText === "string" ? resultText : event.error;
      if (!detail) {
        const errors = event.errors;
        detail = errors ? formatValue(errors) : "";
      }
      this.addStep("result", "Result", status, detail, timestamp);
      return;
    }

    if (typeof eventType === "string") {
      this.lastEvent = eventType;
    }
  }

  snapshot(): Snapshot {
    const steps = this.steps.map((step) => ({ ...step }));
    const currentStep = steps.length ? steps[steps.length - 1].label : null;
    return {
      steps,
      steps_total: this.stepsTotal,
      current_step: currentStep,
      session_id: this.sessionId,
      last_event: this.lastEvent,
      last_text: this.lastText,
      is_error: this.isError,
    };
  }
}

/** Parse a complete stdout log, including pretty-printed single JSON results. */
export function parseText(raw: string): Snapshot {
  const tracker = new StreamTracker();
  const stripped = raw.trim();
  if (!stripped) {
    return tracker.snapshot();
  }

  let whole: unknown;
  let parsedWhole = true;
  try {
    whole = JSON.parse(stripped);
  } catch {
    parsedWhole = false;
    for (const line of stripped.split(/\r?\n/)) {
      tracker.feedLine(line);
    }
  }

  if (parsedWhole) {
    if (Array.isArray(whole)) {
      for (const event of whole) {
        if (isDict(event)) {
          tracker.feedEvent(event);
        }
      }
    } else if (isDict(whole)) {
      tracker.feedEvent(whole);
    }
  }

  if (!tracker.sawEvent) {
    tracker.lastText = stripped;
  }
  return tracker.snapshot();
}

interface SnapshotCacheEntry {
  size: number;
  mtimeNs: bigint;
  value: Snapshot;
}

// The side panel polls every couple of seconds and each refresh re-derives a
// snapshot for every known job. Stdout logs can be tens of megabytes, so the
// parsed result is memoized against (size, mtime) while the cheap stat stays
// live. Entries are evicted in insertion order once the bound is reached.
const SNAPSHOT_CACHE = new Map<string, SnapshotCacheEntry>();
const SNAPSHOT_CACHE_LIMIT = 512;

function cloneSnapshot(snapshot: Snapshot): Snapshot {
  return { ...snapshot, steps: snapshot.steps.map((step) => ({ ...step })) };
}

/** Drop memoized snapshots; used by tests and after destructive rewrites. */
export function clearSnapshotCache(): void {
  SNAPSHOT_CACHE.clear();
}

/** Read and parse a job stdout log. The executor hint is accepted for parity. */
export function parseStdout(stdoutPath: string, executor?: string | null): Snapshot {
  void executor;
  const signature = fileStatSig(stdoutPath);
  if (!signature) {
    return new StreamTracker().snapshot();
  }
  const cached = SNAPSHOT_CACHE.get(stdoutPath);
  if (cached && cached.size === signature.size && cached.mtimeNs === signature.mtimeNs) {
    return cloneSnapshot(cached.value);
  }
  let raw: string;
  try {
    raw = fs.readFileSync(stdoutPath, "utf8");
  } catch {
    return new StreamTracker().snapshot();
  }
  const snapshot = parseText(raw);
  if (SNAPSHOT_CACHE.size >= SNAPSHOT_CACHE_LIMIT) {
    const oldest = SNAPSHOT_CACHE.keys().next();
    if (!oldest.done) {
      SNAPSHOT_CACHE.delete(oldest.value);
    }
  }
  SNAPSHOT_CACHE.set(stdoutPath, {
    size: signature.size,
    mtimeNs: signature.mtimeNs,
    value: snapshot,
  });
  return cloneSnapshot(snapshot);
}
