import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { ContextMonitor } from "./monitor";
import {
  beginTiming,
  finishTiming,
  measureTiming,
} from "./timing";
import { rmWithRetry } from "../../shared/utils";
// Co-located unit tests for the Context Monitor timing diagnostics.
//
// Covers the three properties the instrumentation must keep:
//   1. disabled profiling costs nothing and emits nothing;
//   2. nested `measureTiming` spans are attributed by self time, so stages are
//      mutually exclusive and add up to the measured total;
//   3. core `ContextMonitor.snapshot` does not eagerly touch SQLite timing.



const PROFILE_ENV = "BRAWN_PROFILE_TIMING";

type Dict = Record<string, any>;

function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(values)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** Capture stderr writes for the duration of `fn`. */
function captureStderr<T>(fn: () => T): { result: T; output: string } {
  const chunks: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = (chunk: any): boolean => {
    chunks.push(typeof chunk === "string" ? chunk : String(chunk));
    return true;
  };
  try {
    return { result: fn(), output: chunks.join("") };
  } finally {
    (process.stderr as any).write = original;
  }
}

/**
 * Drive `performance.now()` from a fixed script so timing assertions are exact
 * instead of wall-clock tolerant. Every value is consumed once.
 */
function withScriptedClock<T>(ticks: number[], fn: () => T): T {
  const original = performance.now;
  let index = 0;
  performance.now = () => {
    const value = ticks[Math.min(index, ticks.length - 1)];
    index += 1;
    return value;
  };
  try {
    return fn();
  } finally {
    performance.now = original;
  }
}

function timingPayloads(output: string): Dict[] {
  return output
    .split("\n")
    .filter((line) => line.includes('"event":"context_monitor_timing"'))
    .map((line) => JSON.parse(line) as Dict);
}

function stageSum(stages: Dict): number {
  return Object.values(stages).reduce((total, value) => total + Number(value), 0);
}

function tmpDir(prefix = "brawn-timing-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------------------
// Disabled
// ---------------------------------------------------------------------------

test("disabled profiling reads no clock and writes no output", () => {
  let clockReads = 0;
  const original = performance.now;
  performance.now = () => {
    clockReads += 1;
    return 0;
  };
  try {
    const { result, output } = withEnv({ [PROFILE_ENV]: undefined }, () =>
      captureStderr(() => {
        const run = beginTiming("snapshot");
        const value = measureTiming("scan_jobs", () => {
          return measureTiming("nested", () => 41) + 1;
        });
        finishTiming(run);
        return value;
      }),
    );
    assert.equal(result, 42, "measureTiming must still run the wrapped function");
    assert.equal(clockReads, 0, "disabled profiling must never call performance.now()");
    assert.equal(output, "", "disabled profiling must not write to stderr");
  } finally {
    performance.now = original;
  }
});

// ---------------------------------------------------------------------------
// Self-time attribution
// ---------------------------------------------------------------------------

test("nested stages are attributed by self time and reconcile with the total", () => {
  // begin(0) outer-start(0) inner-start(20) inner-end(50) outer-end(100) finish(100)
  const ticks = [0, 0, 20, 50, 100, 100];
  const { output } = withEnv({ [PROFILE_ENV]: "1" }, () =>
    captureStderr(() =>
      withScriptedClock(ticks, () => {
        const run = beginTiming("snapshot");
        measureTiming("outer", () => {
          measureTiming("inner", () => {
            /* child work: 30ms */
          });
          /* remaining outer work: 50ms */
        });
        finishTiming(run);
      }),
    ),
  );

  const [payload] = timingPayloads(output);
  assert.ok(payload, `expected one timing line, got: ${output}`);
  assert.equal(payload.surface, "snapshot");
  assert.equal(payload.total_ms, 100);
  // Parent self time excludes the 30ms the child already owns.
  assert.equal(payload.stages.outer, 70);
  assert.equal(payload.stages.inner, 30);
  assert.equal(
    stageSum(payload.stages),
    payload.total_ms,
    "stage self times must add up to the measured total",
  );
});

test("sequential and repeated stage names accumulate self time without double counting", () => {
  // begin(0) a(0..10) b(10..40) -> nested(20..40) a(40..60) finish(60)
  const ticks = [0, 0, 10, 10, 20, 40, 40, 40, 60, 60];
  const { output } = withEnv({ [PROFILE_ENV]: "1" }, () =>
    captureStderr(() =>
      withScriptedClock(ticks, () => {
        const run = beginTiming("trajectory_snapshot");
        measureTiming("scan_jobs", () => {
          /* 10ms */
        });
        measureTiming("scan_conversations", () => {
          measureTiming("read_sqlite", () => {
            /* nested 20ms, already owned by this child */
          });
          /* 10ms of remaining own work */
        });
        measureTiming("scan_jobs", () => {
          /* 20ms, same stage name as the first span */
        });
        finishTiming(run);
      }),
    ),
  );

  const [payload] = timingPayloads(output);
  assert.ok(payload, `expected one timing line, got: ${output}`);
  assert.equal(payload.total_ms, 60);
  assert.equal(payload.stages.scan_jobs, 30, "same-named spans must accumulate self time");
  assert.equal(payload.stages.scan_conversations, 10);
  assert.equal(payload.stages.read_sqlite, 20);
  assert.equal(stageSum(payload.stages), payload.total_ms);
});

test("a parent stage never charges an already-counted child span", () => {
  // begin(0) parent(0..100), child(20..80) -> parent self 40, child 60
  const ticks = [0, 0, 20, 80, 100, 100];
  const { output } = withEnv({ [PROFILE_ENV]: "1" }, () =>
    captureStderr(() =>
      withScriptedClock(ticks, () => {
        const run = beginTiming("snapshot_with_windows");
        measureTiming("scan_conversations", () => {
          measureTiming("build_conversation", () => {
            /* child work */
          });
        });
        finishTiming(run);
      }),
    ),
  );

  const [payload] = timingPayloads(output);
  assert.ok(payload, `expected one timing line, got: ${output}`);
  assert.equal(payload.stages.build_conversation, 60);
  assert.equal(payload.stages.scan_conversations, 40);
  assert.equal(payload.total_ms, 100);
});

// ---------------------------------------------------------------------------
// Stage labels on a real snapshot
// ---------------------------------------------------------------------------

test("core snapshot does not eagerly stat or read AGY sqlite timing", () => {
  const base = tmpDir();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  const conversationId = "conv-timing";
  try {
    const transcript = path.join(
      antigravity,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: new Date(2026, 10, 27, 11, 0, 0).toISOString(),
        content: "profile this snapshot",
      })}\n`,
      "utf8",
    );
    fs.mkdirSync(path.join(state, "jobs"), { recursive: true });
    fs.mkdirSync(plugins, { recursive: true });

    const monitor = new ContextMonitor({
      antigravityDir: antigravity,
      pluginsDir: plugins,
      stateDir: state,
      clock: () => new Date(2026, 10, 27, 12, 0, 0),
    });

    const { output } = withEnv({ [PROFILE_ENV]: "1" }, () =>
      captureStderr(() => {
        monitor.snapshot(conversationId, "5h", null);
      }),
    );

    const [payload] = timingPayloads(output);
    assert.ok(payload, `expected one timing line, got: ${output}`);
    assert.equal(payload.surface, "snapshot");
    assert.equal(
      "stat_sqlite_signature" in payload.stages,
      false,
      `core snapshot must not stat sqlite timing, got ${JSON.stringify(payload.stages)}`,
    );
    assert.equal(
      "read_sqlite" in payload.stages,
      false,
      `core snapshot must not read sqlite timing, got ${JSON.stringify(payload.stages)}`,
    );
    assert.ok(
      "build_conversation" in payload.stages,
      `expected build_conversation stage, got ${JSON.stringify(payload.stages)}`,
    );
  } finally {
    rmWithRetry(base);
  }
});
