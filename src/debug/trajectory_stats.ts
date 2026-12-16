// Whole-conversation trajectory statistics and per-step detail aggregation.

import type {
  TrajectoryStats,
  TrajectoryStep,
  TrajectoryStepStat,
  TrajectoryTurn,
  TrajectoryTurnStat,
  TrajectoryUsage,
} from "../../shared/contracts/trajectory";
import { roundHalfEven } from "../shared/utils";
import { Dict } from "../cockpit/context/types";
import { rate } from "../cockpit/context/helpers";
import { trajectoryUsage } from "./trajectory_rows";

export function emptyUsage(): TrajectoryUsage {
  return {
    input_tokens: 0,
    cache_read_tokens: 0,
    output_tokens: 0,
    total_prompt_tokens: 0,
    cache_hit_rate: 0,
  };
}

export function addUsage(total: TrajectoryUsage, step: Dict): void {
  const usage = trajectoryUsage(step);
  if (usage === null) {
    return;
  }
  total.input_tokens += usage.input_tokens;
  total.cache_read_tokens += usage.cache_read_tokens;
  total.output_tokens += usage.output_tokens;
  total.total_prompt_tokens += usage.total_prompt_tokens;
}

export function trajectoryStepDetail(
  turn: TrajectoryTurn,
  step: TrajectoryStep,
): TrajectoryStepStat {
  const usage = step.usage;
  const directCalls = turn.steps.filter(
    (entry) =>
      entry.kind === "tool" &&
      entry.parent_step_index === step.step_index,
  );
  const toolCounts = new Map<string, number>();
  for (const call of directCalls) {
    const name = call.tool_calls[0]?.label || call.label;
    toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1);
  }
  const isModel = step.kind === "assistant";
  const modelMs = isModel ? step.model_ms ?? step.duration_ms : null;
  const output = usage?.output_tokens ?? 0;
  const decodeMs = isModel ? step.decode_ms : null;
  const decodeTokens = isModel ? step.decode_tokens : 0;
  const toolMs =
    step.kind === "tool" || step.kind === "error" ? step.duration_ms : null;
  return {
    step_index: step.step_index,
    kind: step.kind,
    label: step.label,
    detail: step.preview,
    status: step.status,
    model: step.model,
    started_at: step.created_at,
    context_tokens: usage?.total_prompt_tokens ?? 0,
    output_tokens: output,
    cache_read_tokens: usage?.cache_read_tokens ?? 0,
    cache_hit_rate: usage?.cache_hit_rate ?? 0,
    ttft_ms: isModel ? step.ttft_ms : null,
    model_ms: modelMs,
    decode_ms: decodeMs,
    decode_tokens: decodeTokens,
    tps:
      decodeMs !== null && decodeMs >= 20 && decodeTokens > 0
        ? roundHalfEven((decodeTokens / decodeMs) * 1000, 1)
        : null,
    timing_native: step.timing_native,
    tool_ms: toolMs,
    wall_ms: step.duration_ms,
    tool_calls: [...toolCounts.entries()].map(([name, count]) => ({ name, count })),
    tool_errors: directCalls.filter(
      (call) => (call.tool_calls[0]?.status ?? "").toUpperCase() === "ERROR",
    ).length,
    tool_pending: directCalls.filter(
      (call) => (call.tool_calls[0]?.result_step_index ?? null) === null,
    ).length,
  };
}

export function trajectoryStats(turns: TrajectoryTurn[]): TrajectoryStats {
  const totals = emptyUsage();
  const byKind: Record<string, number> = {};
  const byTurn: TrajectoryTurnStat[] = [];
  let steps = 0;
  let llmMs = 0;
  let toolMs = 0;
  let decodeMs = 0;
  let decodeTokens = 0;
  let ttftMs = 0;
  let ttftSteps = 0;
  let nativeTiming = false;
  let countedTurns = 0;

  for (const turn of turns) {
    if (turn.kind === "turn") {
      countedTurns += 1;
    }
    for (const step of turn.steps) {
      // DSH counts closed agent-loop steps. AGY's model step is
      // PLANNER_RESPONSE; GENERIC rows are tool output belonging to it.
      if (step.kind === "assistant") {
        steps += 1;
        if (step.timing_native) {
          nativeTiming = true;
        }
      }
      byKind[step.kind] = (byKind[step.kind] ?? 0) + 1;
    }
    const startedMs =
      turn.started_at && Number.isFinite(Date.parse(turn.started_at))
        ? Date.parse(turn.started_at)
        : null;
    const endedMs =
      turn.ended_at && Number.isFinite(Date.parse(turn.ended_at))
        ? Date.parse(turn.ended_at)
        : null;
    const turnWall =
      startedMs !== null && endedMs !== null
        ? Math.max(0, endedMs - startedMs)
        : null;
    totals.input_tokens += turn.usage.input_tokens;
    totals.cache_read_tokens += turn.usage.cache_read_tokens;
    totals.output_tokens += turn.usage.output_tokens;
    totals.total_prompt_tokens += turn.usage.total_prompt_tokens;
    llmMs += turn.llm_ms;
    toolMs += turn.tool_ms;

    const modelSteps = turn.steps.filter(
      (step) => step.kind === "assistant" && step.usage !== null,
    );
    const turnDecodeMs = modelSteps.reduce(
      (sum, step) =>
        step.decode_ms !== null && step.decode_ms >= 20
          ? sum + step.decode_ms
          : sum,
      0,
    );
    const turnDecodeTokens = modelSteps.reduce(
      (sum, step) =>
        step.decode_ms !== null && step.decode_ms >= 20
          ? sum + step.decode_tokens
          : sum,
      0,
    );
    const turnTtftMs = modelSteps.reduce(
      (sum, step) => sum + (step.ttft_ms ?? 0),
      0,
    );
    const turnTtftSteps = modelSteps.filter(
      (step) => step.ttft_ms !== null,
    ).length;
    decodeMs += turnDecodeMs;
    decodeTokens += turnDecodeTokens;
    ttftMs += turnTtftMs;
    ttftSteps += turnTtftSteps;
    const directCalls = turn.steps.filter(
      (step) => step.kind === "tool" || step.kind === "subtool",
    );
    const toolCounts = new Map<string, number>();
    for (const call of directCalls) {
      const name = call.tool_calls[0]?.label || call.label || "工具";
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1);
    }
    const visibleContext = modelSteps.reduce(
      (last, step) => step.usage?.total_prompt_tokens ?? last,
      0,
    );

    byTurn.push({
      turn_number: turn.turn_number,
      kind: turn.kind,
      label: turn.label,
      started_at: turn.started_at,
      ended_at: turn.ended_at,
      wall_ms: turnWall,
      steps: turn.steps.length,
      context_tokens: visibleContext,
      context_cumulative_tokens: turn.usage.total_prompt_tokens,
      input_tokens: turn.usage.input_tokens,
      cache_read_tokens: turn.usage.cache_read_tokens,
      output_tokens: turn.usage.output_tokens,
      total_prompt_tokens: turn.usage.total_prompt_tokens,
      cache_hit_rate: turn.usage.cache_hit_rate,
      llm_ms: turn.llm_ms,
      tool_ms: turn.tool_ms,
      ttft_ms: turnTtftSteps > 0 ? turnTtftMs : null,
      ttft_steps: turnTtftSteps,
      decode_ms: turnDecodeMs > 0 ? turnDecodeMs : null,
      decode_tokens: turnDecodeTokens,
      tps:
        turnDecodeMs > 0 && turnDecodeTokens > 0
          ? roundHalfEven((turnDecodeTokens / turnDecodeMs) * 1000, 1)
          : null,
      tool_calls: [...toolCounts.entries()].map(([name, count]) => ({ name, count })),
      tool_errors: directCalls.filter(
        (call) => (call.tool_calls[0]?.status ?? "").toUpperCase() === "ERROR",
      ).length,
      events: turn.steps
        .filter(
          (step) =>
            step.kind === "compaction" ||
            step.kind === "system" ||
            step.kind === "error",
        )
        .map((step) => trajectoryStepDetail(turn, step)),
      step_details: turn.steps
        .filter((step) => step.kind === "assistant")
        .map((step) => trajectoryStepDetail(turn, step)),
    });
  }

  totals.cache_hit_rate = rate(totals.cache_read_tokens, totals.total_prompt_tokens);
  return {
    turns: countedTurns,
    steps,
    llm_ms: llmMs,
    tool_ms: toolMs,
    ttft_ms: ttftSteps > 0 ? ttftMs : null,
    ttft_steps: ttftSteps,
    decode_ms: decodeMs > 0 ? decodeMs : null,
    decode_tokens: decodeTokens,
    input_tokens: totals.input_tokens,
    cache_read_tokens: totals.cache_read_tokens,
    output_tokens: totals.output_tokens,
    total_prompt_tokens: totals.total_prompt_tokens,
    cache_hit_rate: totals.cache_hit_rate,
    estimated: !nativeTiming,
    by_kind: byKind,
    by_turn: byTurn,
  };
}
