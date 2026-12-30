import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { JobManager } from "./manager";
import {
  compactDashboardJob,
  compactDiffStat,
  DASHBOARD_CHANGED_FILES_MAX,
  DASHBOARD_DIFF_STAT_MAX_CHARS,
  DASHBOARD_SUMMARY_MAX_CHARS,
} from "./dashboard";
import { cockpitDashboardJob, dashboardJob } from "./projection";
import { rmWithRetry } from "../shared/utils";

type Dict = Record<string, any>;

function tmp(prefix = "brawn-dashboard-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      rmWithRetry(dir);
    } catch {
      // ignore
    }
  }
}

test("compactDiffStat collapses multi-line git diff --stat output to its summary line", () => {
  const multiline = [
    " src/a.ts | 12 ++++++------",
    " src/b.ts | 45 ++++++++++++++++++++++++++++++---------------",
    " src/c.ts |  3 +++",
    " 3 files changed, 42 insertions(+), 18 deletions(-)",
  ].join("\n");
  assert.equal(
    compactDiffStat(multiline),
    "3 files changed, 42 insertions(+), 18 deletions(-)",
  );
  assert.ok(compactDiffStat("x".repeat(400)).length <= DASHBOARD_DIFF_STAT_MAX_CHARS);
});

test("compactDashboardJob strips bulky on-demand fields and caps text/file arrays while preserving counts", () => {
  const manyFiles = Array.from({ length: 50 }, (_, i) => `src/file-${i}.ts`);
  const manyStats = manyFiles.map((filePath, i) => ({
    path: filePath,
    additions: i + 1,
    deletions: 1,
  }));
  const raw: Dict = {
    job_id: "job-heavy",
    task_title: "Heavy refactor",
    status: "completed",
    executor: "dsh",
    steps: Array.from({ length: 40 }, (_, i) => ({
      index: i,
      kind: "tool_use",
      label: "read_file",
      detail: "x".repeat(200),
      status: "ok",
    })),
    current_step: { index: 39, kind: "result", label: "done", detail: "ok" },
    final_diff_summary: {
      changed_files: manyFiles,
      changed_file_stats: manyStats,
      diff_stat: "50 files changed, 500 insertions(+), 50 deletions(-)",
    },
    workspace_baseline: { tree: "abc123", captured_at: 1000 },
    stderr_tail: "warning line 1\nwarning line 2\n",
    prompt: "P".repeat(4000),
    last_message: "M".repeat(4000),
    changed_files: manyFiles,
    changed_files_count: 50,
    changed_file_stats: manyStats,
    diff_stat: `${manyFiles.map((f) => ` ${f} | 10 +++++-----`).join("\n")}\n 50 files changed, 500 insertions(+), 50 deletions(-)`,
    summary_preview: "S".repeat(600),
    verification: {
      diff_scope: {
        files_changed: 50,
        insertions: 500,
        deletions: 50,
        outside_allowed_paths: [],
      },
      review: { status: "not_required", cross_reviewed: false },
    },
    telemetry: { total_tokens: 12000, turns: 4 },
  };

  const compact = compactDashboardJob(raw);
  assert.equal("steps" in compact, false);
  assert.equal("current_step" in compact, false);
  assert.equal("final_diff_summary" in compact, false);
  assert.equal("workspace_baseline" in compact, false);
  assert.equal("stderr_tail" in compact, false);
  assert.equal("prompt" in compact, false);
  assert.equal("last_message" in compact, false);
  assert.equal(compact.changed_files.length, DASHBOARD_CHANGED_FILES_MAX);
  assert.equal(compact.changed_file_stats.length, DASHBOARD_CHANGED_FILES_MAX);
  assert.equal(compact.changed_files_count, 50);
  assert.equal(compact.verification.diff_scope.files_changed, 50);
  assert.equal(compact.diff_stat, "50 files changed, 500 insertions(+), 50 deletions(-)");
  assert.ok(compact.summary_preview.length <= DASHBOARD_SUMMARY_MAX_CHARS);
  assert.equal(compact.telemetry.total_tokens, 12000);
});

test("getDashboardState returns compacted job rows without steps or raw diff blobs", () => {
  const base = tmp();
  const stateDir = path.join(base, "state");
  const projectDir = path.join(base, "project");
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  try {
    const manager = new JobManager(stateDir, {
      pluginRoot: base,
      now: () => 1_700_000_000,
      env: {},
    });
    const jobDir = path.join(manager.jobsDir, "job-1");
    fs.mkdirSync(jobDir, { recursive: true });
    const stdoutPath = path.join(jobDir, "stdout.log");
    const stderrPath = path.join(jobDir, "stderr.log");
    const lastMsgPath = path.join(jobDir, "last_message.md");
    const toolEvents = Array.from({ length: 30 }, (_, i) =>
      JSON.stringify({
        type: "tool_use",
        name: "read_file",
        input: { path: `src/module-${i}.ts`, extra: "z".repeat(120) },
      }),
    ).join("\n");
    fs.writeFileSync(stdoutPath, `${toolEvents}\n`, "utf8");
    fs.writeFileSync(stderrPath, "non-fatal stderr noise\n", "utf8");
    fs.writeFileSync(lastMsgPath, "Summary ".repeat(120), "utf8");

    manager.saveMeta({
      job_id: "job-1",
      task_title: "Compact dashboard test",
      executor: "dsh",
      role: "implementer",
      mode: "workspace_write",
      status: "completed",
      created_at: 1_699_999_900,
      finished_at: 1_699_999_990,
      exit_code: 0,
      project_root: projectDir,
      project_name: "project",
      effective_cwd: projectDir,
      stdout_path: stdoutPath,
      stderr_path: stderrPath,
      last_msg_path: lastMsgPath,
      workspace_baseline: { tree: "deadbeef" },
      final_diff_summary: {
        changed_files: ["src/a.ts"],
        changed_files_total: 1,
        changed_file_stats: [{ path: "src/a.ts", additions: 5, deletions: 2 }],
        diff_stat: " src/a.ts | 7 +++++--\n 1 file changed, 5 insertions(+), 2 deletions(-)",
      },
    });

    const state = manager.getDashboardState({ projectRoot: projectDir, batchId: "__all__" });
    assert.equal(state.jobs.length, 1);
    const row = state.jobs[0] as Dict;
    assert.equal("steps" in row, false);
    assert.equal("final_diff_summary" in row, false);
    assert.equal("workspace_baseline" in row, false);
    assert.equal("stderr_tail" in row, false);
    assert.ok(row.summary_preview.length <= DASHBOARD_SUMMARY_MAX_CHARS);
    assert.equal(row.diff_stat, "1 file changed, 5 insertions(+), 2 deletions(-)");
    assert.deepEqual(row.changed_files, ["src/a.ts"]);
    assert.equal(row.changed_files_count, 1);
  } finally {
    cleanup(base);
  }
});

test("session-scoped getDashboardState merges pruned retention rollups into summary and health totals", async () => {
  const base = tmp();
  const stateDir = path.join(base, "state");
  const projectDir = path.join(base, "project");
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const now = 1_700_000_000;
  const conversationId = "33333333-4444-4555-8666-777777778888";
  try {
    const manager = new JobManager(stateDir, {
      pluginRoot: base,
      now: () => now,
      env: {
        BRAWN_RETENTION_MAX_JOBS: "2",
        BRAWN_RETENTION_MAX_DAYS: "14",
      },
    });
    for (let i = 0; i < 4; i += 1) {
      const jobId = `sess-job-${i}`;
      const jobDir = path.join(manager.jobsDir, jobId);
      fs.mkdirSync(jobDir, { recursive: true });
      fs.writeFileSync(path.join(jobDir, "stdout.log"), "", "utf8");
      manager.saveMeta({
        job_id: jobId,
        task_title: `Task ${i}`,
        origin_conversation_id: conversationId,
        executor: "dsh",
        role: "implementer",
        mode: "workspace_write",
        status: "completed",
        created_at: now - 1000 + i * 100,
        finished_at: now - 980 + i * 100,
        exit_code: 0,
        project_root: projectDir,
        project_name: "project",
        effective_cwd: projectDir,
        stdout_path: path.join(jobDir, "stdout.log"),
        stderr_path: path.join(jobDir, "stderr.log"),
        last_msg_path: path.join(jobDir, "last_message.md"),
        telemetry: {
          input_tokens: 1_000,
          cached_input_tokens: 600,
          net_new_input_tokens: 400,
          output_tokens: 200,
          total_tokens: 1_200,
          tool_calls: 5,
        },
      });
    }

    const report = await manager.runRetentionSweep();
    assert.equal(report.removedJobs, 2);

    const state = manager.getDashboardState({
      scope: "session",
      conversationId,
      projectRoot: projectDir,
    });
    // Only the 2 retained jobs appear in `jobs`, while summary + health keep all 4.
    assert.equal(state.jobs.length, 2);
    assert.equal(state.summary.total, 4);
    assert.equal(state.summary.completed, 4);
    assert.equal(state.summary.dsh_count, 4);
    assert.equal(state.health_summary.total_jobs, 4);
    assert.equal(state.health_summary.input_tokens, 4_000);
    assert.equal(state.health_summary.cached_input_tokens, 2_400);
    assert.equal(state.health_summary.output_tokens, 800);
    assert.equal(state.health_summary.total_tokens, 4_800);
  } finally {
    cleanup(base);
  }
});

test("dashboardJob compact and cockpit levels match their shaping passes", () => {
  const base = tmp();
  const stateDir = path.join(base, "state");
  const projectDir = path.join(base, "project");
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  try {
    const now = 1_700_000_000;
    const manager = new JobManager(stateDir, {
      pluginRoot: base,
      now: () => now,
      env: {},
    });
    const jobDir = path.join(manager.jobsDir, "projection-parity");
    fs.mkdirSync(jobDir, { recursive: true });
    const stdoutPath = path.join(jobDir, "stdout.log");
    const stderrPath = path.join(jobDir, "stderr.log");
    const lastMsgPath = path.join(jobDir, "last_message.md");
    fs.writeFileSync(stdoutPath, "", "utf8");
    fs.writeFileSync(stderrPath, "fatal stderr line\n", "utf8");
    fs.writeFileSync(lastMsgPath, "Summary ".repeat(80), "utf8");
    const meta: Dict = {
      job_id: "projection-parity",
      task_title: "Projection parity",
      executor: "dsh",
      role: "implementer",
      status: "failed",
      stage: "exec",
      created_at: now - 100,
      finished_at: now - 50,
      effective_cwd: projectDir,
      project_root: projectDir,
      project_name: "project",
      stdout_path: stdoutPath,
      stderr_path: stderrPath,
      last_msg_path: lastMsgPath,
      failure_reason: "boom\n  at stack",
      allowed_paths: [path.join(projectDir, "src")],
      changed_files: [
        path.join(projectDir, "src", "a.ts"),
        path.join(projectDir, "outside.ts"),
      ],
      changed_files_count: 2,
      diff_stat: " src/a.ts | 1 +\n 1 file changed, 1 insertion(+)",
      summary_preview: "S".repeat(500),
      workspace_baseline: { tree: "deadbeef" },
      final_diff_summary: { changed_files: ["src/a.ts"] },
      wake_anchor: { at: now - 50 },
      verification: {
        review: { status: "completed", cross_reviewed: true },
      },
      telemetry: {
        total_tokens: 1_234,
        input_tokens: 100,
        output_tokens: 20,
        cached_input_tokens: 34,
        net_new_input_tokens: 66,
        cost_usd: 0.12,
        cache_hit_rate: 0.25,
        tool_calls: 3,
        turns: 2,
      },
    };
    const options = {
      rootJobId: meta.job_id,
      attemptIndex: 0,
      attemptCount: 1,
      peers: [] as Dict[],
    };
    const full = dashboardJob(manager, structuredClone(meta), {
      ...options,
      projectionLevel: "full",
    });
    const compact = dashboardJob(manager, structuredClone(meta), {
      ...options,
      projectionLevel: "compact",
    });
    const cockpit = dashboardJob(manager, structuredClone(meta), {
      ...options,
      projectionLevel: "cockpit",
    });
    assert.deepEqual(compact, compactDashboardJob(full));
    assert.deepEqual(cockpit, cockpitDashboardJob(full));
  } finally {
    cleanup(base);
  }
});

test("getDashboardState cockpit projection preserves aggregator parity", () => {
  const base = tmp();
  const stateDir = path.join(base, "state");
  const projectDir = path.join(base, "project");
  fs.mkdirSync(path.join(stateDir, "jobs"), { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  try {
    const now = 1_700_000_000;
    const manager = new JobManager(stateDir, {
      pluginRoot: base,
      now: () => now,
      env: {},
    });
    const writeJob = (jobId: string, extra: Dict): void => {
      const jobDir = path.join(manager.jobsDir, jobId);
      fs.mkdirSync(jobDir, { recursive: true });
      const stdoutPath = path.join(jobDir, "stdout.log");
      fs.writeFileSync(stdoutPath, "", "utf8");
      manager.saveMeta({
        job_id: jobId,
        task_title: `Task ${jobId}`,
        executor: "dsh",
        role: "implementer",
        project_root: projectDir,
        project_name: "project",
        effective_cwd: projectDir,
        stdout_path: stdoutPath,
        created_at: now - 300,
        ...extra,
      });
    };
    writeJob("agg-completed", {
      status: "completed",
      finished_at: now - 250,
      batch_id: "batch-agg",
      phase: "review",
      executor: "dsh",
      worktree_status: "isolated",
      worktree: { branch: "feature" },
      telemetry: { total_tokens: 10, cache_creation_tokens: 7, total_errors: 2 },
    });
    writeJob("agg-resolved", {
      status: "failed",
      finished_at: now - 200,
      batch_id: "batch-agg",
      phase: "exec",
      executor: "codex",
      resolution: { kind: "dismissed", at: new Date(now * 1000).toISOString() },
      telemetry: { total_tokens: 20, cache_creation_tokens: 11, total_errors: 1 },
    });
    writeJob("agg-timeout", {
      status: "timed_out",
      finished_at: now - 150,
      batch_id: "batch-other",
      phase: "verify",
      executor: "claude",
      timeout_reason: "loop_guard",
      loop_health: "ok",
      telemetry: { total_tokens: 30, cache_creation_tokens: 13, total_errors: 3 },
    });
    const request = {
      projectRoot: projectDir,
      batchId: "__all__",
      limit: 1,
    };
    const compactState = manager.getDashboardState({
      ...request,
      projectionLevel: "compact",
    });
    const cockpitState = manager.getDashboardState({
      ...request,
      projectionLevel: "cockpit",
    });
    const {
      jobs: compactJobs,
      all_jobs: compactAllJobs,
      ...compactMeta
    } = compactState;
    const {
      jobs: cockpitJobs,
      all_jobs: cockpitAllJobs,
      ...cockpitMeta
    } = cockpitState;
    assert.deepEqual(cockpitMeta, compactMeta);
    assert.deepEqual(cockpitJobs, compactJobs.map(cockpitDashboardJob));
    assert.deepEqual(cockpitAllJobs, compactAllJobs.map(cockpitDashboardJob));
  } finally {
    cleanup(base);
  }
});
