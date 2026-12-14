/**
 * Timeline projections for the trajectory overview.
 *
 * The modes share one projection contract: `sequence` lays records out by order,
 * `duration` draws real block widths while removing idle gaps, `time` places
 * zero-width points on the complete wall-clock axis, and `actual` draws real
 * block widths on that same uncompressed axis.
 */

import type {
  TrajectoryExecutor,
  TrajectoryStep,
  TrajectoryTurn,
} from "./trajectoryContract";

export type TimelineMode = "sequence" | "duration" | "time" | "actual";

export interface TimelineSpan {
  /** Position in the conversation-wide record order. */
  index: number;
  /** Projected start in the active timeline domain. */
  start: number;
  /** Projected end in the active timeline domain. */
  end: number;
  kind: TrajectoryStep["kind"] | "executor";
  lane: number;
  label: string;
  isError: boolean;
  /** Recorded wall-clock start, kept for tooltips. */
  startedAt: number;
  /** Recorded duration; zero when the transcript has no span. */
  durationMs: number;
  estimated: boolean;
  /** Present on the fourth-lane subagent span. */
  executorJobId?: string;
}

export interface TimelineTurnBoundary {
  turn: number;
  time: number;
}

export interface TimelineModel {
  start: number;
  end: number;
  spans: TimelineSpan[];
  turnBoundaries: TimelineTurnBoundary[];
}

interface TimedSpan extends TimelineSpan {
  /** Unprojected start used by the idle-removal pass. */
  rawStart: number;
}

function laneFor(kind: TrajectoryStep["kind"] | "executor"): number {
  if (kind === "executor") return 3;
  if (kind === "tool" || kind === "subtool") return 2;
  if (kind === "assistant" || kind === "compaction") return 1;
  return 0;
}

function finite(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

/**
 * Project every timed record into a stable three-lane timeline.
 *
 * Idle gaps are only removed where the next record starts after every earlier
 * record has already ended, so overlapping spans never double-count a gap.
 * This is a direct port of DSH's `deriveTimedTimeline`.
 */
export function deriveTrajectoryTimeline(
  turns: readonly TrajectoryTurn[],
  mode: TimelineMode = "sequence",
  executors: readonly TrajectoryExecutor[] = [],
): TimelineModel | null {
  if (mode !== "sequence") {
    return deriveTimedTimeline(
      turns,
      mode === "duration" || mode === "actual",
      mode === "duration",
      executors,
    );
  }

  const spans: TimelineSpan[] = [];
  const turnBoundaries: TimelineTurnBoundary[] = [];
  for (const turn of turns) {
    if (turn.steps.length === 0) continue;
    if (turn.kind === "turn") {
      turnBoundaries.push({ turn: turn.turn_number, time: spans.length });
    }
    for (const step of turn.steps) {
      spans.push({
        index: spans.length,
        start: spans.length,
        end: spans.length + 1,
        kind: step.kind,
        lane: laneFor(step.kind),
        label: step.label,
        isError: step.kind === "error",
        startedAt: Date.parse(step.created_at),
        durationMs: step.duration_ms ?? 0,
        estimated: step.duration_estimated,
      });
    }
  }
  for (const executor of [...executors].sort(
    (left, right) => Date.parse(left.created_at) - Date.parse(right.created_at),
  )) {
    spans.push({
      index: spans.length,
      start: spans.length,
      end: spans.length + 1,
      kind: "executor",
      lane: 3,
      label: executor.title || executor.job_id,
      isError: false,
      startedAt: Date.parse(executor.created_at),
      durationMs: executor.duration_ms ?? 0,
      estimated: false,
      executorJobId: executor.job_id,
    });
  }
  if (spans.length === 0) return null;
  return { start: 0, end: spans.length, spans, turnBoundaries };
}

function deriveTimedTimeline(
  turns: readonly TrajectoryTurn[],
  actualDuration: boolean,
  compressIdle: boolean,
  executors: readonly TrajectoryExecutor[],
): TimelineModel | null {
  const timedTurns = turns.flatMap((turn) => {
    const rawSpans = turn.steps.flatMap((step): TimedSpan[] => {
      const startedAt = Date.parse(step.created_at);
      if (!Number.isFinite(startedAt)) return [];
      const durationMs = finite(step.duration_ms) ? Math.max(0, step.duration_ms) : 0;
      return [{
        index: 0,
        start: startedAt,
        end: startedAt + durationMs,
        rawStart: startedAt,
        kind: step.kind,
        lane: laneFor(step.kind),
        label: step.label,
        isError: step.kind === "error",
        startedAt,
        durationMs,
        estimated: step.duration_estimated,
      }];
    });
    return rawSpans.length === 0 ? [] : [{ turn, rawSpans }];
  });
  const executorSpans: TimedSpan[] = executors.flatMap((executor): TimedSpan[] => {
    const startedAt = Date.parse(executor.created_at);
    if (!Number.isFinite(startedAt)) return [];
    const durationMs =
      executor.duration_ms !== null && Number.isFinite(executor.duration_ms)
        ? Math.max(0, executor.duration_ms)
        : 0;
    return [{
      index: 0,
      start: startedAt,
      end: startedAt + durationMs,
      rawStart: startedAt,
      kind: "executor",
      lane: 3,
      label: executor.title || executor.job_id,
      isError: false,
      startedAt,
      durationMs,
      estimated: false,
      executorJobId: executor.job_id,
    }];
  });
  const rawSpans = [...timedTurns.flatMap((entry) => entry.rawSpans), ...executorSpans];
  if (rawSpans.length === 0) return null;

  const removedIdleBySpan = new Map<TimedSpan, number>();
  let removedIdle = 0;
  let coveredUntil: number | null = null;
  for (const span of [...rawSpans].sort(
    (left, right) => left.start - right.start || left.end - right.end,
  )) {
    if (compressIdle && coveredUntil !== null && span.start > coveredUntil) {
      removedIdle += span.start - coveredUntil;
    }
    removedIdleBySpan.set(span, removedIdle);
    coveredUntil = coveredUntil === null ? span.end : Math.max(coveredUntil, span.end);
  }

  const spans: TimelineSpan[] = [];
  const turnBoundaries: TimelineTurnBoundary[] = [];
  let position = 0;
  for (const { turn, rawSpans: turnSpans } of timedTurns) {
    const projected = turnSpans.map((span): TimelineSpan => {
      const offset = removedIdleBySpan.get(span) ?? 0;
      return {
        ...span,
        index: position++,
        start: span.start - offset,
        end: (actualDuration ? span.end : span.start) - offset,
      };
    });
    spans.push(...projected);
    if (turn.kind === "turn" && projected.length > 0) {
      turnBoundaries.push({
        turn: turn.turn_number,
        time: Math.min(...projected.map((span) => span.start)),
      });
    }
  }
  for (const span of executorSpans) {
    const offset = removedIdleBySpan.get(span) ?? 0;
    spans.push({
      ...span,
      index: position++,
      start: span.start - offset,
      end: (actualDuration ? span.end : span.start) - offset,
    });
  }

  return {
    start: Math.min(...spans.map((span) => span.start)),
    end: Math.max(...spans.map((span) => span.end)),
    spans,
    turnBoundaries,
  };
}

/**
 * Record indexes active anywhere inside an inclusive interval of the active
 * projection. Used to dim the ledger down to what a timeline drag selected.
 */
export function trajectoryTimelineFocusIndexes(
  turns: readonly TrajectoryTurn[],
  range: { start: number; end: number },
  mode: TimelineMode = "sequence",
): ReadonlySet<number> {
  const model = deriveTrajectoryTimeline(turns, mode);
  return new Set(
    (model?.spans ?? [])
      .filter((span) => span.start <= range.end && span.end >= range.start)
      .map((span) => span.index),
  );
}
