import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { JobManager } from "./manager";
import { analyzeDelegationBenchmark, classifyParetoFrontier, estimateJobCostUsd, percentile } from "./delegation_benchmark";
import { type Dict } from "./types";
import { rmWithRetry } from "../shared/utils";

function makeMeta(overrides: Dict = {}): Dict {
  return {
    job_id: "dsh-000001-aaaaaa",
    parent_job_id: null,
    executor: "dsh",
    delegation_granularity: "balanced",
    profile: "default",
    role: "implementer",
    project_root: "/repo/demo",
    status: "completed",
    created_at: 1000,
    finished_at: 1060,
    telemetry: {
      input_tokens: 100_000,
      cached_input_tokens: 80_000,
      cache_creation_tokens: 0,
      output_tokens: 2_000,
      total_tokens: 102_000,
      cache_hit_rate: 0.8,
      cost_usd: 0.05,
    },
    ...overrides,
  };
}

test("percentile computes deterministic linear-interpolated median and p90", () => {
  assert.equal(percentile([], 0.5), null);
  assert.equal(percentile([42], 0.5), 42);
  assert.equal(percentile([42], 0.9), 42);
  assert.equal(percentile([10, 20, 30, 40], 0.5), 25);
  // R-7 p90 on 10 sorted values [10..100]: index = 0.9 * 9 = 8.1 -> 90 + 0.1 * 10 = 91
  assert.equal(percentile([100, 10, 50, 20, 90, 30, 80, 40, 70, 60], 0.9), 91);
});

test("estimateJobCostUsd prefers reported cost_usd and falls back to token pricing", () => {
  const reported = estimateJobCostUsd(
    makeMeta({ telemetry: { cost_usd: 0.42, input_tokens: 999_999 } }),
  );
  assert.deepEqual(reported, { cost_usd: 0.42, source: "reported" });

  // dsh default rates (DeepSeek V4.1 Flash Peak): uncached 0.30/M, cached 0.006/M, output 1.20/M
  // input=1_000_000 (cached 800k => uncached 200k), output=100k
  // cost = 0.2*0.30 + 0.8*0.006 + 0.1*1.20 = 0.06 + 0.0048 + 0.12 = 0.1848
  const estimated = estimateJobCostUsd(
    makeMeta({
      executor: "dsh",
      telemetry: {
        input_tokens: 1_000_000,
        cached_input_tokens: 800_000,
        cache_creation_tokens: 0,
        output_tokens: 100_000,
        total_tokens: 1_100_000,
        cost_usd: null,
      },
    }),
  );
  assert.equal(estimated.source, "estimated");
  assert.ok(Math.abs(estimated.cost_usd - 0.1848) < 1e-9);

  const empty = estimateJobCostUsd(makeMeta({ telemetry: {} }));
  assert.deepEqual(empty, { cost_usd: 0, source: "none" });
});

test("classifyParetoFrontier flags dominated strategies and preserves non-dominated trade-offs", () => {
  const map = classifyParetoFrontier([
    // High quality, low cost, fast -> dominates slow-expensive
    { key: "dsh::balanced::default", quality: 0.9, cost: 0.05, latency: 40 },
    // Higher quality, slightly pricier -> non-dominated frontier trade-off
    { key: "claude::coarse::opus", quality: 0.98, cost: 0.45, latency: 55 },
    // Strictly dominated by dsh::balanced::default on all 3 axes
    { key: "codex::fine::default", quality: 0.75, cost: 0.2, latency: 90 },
    // Exact tie with dsh::balanced::default -> both stay on frontier
    { key: "dsh::balanced::tie", quality: 0.9, cost: 0.05, latency: 40 },
  ]);

  assert.equal(map.get("dsh::balanced::default")?.is_frontier, true);
  assert.deepEqual(map.get("dsh::balanced::default")?.dominated_by, []);
  assert.equal(map.get("claude::coarse::opus")?.is_frontier, true);
  assert.equal(map.get("dsh::balanced::tie")?.is_frontier, true);

  const dominated = map.get("codex::fine::default");
  assert.equal(dominated?.status, "dominated");
  assert.equal(dominated?.is_frontier, false);
  assert.deepEqual(dominated?.dominated_by, [
    "dsh::balanced::default",
    "dsh::balanced::tie",
  ]);
});

test("analyzeDelegationBenchmark aggregates chains, rework/resume rates, tokens, cache, and Pareto frontier", () => {
  const metas: Dict[] = [
    // Strategy A: dsh / balanced / default -> 2 chains, both first-pass completed
    makeMeta({
      job_id: "dsh-1",
      executor: "dsh",
      delegation_granularity: "balanced",
      profile: "default",
      created_at: 100,
      finished_at: 140,
      telemetry: {
        input_tokens: 100_000,
        cached_input_tokens: 90_000,
        output_tokens: 5_000,
        total_tokens: 105_000,
        cost_usd: 0.04,
      },
    }),
    makeMeta({
      job_id: "dsh-2",
      executor: "dsh",
      delegation_granularity: "balanced",
      profile: "default",
      created_at: 200,
      finished_at: 260,
      telemetry: {
        input_tokens: 200_000,
        cached_input_tokens: 150_000,
        output_tokens: 10_000,
        total_tokens: 210_000,
        cost_usd: 0.06,
      },
    }),

    // Strategy B: codex / fine / default -> 2 chains:
    //   Chain 1: failed then resumed & completed (rework = 1, first-pass = 0, overall = 1)
    //   Chain 2: failed without resume (rework = 0, first-pass = 0, overall = 0)
    //   Dominated by Strategy A (lower quality 0 vs 1, higher cost, slower latency).
    makeMeta({
      job_id: "codex-1a",
      executor: "codex",
      delegation_granularity: "fine",
      profile: "default",
      status: "failed",
      created_at: 300,
      finished_at: 420,
      telemetry: {
        input_tokens: 50_000,
        cached_input_tokens: 10_000,
        output_tokens: 4_000,
        total_tokens: 54_000,
        cost_usd: 0.2,
      },
    }),
    makeMeta({
      job_id: "codex-1b",
      parent_job_id: "codex-1a",
      executor: "codex",
      delegation_granularity: "fine",
      profile: "default",
      status: "completed",
      created_at: 430,
      finished_at: 530,
      telemetry: {
        input_tokens: 50_000,
        cached_input_tokens: 20_000,
        output_tokens: 3_000,
        total_tokens: 53_000,
        cost_usd: 0.18,
      },
    }),
    makeMeta({
      job_id: "codex-2",
      executor: "codex",
      delegation_granularity: "fine",
      profile: "default",
      status: "timed_out",
      created_at: 600,
      finished_at: 780,
      telemetry: {
        input_tokens: 60_000,
        cached_input_tokens: 0,
        output_tokens: 2_000,
        total_tokens: 62_000,
        cost_usd: 0.25,
      },
    }),

    // Strategy C: claude / coarse / deep -> faster latency than A (20s), higher cost ($0.30), 100% quality -> frontier!
    makeMeta({
      job_id: "claude-1",
      executor: "claude",
      delegation_granularity: "coarse",
      profile: "deep",
      created_at: 800,
      finished_at: 820,
      telemetry: {
        input_tokens: 40_000,
        cached_input_tokens: 30_000,
        output_tokens: 5_000,
        total_tokens: 45_000,
        cost_usd: 0.3,
      },
    }),

    // Excluded records: running & canceled should be skipped by default
    makeMeta({ job_id: "running-1", status: "running", finished_at: null }),
    makeMeta({ job_id: "canceled-1", status: "canceled" }),
  ];

  const report = analyzeDelegationBenchmark(metas);

  assert.equal(report.totals.scanned_jobs, 8);
  assert.equal(report.totals.included_jobs, 6);
  assert.equal(report.totals.excluded_jobs, 2);
  assert.equal(report.totals.task_chains, 5);
  assert.equal(report.totals.strategy_count, 3);
  assert.equal(report.totals.frontier_count, 2);
  assert.equal(report.totals.dominated_count, 1);

  const dsh = report.strategies.find((s) => s.key === "dsh::balanced::default")!;
  assert.equal(dsh.total_jobs, 2);
  assert.equal(dsh.task_chains, 2);
  assert.equal(dsh.first_pass_success_rate, 1);
  assert.equal(dsh.overall_success_rate, 1);
  assert.equal(dsh.rework_rate, 0);
  assert.equal(dsh.resume_rate, 0);
  assert.equal(dsh.median_duration_sec, 50);
  assert.equal(dsh.p90_duration_sec, 58);
  assert.equal(dsh.total_tokens, 315_000);
  assert.equal(dsh.cache_hit_rate, 0.8); // (90k + 150k) / 300k
  assert.equal(dsh.mean_cost_usd, 0.05);
  assert.equal(dsh.cost_per_first_pass_success_usd, 0.05);
  assert.equal(dsh.pareto_status, "frontier");
  assert.equal(dsh.is_pareto_frontier, true);

  const claude = report.strategies.find((s) => s.key === "claude::coarse::deep")!;
  assert.equal(claude.pareto_status, "frontier");
  assert.equal(claude.median_duration_sec, 20);

  const codex = report.strategies.find((s) => s.key === "codex::fine::default")!;
  assert.equal(codex.total_jobs, 3);
  assert.equal(codex.task_chains, 2);
  assert.equal(codex.resumed_jobs, 1);
  assert.equal(codex.first_pass_success_rate, 0);
  assert.equal(codex.overall_success_rate, 0.5);
  assert.equal(codex.rework_rate, 0.5);
  assert.equal(codex.resume_rate, 0.3333);
  assert.equal(codex.cost_per_first_pass_success_usd, null);
  assert.equal(codex.pareto_status, "dominated");
  assert.equal(codex.is_pareto_frontier, false);
  // dsh dominates codex on all 3 axes (quality 1>0, cost 0.05<0.21, latency 50<120);
  // claude has higher cost (0.30>0.21) so it does not dominate codex.
  assert.deepEqual(codex.dominated_by, ["dsh::balanced::default"]);

  // Granularity curve ordered coarse -> balanced -> fine
  assert.deepEqual(
    report.granularity_curve.map((point) => point.granularity),
    ["coarse", "balanced", "fine"],
  );
  assert.equal(report.granularity_curve[2].pareto_status, "dominated");
});

test("minSamples marks under-sampled strategies as insufficient_data and excludes them from dominating", () => {
  const metas: Dict[] = [
    // Only 1 sample -> insufficient when minSamples=2, must not dominate the 2-sample bucket
    makeMeta({
      job_id: "lucky-1",
      executor: "agy",
      delegation_granularity: "coarse",
      created_at: 10,
      finished_at: 15,
      telemetry: { cost_usd: 0.001, total_tokens: 1_000 },
    }),
    makeMeta({
      job_id: "steady-1",
      executor: "dsh",
      delegation_granularity: "balanced",
      created_at: 100,
      finished_at: 150,
      telemetry: { cost_usd: 0.05, total_tokens: 10_000 },
    }),
    makeMeta({
      job_id: "steady-2",
      executor: "dsh",
      delegation_granularity: "balanced",
      created_at: 200,
      finished_at: 260,
      telemetry: { cost_usd: 0.06, total_tokens: 12_000 },
    }),
  ];

  const report = analyzeDelegationBenchmark(metas, { minSamples: 2 });
  assert.equal(report.totals.insufficient_data_count, 1);
  assert.equal(report.totals.frontier_count, 1);

  const agy = report.strategies.find((s) => s.executor === "agy")!;
  assert.equal(agy.pareto_status, "insufficient_data");
  assert.equal(agy.is_pareto_frontier, false);

  const dsh = report.strategies.find((s) => s.executor === "dsh")!;
  assert.equal(dsh.pareto_status, "frontier");
  assert.equal(dsh.is_pareto_frontier, true);
});

test("JobManager.summarizeDelegationBenchmark reads persisted meta.json records", () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-bench-"));
  try {
    const manager = new JobManager(stateDir, { now: () => 2000 });
    manager.saveMeta(
      makeMeta({
        job_id: "dsh-bench-1",
        executor: "dsh",
        delegation_granularity: "balanced",
        profile: "fast",
        project_root: "/repo/alpha",
        created_at: 1900,
        finished_at: 1930,
      }),
    );
    manager.saveMeta(
      makeMeta({
        job_id: "claude-bench-1",
        executor: "claude",
        delegation_granularity: "coarse",
        profile: "review",
        project_root: "/repo/beta",
        created_at: 1900,
        finished_at: 1990,
      }),
    );

    const full = manager.summarizeDelegationBenchmark();
    assert.equal(full.totals.included_jobs, 2);
    assert.equal(full.totals.strategy_count, 2);

    const filtered = manager.summarizeDelegationBenchmark({
      projectRoot: "/repo/alpha",
    });
    assert.equal(filtered.totals.included_jobs, 1);
    assert.equal(filtered.strategies[0].key, "dsh::balanced::fast");
  } finally {
    rmWithRetry(stateDir);
  }
});
