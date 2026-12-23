import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { probeEnvironmentCapabilities } from "../jobs/capabilities";
import { attentionForJobs } from "./bridge/attention";
import { buildCockpitState, computeBrainState } from "./bridge/state_builder";
import { lifecycleFor } from "./bridge/jobs_view";
import { ContextMonitor } from "./context/monitor";
import { sessionUsageFromSteps } from "./context/helpers";
import { dismissAttention } from "../wake/attention";
import { JobManager } from "../jobs/manager";
import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  setDefaultExecutor,
  updateUnifiedSettings,
} from "../shared/settings";
import {
  atomicWriteJson,
  withFileLock,
} from "../shared/utils";
import * as http from "node:http";
import {
  BRAIN_HOOK_FRESH_SEC,
  clearBrainRpcCache,
  readBrainHookState,
  recordBrainIdle,
  recordBrainRunning,
} from "./brain_state";
import { writePendingCompletions } from "../wake/pending_completions";

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "brawn-phase2-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  project: string;
  manager: JobManager;
  monitor: ContextMonitor;
}

function setup(env: Record<string, string | undefined> = {}): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  const project = path.join(base, "project");
  for (const dir of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "mcp"),
    path.join(antigravity, "builtin", "skills"),
    plugins,
    path.join(state, "jobs"),
    project,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const manager = new JobManager(state, {
    pluginRoot: plugins,
    now: () => NOW_SEC,
    env,
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
    clock: () => new Date(NOW_MS),
  });
  return { base, antigravity, plugins, state, project, manager, monitor };
}

function writeTranscript(fixture: Fixture, conversationId: string, steps: Dict[]): void {
  const target = path.join(
    fixture.antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`, "utf8");
}

function plannerStep(
  index: number,
  createdMs: number,
  input: number,
  cached: number,
  output: number,
): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: new Date(createdMs).toISOString(),
    model: "gemini-4-hydrogen-tiered-high",
    input_tokens: input,
    cache_read_tokens: cached,
    output_tokens: output,
    content: "Worked.",
  };
}

function seedJob(fixture: Fixture, meta: Dict): Dict {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, String(meta.summary ?? ""), "utf8");
  const full: Dict = {
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 30,
    finished_at: NOW_SEC - 5,
    exit_code: 0,
    effective_cwd: fixture.project,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    batch_id: "batch-phase2",
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  };
  fixture.manager.saveMeta(full);
  return full;
}

function makeExecutable(target: string, version = "1.2.3"): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `#!/bin/sh\necho "${version}"\n`, { mode: 0o755 });
  fs.chmodSync(target, 0o755);
}

// ---------------------------------------------------------------------------
// Unified settings
// ---------------------------------------------------------------------------

test("attentionForJobs classifies unresolved, retry, downstream and dismissed states", () => {
  const failed = {
    job_id: "failed",
    status: "failed",
    created_at: 10,
    finished_at: 11,
    depends_on: [],
  };
  const retry = {
    job_id: "retry",
    parent_job_id: "failed",
    root_job_id: "failed",
    status: "completed",
    created_at: 12,
    finished_at: 13,
    depends_on: [],
    verification: { review: { status: "approved" } },
  };
  const retried = attentionForJobs([failed, retry]);
  assert.equal(retried.get("failed")?.active, false);
  assert.equal(retried.get("failed")?.resolved, true);
  assert.equal(retried.get("failed")?.resolved_by, "retry");
  assert.equal(retried.get("failed")?.source_job_id, "failed");
  assert.equal(retried.get("failed")?.resolved_by_job_id, "retry");

  const changes = attentionForJobs([
    {
      job_id: "changes",
      status: "completed",
      created_at: 20,
      verification: { review: { status: "changes_requested" } },
    },
  ]);
  assert.equal(changes.get("changes")?.active, true);
  assert.equal(changes.get("changes")?.code, "changes_requested");

  // A completed job is NOT escalated just because a heuristic "gate" flipped;
  // `gate_failed` is not an attention code.
  const clean = attentionForJobs([
    {
      job_id: "clean",
      status: "completed",
      created_at: 30,
      verification: { review: { status: "approved" } },
    },
  ]);
  assert.equal(clean.get("clean")?.active, false);
  assert.equal(clean.get("clean")?.code, null);

  const fix = {
    job_id: "fix",
    status: "completed",
    created_at: 41,
    finished_at: 42,
    depends_on: ["failed"],
    verification: { review: { status: "approved" } },
  };
  const downstream = attentionForJobs([{ ...failed }, fix]);
  assert.equal(downstream.get("failed")?.active, false);
  assert.equal(downstream.get("failed")?.resolved_by, "downstream");
  assert.equal(downstream.get("failed")?.resolved_by_job_id, "fix");

  const base = tmp();
  try {
    dismissAttention(base, {
      jobId: "failed",
      nodeId: "failed",
      conversationId: "conv",
      dismissedAt: 99,
    });
    const dismissed = attentionForJobs([{ ...failed }], {
      stateDir: base,
      conversationId: "conv",
    });
    assert.equal(dismissed.get("failed")?.active, false);
    assert.equal(dismissed.get("failed")?.resolved_by, "dismissed");
    assert.equal(dismissed.get("failed")?.resolved_at, 99);
  } finally {
    cleanup(base);
  }
});

test("lifecycle ignores resolved historical failures and exposes attention_open_count", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "root-failed",
      status: "failed",
      created_at: NOW_SEC - 30,
      finished_at: NOW_SEC - 20,
      batch_id: "batch-attn",
    });
    let state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-attn",
    });
    let node = state.topology.nodes.find((item) => item.id === "root-failed");
    assert.equal(node?.attention.active, true);
    assert.equal(node?.attention.code, "failed");
    assert.equal(state.attention_open_count, 1);
    assert.equal(state.lifecycle, "warn");

    seedJob(fixture, {
      job_id: "retry-ok",
      parent_job_id: "root-failed",
      root_job_id: "root-failed",
      status: "completed",
      created_at: NOW_SEC - 10,
      finished_at: NOW_SEC - 1,
      batch_id: "batch-attn",
    });
    state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-attn",
    });
    node = state.topology.nodes.find((item) => item.id === "root-failed");
    assert.equal(node?.attention.active, false);
    assert.equal(node?.attention.resolved_by, "retry");
    assert.equal(state.attention_open_count, 0);
    assert.equal(state.lifecycle, "done");
    assert.equal(state.priority_state, "done");
    assert.equal(lifecycleFor(state), "done");

    // Downstream fix job: a clean completed job depends on the failed attempt.
    const fixture2 = setup();
    try {
      seedJob(fixture2, {
        job_id: "failed-task",
        status: "failed",
        created_at: NOW_SEC - 30,
        finished_at: NOW_SEC - 20,
        batch_id: "batch-fix",
      });
      seedJob(fixture2, {
        job_id: "fix-task",
        status: "completed",
        created_at: NOW_SEC - 10,
        finished_at: NOW_SEC - 1,
        batch_id: "batch-fix",
        depends_on: ["failed-task"],
      });
      const state2 = buildCockpitState(fixture2.manager, fixture2.monitor, {
        projectRoot: fixture2.project,
        batchId: "batch-fix",
      });
      const failedNode = state2.topology.nodes.find((item) => item.id === "failed-task");
      assert.equal(failedNode?.attention.resolved_by, "downstream");
      assert.equal(failedNode?.attention.resolved_by_job_id, "fix-task");
      assert.equal(state2.attention_open_count, 0);
      assert.notEqual(state2.lifecycle, "warn");
    } finally {
      cleanup(fixture2.base);
    }

    // Dismissal flips an otherwise active failure to resolved.
    const fixture3 = setup();
    try {
      seedJob(fixture3, {
        job_id: "dismiss-me",
        status: "failed",
        batch_id: "batch-dismiss",
      });
      dismissAttention(fixture3.state, {
        jobId: "dismiss-me",
        nodeId: "dismiss-me",
        dismissedAt: NOW_SEC,
      });
      const state3 = buildCockpitState(fixture3.manager, fixture3.monitor, {
        projectRoot: fixture3.project,
        batchId: "batch-dismiss",
      });
      const dismissedNode = state3.topology.nodes.find((item) => item.id === "dismiss-me");
      assert.equal(dismissedNode?.attention.active, false);
      assert.equal(dismissedNode?.attention.resolved_by, "dismissed");
      assert.equal(state3.attention_open_count, 0);
    } finally {
      cleanup(fixture3.base);
    }

    // Pure lifecycle helper also ignores resolved failures.
    assert.equal(
      lifecycleFor(
        [
          { job_id: "bad", status: "failed" },
          {
            job_id: "retry",
            parent_job_id: "bad",
            root_job_id: "bad",
            status: "completed",
          },
        ],
        attentionForJobs([
          { job_id: "bad", status: "failed", created_at: 1 },
          {
            job_id: "retry",
            parent_job_id: "bad",
            root_job_id: "bad",
            status: "completed",
            created_at: 2,
          },
        ]),
      ),
      "done",
    );
  } finally {
    cleanup(fixture.base);
  }
});
})();

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "brawn-v5-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  project: string;
  manager: JobManager;
  monitor: ContextMonitor;
}

function setup(env: Record<string, string | undefined> = {}): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  const project = path.join(base, "project");
  for (const dir of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "mcp"),
    path.join(antigravity, "builtin", "skills"),
    plugins,
    path.join(state, "jobs"),
    project,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const manager = new JobManager(state, {
    pluginRoot: plugins,
    now: () => NOW_SEC,
    env,
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
    clock: () => new Date(NOW_MS),
  });
  return { base, antigravity, plugins, state, project, manager, monitor };
}

function transcriptPath(fixture: Fixture, conversationId: string): string {
  return path.join(
    fixture.antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function writeTranscript(
  fixture: Fixture,
  conversationId: string,
  steps: Dict[],
  mtimeSec = NOW_SEC,
): string {
  const target = transcriptPath(fixture, conversationId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
    "utf8",
  );
  fs.utimesSync(target, mtimeSec, mtimeSec);
  return target;
}

function seedJob(fixture: Fixture, meta: Dict): Dict {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, String(meta.summary ?? ""), "utf8");
  const full: Dict = {
    job_id: jobId,
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 30,
    updated_at: NOW_SEC - 10,
    finished_at: NOW_SEC - 5,
    exit_code: 0,
    effective_cwd: fixture.project,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    batch_id: "batch-v5",
    root_job_id: jobId,
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  };
  fixture.manager.saveMeta(full);
  return full;
}

function cockpit(fixture: Fixture, options: Dict = {}): Dict {
  return buildCockpitState(fixture.manager, fixture.monitor, {
    projectRoot: fixture.project,
    limit: 40,
    ...options,
  }) as Dict;
}

// ---------------------------------------------------------------------------
// Brain state
// ---------------------------------------------------------------------------

test("transitive multi-hop depends_on resolution clears every ancestor failure", () => {
  const jobs = [
    {
      job_id: "A",
      status: "failed",
      exit_code: 1,
      batch_id: "batch-transitive",
      created_at: NOW_SEC - 40,
      finished_at: NOW_SEC - 35,
    },
    {
      job_id: "B",
      status: "failed",
      exit_code: 1,
      batch_id: "batch-transitive",
      depends_on: ["A"],
      created_at: NOW_SEC - 30,
      finished_at: NOW_SEC - 25,
    },
    {
      job_id: "C",
      status: "completed",
      exit_code: 0,
      batch_id: "batch-transitive",
      depends_on: ["B"],
      created_at: NOW_SEC - 20,
      finished_at: NOW_SEC - 10,
    },
  ];
  const attention = attentionForJobs(jobs, { now: NOW_SEC });
  assert.equal(attention.get("A")?.active, false);
  assert.equal(attention.get("A")?.resolved_by, "downstream");
  assert.equal(attention.get("A")?.resolved_by_job_id, "C");
  assert.equal(attention.get("B")?.active, false);
  assert.equal(attention.get("B")?.resolved_by, "downstream");
  assert.equal(attention.get("B")?.resolved_by_job_id, "C");
  assert.equal(attention.get("C")?.active, false);
  assert.equal([...attention.values()].filter((entry) => entry.active).length, 0);
});

test("cross-batch superseded failures are not live alerts in topology or lifecycle", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "old-failure",
      status: "failed",
      exit_code: 1,
      batch_id: "batch-1",
      created_at: NOW_SEC - 100,
      updated_at: NOW_SEC - 90,
      finished_at: NOW_SEC - 90,
    });
    seedJob(fixture, {
      job_id: "new-success",
      status: "completed",
      exit_code: 0,
      batch_id: "batch-2",
      created_at: NOW_SEC - 40,
      updated_at: NOW_SEC - 5,
      finished_at: NOW_SEC - 5,
    });
    const attention = attentionForJobs(
      [
        {
          job_id: "old-failure",
          status: "failed",
          exit_code: 1,
          batch_id: "batch-1",
          created_at: NOW_SEC - 100,
          updated_at: NOW_SEC - 90,
          finished_at: NOW_SEC - 90,
        },
        {
          job_id: "new-success",
          status: "completed",
          exit_code: 0,
          batch_id: "batch-2",
          created_at: NOW_SEC - 40,
          updated_at: NOW_SEC - 5,
          finished_at: NOW_SEC - 5,
        },
      ],
      { now: NOW_SEC },
    );
    assert.equal(attention.get("old-failure")?.active, false);
    assert.equal(attention.get("old-failure")?.resolved, true);
    assert.equal(attention.get("old-failure")?.resolved_by, "superseded");

    const state = cockpit(fixture, { batchId: "__all__" });
    const node = state.topology.nodes.find((item: Dict) => item.id === "old-failure");
    assert.equal(node?.attention.active, false);
    assert.equal(node?.attention.resolved_by, "superseded");
    assert.equal(state.attention_open_count, 0);
    assert.equal(state.brain.state, "idle");
    assert.equal(state.pulse.hotspot, null);
    assert.notEqual(lifecycleFor(state), "warn");
  } finally {
    cleanup(fixture.base);
  }
});

test("latest-batch failure remains active until retried, fixed downstream or dismissed", () => {
  const jobs = [
    {
      job_id: "old-ok",
      status: "completed",
      exit_code: 0,
      batch_id: "batch-1",
      created_at: NOW_SEC - 100,
      finished_at: NOW_SEC - 90,
    },
    {
      job_id: "new-fail",
      status: "failed",
      exit_code: 1,
      batch_id: "batch-2",
      created_at: NOW_SEC - 20,
      finished_at: NOW_SEC - 10,
    },
  ];
  const attention = attentionForJobs(jobs, { now: NOW_SEC });
  assert.equal(attention.get("new-fail")?.active, true);
  assert.equal(attention.get("new-fail")?.resolved_by, null);
});

test("unbatched successes never supersede unbatched or explicit-batch failures", () => {
  const unbatchedFailure = {
    job_id: "adhoc-fail",
    status: "failed",
    exit_code: 1,
    batch_id: null,
    created_at: NOW_SEC - 100,
    updated_at: NOW_SEC - 90,
    finished_at: NOW_SEC - 90,
  };
  const unbatchedSuccess = {
    job_id: "adhoc-ok",
    status: "completed",
    exit_code: 0,
    batch_id: null,
    created_at: NOW_SEC - 20,
    updated_at: NOW_SEC - 10,
    finished_at: NOW_SEC - 10,
  };
  const unbatched = attentionForJobs(
    [unbatchedFailure, unbatchedSuccess],
    { now: NOW_SEC },
  );
  assert.equal(unbatched.get("adhoc-fail")?.active, true);
  assert.equal(unbatched.get("adhoc-fail")?.resolved, false);
  assert.equal(unbatched.get("adhoc-fail")?.resolved_by, null);

  const explicitFailure = {
    ...unbatchedFailure,
    job_id: "batch-fail",
    batch_id: "batch-explicit",
  };
  const mixed = attentionForJobs([explicitFailure, unbatchedSuccess], {
    now: NOW_SEC,
  });
  assert.equal(mixed.get("batch-fail")?.active, true);
  assert.equal(mixed.get("batch-fail")?.resolved, false);
  assert.equal(mixed.get("batch-fail")?.resolved_by, null);
});

test("overlapping concurrent batches never supersede an older live failure", () => {
  const attention = attentionForJobs(
    [
      {
        job_id: "batch-a-fail",
        status: "failed",
        exit_code: 1,
        batch_id: "batch-a",
        created_at: NOW_SEC - 100,
        updated_at: NOW_SEC - 30,
        finished_at: NOW_SEC - 30,
      },
      {
        job_id: "batch-b-ok",
        status: "completed",
        exit_code: 0,
        batch_id: "batch-b",
        // Batch B begins while A is still running/ending: overlap, not a clean
        // phase handoff.
        created_at: NOW_SEC - 50,
        updated_at: NOW_SEC - 10,
        finished_at: NOW_SEC - 10,
      },
    ],
    { now: NOW_SEC },
  );
  assert.equal(attention.get("batch-a-fail")?.active, true);
  assert.equal(attention.get("batch-a-fail")?.resolved, false);
  assert.equal(attention.get("batch-a-fail")?.resolved_by, null);
});

test("strictly sequential batches supersede an earlier clean-phase failure", () => {
  const attention = attentionForJobs(
    [
      {
        job_id: "batch-a-fail",
        status: "failed",
        exit_code: 1,
        batch_id: "batch-a",
        created_at: NOW_SEC - 100,
        updated_at: NOW_SEC - 60,
        finished_at: NOW_SEC - 60,
      },
      {
        job_id: "batch-b-ok",
        status: "completed",
        exit_code: 0,
        batch_id: "batch-b",
        // B starts strictly after A's latest end/update.
        created_at: NOW_SEC - 50,
        updated_at: NOW_SEC - 10,
        finished_at: NOW_SEC - 10,
      },
    ],
    { now: NOW_SEC },
  );
  assert.equal(attention.get("batch-a-fail")?.active, false);
  assert.equal(attention.get("batch-a-fail")?.resolved, true);
  assert.equal(attention.get("batch-a-fail")?.resolved_by, "superseded");
  assert.equal(attention.get("batch-a-fail")?.resolved_by_job_id, "batch-b-ok");
  assert.equal(attention.get("batch-a-fail")?.resolved_at, NOW_SEC - 10);
});

// ---------------------------------------------------------------------------
// Settings + topology metadata + hooks.json
// ---------------------------------------------------------------------------

test("unified resolution kinds clear attention and lifecycle alarms", () => {
  const jobs: Dict[] = [
    {
      job_id: "resumed-parent",
      status: "failed",
      role: "implementer",
      mode: "workspace_write",
      created_at: NOW_SEC - 100,
      finished_at: NOW_SEC - 90,
      resolution: {
        kind: "resumed",
        at: new Date((NOW_SEC - 80) * 1000).toISOString(),
        by_task_id: "resumed-child",
      },
    },
    {
      job_id: "resumed-child",
      status: "completed",
      exit_code: 0,
      role: "implementer",
      mode: "workspace_write",
      parent_job_id: "resumed-parent",
      created_at: NOW_SEC - 80,
      finished_at: NOW_SEC - 70,
    },
    {
      job_id: "superseded-old",
      status: "timed_out",
      role: "implementer",
      mode: "workspace_write",
      created_at: NOW_SEC - 60,
      finished_at: NOW_SEC - 50,
      resolution: {
        kind: "superseded",
        at: new Date((NOW_SEC - 40) * 1000).toISOString(),
        by_task_id: "new-dispatch",
      },
    },
    {
      job_id: "dismissed-old",
      status: "failed",
      role: "implementer",
      mode: "workspace_write",
      created_at: NOW_SEC - 30,
      finished_at: NOW_SEC - 20,
      resolution: {
        kind: "dismissed",
        at: new Date((NOW_SEC - 10) * 1000).toISOString(),
        reason: "handled",
      },
    },
  ];
  const attention = attentionForJobs(jobs, { now: NOW_SEC });
  assert.equal(attention.get("resumed-parent")?.resolved, true);
  assert.equal(attention.get("resumed-parent")?.resolved_by, "resumed");
  assert.equal(attention.get("resumed-parent")?.resolved_by_job_id, "resumed-child");
  assert.equal(attention.get("superseded-old")?.resolved_by, "superseded");
  assert.equal(attention.get("dismissed-old")?.resolved_by, "dismissed");
  assert.equal(lifecycleFor(jobs, attention), "done");
});

test("intentionally canceled tasks stay non-alerting while abnormal failures stay active", async () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "active-to-cancel",
      task_title: "Canceled task",
      batch_id: "batch-cancel",
      status: "running",
      exit_code: null,
      finished_at: null,
      created_at: NOW_SEC - 20,
    });
    const canceled = await fixture.manager.manageJob("cancel", "active-to-cancel", 20, {
      reason: "user aborted",
    });
    assert.equal(canceled.status, "canceled");
    assert.equal(canceled.resolved, true);
    assert.equal(canceled.resolution.kind, "dismissed");
    assert.equal(canceled.resolution.reason, "user aborted");

    const state = cockpit(fixture, { batchId: "batch-cancel" });
    assert.equal(state.attention_open_count, 0);
    assert.equal(state.pulse.hotspot, null);
    const node = state.topology.nodes.find((item: Dict) => item.id === "active-to-cancel");
    assert.ok(node, "canceled task remains visible in topology history");
    assert.equal(node.status, "canceled");
    assert.equal(node.attention.active, false);
    assert.equal(node.attention.resolved, true);
    assert.equal(node.attention.resolved_by, "dismissed");

    // Legacy canceled record without `resolution` stays silent, while real
    // abnormal failure statuses still raise active attention.
    const mixed = attentionForJobs(
      [
        { job_id: "legacy-canceled", status: "canceled", created_at: NOW_SEC - 60, finished_at: NOW_SEC - 50 },
        { job_id: "real-failed", status: "failed", created_at: NOW_SEC - 40, finished_at: NOW_SEC - 30 },
        { job_id: "real-timed-out", status: "timed_out", created_at: NOW_SEC - 35, finished_at: NOW_SEC - 25 },
        { job_id: "real-interrupted", status: "interrupted", created_at: NOW_SEC - 30, finished_at: NOW_SEC - 20 },
        { job_id: "real-loop-guard", status: "loop_guard", created_at: NOW_SEC - 25, finished_at: NOW_SEC - 15 },
        { job_id: "real-idle-timeout", status: "idle_timeout", created_at: NOW_SEC - 20, finished_at: NOW_SEC - 10 },
      ],
      { now: NOW_SEC },
    );
    assert.equal(mixed.get("legacy-canceled")?.active, false);
    assert.equal(mixed.get("legacy-canceled")?.resolved, true);
    assert.equal(mixed.get("legacy-canceled")?.resolved_by, "dismissed");
    for (const id of [
      "real-failed",
      "real-timed-out",
      "real-interrupted",
      "real-loop-guard",
      "real-idle-timeout",
    ]) {
      assert.equal(mixed.get(id)?.active, true, `${id} must remain an active alert`);
      assert.equal(mixed.get(id)?.code, "failed");
    }
  } finally {
    cleanup(fixture.base);
  }
});
})();
