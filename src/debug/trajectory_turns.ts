// Group transcript rows into DSH-shaped turns, preserving compaction boundaries.

import type {
  TrajectoryStep,
  TrajectoryStepKind,
  TrajectoryTurn,
} from "../../shared/contracts/trajectory";
import { Dict } from "../cockpit/context/types";
import { asInt, rate } from "../cockpit/context/helpers";
import type { AgyTimingTable } from "./agy_timing";
import {
  TRAJECTORY_MAX_CALLS,
  type TrajectoryRowSeed,
  trajectoryCallId,
  trajectoryResultSpan,
  trajectorySeedStep,
  trajectoryStepKind,
  trajectoryTurnLabel,
} from "./trajectory_rows";
import { addUsage, emptyUsage } from "./trajectory_stats";

/**
 * Flatten transcript rows into DSH-shaped cells.
 *
 * AGY records an assistant row with `tool_calls`, then one `GENERIC` row per
 * dispatched call. DSH renders one tool row per call, so bind those results
 * by index and drop the now-consumed result rows. A nested dispatch is only
 * emitted when the transcript itself carries `sub_calls`; no call hierarchy
 * is invented for ordinary tools.
 */
export function trajectorySeeds(steps: Dict[]): TrajectoryRowSeed[] {
  const seeds: TrajectoryRowSeed[] = [];
  let index = 0;
  const makeSeed = (
    kind: TrajectoryStepKind,
    source: Dict,
    sourceIndex: number,
    options: {
      call?: Dict | null;
      callIndex?: number | null;
      result?: Dict | null;
      callId?: string | null;
      parentCallId?: string | null;
      depth?: number;
      parent?: TrajectoryRowSeed | null;
      activityStart?: Date | null;
      activityEnd?: Date | null;
    } = {},
  ): TrajectoryRowSeed => ({
    kind,
    source,
    sourceIndex,
    call: options.call ?? null,
    callIndex: options.callIndex ?? null,
    result: options.result ?? null,
    activityStart: options.activityStart ?? null,
    activityEnd: options.activityEnd ?? null,
    callId: options.callId ?? null,
    parentCallId: options.parentCallId ?? null,
    depth: options.depth ?? 0,
    parent: options.parent ?? null,
  });
  while (index < steps.length) {
    const step = steps[index];
    const kind = trajectoryStepKind(step);
    if (kind !== "assistant") {
      seeds.push(makeSeed(kind, step, index));
      index += 1;
      continue;
    }

    seeds.push(makeSeed(kind, step, index));
    const assistantSeed = seeds[seeds.length - 1];

    let cursor = index + 1;
    const results: Dict[] = [];
    while (cursor < steps.length && steps[cursor].type === "GENERIC") {
      results.push(steps[cursor]);
      cursor += 1;
    }
    const calls = (Array.isArray(step.tool_calls) ? step.tool_calls : []).slice(
      0,
      TRAJECTORY_MAX_CALLS,
    );
    // Results are persisted in dispatch order. Prefer each result's own
    // explicit span; only fall back to the previous boundary when AGY did
    // not record one.
    let previousResult = step.created_at instanceof Date ? step.created_at : null;
    calls.forEach((call: Dict, callIndex: number) => {
      const result = results[callIndex] ?? null;
      const span =
        result === null
          ? { start: null, end: null }
          : trajectoryResultSpan(result);
      const activityStart = span.start ?? previousResult;
      const callId = trajectoryCallId(step, call, callIndex);
      const seed = makeSeed("tool", step, index, {
        call,
        callIndex,
        result,
        callId,
        parent: assistantSeed,
        activityStart,
        activityEnd: span.end,
      });
      seeds.push(seed);
      const subCalls = Array.isArray(call.sub_calls) ? call.sub_calls : [];
      subCalls.slice(0, TRAJECTORY_MAX_CALLS).forEach((sub: Dict, subIndex: number) => {
        seeds.push(
          makeSeed("subtool", step, index, {
            call: sub,
            callIndex: subIndex,
            callId: trajectoryCallId(step, sub, subIndex),
            parentCallId: callId,
            depth: 1,
            parent: seed,
          }),
        );
      });
      if (span.end !== null) {
        previousResult = span.end;
      }
    });
    // A call-less assistant dispatch can still leave results (for example a
    // host-side action). Keep them visible instead of silently dropping them.
    for (let extra = calls.length; extra < results.length; extra += 1) {
      seeds.push(
        makeSeed(
          trajectoryStepKind(results[extra]),
          results[extra],
          cursor - results.length + extra,
        ),
      );
    }
    index = cursor;
  }
  return seeds;
}

/**
 * Group AGY transcript rows into DSH-shaped turns.
 *
 * AGY writes a `USER_INPUT` row, then one `PLANNER_RESPONSE` per model step.
 * The `GENERIC` rows that follow a planner step are tool results, so they
 * belong to that step's turn rather than opening a new one. A `CHECKPOINT`
 * is a compaction boundary: rows before it stay in the ledger, but only rows
 * from the checkpoint onward sit in the live context window.
 */
export function trajectoryTurns(
  steps: Dict[],
  timing: AgyTimingTable | null,
): TrajectoryTurn[] {
  const turns: TrajectoryTurn[] = [];
  const seeds = trajectorySeeds(steps);
  const parentIndexes = new Map<TrajectoryRowSeed, number>();
  const stepObjects: TrajectoryStep[] = [];
  const seedByObject = new Map<TrajectoryStep, TrajectoryRowSeed>();
  let previousBoundary: Date | null = null;
  for (const [projected, seed] of seeds.entries()) {
    const parent =
      seed.parent === null ? null : parentIndexes.get(seed.parent) ?? null;
    const sourceIndex = asInt(seed.source.step_index, Number.NaN);
    const nativeTiming =
      timing !== null && Number.isFinite(sourceIndex)
        ? timing.steps.get(sourceIndex) ?? null
        : null;
    const step = trajectorySeedStep(
      seed,
      projected,
      previousBoundary,
      parent,
      nativeTiming,
    );
    parentIndexes.set(seed, step.step_index);
    stepObjects.push(step);
    seedByObject.set(step, seed);
    const resultEnd =
      seed.activityEnd ??
      (seed.result === null
        ? null
        : trajectoryResultSpan(seed.result).end);
    const sourceCreated =
      seed.source.created_at instanceof Date ? seed.source.created_at : null;
    // A nested row is a structural child of the parent call, not another
    // transcript event; advancing to its source timestamp would rewind the
    // shared boundary to the assistant dispatch time.
    if (seed.kind !== "subtool") {
      if (seed.kind === "tool" && seed.call !== null) {
        if (resultEnd !== null) previousBoundary = resultEnd;
      } else if (seed.kind === "tool") {
        if (sourceCreated !== null) previousBoundary = sourceCreated;
      } else if (sourceCreated !== null) {
        previousBoundary = sourceCreated;
      }
    }
  }
  let current: TrajectoryTurn | null = null;
  let turnNumber = 0;
  let pendingLabel = "";

  const openTurn = (label: string, kind: "turn" | "between", at: string): TrajectoryTurn => {
    turnNumber = kind === "turn" ? turnNumber + 1 : turnNumber;
    const turn: TrajectoryTurn = {
      id: kind === "turn" ? `turn-${turnNumber}` : `between-${turnNumber || 0}-${turns.length}`,
      turn_number: turnNumber,
      kind,
      label,
      started_at: at,
      ended_at: at,
      steps: [],
      usage: emptyUsage(),
      llm_ms: 0,
      tool_ms: 0,
      step_count: 0,
      wall_ms: null,
    };
    turns.push(turn);
    return turn;
  };

  const stepEnd = (step: TrajectoryStep): string =>
    step.ended_at || step.created_at;

  stepObjects.forEach((step) => {
    const kind = step.kind;
    if (kind === "compaction") {
      // DSH records compaction as a contribution inside the turn, not as a
      // new turn. Keep the same shape: it is a visible boundary row, and the
      // turn's token totals still describe the whole turn.
      if (current === null) {
        current = openTurn("上下文压缩", "between", step.created_at);
      }
      current.steps.push(step);
      current.ended_at = stepEnd(step) || current.started_at;
      current.step_count = current.steps.length;
      return;
    }

    if (kind === "user") {
      pendingLabel =
        trajectoryTurnLabel(
          seedByObject.get(step)?.source ?? {},
        ) || "用户输入";
      current = openTurn(pendingLabel, "turn", step.created_at);
      current.steps.push(step);
      current.ended_at = step.created_at || current.started_at;
      current.step_count = current.steps.length;
      return;
    }

    if (kind === "assistant") {
      if (current === null) {
        current = openTurn(pendingLabel || "模型调用", "turn", step.created_at);
      }
      current.steps.push(step);
      const seed = seedByObject.get(step);
      if (seed) {
        addUsage(current.usage, seed.source);
      }
      current.ended_at = stepEnd(step) || current.ended_at;
      current.step_count = current.steps.length;
      return;
    }

    if (current === null) {
      current = openTurn(kind === "system" ? "系统消息" : "工具输出", "between", step.created_at);
    }
    current.steps.push(step);
    current.ended_at = stepEnd(step) || current.ended_at;
    current.step_count = current.steps.length;
  });

  for (const turn of turns) {
    const startedMs = Date.parse(turn.started_at);
    const endedMs = Date.parse(turn.ended_at);
    turn.wall_ms =
      Number.isFinite(startedMs) && Number.isFinite(endedMs)
        ? Math.max(0, endedMs - startedMs)
        : null;
    turn.usage.cache_hit_rate = rate(
      turn.usage.cache_read_tokens,
      turn.usage.total_prompt_tokens,
    );
    for (const step of turn.steps) {
      if (step.kind === "assistant") {
        turn.llm_ms += step.model_ms ?? step.duration_ms ?? 0;
      } else if (
        (step.kind === "tool" || step.kind === "subtool" || step.kind === "error") &&
        step.duration_ms !== null
      ) {
        turn.tool_ms += step.duration_ms;
      }
    }
  }
  return turns;
}
