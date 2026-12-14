// Optional cold-start timing diagnostics for the Context Monitor.
//
// Disabled by default: with `BRAWN_PROFILE_TIMING` unset (or anything other
// than `1`) every helper below returns immediately and never calls
// `performance.now()`, so the instrumentation is effectively free. When enabled,
// one structured JSON line per top-level snapshot call is written to stderr:
//
//   {"event":"context_monitor_timing","surface":"snapshot","total_ms":12.3,
//    "stages":{"scan_jobs":0.4,"scan_conversations":8.1,...}}
//
// The log never reaches a returned payload or the normal plugin logs.
//
// Stages are attributed by *self time*: `measureTiming` spans nest (a scan can
// time its own SQLite read), and a parent stage only owns the time not spent in
// a direct child. Stage values are therefore mutually exclusive and add up to
// the measured total instead of double-charging nested work to both spans.

import { performance } from "node:perf_hooks";

const PROFILE_ENV = "BRAWN_PROFILE_TIMING";

interface TimingSpan {
  /** Stage name this span is charged to. */
  stage: string;
  started: number;
  /** Total elapsed of direct children, subtracted to yield self time. */
  childMs: number;
}

interface TimingRun {
  surface: string;
  started: number;
  stages: Map<string, number>;
  previous: TimingRun | null;
  /** Currently open spans; the last entry is the innermost active span. */
  spans: TimingSpan[];
}

let activeRun: TimingRun | null = null;

function profilingEnabled(): boolean {
  return process.env[PROFILE_ENV] === "1";
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function addStage(run: TimingRun, stage: string, elapsedMs: number): void {
  run.stages.set(stage, (run.stages.get(stage) ?? 0) + elapsedMs);
}

/** Close a span at `now`, charging only its self time to its stage. */
function closeSpan(run: TimingRun, span: TimingSpan, now: number): void {
  const index = run.spans.lastIndexOf(span);
  if (index >= 0) {
    run.spans.splice(index, 1);
  }
  const elapsed = Math.max(0, now - span.started);
  // The parent (if any) spent `elapsed` inside this span; the stage itself only
  // owns whatever its own children did not already account for.
  const parent = run.spans.length > 0 ? run.spans[run.spans.length - 1] : null;
  if (parent) {
    parent.childMs += elapsed;
  }
  addStage(run, span.stage, Math.max(0, elapsed - span.childMs));
}

/**
 * Start a profiling scope, or return `null` when profiling is disabled.
 * The previous scope is restored by {@link finishTiming}.
 */
export function beginTiming(surface: string): TimingRun | null {
  if (!profilingEnabled()) {
    return null;
  }
  const previous = activeRun;
  const run: TimingRun = {
    surface,
    started: performance.now(),
    stages: new Map(),
    previous,
    spans: [],
  };
  activeRun = run;
  return run;
}

/** Finish a scope and emit its single JSON line when profiling was enabled. */
export function finishTiming(run: TimingRun | null): void {
  if (run === null) {
    return;
  }
  const finished = performance.now();
  // Defensive: a scope that unwound without closing every span still gets its
  // work attributed instead of silently dropping the measurement.
  while (run.spans.length > 0) {
    closeSpan(run, run.spans[run.spans.length - 1], finished);
  }
  const totalMs = Math.max(0, finished - run.started);
  if (activeRun === run) {
    activeRun = run.previous;
  }
  const stages: Record<string, number> = {};
  for (const [stage, elapsed] of run.stages) {
    stages[stage] = roundMs(elapsed);
  }
  const payload = {
    event: "context_monitor_timing",
    surface: run.surface,
    total_ms: roundMs(totalMs),
    stages,
  };
  try {
    process.stderr.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // Diagnostics must never break a snapshot.
  }
}

/**
 * Time a synchronous operation into the active scope. When profiling is
 * disabled this is a plain call with no clock reads.
 *
 * Nested calls are supported: each span subtracts its direct children's elapsed
 * time so repeated/nested stage names are never double-counted.
 */
export function measureTiming<T>(stage: string, fn: () => T): T {
  const run = activeRun;
  if (run === null) {
    return fn();
  }
  const span: TimingSpan = {
    stage,
    started: performance.now(),
    childMs: 0,
  };
  run.spans.push(span);
  try {
    return fn();
  } finally {
    closeSpan(run, span, performance.now());
  }
}
