// One transcript row -> one projected trajectory step (labels, spans, tool calls).

import * as path from "node:path";
import type { TrajectoryStep, TrajectoryStepKind, TrajectoryToolCall, TrajectoryUsage } from "../../../shared/contracts/trajectory";
import { AgyStepTiming } from "../agy_timing";
import { Dict, TRAJECTORY_MAX_ACTIVITY_GAP_MS, TRAJECTORY_MAX_CALLS, TrajectoryRowSeed, USAGE_TYPES } from "./types";
import { argValue, asInt, isRecord, iso, parseIsoLocal, rate, snippet, text } from "./helpers";

export function trajectoryStepKind(step: Dict): TrajectoryStepKind {
  if (step.type === "USER_INPUT") return "user";
  if (step.type === "CHECKPOINT") return "compaction";
  if (step.type === "SYSTEM_MESSAGE") return "system";
  if (step.type === "ERROR_MESSAGE") return "error";
  if (step.type === "GENERIC") return step.status === "ERROR" ? "error" : "tool";
  if (step.status === "ERROR") return "error";
  return "assistant";
}

export function trajectoryCallParts(call: Dict): {
  name: string;
  label: string;
  server: string | null;
  tool: string | null;
} {
  const name = text(call.name);
  const args = isRecord(call.args) ? call.args : {};
  if (name === "call_mcp_tool") {
    const server = argValue(args, "ServerName", "server");
    const tool = argValue(args, "ToolName", "tool_name");
    const label = [server, tool].filter(Boolean).join(".") || "MCP 工具";
    return { name, label, server: server || null, tool: tool || null };
  }
  return {
    name,
    label: toolLabel({ tool_calls: [call] }) || name || "工具",
    server: null,
    tool: null,
  };
}

export function trajectoryArgsPreview(call: Dict, limit = 160): string {
  const args = isRecord(call.args) ? call.args : {};
  const name = text(call.name);
  const primary =
    name === "call_mcp_tool"
      ? argValue(args, "Arguments", "arguments")
      : argValue(
          args,
          "CommandLine",
          "command",
          "Path",
          "path",
          "TargetFile",
          "file_path",
          "Query",
          "query",
          "Prompt",
          "prompt",
        );
  const source = primary || (Object.keys(args).length ? JSON.stringify(args) : "");
  return snippet(source, limit);
}

export function trajectoryUsage(step: Dict): TrajectoryUsage | null {
  if (!USAGE_TYPES.has(step.type)) {
    return null;
  }
  const input = Math.max(0, asInt(step.input_tokens));
  const cacheRead = Math.max(0, asInt(step.cache_read_tokens));
  const output = Math.max(0, asInt(step.output_tokens));
  const prompt = input + cacheRead;
  return {
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: output,
    total_prompt_tokens: prompt,
    cache_hit_rate: rate(cacheRead, prompt),
  };
}

export function trajectoryCallId(step: Dict, call: Dict, index: number): string {
  return text(call.call_id) || `s${asInt(step.step_index)}-c${index}`;
}

/** Strip AGY's Created/Completed banner from a tool result payload. */
export function trajectoryResultText(step: Dict): string {
  return text(step.content)
    .replace(
      /^(?:Created At:[^\n]*\nCompleted At:[^\n]*\n)+/,
      "",
    )
    .trim();
}

/**
 * Read the first explicit tool span from a GENERIC payload.
 *
 * AGY writes `Created At` / `Completed At` into the result body. The row's
 * own `created_at` is the start of that span, not its completion, so using
 * it as an end boundary overstates every tool. Some payloads repeat the
 * pair; only the first pair belongs to this call.
 */
export function trajectoryResultSpan(step: Dict): {
  start: Date | null;
  end: Date | null;
} {
  const match =
    /(?:^|\n)Created At:\s*([^\n]+)\nCompleted At:\s*([^\n]+)/.exec(
      text(step.content),
    );
  if (!match) {
    return { start: null, end: null };
  }
  const start = parseIsoLocal(match[1].trim());
  const end = parseIsoLocal(match[2].trim());
  if (start === null || end === null || end.getTime() < start.getTime()) {
    return { start, end: null };
  }
  return { start, end };
}

export function trajectoryToolCallValue(
  step: Dict,
  call: Dict,
  index: number,
  result: Dict | null,
  startedAt: Date | null,
  completedAt: Date | null,
  parentCallId: string | null,
  depth: number,
): TrajectoryToolCall {
  const parts = trajectoryCallParts(call);
  const callId = trajectoryCallId(step, call, index);
  const created =
    startedAt ??
    (result === null ? null : trajectoryResultSpan(result).start) ??
    (step.created_at instanceof Date ? step.created_at : null);
  const ended =
    completedAt ??
    (result === null ? null : trajectoryResultSpan(result).end) ??
    null;
  const rawDuration =
    created !== null && ended !== null
      ? Math.max(0, ended.getTime() - created.getTime())
      : null;
  const duration =
    rawDuration !== null &&
    rawDuration > 0 &&
    rawDuration <= TRAJECTORY_MAX_ACTIVITY_GAP_MS
      ? rawDuration
      : null;
  const subCalls = Array.isArray(call.sub_calls) ? call.sub_calls : [];
  return {
    name: parts.name,
    label: parts.label,
    server: parts.server,
    tool: parts.tool,
    args_preview: trajectoryArgsPreview(call),
    has_detail: true,
    call_id: callId,
    call_index: index,
    parent_call_id: parentCallId,
    depth,
    status: text(result?.status) || text(call.status) || text(step.status),
    result_step_index:
      result !== null && Number.isFinite(asInt(result.step_index, Number.NaN))
        ? asInt(result.step_index)
        : null,
    result_preview:
      result === null
        ? ""
        : text(result.status) === "ERROR"
          ? trajectoryPreview(result, "error")
          : snippet(trajectoryResultText(result), 120),
    // Nested dispatch has no independent start/end pair in AGY; copying the
    // parent span onto it would invent a measurement.
    duration_ms: depth > 0 ? null : duration,
    duration_estimated: depth > 0 ? false : duration !== null,
    subtools: subCalls
      .slice(0, TRAJECTORY_MAX_CALLS)
      .map((sub: Dict, subIndex: number) =>
        trajectoryToolCallValue(
          step,
          sub,
          subIndex,
          null,
          null,
          null,
          callId,
          depth + 1,
        ),
      ),
  };
}

export function trajectoryTools(
  step: Dict,
  results: Dict[] = [],
): TrajectoryToolCall[] {
  const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
  return calls
    .slice(0, TRAJECTORY_MAX_CALLS)
    .map((call: Dict, index: number) =>
      trajectoryToolCallValue(
        step,
        call,
        index,
        results[index] ?? null,
        null,
        null,
        null,
        0,
      ),
    );
}

export function trajectoryStepLabel(step: Dict, kind: TrajectoryStepKind): string {
  if (kind === "user") {
    return trajectoryUserLabel(step);
  }
  if (kind === "compaction") {
    return "上下文压缩";
  }
  if (kind === "system") {
    return "系统消息";
  }
  if (kind === "tool") {
    const content = trajectoryResultText(step) || text(step.content);
    const firstLine = content.split(/\r?\n/).find((line: string) => line.trim());
    return snippet(firstLine || "工具结果", 80);
  }
  if (kind === "error") {
    return snippet(step.error || step.content, 80) || "执行失败";
  }
  const tools = toolLabel(step);
  return tools || snippet(step.content, 80) || step.model || "模型响应";
}

export function trajectoryRowLabel(seed: TrajectoryRowSeed): string {
  if (seed.call === null) {
    return trajectoryStepLabel(seed.source, seed.kind);
  }
  const parts = trajectoryCallParts(seed.call);
  return parts.label || parts.name || "工具";
}

export function trajectoryUserText(step: Dict): string {
  let source = text(step.content)
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/The current local time is:[^\n]*/gi, " ");
  const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(source);
  if (request) {
    source = request[1];
  }
  return source
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function trajectoryUserLabel(step: Dict): string {
  return snippet(trajectoryUserText(step), 80) || "用户输入";
}

export function trajectoryTurnLabel(step: Dict): string {
  return snippet(trajectoryUserText(step), 48) || "用户输入";
}

export function trajectoryPreview(step: Dict, kind: TrajectoryStepKind): string {
  if (kind === "error") {
    return snippet(step.error || step.content || "执行失败", 160);
  }
  if (kind === "tool") {
    const firstLine = (trajectoryResultText(step) || text(step.content))
      .split(/\r?\n/)
      .map((line: string) => line.trim())
      .find(Boolean);
    return snippet(firstLine || "无输出", 120);
  }
  const source = text(step.content) || text(step.thinking);
  return snippet(source, 160);
}

/**
 * Project one ledger row. Message/ledger rows come straight from a
 * transcript row; tool rows are one call each, with the following GENERIC
 * rows bound to calls by index.
 */
export function trajectorySeedStep(
  seed: TrajectoryRowSeed,
  position: number,
  previousBoundary: Date | null,
  parentStepIndex: number | null,
  nativeTiming: AgyStepTiming | null,
): TrajectoryStep {
  const step = seed.source;
  const kind = seed.kind;
  const created = step.created_at instanceof Date ? step.created_at : null;
  const resultSpan =
    seed.result === null
      ? { start: null, end: null }
      : trajectoryResultSpan(seed.result);
  const resultEnd = seed.activityEnd ?? resultSpan.end;
  // AGY's assistant timestamp is when the dispatch was recorded; its route
  // through each tool result gives us the only measurable boundaries.
  const startedAt =
    kind === "tool" && seed.call !== null
      ? seed.activityStart
      : kind === "assistant" || kind === "error"
        ? previousBoundary
        : null;
  const endedAt = kind === "tool" && seed.call !== null ? resultEnd : created;
  const rawDuration =
    startedAt !== null && endedAt !== null
      ? Math.max(0, endedAt.getTime() - startedAt.getTime())
      : null;
  const duration =
    rawDuration !== null &&
    rawDuration > 0 &&
    rawDuration <= TRAJECTORY_MAX_ACTIVITY_GAP_MS
      ? rawDuration
      : null;
  const content = text(step.content);
  const thinking = text(step.thinking);
  const hasTools = Array.isArray(step.tool_calls) && step.tool_calls.length > 0;
  const native =
    kind === "assistant" && seed.call === null ? nativeTiming : null;
  const nativeStart = native?.started_ms ?? null;
  const nativeFirst = native?.first_token_ms ?? null;
  const nativeFinish = native?.finished_ms ?? null;
  const positiveSpan = (start: number | null, end: number | null): number | null =>
    start !== null && end !== null && end > start ? end - start : null;
  // AGY records field 6 as the first output boundary. For a text step that
  // is the first token, so f6-f1 is TTFT and f7-f6 is decode. For a step
  // that dispatches tools, f6 is the dispatch point: f6-f1 covers the whole
  // generation (including reasoning and tool arguments), while f7-f6 is tool
  // time. Tool arguments can be huge (whole files) and are copied rather than
  // decoded at chat speed, so they must not feed the TPS ratio.
  const nativeTtft = hasTools
    ? null
    : positiveSpan(nativeStart, nativeFirst);
  const nativeDecode = hasTools
    ? null
    : positiveSpan(nativeFirst, nativeFinish);
  const nativeModel = hasTools
    ? positiveSpan(nativeStart, nativeFirst)
    : positiveSpan(nativeStart, nativeFinish);
  const nativeTokens = native?.usage?.output_tokens ?? 0;
  const timingNative =
    native !== null && (nativeModel !== null || nativeTtft !== null);
  const calls =
    seed.call === null
      ? []
      : [
          trajectoryToolCallValue(
            step,
            seed.call,
            seed.callIndex ?? 0,
            seed.result,
            startedAt,
            resultEnd,
            seed.parentCallId,
            seed.depth,
          ),
        ];
  const label = trajectoryRowLabel(seed);
  const preview =
    seed.result !== null
      ? snippet(trajectoryResultText(seed.result), 160)
      : seed.call !== null
        ? trajectoryArgsPreview(seed.call)
        : trajectoryPreview(step, kind);
  // Nested calls are only expanded when the transcript explicitly carries
  // them. AGY records no start/end pair for a sub-call, so its parent span
  // must not be copied onto the child as if it were measured.
  return {
    step_index: position,
    kind,
    type: text(step.type),
    source: text(step.source),
    label,
    preview,
    created_at:
      timingNative && nativeStart !== null
        ? iso(new Date(nativeStart)) ?? ""
        : iso(duration !== null ? startedAt : created) ?? "",
    ended_at:
      timingNative && nativeStart !== null && nativeModel !== null
        ? iso(new Date(nativeStart + nativeModel))
        : duration !== null
          ? iso(endedAt)
          : null,
    // AGY only persists a completion timestamp. For a model row, the span to
    // the next row covers inference plus tool dispatch; for an output row it
    // covers the tool itself. The UI must show the estimate marker.
    duration_ms:
      seed.kind === "subtool"
        ? null
        : timingNative && nativeModel !== null
          ? nativeModel
          : duration,
    // Every duration here is inferred from adjacent timestamps, including
    // tool outputs; none of them is a native start/end pair.
    duration_estimated:
      seed.kind === "subtool"
        ? false
        : timingNative && nativeModel !== null
          ? false
          : duration !== null,
    ttft_ms: nativeTtft,
    model_ms: timingNative && nativeModel !== null ? nativeModel : null,
    decode_ms: timingNative ? nativeDecode : null,
    decode_tokens: timingNative && nativeDecode !== null ? nativeTokens : 0,
    timing_native: timingNative,
    model: text(step.model),
    status:
      kind === "error" || (seed.result !== null && text(seed.result.status) === "ERROR")
        ? "ERROR"
        : text(step.status),
    usage: seed.call === null ? trajectoryUsage(step) : null,
    tool_calls: calls,
    text_len: seed.call === null ? content.length : 0,
    thinking_len: thinking.length,
    has_detail: Boolean(
      seed.call !== null || content || thinking || step.error,
    ),
    source_step_index: Number.isFinite(asInt(step.step_index, Number.NaN))
      ? asInt(step.step_index)
      : null,
    parent_step_index: parentStepIndex,
    depth: seed.call === null ? 0 : seed.depth + 1,
    call_id: seed.callId,
    call_index: seed.callIndex,
  };
}

export function toolLabel(step: Dict): string {
  for (const call of step.tool_calls) {
    const name = call.name;
    const args = call.args;
    if (name === "call_mcp_tool") {
      const server = argValue(args, "ServerName", "server");
      const tool = argValue(args, "ToolName", "tool_name");
      if (server || tool) {
        return snippet(`MCP: ${[server, tool].filter(Boolean).join(".")}`, 60);
      }
    }
    if (["read_file", "read", "view_file", "open_file"].includes(name)) {
      const target = argValue(args, "Path", "path", "TargetFile", "file_path");
      if (target) {
        return snippet(`读取: ${path.basename(target)}`, 60);
      }
    }
    if (["write_file", "edit_file", "replace_file_content"].includes(name)) {
      const target = argValue(args, "Path", "path", "TargetFile", "file_path");
      if (target) {
        return snippet(`编辑: ${path.basename(target)}`, 60);
      }
    }
    if (["run_command", "bash", "shell"].includes(name)) {
      const command = argValue(args, "CommandLine", "command", "cmd");
      if (command) {
        return snippet(`运行: ${command}`, 60);
      }
    }
    if (name && !["update_focus", "update_steps", "send_message"].includes(name)) {
      return snippet(name, 60);
    }
  }
  return "";
}

