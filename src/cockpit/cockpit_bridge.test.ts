import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  buildCockpitState,
  attentionForJobs,
  lifecycleFor,
  computeBrainState,
} from "./cockpit_bridge";
import { dismissAttention } from "../wake/attention";
import {
  ContextMonitor,
  sessionUsageFromSteps,
} from "./context_monitor";
import * as jobs from "../jobs/jobs";
import { JobManager } from "../jobs/jobs";
import {
  addPendingCompletion,
  writePendingCompletions,
} from "../wake/pending_completions";
import {
  safeRealpath,
  atomicWriteJson,
  withFileLock,
} from "../shared/utils";
import {
  probeEnvironmentCapabilities,
  probeEnvironmentCapabilitiesAsync,
} from "../jobs/capabilities";
import { CockpitHarness } from "../../tests/helpers/cockpitHarness";
import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  setDefaultExecutor,
  updateUnifiedSettings,
} from "../shared/settings";
import {
  BRAIN_HOOK_FRESH_SEC,
  clearBrainRpcCache,
  detectBrainActivity,
  readBrainHookState,
  recordBrainIdle,
  recordBrainRunning,
} from "./brain_state";
/// <reference lib="dom" />



type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 10, 29, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "brawn-cockpit-"): string {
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
  manager: jobs.JobManager;
  monitor: ContextMonitor;
}

function setup(): Fixture {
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
  const manager = new jobs.JobManager(state, {
    pluginRoot: plugins,
    now: () => NOW_SEC,
    env: {},
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
    clock: () => new Date(NOW_MS),
  });
  return { base, antigravity, plugins, state, project, manager, monitor };
}

function writeTranscript(
  antigravity: string,
  conversationId: string,
  steps: Dict[],
): void {
  const target = path.join(
    antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
    "utf8",
  );
}

function modelStep(index: number, createdMs: number, input: number, cached: number): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: new Date(createdMs).toISOString(),
    model: "gemini-4-hydrogen-tiered-high",
    input_tokens: input,
    cache_read_tokens: cached,
    output_tokens: 100,
    content: "Worked on the task.",
  };
}

function seedJob(
  fixture: Fixture,
  meta: Dict,
  options: {
    stdout?: string;
    summary?: string;
    telemetry?: Dict;
  } = {},
): Dict {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, options.stdout ?? "", "utf8");
  fs.writeFileSync(stderrPath, "", "utf8");
  fs.writeFileSync(lastMsgPath, options.summary ?? "", "utf8");
  const full: Dict = {
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 30,
    finished_at: NOW_SEC - 5,
    exit_code: 0,
    session_id: null,
    effective_cwd: fixture.project,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
    ...meta,
  };
  if (options.telemetry) {
    full.telemetry = options.telemetry;
  }
  const mtimeSec = typeof full.created_at === "number" ? full.created_at : NOW_SEC - 30;
  fs.utimesSync(stdoutPath, mtimeSec, mtimeSec);
  fs.utimesSync(stderrPath, mtimeSec, mtimeSec);
  fs.utimesSync(lastMsgPath, mtimeSec, mtimeSec);
  fixture.manager._save_meta(full);
  return full;
}

// ---------------------------------------------------------------------------
// Granularity persistence
// ---------------------------------------------------------------------------

test("setDelegationGranularity preserves unrelated config keys", () => {
  const fixture = setup();
  try {
    const configPath = path.join(fixture.state, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({ cockpit_api: { enabled: true, port: 45678 }, other: "keep" }),
      "utf8",
    );
    assert.equal(fixture.manager.setDelegationGranularity("fine"), "fine");
    const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(saved.delegation_granularity, "fine");
    assert.deepEqual(saved.cockpit_api, { enabled: true, port: 45678 });
    assert.equal(saved.other, "keep");
    assert.equal(fixture.manager.getDashboardState().delegation_granularity, "fine");
  } finally {
    cleanup(fixture.base);
  }
});

test("setDelegationGranularity validates values and leaves config unchanged", () => {
  const fixture = setup();
  try {
    const configPath = path.join(fixture.state, "config.json");
    const original = { delegation_granularity: "coarse", cockpit_api: { enabled: false } };
    fs.writeFileSync(configPath, JSON.stringify(original), "utf8");
    for (const value of ["", "unbounded", "BALANCED-ish", "  "]) {
      assert.throws(() => fixture.manager.setDelegationGranularity(value), /Invalid granularity/);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), original);
  } finally {
    cleanup(fixture.base);
  }
});

test("setDelegationGranularity creates config and normalizes case", () => {
  const fixture = setup();
  try {
    assert.equal(fixture.manager.setDelegationGranularity("  FINE "), "fine");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fixture.state, "config.json"), "utf8")), {
      delegation_granularity: "fine",
    });
  } finally {
    cleanup(fixture.base);
  }
});

// ---------------------------------------------------------------------------
// Unified payload builder
// ---------------------------------------------------------------------------

test("buildCockpitState exposes the unified snake_case schema", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "worker-a",
      task_title: "Implement parser",
      batch_id: "batch-a",
      status: "completed",
      depends_on: [],
      summary_preview: "Parser complete.",
    });
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-a",
    });
    assert.deepEqual(Object.keys(state), [
      "generated_at",
      "project_root",
      "project_name",
      "build_info",
      "doctor",
      "onboarding",
      "update",
      "capabilities",
      "executors",
      "settings",
      "default_executor",
      "delegation_granularity",
      "lifecycle",
      "attention_open_count",
      "priority_state",
      "brain",
      "pulse",
      "topology",
      "context",
      "dashboard",
      "session",
      "pending_completions",
      "pending_completions_count",
      "session_scorecard",
    ]);
    for (const key of [
      "conversation_id",
      "total_tokens",
      "window_limit",
      "used_pct",
      "warn_tokens",
      "cache_hit_rate",
      "is_latest_cold_start",
      "idle_sec",
      "ttl_risk",
      "ttl_remaining_sec",
      "buckets",
      "recent_turns",
      "turns",
      "turn_summary",
      "deferred",
      "details",
      "conversations",
      "alerts",
      "usage_5h",
      "usage_since_reset",
      "usage_windows",
      "usage_window",
      "usage_window_label",
      "usage_window_start_iso",
      "brain_tokens",
      "brain_turns",
      "local_tokens",
      "local_turns",
      "local_cost_usd",
      "offload_pct",
      "saved_tokens_estimate",
      "settings",
    ]) {
      assert.ok(key in state.context, `missing context.${key}`);
    }
    assert.deepEqual(Object.keys(state.context.usage_windows).sort(), [
      "5h",
      "7d",
      "all",
      "since_reset",
      "today",
    ]);
    assert.equal(state.context.usage_window, "since_reset");
    assert.equal(state.delegation_granularity, "balanced");
    assert.equal(state.capabilities.claude, false);
    assert.equal(state.capabilities.codex, false);
    assert.equal(state.priority_state, "done");
    assert.deepEqual(Object.keys(state.pulse), [
      "tone",
      "label",
      "active_count",
      "completed_count",
      "total_count",
      "hotspot",
    ]);
    assert.ok(state.dashboard.jobs.length >= 1);
    assert.equal(state.project_root, safeRealpath(fixture.project));
    assert.ok(!JSON.stringify(state).includes("待合并"));
    assert.ok(!JSON.stringify(state).includes("ready_to_merge"));
  } finally {
    cleanup(fixture.base);
  }
});

test("cockpit capabilities reflect the selected host environment", () => {
  const fixture = setup();
  try {
    const manager = new jobs.JobManager(fixture.state, {
      pluginRoot: fixture.plugins,
      now: () => NOW_SEC,
      env: { HOME: fixture.base, USERPROFILE: fixture.base },
      probeCapabilities: () => ({ dsh: true, claude: true, codex: false, agentapi: true }),
    });
    const state = buildCockpitState(manager, fixture.monitor);
    assert.deepEqual(state.capabilities, {
      dsh: true,
      claude: true,
      codex: false,
      agy: false,
      agentapi: true,
      dsh_tui_available: false,
    });
    assert.deepEqual(manager.getDashboardState().capabilities, {
      dsh: true,
      claude: true,
      codex: false,
      agentapi: true,
    });
    assert.equal(state.default_executor, "dsh");
  } finally {
    cleanup(fixture.base);
  }
});

test("sidebar session scope shows every batch/round of the active conversation only", () => {
  const fixture = setup();
  try {
    const conversationA = "aaaaaaaa-1111-4222-8333-444455556666";
    const conversationB = "bbbbbbbb-2222-4333-9444-555566667777";
    seedJob(fixture, {
      job_id: "a-old",
      task_title: "A old batch",
      batch_id: "batch-old",
      origin_conversation_id: conversationA,
      status: "completed",
    });
    seedJob(fixture, {
      job_id: "a-new",
      task_title: "A new batch",
      batch_id: "batch-new",
      origin_conversation_id: conversationA,
      status: "completed",
    });
    seedJob(fixture, {
      job_id: "b-other",
      task_title: "Other session",
      batch_id: "batch-other",
      origin_conversation_id: conversationB,
      status: "completed",
    });
    fs.writeFileSync(
      fixture.manager.conversationBindingPath,
      JSON.stringify({ conversation_id: conversationA, at: NOW_SEC }),
      "utf8",
    );

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      conversationId: conversationA,
      scope: "session",
    });
    assert.equal(state.session.conversation_id, conversationA);
    assert.equal(state.session.scoped, true);
    assert.equal(state.dashboard.batch_scope, "all");
    assert.equal(state.dashboard.focus_batch_id, null);
    assert.deepEqual(
      new Set(state.dashboard.jobs.map((job: Dict) => job.job_id)),
      new Set(["a-old", "a-new"]),
    );
    assert.ok(
      !state.dashboard.jobs.some((job: Dict) => job.job_id === "b-other"),
      "another session's history must not leak in",
    );
    assert.equal(
      state.dashboard.jobs.find((job: Dict) => job.job_id === "a-old").origin_conversation_id,
      conversationA,
    );
    assert.deepEqual(
      new Set(state.dashboard.batches.map((batch: Dict) => batch.batch_id)),
      new Set(["batch-old", "batch-new"]),
    );

    // Empty state for a session with no tasks: do not fall back to other sessions.
    fs.writeFileSync(
      fixture.manager.conversationBindingPath,
      JSON.stringify({ conversation_id: "cccccccc-3333-4444-a555-666677778888", at: NOW_SEC }),
      "utf8",
    );
    const empty = buildCockpitState(fixture.manager, fixture.monitor, {
      conversationId: "cccccccc-3333-4444-a555-666677778888",
      scope: "session",
    });
    assert.equal(empty.session.scoped, true);
    assert.equal(empty.dashboard.jobs.length, 0);
    assert.equal(empty.dashboard.summary.total, 0);

    // Explicit project/batch hints must never downgrade an explicit session
    // scope: the session remains the unit even when the caller also passes the
    // currently focused project and batch.
    const stillSession = fixture.manager.getDashboardState({
      scope: "session",
      conversationId: conversationA,
      projectRoot: fixture.project,
      batchId: "batch-new",
    });
    assert.deepEqual(
      new Set(stillSession.jobs.map((job: Dict) => job.job_id)),
      new Set(["a-old", "a-new"]),
    );
    assert.equal(stillSession.session.scoped, true);
    assert.equal(stillSession.batch_scope, "all");
    assert.equal(stillSession.focus_batch_id, null);
    assert.ok(
      !stillSession.jobs.some((job: Dict) => job.job_id === "b-other"),
      "another session's history must still not leak in",
    );
  } finally {
    cleanup(fixture.base);
  }
});

test("session_scorecard aggregates real job telemetry and context numbers", () => {
  const fixture = setup();
  try {
    const conversation = "dddddddd-4444-4555-b666-777788889999";
    writeTranscript(fixture.antigravity, conversation, [
      {
        step_index: 0,
        source: "USER",
        type: "USER_INPUT",
        created_at: new Date(NOW_MS - 60_000).toISOString(),
        content: "build it",
      },
      modelStep(1, NOW_MS - 30_000, 40_000, 20_000),
    ]);
    seedJob(fixture, {
      job_id: "dsh-score",
      executor: "dsh",
      origin_conversation_id: conversation,
      status: "completed",
      created_at: NOW_SEC - 10,
      finished_at: NOW_SEC,
      telemetry: {
        input_tokens: 500,
        cached_input_tokens: 400,
        net_new_input_tokens: 100,
        total_tokens: 1000,
        tool_calls: 3,
      },
    });
    seedJob(fixture, {
      job_id: "claude-score",
      executor: "claude",
      origin_conversation_id: conversation,
      status: "running",
      created_at: NOW_SEC - 5,
      finished_at: null,
      telemetry: {
        input_tokens: 250,
        cached_input_tokens: 100,
        net_new_input_tokens: 50,
        total_tokens: 500,
        tool_calls: 1,
      },
    });
    seedJob(fixture, {
      job_id: "codex-failed",
      executor: "codex",
      origin_conversation_id: conversation,
      status: "failed",
      created_at: NOW_SEC - 1,
      finished_at: NOW_SEC,
      telemetry: {},
    });
    fs.writeFileSync(
      fixture.manager.conversationBindingPath,
      JSON.stringify({ conversation_id: conversation, at: NOW_SEC }),
      "utf8",
    );
    addPendingCompletion(fixture.state, {
      id: "codex-old",
      job_id: "codex-old",
      conversation_id: conversation,
      batch_id: null,
      task_title: "deferred",
      status: "completed",
      summary: "deferred summary",
      message: "[Brawn] deferred",
      created_at: NOW_SEC,
      wake_deferred_at: NOW_SEC,
      wake_deferred_reason: "user_moved_on",
      confirmed_at: null,
      confirmed_by: null,
    });

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      conversationId: conversation,
      scope: "session",
    });
    const card = state.session_scorecard;
    assert.equal(card.tasks_total, 3);
    assert.equal(card.tasks_completed, 1);
    assert.equal(card.tasks_running, 1);
    assert.equal(card.tasks_failed, 1);
    assert.equal(card.subagent_tokens_total, 1500);
    assert.equal(card.subagent_cached_tokens, 500);
    assert.equal(card.subagent_cache_hit_rate, 0.6667);
    assert.equal(card.subagent_tool_calls, 4);
    assert.equal(card.subagent_wall_ms, 16_000);
    assert.deepEqual(card.by_executor, {
      dsh: { tasks: 1, tokens: 1000, token_share: 66.7 },
      claude: { tasks: 1, tokens: 500, token_share: 33.3 },
      codex: { tasks: 1, tokens: 0, token_share: 0 },
      agy: { tasks: 0, tokens: 0, token_share: 0 },
    });
    assert.equal(card.brain_context_tokens, state.context.total_tokens);
    assert.equal(card.brain_context_limit, state.context.window_limit);
    assert.equal(card.brain_used_pct, state.context.used_pct);
    assert.equal(
      card.offload_ratio,
      Math.round((1500 / (1500 + state.context.total_tokens)) * 1000) / 10,
    );
    assert.equal(card.estimated_brain_tokens_saved, 150);
    assert.match(card.estimated_brain_tokens_saved_basis, /净新增输入 token/);
    assert.equal(card.pending_completions_count, 1);
    assert.equal(state.pending_completions.length, 1);
    assert.equal(state.pending_completions[0].job_id, "codex-old");
  } finally {
    cleanup(fixture.base);
  }
});

test("review.cross_reviewed is true only across different executor engines", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "worker-cross",
      executor: "codex",
      role: "implementer",
      batch_id: "batch-review",
      status: "completed",
      depends_on: [],
    });
    seedJob(fixture, {
      job_id: "reviewer-cross",
      executor: "claude",
      role: "reviewer",
      batch_id: "batch-review",
      status: "completed",
      depends_on: ["worker-cross"],
      summary: "No blocking issues found.",
    });
    seedJob(fixture, {
      job_id: "worker-same",
      executor: "dsh",
      role: "implementer",
      batch_id: "batch-review",
      status: "completed",
      depends_on: [],
    });
    seedJob(fixture, {
      job_id: "reviewer-same",
      executor: "dsh",
      role: "reviewer",
      batch_id: "batch-review",
      status: "completed",
      depends_on: ["worker-same"],
      summary: "No blocking issues found.",
    });

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-review",
    });
    const cross = state.topology.nodes.find((node: Dict) => node.id === "worker-cross");
    const same = state.topology.nodes.find((node: Dict) => node.id === "worker-same");
    assert.ok(cross?.review);
    assert.ok(same?.review);
    assert.equal(cross.review.cross_reviewed, true);
    assert.equal(cross.review.reviewer_executor, "claude");
    assert.equal(same.review.cross_reviewed, false);
    assert.equal(same.review.reviewer_executor, "dsh");
  } finally {
    cleanup(fixture.base);
  }
});

test("cockpit maps a dsh job to the deepseek provider while keeping executor dsh", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "dsh-worker",
      executor: "dsh",
      task_title: "DeepSeek work",
      batch_id: "batch-dsh",
      status: "completed",
      depends_on: [],
      model: "deepseek-v4.1-flash",
      summary_preview: "Done.",
    });
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-dsh",
    });
    const job = state.topology.nodes.find((node: Dict) => node.id === "dsh-worker");
    assert.ok(job);
    assert.equal(job.executor, "dsh");
    assert.equal(job.model_provider, "deepseek");
    const dashboardJob = state.dashboard.jobs.find((item: Dict) => item.job_id === "dsh-worker");
    assert.equal(dashboardJob.vendor, "deepseek");
    assert.equal(dashboardJob.model_provider, "deepseek");
  } finally {
    cleanup(fixture.base);
  }
});

test("unknown resolved models never borrow the executor vendor", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "codex-unknown-model",
      executor: "codex",
      task_title: "Unknown model",
      batch_id: "batch-unknown",
      status: "completed",
      depends_on: [],
      summary_preview: "Done.",
    });
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-unknown",
    });
    const job = state.topology.nodes.find((node: Dict) => node.id === "codex-unknown-model");
    assert.ok(job);
    assert.equal(job.executor, "codex");
    assert.equal(job.model_provider, "");
    assert.equal(job.attempts[0]?.model_provider, "");
    const dashboardJob = state.dashboard.jobs.find(
      (item: Dict) => item.job_id === "codex-unknown-model",
    );
    assert.equal(dashboardJob.vendor, "openai");
    assert.equal(dashboardJob.model_provider, "");
  } finally {
    cleanup(fixture.base);
  }
});

test("priority precedence is tripped > warn > running > done > idle", () => {
  const fixture = setup();
  try {
    const cases: Array<[string, Dict[], string]> = [
      [
        "tripped",
        [
          { job_id: "j-tripped", status: "failed", loop_health: "tripped", timeout_reason: "loop_guard" },
          { job_id: "j-warn", status: "running", idle_state: "stalled" },
          { job_id: "j-running", status: "running" },
        ],
        "tripped",
      ],
      [
        "warn",
        [
          {
            job_id: "j-warn",
            status: "running",
            created_at: NOW_SEC - 1000,
            finished_at: null,
          },
          { job_id: "j-running", status: "running" },
          { job_id: "j-done", status: "completed" },
        ],
        "warn",
      ],
      [
        "running",
        [
          { job_id: "j-running", status: "running" },
          { job_id: "j-done", status: "completed" },
        ],
        "running",
      ],
      [
        "done",
        [
          { job_id: "j-done", status: "completed" },
          { job_id: "j-done-2", status: "completed" },
        ],
        "done",
      ],
      ["idle", [], "idle"],
    ];
    for (const [name, jobsInput, expected] of cases) {
      for (const dir of fs.readdirSync(fixture.manager.jobsDir)) {
        fs.rmSync(path.join(fixture.manager.jobsDir, dir), { recursive: true, force: true });
      }
      if (name === "idle") {
        // no jobs
      } else {
        for (const job of jobsInput) {
          seedJob(fixture, { ...job, batch_id: `batch-${name}` });
        }
      }
      const state = buildCockpitState(fixture.manager, fixture.monitor, {
        projectRoot: fixture.project,
        batchId: name === "idle" ? "__all__" : `batch-${name}`,
      });
      assert.equal(state.priority_state, expected, name);
      assert.equal(state.pulse.tone, expected, name);
    }
  } finally {
    cleanup(fixture.base);
  }
});

test("hotspot includes a compact job reference and severity", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "j-bad",
      task_title: "Bad worker",
      batch_id: "batch-h",
      status: "failed",
      loop_health: "tripped",
      timeout_reason: "loop_guard",
      loop_warning_reason: "循环熔断：达到硬性循环上限",
    });
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-h",
    });
    assert.equal(state.priority_state, "tripped");
    assert.deepEqual(Object.keys(state.pulse.hotspot ?? {}), [
      "job_id",
      "title",
      "severity",
      "message",
    ]);
    assert.equal(state.pulse.hotspot?.job_id, "j-bad");
    assert.equal(state.pulse.hotspot?.title, "Bad worker");
    assert.equal(state.pulse.hotspot?.severity, "critical");
  } finally {
    cleanup(fixture.base);
  }
});

test("topology derives brain -> workers -> reviewer edges from depends_on", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "worker-a",
      task_title: "Worker A",
      role: "implementer",
      executor: "codex",
      batch_id: "batch-t",
      status: "completed",
      depends_on: [],
    });
    seedJob(fixture, {
      job_id: "worker-b",
      task_title: "Worker B",
      role: "implementer",
      executor: "claude",
      batch_id: "batch-t",
      status: "running",
      depends_on: ["worker-a"],
    });
    seedJob(fixture, {
      job_id: "reviewer-a",
      task_title: "Review",
      role: "reviewer",
      executor: "codex",
      batch_id: "batch-t",
      status: "completed",
      depends_on: ["worker-a", "worker-b"],
    });
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-t",
    });
    assert.equal(state.topology.batch_id, "batch-t");
    const kinds = Object.fromEntries(state.topology.nodes.map((node) => [node.id, node.kind]));
    assert.equal(kinds.brain, "brain");
    assert.equal(kinds["worker-a"], "worker");
    assert.equal(kinds["worker-b"], "worker");
    assert.equal(kinds["reviewer-a"], "reviewer");
    const edges = new Set(state.topology.edges.map((edge) => `${edge.from}->${edge.to}`));
    assert.ok(edges.has("brain->worker-a"));
    assert.ok(edges.has("worker-a->worker-b"));
    assert.ok(edges.has("worker-a->reviewer-a"));
    assert.ok(edges.has("worker-b->reviewer-a"));
    for (const node of state.topology.nodes) {
      for (const key of [
        "id",
        "kind",
        "title",
        "executor",
        "status",
        "orb_state",
        "activity",
        "diff_scope",
        "review",
        "changed_files",
        "diff_stat",
        "summary_excerpt",
        "elapsed_sec",
      ]) {
        assert.ok(key in node, `missing node.${key}`);
      }
    }
    assert.ok(state.topology.nodes.every((node) => node.kind !== "reviewer" || node.id === "reviewer-a"));
  } finally {
    cleanup(fixture.base);
  }
});

test("resumed reviewer topology aggregates dependencies across its chain", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "worker-a",
      role: "implementer",
      executor: "codex",
      batch_id: "batch-r",
      depends_on: [],
    });
    seedJob(fixture, {
      job_id: "worker-b",
      role: "implementer",
      executor: "codex",
      batch_id: "batch-r",
      depends_on: [],
    });
    seedJob(fixture, {
      job_id: "review-root",
      role: "reviewer",
      executor: "claude",
      batch_id: "batch-r",
      status: "completed",
      depends_on: ["worker-a"],
      created_at: NOW_SEC - 60,
    });
    seedJob(fixture, {
      job_id: "review-retry",
      role: "reviewer",
      executor: "claude",
      batch_id: "batch-r",
      status: "completed",
      parent_job_id: "review-root",
      depends_on: [],
      created_at: NOW_SEC - 30,
    });

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-r",
    });
    const reviewer = state.topology.nodes.find((node) => node.id === "review-root");
    assert.ok(reviewer);
    assert.deepEqual(reviewer.depends_on, ["worker-a"]);
    const edges = new Set(state.topology.edges.map((edge) => `${edge.from}->${edge.to}`));
    assert.ok(edges.has("worker-a->review-root"));
    assert.ok(!edges.has("worker-b->review-root"));
    assert.ok(!edges.has("worker-a->review-retry"));
  } finally {
    cleanup(fixture.base);
  }
});

test("reviewer with empty dependencies across its chain attaches to brain", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "worker-a",
      role: "implementer",
      batch_id: "batch-empty-r",
      depends_on: [],
    });
    seedJob(fixture, {
      job_id: "worker-b",
      role: "implementer",
      batch_id: "batch-empty-r",
      depends_on: [],
    });
    seedJob(fixture, {
      job_id: "review-empty",
      role: "reviewer",
      executor: "claude",
      batch_id: "batch-empty-r",
      depends_on: [],
    });

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-empty-r",
    });
    const edges = new Set(state.topology.edges.map((edge) => `${edge.from}->${edge.to}`));
    assert.ok(edges.has("brain->review-empty"));
    assert.ok(!edges.has("worker-a->review-empty"));
    assert.ok(!edges.has("worker-b->review-empty"));
  } finally {
    cleanup(fixture.base);
  }
});

test("resumed reviewer still records its cross-review on the target implementer", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "impl-target",
      role: "implementer",
      executor: "codex",
      batch_id: "batch-xr",
      status: "completed",
      depends_on: [],
    });
    seedJob(
      fixture,
      {
        job_id: "cross-review-root",
        role: "reviewer",
        executor: "claude",
        batch_id: "batch-xr",
        status: "completed",
        depends_on: ["impl-target"],
        created_at: NOW_SEC - 60,
      },
      { summary: "Approved." },
    );
    seedJob(
      fixture,
      {
        job_id: "cross-review-retry",
        role: "reviewer",
        executor: "claude",
        batch_id: "batch-xr",
        status: "completed",
        parent_job_id: "cross-review-root",
        depends_on: [],
        created_at: NOW_SEC - 30,
      },
      { summary: "Changes requested: missing tests." },
    );

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-xr",
    });
    const implementer = state.topology.nodes.find((node) => node.id === "impl-target");
    assert.ok(implementer?.review, "the implementer must keep its review");
    assert.equal(implementer.review.status, "changes_requested");
    assert.equal(implementer.review.cross_reviewed, true);
    assert.equal(implementer.review.reviewer_job_id, "cross-review-retry");
  } finally {
    cleanup(fixture.base);
  }
});

test("resume chains fold into one topology node with attempts and remapped edges", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "chain-root",
      task_title: "续跑任务",
      batch_id: "batch-chain",
      status: "failed",
      executor: "codex",
      created_at: NOW_SEC - 120,
      finished_at: NOW_SEC - 100,
      depends_on: [],
    });
    seedJob(fixture, {
      job_id: "chain-retry",
      task_title: "续跑任务",
      batch_id: "batch-chain",
      status: "running",
      executor: "claude",
      model: "claude-sonnet-4-5",
      resolved_model: "claude-sonnet-4-5",
      model_provider: "anthropic",
      parent_job_id: "chain-root",
      created_at: NOW_SEC - 80,
      finished_at: null,
      depends_on: [],
    });
    seedJob(fixture, {
      job_id: "chain-next",
      task_title: "下游任务",
      batch_id: "batch-chain",
      status: "completed",
      executor: "dsh",
      depends_on: ["chain-retry"],
      created_at: NOW_SEC - 40,
      finished_at: NOW_SEC - 10,
    });

    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-chain",
    });
    const chainNodes = state.topology.nodes.filter(
      (node) => node.id === "chain-root" || node.id === "chain-retry",
    );
    assert.equal(chainNodes.length, 1, "resume chain must render as a single node");
    const folded = chainNodes[0];
    assert.equal(folded?.id, "chain-root");
    assert.equal(folded?.job_id, "chain-retry", "latest attempt supplies the visible job");
    assert.equal(folded?.attempt_count, 2);
    assert.deepEqual(
      folded?.attempts.map((attempt) => attempt.job_id),
      ["chain-root", "chain-retry"],
    );
    assert.deepEqual(
      folded?.attempts.map((attempt) => attempt.status),
      ["failed", "running"],
    );
    assert.equal(folded?.status, "running");
    assert.equal(folded?.executor, "claude");
    assert.equal(folded?.attempts[1]?.model_provider, "anthropic");
    assert.equal(folded?.attempts[0]?.created_at, NOW_SEC - 120);
    assert.equal(folded?.attempts[0]?.finished_at, NOW_SEC - 100);
    assert.ok((folded?.attempts[0]?.elapsed_sec ?? 0) >= 19);
    assert.equal(folded?.attempts[1]?.finished_at, null);

    const ids = new Set(state.topology.nodes.map((node) => node.id));
    for (const edge of state.topology.edges) {
      assert.notEqual(edge.from, edge.to, "folded topology must not contain a self loop");
      assert.ok(ids.has(edge.from), `edge source ${edge.from} must exist`);
      assert.ok(ids.has(edge.to), `edge target ${edge.to} must exist`);
    }
    const edges = new Set(state.topology.edges.map((edge) => `${edge.from}->${edge.to}`));
    assert.ok(edges.has("brain->chain-root"));
    assert.ok(edges.has("chain-root->chain-next"), "dependency on the retry must remap to its root");
    assert.ok(!edges.has("brain->chain-retry"));
    assert.ok(!edges.has("chain-root->chain-retry"));
  } finally {
    cleanup(fixture.base);
  }
});

test("TTL countdown and risk derive from idle time and heavy context", () => {
  const fixture = setup();
  try {
    writeTranscript(fixture.antigravity, "conv-ttl", [
      modelStep(0, NOW_MS - 120_000, 120_000, 20_000),
    ]);
    seedJob(fixture, {
      job_id: "j-ttl",
      task_title: "TTL",
      batch_id: "batch-ttl",
      status: "running",
    });
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-ttl",
      conversationId: "conv-ttl",
    });
    assert.ok(state.context.idle_sec >= 119);
    assert.ok(state.context.ttl_remaining_sec <= 181);
    assert.ok(state.context.ttl_remaining_sec > 0);
    assert.equal(state.context.ttl_risk, false);

    const idle = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-ttl",
      conversationId: "conv-ttl",
      window: null,
    });
    assert.equal(typeof idle.context.ttl_remaining_sec, "number");
  } finally {
    cleanup(fixture.base);
  }
});

test("TTL risk turns on near expiry for heavy context", () => {
  const fixture = setup();
  try {
    writeTranscript(fixture.antigravity, "conv-expiring", [
      modelStep(0, NOW_MS - 260_000, 150_000, 10_000),
    ]);
    seedJob(fixture, {
      job_id: "j-expiring",
      task_title: "Expiring",
      batch_id: "batch-exp",
      status: "completed",
    });
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-exp",
      conversationId: "conv-expiring",
    });
    assert.equal(state.context.ttl_risk, true);
    assert.ok(state.context.ttl_remaining_sec <= 40);
  } finally {
    cleanup(fixture.base);
  }
});

test("brain vs local offload savings and usage windows are calculated", () => {
  const fixture = setup();
  try {
    writeTranscript(fixture.antigravity, "conv-usage", [
      modelStep(0, NOW_MS - 3_600_000, 8_000, 2_000),
    ]);
    seedJob(
      fixture,
      {
        job_id: "j-local",
        task_title: "Local",
        batch_id: "batch-usage",
        status: "completed",
        created_at: NOW_SEC - 600,
        finished_at: NOW_SEC - 300,
      },
      {
        stdout: Array.from({ length: 7 }, () =>
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 0, output_tokens: 0 } }),
        ).join("\n"),
        telemetry: {
          turns: 7,
          input_tokens: 20_000,
          cached_input_tokens: 5_000,
          output_tokens: 5_000,
          total_tokens: 30_000,
          cost_usd: 0.25,
        },
      },
    );
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-usage",
      conversationId: "conv-usage",
    });
    assert.equal(state.context.local_tokens, 30_000);
    assert.equal(state.context.local_turns, 7);
    assert.equal(state.context.local_cost_usd, 0.25);
    assert.equal(state.context.brain_tokens, 10_100);
    assert.equal(state.context.saved_tokens_estimate, 19_900);
    assert.equal(state.context.offload_pct, 74.8);
    assert.equal(state.context.usage_5h.local_tokens, 30_000);
    assert.equal(state.context.usage_since_reset.local_tokens, 30_000);
    assert.ok(state.context.recent_turns.length <= 12);
    assert.ok(Array.isArray(state.context.buckets));
  } finally {
    cleanup(fixture.base);
  }
});

test("project_root scoping selects the new project conversation after clearing conversationId", () => {
  const fixture = setup();
  const projectA = fixture.project;
  const projectB = path.join(fixture.base, "project-b");
  try {
    fs.mkdirSync(projectB, { recursive: true });
    writeTranscript(fixture.antigravity, "conv-a", [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: new Date(NOW_MS - 20_000).toISOString(),
        content: `Editing file://${projectA}/src/app.ts`,
      },
      modelStep(1, NOW_MS - 20_000, 120_000, 20_000),
    ]);
    writeTranscript(fixture.antigravity, "conv-b", [
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: new Date(NOW_MS - 60_000).toISOString(),
        content: `Editing file://${projectB}/src/app.ts`,
      },
      modelStep(1, NOW_MS - 60_000, 80_000, 16_000),
    ]);

    const before = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: projectA,
      conversationId: "conv-a",
      window: "5h",
    });
    assert.equal(before.project_root, safeRealpath(projectA));
    assert.equal(before.context.conversation_id, "conv-a");

    // The UI clears conversationId when switching projects, so scoping must fall
    // back to the project's own conversation instead of the previous one.
    const after = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: projectB,
      conversationId: "",
      window: "5h",
    });
    assert.equal(after.project_root, safeRealpath(projectB));
    assert.equal(after.context.conversation_id, "conv-b");
  } finally {
    cleanup(fixture.base);
  }
});

test("B2 retried or dismissed loop-guard trip clears lifecycle and hotspot", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "guard-attempt-1",
      task_title: "loop guard attempt",
      batch_id: "batch-loop",
      status: "failed",
      loop_health: "tripped",
      timeout_reason: "loop_guard",
      created_at: NOW_SEC - 50,
      finished_at: NOW_SEC - 40,
    });
    seedJob(fixture, {
      job_id: "guard-attempt-2",
      parent_job_id: "guard-attempt-1",
      root_job_id: "guard-attempt-1",
      attempt_index: 1,
      attempt_count: 2,
      task_title: "loop guard retry",
      batch_id: "batch-loop",
      status: "completed",
      created_at: NOW_SEC - 30,
      finished_at: NOW_SEC - 10,
      verification: {
        diff_scope: {
          files_changed: 1,
          insertions: 3,
          deletions: 1,
          outside_allowed_paths: [],
        },
        review: { status: "approved", cross_reviewed: true },
      },
    });

    const retried = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-loop",
    });
    const retriedNode = retried.topology.nodes.find((node) => node.id === "guard-attempt-1");
    assert.equal(retriedNode?.attention.active, false);
    assert.equal(retriedNode?.attention.resolved_by, "retry");
    assert.equal(retried.attention_open_count, 0);
    assert.equal(retried.lifecycle, "done");
    assert.equal(retried.priority_state, "done");
    assert.equal(retried.pulse.hotspot, null);
  } finally {
    cleanup(fixture.base);
  }

  const dismissedFixture = setup();
  try {
    seedJob(dismissedFixture, {
      job_id: "guard-dismissed",
      task_title: "dismissed loop guard",
      batch_id: "batch-dismiss-loop",
      status: "failed",
      loop_health: "tripped",
      timeout_reason: "loop_guard",
      created_at: NOW_SEC - 20,
      finished_at: NOW_SEC - 10,
    });
    dismissAttention(dismissedFixture.state, {
      jobId: "guard-dismissed",
      nodeId: "guard-dismissed",
      conversationId: "binding-conv",
      dismissedAt: NOW_SEC,
    });
    const dismissed = buildCockpitState(dismissedFixture.manager, dismissedFixture.monitor, {
      projectRoot: dismissedFixture.project,
      batchId: "batch-dismiss-loop",
      conversationId: "binding-conv",
    });
    assert.equal(dismissed.attention_open_count, 0);
    assert.equal(dismissed.lifecycle, "idle");
    assert.equal(dismissed.pulse.hotspot, null);
  } finally {
    cleanup(dismissedFixture.base);
  }
});

test("M2 scorecard and attention are not truncated by the display limit", () => {
  const fixture = setup();
  try {
    // Oldest job is a failure so a 5-row display window hides it.
    seedJob(fixture, {
      job_id: "hidden-failure",
      task_title: "hidden failure",
      batch_id: "batch-large",
      status: "failed",
      created_at: NOW_SEC - 5_000,
      finished_at: NOW_SEC - 4_900,
    });
    for (let index = 0; index < 45; index += 1) {
      seedJob(fixture, {
        job_id: `bulk-${String(index).padStart(2, "0")}`,
        task_title: `bulk ${index}`,
        batch_id: "batch-large",
        status: "completed",
        created_at: NOW_SEC - 1_000 + index,
        finished_at: NOW_SEC - 900 + index,
        telemetry: {
          input_tokens: 10,
          cached_input_tokens: 5,
          net_new_input_tokens: 5,
          total_tokens: 10,
          tool_calls: 1,
        },
      });
    }
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-large",
      limit: 5,
    });
    assert.equal(state.dashboard.jobs.length, 5);
    assert.equal(state.dashboard.all_jobs.length, 46);
    assert.equal(state.session_scorecard.tasks_total, 46);
    assert.equal(state.session_scorecard.tasks_completed, 45);
    assert.equal(state.session_scorecard.tasks_failed, 1);
    assert.equal(state.attention_open_count, 1);
    assert.equal(state.lifecycle, "warn");
  } finally {
    cleanup(fixture.base);
  }
});

test("M1 dismiss_attention matches a globally unique job across stale conversation ids", () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "dismiss-chain-root",
      task_title: "dismiss chain",
      batch_id: "batch-dismiss-conv",
      status: "failed",
      loop_health: "tripped",
      timeout_reason: "loop_guard",
      created_at: NOW_SEC - 20,
      finished_at: NOW_SEC - 10,
    });
    fs.writeFileSync(
      fixture.manager.conversationBindingPath,
      JSON.stringify({ conversation_id: "stale-binding-conv", at: NOW_SEC }),
      "utf8",
    );
    // Simulate a dismissal written by a caller that only knew the stale hook
    // binding; the explicit polled conversation must still resolve it.
    dismissAttention(fixture.state, {
      jobId: "dismiss-chain-root",
      nodeId: "dismiss-chain-root",
      conversationId: "stale-binding-conv",
      dismissedAt: NOW_SEC,
    });
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      batchId: "batch-dismiss-conv",
      conversationId: "polled-conv",
    });
    assert.equal(state.attention_open_count, 0);
    assert.equal(state.lifecycle, "idle");
    assert.equal(state.pulse.hotspot, null);
  } finally {
    cleanup(fixture.base);
  }
});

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
  fixture.manager._save_meta(full);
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
  fixture.manager._save_meta(full);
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
})();
