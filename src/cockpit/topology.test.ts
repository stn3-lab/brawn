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
import {
  TOPOLOGY_RECENT_SETTLED_DETAIL_COUNT,
  TOPOLOGY_SETTLED_NODES_MAX,
  topologyFor,
} from "./bridge/topology";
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

test("cockpit nodes expose effective_cwd and context exposes project/settings fields", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "cwd-node",
      status: "completed",
      batch_id: "batch-cwd",
    });
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-cwd",
    });
    const realProject = fs.realpathSync.native(fixture.project);
    const node = state.topology.nodes.find((item) => item.id === "cwd-node");
    assert.equal(node?.effective_cwd, fixture.project);
    assert.equal(node?.project_root, fixture.project);
    assert.equal(state.context.active_project_root, realProject);
    for (const key of [
      "ttl_warning_enabled",
      "ttl_window_sec",
      "ttl_remaining_sec",
      "ttl_risk",
      "warn_pct",
      "critical_pct",
    ]) {
      assert.ok(key in state.context, `missing context.${key}`);
    }
    assert.deepEqual(Object.keys(state.settings).sort(), [
      "default_executor",
      "disabled_executors",
      "env_overrides",
      "language",
      "session_activation_mode",
      "sidebar_title_status",
    ]);
    assert.equal(state.settings.default_executor, "dsh");
    assert.equal(state.executors.length, 4);
    assert.ok(state.executors.some((item) => item.is_default));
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

test("every topology node exposes dependency, chronology, batch and attention metadata", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "root-job",
      status: "completed",
      batch_id: "batch-meta",
      created_at: NOW_SEC - 50,
      started_at: NOW_SEC - 49,
      finished_at: NOW_SEC - 40,
    });
    seedJob(fixture, {
      job_id: "child-job",
      status: "completed",
      batch_id: "batch-meta",
      depends_on: ["root-job"],
      created_at: NOW_SEC - 30,
      started_at: NOW_SEC - 29,
      finished_at: NOW_SEC - 20,
    });
    const state = cockpit(fixture, { batchId: "batch-meta" });
    for (const node of state.topology.nodes as Dict[]) {
      assert.ok(Array.isArray(node.depends_on), `${node.id} depends_on`);
      assert.ok("created_at" in node, `${node.id} created_at`);
      assert.ok("started_at" in node, `${node.id} started_at`);
      assert.ok("ended_at" in node, `${node.id} ended_at`);
      assert.ok("batch_id" in node, `${node.id} batch_id`);
      assert.ok(node.attention && typeof node.attention === "object", `${node.id} attention`);
    }
    const root = state.topology.nodes.find((node: Dict) => node.id === "root-job");
    const child = state.topology.nodes.find((node: Dict) => node.id === "child-job");
    assert.deepEqual(child?.depends_on, ["root-job"]);
    assert.equal(root?.batch_id, "batch-meta");
    assert.equal(child?.created_at, NOW_SEC - 30);
    assert.equal(child?.started_at, NOW_SEC - 29);
    assert.equal(child?.ended_at, NOW_SEC - 20);
    const edge = state.topology.edges.find(
      (item: Dict) => item.from === "root-job" && item.to === "child-job",
    );
    assert.ok(edge, "dependency edge exists");
  } finally {
    cleanup(fixture.base);
  }
});

test("topology keeps up to 200 settled chains while compacting heavy fields beyond the newest 24", () => {
  assert.equal(TOPOLOGY_SETTLED_NODES_MAX, 200);
  assert.equal(TOPOLOGY_RECENT_SETTLED_DETAIL_COUNT, 24);
  const jobs: Dict[] = Array.from({ length: 120 }, (_, i) => ({
    job_id: `settled-${String(i).padStart(3, "0")}`,
    task_title: `Settled ${i}`,
    executor: "dsh",
    resolved_model: "deepseek-chat",
    status: "completed",
    orb_state: "completed",
    activity_label: "done",
    summary_preview: `Detailed summary for task ${i}`,
    diff_stat: "2 files changed, 10 insertions(+)",
    changed_files: [`src/file_${i}.ts`],
    changed_file_stats: [{ path: `src/file_${i}.ts`, additions: 10, deletions: 2 }],
    created_at: NOW_SEC - 10_000 + i * 10,
    started_at: NOW_SEC - 9_999 + i * 10,
    finished_at: NOW_SEC - 9_990 + i * 10,
    elapsed_sec: 9,
    effective_cwd: "/workspace/project",
    project_root: "/workspace/project",
  }));
  const topo = topologyFor(
    jobs,
    null,
    "done",
    {
      tone: "done",
      label: "All clear",
      active_count: 0,
      completed_count: jobs.length,
      total_count: jobs.length,
      hotspot: null,
    },
    null,
    {
      state: "idle",
      brain_active: false,
      subagent_active: false,
      active_subagents: 0,
      source: "none",
      reason: null,
      cache_ttl_alert: false,
      health_summary: {
        context_used_pct: 10,
        context_warn_pct: 60,
        context_critical_pct: 80,
        cache_ttl_alert: false,
        cache_ttl_warning_enabled: true,
        active_subagents: 0,
        attention_open_count: 0,
        pending_completions_count: 0,
      },
    },
    { preserveNodeIds: new Set(["settled-002"]) },
  );

  // Brain + all 120 settled chains (never truncated at 40).
  assert.equal(topo.nodes.length, 121);
  const newest = topo.nodes.find((n) => n.id === "settled-119")!;
  assert.ok(newest.summary_excerpt.length > 0);
  assert.equal(newest.changed_file_stats.length, 1);
  assert.equal(newest.attempts.length, 1);

  const boundaryDetailed = topo.nodes.find((n) => n.id === "settled-096")!;
  assert.ok(boundaryDetailed.summary_excerpt.length > 0);
  assert.equal(boundaryDetailed.attempts.length, 1);

  const olderCompact = topo.nodes.find((n) => n.id === "settled-095")!;
  assert.ok(!olderCompact.summary_excerpt, "older settled node strips summary_excerpt");
  assert.deepEqual(olderCompact.attempts, []);
  assert.ok(!olderCompact.changed_files?.length, "older settled node strips changed_files");
  assert.ok(!olderCompact.changed_file_stats?.length, "older settled node strips changed_file_stats");
  assert.ok(!olderCompact.diff_stat, "older settled node strips diff_stat");
  assert.ok(!olderCompact.activity, "older settled node strips activity");
  assert.equal(olderCompact.title, "Settled 95");

  // Explicitly preserved older chain keeps full details.
  const pinnedOlder = topo.nodes.find((n) => n.id === "settled-002")!;
  assert.ok(pinnedOlder.summary_excerpt.length > 0);
  assert.equal(pinnedOlder.attempts.length, 1);
});
})();
