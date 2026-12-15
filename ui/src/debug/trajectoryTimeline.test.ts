import { test } from "vitest";
import type {
  TrajectoryStep,
  TrajectoryTurn,
} from "./trajectoryContract";
import assert from "node:assert/strict";
import {
  deriveTrajectoryTimeline,
  trajectoryTimelineFocusIndexes,
} from "./trajectoryTimeline";

/// <reference lib="dom" />

(() => {
const BASE = Date.parse("2026-12-01T10:00:00Z");

function step(
  index: number,
  startMs: number,
  durationMs: number | null,
  kind: TrajectoryStep["kind"] = "assistant",
): TrajectoryStep {
  return {
    step_index: index,
    kind,
    type: "PLANNER_RESPONSE",
    source: "MODEL",
    label: `step ${index}`,
    preview: "",
    created_at: new Date(BASE + startMs).toISOString(),
    ended_at: durationMs === null ? null : new Date(BASE + startMs + durationMs).toISOString(),
    duration_ms: durationMs,
    duration_estimated: durationMs !== null,
    ttft_ms: null,
    model_ms: null,
    decode_ms: null,
    decode_tokens: 0,
    timing_native: false,
    model: "",
    status: "DONE",
    usage: null,
    tool_calls: [],
    text_len: 0,
    thinking_len: 0,
    has_detail: false,
    source_step_index: null,
    parent_step_index: null,
    depth: 0,
    call_id: null,
    call_index: null,
  };
}

function turn(turnNumber: number, steps: TrajectoryStep[]): TrajectoryTurn {
  return {
    id: `turn-${turnNumber}`,
    turn_number: turnNumber,
    kind: "turn",
    label: "",
    started_at: steps[0]?.created_at ?? "",
    ended_at: steps.at(-1)?.ended_at ?? "",
    steps,
    usage: {
      input_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      total_prompt_tokens: 0,
      cache_hit_rate: 0,
    },
    llm_ms: 0,
    tool_ms: 0,
    step_count: steps.length,
    wall_ms: null,
  };
}

test("sequence mode lays every record out at equal width", () => {
  const turns = [turn(1, [step(0, 0, 1_000), step(1, 60_000, 4_000), step(2, 120_000, 500)])];
  const model = deriveTrajectoryTimeline(turns, "sequence");
  assert.ok(model);
  assert.deepEqual(
    model.spans.map((span) => [span.start, span.end]),
    [
      [0, 1],
      [1, 2],
      [2, 3],
    ],
  );
  assert.equal(model.end, 3);
});

test("duration mode removes idle gaps but keeps recorded widths", () => {
  const turns = [turn(1, [step(0, 0, 1_000), step(1, 60_000, 4_000)])];
  const model = deriveTrajectoryTimeline(turns, "duration");
  assert.ok(model);
  assert.equal(model.end - model.start, 5_000);
  assert.equal(model.spans[1].start - model.start, 1_000);
  assert.equal(model.spans[1].end - model.start, 5_000);
});

test("actual mode keeps the full wall-clock axis", () => {
  const turns = [turn(1, [step(0, 0, 1_000), step(1, 60_000, 4_000)])];
  const model = deriveTrajectoryTimeline(turns, "actual");
  assert.ok(model);
  assert.equal(model.start, BASE);
  assert.equal(model.end - model.start, 64_000);
  assert.equal(model.spans[1].start - model.start, 60_000);
});

test("time mode collapses records to zero-width points without moving them", () => {
  const turns = [turn(1, [step(0, 0, 1_000), step(1, 60_000, 4_000)])];
  const model = deriveTrajectoryTimeline(turns, "time");
  assert.ok(model);
  for (const span of model.spans) assert.equal(span.start, span.end);
  assert.equal(model.spans[1].start - model.start, 60_000);
});

test("overlapping spans never double-count an idle gap", () => {
  const turns = [
    turn(1, [step(0, 0, 10_000, "assistant"), step(1, 1_000, 2_000, "tool")]),
    turn(2, [step(2, 30_000, 1_000, "tool")]),
  ];
  const model = deriveTrajectoryTimeline(turns, "duration");
  assert.ok(model);
  assert.equal(model.spans[1].start - model.start, 1_000);
  // The assistant span covers 0–10s, so the tool at 30s loses exactly the
  // 20s gap after it; the 1–3s tool nested inside that window subtracts nothing.
  assert.equal(model.spans[2].start - model.start, 10_000);
  assert.equal(model.end - model.start, 11_000);
});

test("records without a parseable timestamp are skipped", () => {
  const undated = step(1, 0, 1_000);
  undated.created_at = "";
  const turns = [turn(1, [step(0, 0, 1_000), undated])];
  const model = deriveTrajectoryTimeline(turns, "duration");
  assert.ok(model);
  assert.equal(model.spans.length, 1);
});

test("empty turns produce no timeline", () => {
  assert.equal(deriveTrajectoryTimeline([], "duration"), null);
  assert.equal(deriveTrajectoryTimeline([turn(1, [])], "sequence"), null);
});

test("focus indexes include every span overlapping the dragged interval", () => {
  const turns = [
    turn(1, [step(0, 0, 1_000), step(1, 60_000, 4_000), step(2, 120_000, 500)]),
  ];
  const model = deriveTrajectoryTimeline(turns, "duration");
  assert.ok(model);
  const second = model.spans[1];
  const exact = trajectoryTimelineFocusIndexes(
    turns,
    { start: second.start + 1, end: second.end - 1 },
    "duration",
  );
  assert.deepEqual([...exact].sort((a, b) => a - b), [1]);
  const spanning = trajectoryTimelineFocusIndexes(
    turns,
    { start: model.start, end: model.end },
    "duration",
  );
  assert.deepEqual([...spanning].sort((a, b) => a - b), [0, 1, 2]);
});

test("focus indexes respect the active projection", () => {
  const turns = [turn(1, [step(0, 0, 1_000), step(1, 60_000, 4_000)])];
  const sequence = deriveTrajectoryTimeline(turns, "sequence");
  assert.ok(sequence);
  // In equal-width mode the second record occupies [1, 2), not 60s of wall time.
  const focused = trajectoryTimelineFocusIndexes(
    turns,
    { start: 1.5, end: 1.5 },
    "sequence",
  );
  assert.deepEqual([...focused], [1]);
});
})();
