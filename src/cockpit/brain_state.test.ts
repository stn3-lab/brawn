import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import {
  attentionForJobs,
  buildCockpitState,
  computeBrainState,
  lifecycleFor,
} from "./cockpit_bridge";
import {
  BRAIN_HOOK_FRESH_SEC,
  clearBrainRpcCache,
  detectBrainActivity,
  queryConversationRunState,
  readBrainHookState,
  SYNC_RPC_SCRIPT,
  recordBrainIdle,
  recordBrainRunning,
} from "./brain_state";
import {
  ContextMonitor,
  CLAUDE_CONTEXT_WINDOW,
  DEFAULT_CONTEXT_WINDOW,
  reconcileContextBuckets,
  windowLimitFor,
} from "./context_monitor";
import { JobManager } from "../jobs/jobs";
import { CockpitHarness } from "../../tests/helpers/cockpitHarness";
import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  updateUnifiedSettings,
  resolveDefaultExecutor,
  resolveGranularity,
} from "../shared/settings";
import {
  writePendingCompletions,
  readPendingCompletions,
} from "../wake/pending_completions";
import { runNotifierTick } from "../wake/notifier";
/// <reference lib="dom" />

(() => {
// Live brain activity, transitive/cross-batch attention resolution, developer
// tools settings, and rich topology metadata.

type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "geminiron-v5-"): string {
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

test("brain is calm idle when there is no activity, attention or context pressure", () => {
  const fixture = setup();
  try {
    const state = cockpit(fixture);
    assert.equal(state.brain.state, "idle");
    assert.equal(state.brain.brain_active, false);
    assert.equal(state.brain.active_subagents, 0);
    assert.equal(state.brain.source, "none");
    assert.equal(state.brain.reason, null);
    assert.equal(state.brain.cache_ttl_alert, false);
    assert.equal(state.brain.health_summary.context_used_pct, 0);
    assert.equal(state.attention_open_count, 0);
  } finally {
    cleanup(fixture.base);
  }
});

test("PreInvocation -> Stop hook lifecycle makes the brain working with zero subagents", () => {
  const fixture = setup();
  const conversationId = "11111111-1111-4111-8111-111111111111";
  try {
    assert.equal(recordBrainRunning(fixture.state, conversationId, NOW_SEC), true);
    const running = readBrainHookState(fixture.state, conversationId);
    assert.equal(running?.status, "running");
    assert.equal(running?.updated_at, NOW_SEC);

    let state = cockpit(fixture, { conversationId });
    assert.equal(state.brain.state, "working");
    assert.equal(state.brain.brain_active, true);
    assert.equal(state.brain.active_subagents, 0);
    assert.equal(state.brain.source, "hook");

    assert.equal(recordBrainIdle(fixture.state, conversationId, NOW_SEC + 1), true);
    state = cockpit(fixture, { conversationId });
    assert.equal(state.brain.state, "idle");
    assert.equal(state.brain.brain_active, false);
    assert.equal(state.brain.source, "hook");
  } finally {
    cleanup(fixture.base);
  }
});

test("LS GetConversation RPC is authoritative over a stale hook file", async () => {
  const conversationId = "22222222-2222-4222-8222-222222222222";
  const base = tmp();
  const state = path.join(base, "state");
  fs.mkdirSync(state, { recursive: true });
  recordBrainRunning(state, conversationId, NOW_SEC);
  const requests: Dict[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => {
      requests.push({
        url: req.url,
        method: req.method,
        headers: req.headers,
        body: JSON.parse(body || "{}"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: { runState: "RUN_STATE_IDLE" } }));
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    clearBrainRpcCache();
    const result = await detectBrainActivity({
      stateDir: state,
      conversationId,
      now: NOW_SEC,
      env: {
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${address.port}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf-test",
      },
    });
    assert.equal(result.brain_active, false);
    assert.equal(result.source, "ls_rpc");
    assert.equal(result.reason, "RUN_STATE_IDLE");
    assert.equal(requests.length, 1);
    assert.equal(
      requests[0].url,
      "/product.v1.ConversationService/GetConversation",
    );
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].headers["connect-protocol-version"], "1");
    assert.equal(requests[0].headers["x-antigravity-csrf-token"], "csrf-test");
    assert.deepEqual(requests[0].body, { conversationId });

    // The sync cockpit path reuses the authoritative verdict obtained above
    // (a full sync HTTP probe is exercised by the production external LS).
    const fixture = setup({
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${address.port}`,
      ANTIGRAVITY_CSRF_TOKEN: "csrf-test",
    });
    try {
      const state2 = cockpit(fixture, { conversationId });
      assert.equal(state2.brain.state, "idle");
      assert.equal(state2.brain.brain_active, false);
      assert.equal(state2.brain.source, "ls_rpc");
    } finally {
      cleanup(fixture.base);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearBrainRpcCache();
    cleanup(base);
  }
});

test("loopback RPC normalizes localhost and bypasses proxy env", async () => {
  const conversationId = "44444444-4444-4444-8444-444444444444";
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ state: { runState: "RUN_STATE_RUNNING" } }));
    });
  });
  const previous = {
    HTTP_PROXY: process.env.HTTP_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY,
    ALL_PROXY: process.env.ALL_PROXY,
  };
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    process.env.HTTP_PROXY = "http://127.0.0.1:1";
    process.env.HTTPS_PROXY = "http://127.0.0.1:1";
    process.env.ALL_PROXY = "http://127.0.0.1:1";
    clearBrainRpcCache();
    const result = await queryConversationRunState(conversationId, {
      env: {
        ANTIGRAVITY_LS_ADDRESS: `localhost:${address.port}`,
        ANTIGRAVITY_CSRF_TOKEN: "csrf-test",
      },
    });
    assert.equal(result, true);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearBrainRpcCache();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("transcript fallback marks a fresh USER_INPUT or pending tool call as working", () => {
  const fixture = setup();
  const conversationId = "33333333-3333-4333-8333-333333333333";
  try {
    writeTranscript(fixture, conversationId, [
      {
        step_index: 0,
        source: "USER",
        type: "USER_INPUT",
        created_at: new Date(NOW_MS).toISOString(),
        content: "please continue",
      },
    ]);
    let state = cockpit(fixture, { conversationId });
    assert.equal(state.brain.state, "working");
    assert.equal(state.brain.brain_active, true);
    assert.equal(state.brain.source, "transcript");
    assert.equal(state.brain.reason, "USER_INPUT");

    writeTranscript(fixture, conversationId, [
      {
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW_MS).toISOString(),
        content: "calling a tool",
        tool_calls: [{ name: "run_command" }],
      },
    ]);
    state = cockpit(fixture, { conversationId });
    assert.equal(state.brain.brain_active, true);
    assert.equal(state.brain.source, "transcript");
    assert.equal(state.brain.reason, "PENDING_TOOL_CALL");

    // A final, complete model response is calm.
    writeTranscript(fixture, conversationId, [
      {
        step_index: 0,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        created_at: new Date(NOW_MS).toISOString(),
        content: "done",
        tool_calls: [],
      },
    ]);
    state = cockpit(fixture, { conversationId });
    assert.equal(state.brain.state, "idle");
    assert.equal(state.brain.source, "transcript");
  } finally {
    cleanup(fixture.base);
  }
});

test("stale running hooks expire after ten minutes without transcript activity", () => {
  const fixture = setup();
  const conversationId = "44444444-4444-4444-8444-444444444444";
  try {
    const staleAt = NOW_SEC - BRAIN_HOOK_FRESH_SEC - 60;
    recordBrainRunning(fixture.state, conversationId, staleAt);
    writeTranscript(
      fixture,
      conversationId,
      [
        {
          step_index: 0,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "finished long ago",
          tool_calls: [],
        },
      ],
      staleAt,
    );
    const state = cockpit(fixture, { conversationId });
    assert.equal(state.brain.brain_active, false);
    assert.equal(state.brain.state, "idle");
  } finally {
    cleanup(fixture.base);
  }
});

test("fresh running hook yields to a newer completed transcript", () => {
  const fixture = setup();
  const conversationId = "66666666-6666-4666-8666-666666666666";
  try {
    // PreInvocation wrote `running` 10s ago, but the model already finished and
    // appended a final PLANNER_RESPONSE 5s ago. The hook must not pin `working`.
    recordBrainRunning(fixture.state, conversationId, NOW_SEC - 10);
    writeTranscript(
      fixture,
      conversationId,
      [
        {
          step_index: 0,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          content: "finished after the hook fired",
          tool_calls: [],
        },
      ],
      NOW_SEC - 5,
    );
    const state = cockpit(fixture, { conversationId });
    assert.equal(state.brain.state, "idle");
    assert.equal(state.brain.brain_active, false);
    assert.equal(state.brain.source, "transcript");
  } finally {
    cleanup(fixture.base);
  }
});

test("brain orb reflects only the main brain (no attention/ttl/subagent contagion)", () => {
  const calm = {
    activity: { brain_active: false, source: "hook" as const, reason: "hook:Stop" },
    active_subagents: 0,
    attention_open_count: 0,
    context_used_pct: 10,
    context_warn_pct: 60,
    context_critical_pct: 80,
    ttl_risk: false,
    ttl_warning_enabled: true,
    pending_completions_count: 0,
  };
  assert.equal(computeBrainState(calm).state, "idle");
  assert.equal(
    computeBrainState({ ...calm, context_used_pct: 72 }).state,
    "warning",
  );
  const ttlOnly = computeBrainState({ ...calm, ttl_risk: true });
  assert.equal(ttlOnly.state, "idle");
  assert.equal(ttlOnly.cache_ttl_alert, true);
  assert.equal(ttlOnly.reason, null);
  assert.equal(
    computeBrainState({ ...calm, pending_completions_count: 2 }).state,
    "idle",
  );
  assert.equal(
    computeBrainState({ ...calm, attention_open_count: 1 }).state,
    "idle",
  );
  const subagents = computeBrainState({ ...calm, active_subagents: 2 });
  assert.equal(subagents.state, "idle");
  assert.equal(subagents.source, "subagents");
  assert.equal(
    computeBrainState({ ...calm, context_used_pct: 85 }).state,
    "error",
  );
  assert.equal(
    computeBrainState({ ...calm, main_brain_fault: true }).state,
    "error",
  );
  const working = computeBrainState({
    ...calm,
    activity: { brain_active: true, source: "ls_rpc", reason: "RUN_STATE_RUNNING" },
    attention_open_count: 3,
    context_used_pct: 10,
  });
  assert.equal(working.state, "working");
  assert.equal(working.reason, "RUN_STATE_RUNNING");
});

test("pending completions and subagent failures stay visible without recoloring the brain", () => {
  const fixture = setup();
  try {
    writePendingCompletions(fixture.state, [
      {
        id: "job-pending",
        job_id: "job-pending",
        conversation_id: "55555555-5555-4555-8555-555555555555",
        batch_id: "batch-v5",
        task_title: "deferred",
        status: "completed",
        summary: "done",
        message: "done",
        created_at: NOW_SEC,
        wake_deferred_at: NOW_SEC,
        wake_deferred_reason: "user_moved_on",
        confirmed_at: null,
        confirmed_by: null,
      },
    ]);
    let state = cockpit(fixture, {
      conversationId: "55555555-5555-4555-8555-555555555555",
    });
    assert.equal(state.brain.state, "idle");
    assert.equal(state.brain.reason, null);
    assert.equal(state.brain.health_summary.pending_completions_count, 1);
    writePendingCompletions(fixture.state, []);

    seedJob(fixture, {
      job_id: "latest-failure",
      status: "failed",
      exit_code: 1,
      batch_id: "batch-newest",
      created_at: NOW_SEC - 20,
      finished_at: NOW_SEC - 10,
    });
    state = cockpit(fixture);
    assert.equal(state.attention_open_count, 1);
    assert.equal(state.brain.state, "idle");
    assert.equal(state.brain.reason, null);
    const failedNode = state.topology.nodes.find(
      (node: Dict) => node.id === "latest-failure",
    );
    assert.equal(failedNode?.failure_code, "failed");
  } finally {
    cleanup(fixture.base);
  }
});

// ---------------------------------------------------------------------------
// Attention resolution
// ---------------------------------------------------------------------------
})();

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "geminiron-v6-"): string {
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
): void {
  const target = transcriptPath(fixture, conversationId);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    `${steps.map((step) => JSON.stringify(step)).join("\n")}\n`,
    "utf8",
  );
  fs.utimesSync(target, mtimeSec, mtimeSec);
}

function iso(date: Date): string {
  return date.toISOString();
}

function plannerStep(
  index: number,
  createdAt: Date,
  input: number,
  cacheRead: number,
  content = "ok",
): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    created_at: iso(createdAt),
    model: "gemini-3-pro",
    content,
    thinking: "",
    tool_calls: [],
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: 100,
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
    batch_id: "batch-v6",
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
    batchId: "batch-v6",
    limit: 40,
    ...options,
  }) as Dict;
}

// ---------------------------------------------------------------------------
// 1. Settings precedence + fresh update responses
// ---------------------------------------------------------------------------

test("brain stays idle/working when subagents fail or time out", () => {
  const fixture = setup();
  try {
    const calm = {
      activity: { brain_active: false, source: "hook" as const, reason: "hook:Stop" },
      active_subagents: 0,
      attention_open_count: 0,
      context_used_pct: 10,
      context_warn_pct: 60,
      context_critical_pct: 80,
      ttl_risk: false,
      ttl_warning_enabled: true,
      pending_completions_count: 0,
    };
    const failed = computeBrainState({
      ...calm,
      attention_open_count: 3,
      pending_completions_count: 2,
      ttl_risk: true,
    });
    assert.equal(failed.state, "idle");
    assert.equal(failed.cache_ttl_alert, true);
    assert.equal(failed.health_summary.attention_open_count, 3);
    assert.equal(failed.health_summary.pending_completions_count, 2);

    seedJob(fixture, {
      job_id: "v6-subagent-timed-out",
      status: "timed_out",
      timeout_reason: "wall_clock",
      created_at: NOW_SEC - 600,
      finished_at: NOW_SEC,
    });
    seedJob(fixture, {
      job_id: "v6-subagent-loop-guard",
      status: "failed",
      timeout_reason: "loop_guard",
      loop_health: "tripped",
      loop_warning_reason: "循环熔断",
      created_at: NOW_SEC - 500,
      finished_at: NOW_SEC - 10,
    });
    const state = cockpit(fixture);
    assert.ok(state.attention_open_count >= 1);
    assert.equal(state.brain.state, "idle");
    assert.equal(state.brain.reason, null);
    const brainNode = state.topology.nodes.find((node: Dict) => node.id === "brain");
    assert.equal(brainNode?.status, "idle");
    assert.notEqual(brainNode?.orb_state, "failed");
    assert.notEqual(brainNode?.orb_state, "slow_warn");
    const timedOutNode = state.topology.nodes.find(
      (node: Dict) => node.id === "v6-subagent-timed-out",
    );
    assert.equal(timedOutNode?.failure_code, "timed_out");

    const working = computeBrainState({
      ...calm,
      activity: { brain_active: true, source: "transcript", reason: "USER_INPUT" },
      attention_open_count: 1,
    });
    assert.equal(working.state, "working");
  } finally {
    cleanup(fixture.base);
  }
});

test("low cache TTL at ~20% context stays a badge and keeps the brain calm", () => {
  const fixture = setup();
  try {
    updateUnifiedSettings(
      fixture.state,
      { ttl_warning_minutes: 1, ttl_warning_enabled: true },
      { env: {}, pluginRoot: fixture.plugins },
    );
    const activityAt = new Date(NOW_MS - 50_000);
    writeTranscript(
      fixture,
      "conv-ttl",
      [
        {
          step_index: 0,
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          created_at: iso(new Date(NOW_MS - 120_000)),
          content: "keep working",
        },
        plannerStep(1, activityAt, 95_000, 5_000, "ok"),
      ],
      NOW_SEC - 50,
    );
    const state = buildCockpitState(fixture.manager, fixture.monitor, {
      projectRoot: fixture.project,
      conversationId: "conv-ttl",
      window: "since_reset",
    }) as Dict;
    assert.ok(state.context.used_pct < state.context.warn_pct);
    assert.equal(state.context.ttl_risk, true);
    assert.equal(state.brain.state, "idle");
    assert.equal(state.brain.cache_ttl_alert, true);
    assert.equal(state.brain.health_summary.cache_ttl_alert, true);
    const brainNode = state.topology.nodes.find((node: Dict) => node.id === "brain");
    assert.notEqual(brainNode?.orb_state, "slow_warn");
    assert.notEqual(brainNode?.status, "warning");
  } finally {
    cleanup(fixture.base);
  }
});

// ---------------------------------------------------------------------------
// 4. Structured failure diagnostics
// ---------------------------------------------------------------------------

function runSyncRpcScript(url: string): Record<string, unknown> {
  const captured: Array<Record<string, unknown>> = [];
  const request = (
    _target: URL,
    options: Record<string, unknown>,
  ): { on: () => void; end: () => void } => {
    captured.push(options);
    return { on: () => {}, end: () => {} };
  };
  vm.runInNewContext(SYNC_RPC_SCRIPT, {
    require: (id: string) => {
      if (id === "node:http" || id === "node:https") {
        return { request };
      }
      if (id === "node:fs") {
        return {
          readFileSync: () =>
            JSON.stringify({
              url,
              token: "csrf-test",
              conversationId: "conversation",
              timeoutMs: 100,
            }),
        };
      }
      throw new Error(`unexpected require ${id}`);
    },
    URL,
    Buffer,
    JSON,
    process: { exit: () => {}, stdout: { write: () => {} } },
  });
  assert.equal(captured.length, 1);
  return captured[0];
}

test("sync RPC script relaxes TLS only for loopback HTTPS", () => {
  for (const url of [
    "https://127.0.0.1:1234/product",
    "https://[::1]:1234/product",
    "https://localhost:1234/product",
  ]) {
    assert.equal(runSyncRpcScript(url).rejectUnauthorized, false);
  }
  for (const url of [
    "https://example.com/product",
    "https://127.0.0.1.example.com/product",
    "http://127.0.0.1:1234/product",
  ]) {
    assert.equal("rejectUnauthorized" in runSyncRpcScript(url), false);
  }
});
})();
