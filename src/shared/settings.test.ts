import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  probeEnvironmentCapabilities,
  probeEnvironmentCapabilitiesAsync,
} from "../jobs/capabilities";
import {
  attentionForJobs,
  buildCockpitState,
  lifecycleFor,
  computeBrainState,
} from "../cockpit/cockpit_bridge";
import {
  ContextMonitor,
  sessionUsageFromSteps,
  CLAUDE_CONTEXT_WINDOW,
  DEFAULT_CONTEXT_WINDOW,
  reconcileContextBuckets,
  windowLimitFor,
} from "../cockpit/context_monitor";
import { dismissAttention } from "../wake/attention";
import { JobManager } from "../jobs/jobs";
import { GenericHostAdapter } from "../adapters/generic_adapter";
import { createDaemonServer } from "../daemon/server";
import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  setDefaultExecutor,
  updateUnifiedSettings,
  resolveDefaultExecutor,
  resolveGranularity,
} from "./settings";
import {
  atomicWriteJson,
  withFileLock,
} from "./utils";
import * as http from "node:http";
import {
  BRAIN_HOOK_FRESH_SEC,
  clearBrainRpcCache,
  detectBrainActivity,
  readBrainHookState,
  recordBrainIdle,
  recordBrainRunning,
} from "../cockpit/brain_state";
import {
  writePendingCompletions,
  readPendingCompletions,
} from "../wake/pending_completions";
import { runNotifierTick } from "../wake/notifier";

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

test("unified settings persist atomically, preserve unknown keys, and reject invalid ranges", () => {
  const base = tmp();
  const state = path.join(base, "state");
  const plugins = path.join(base, "plugins");
  fs.mkdirSync(plugins, { recursive: true });
  try {
    const configPath = path.join(state, "config.json");
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(
      configPath,
      JSON.stringify({ cockpit_api: { enabled: false }, keep_me: 42 }),
      "utf8",
    );

    assert.deepEqual(
      readUnifiedSettings(state, { env: {}, pluginRoot: plugins }),
      DEFAULT_UNIFIED_SETTINGS,
    );

    const updated = updateUnifiedSettings(
      state,
      {
        delegation_granularity: "fine",
        default_executor: "claude",
        strict_delegate: false,
        poll_guard_enabled: false,
        context_warn_pct: 70,
        context_critical_pct: 80,
        ttl_warning_enabled: false,
        ttl_warning_minutes: 1,
        language: "zh",
      },
      { env: {}, pluginRoot: plugins },
    );
    assert.equal(updated.delegation_granularity, "fine");
    assert.equal(updated.default_executor, "claude");
    assert.equal(updated.strict_delegate, false);
    assert.equal(updated.poll_guard_enabled, false);
    assert.equal(updated.context_warn_pct, 70);
    assert.equal(updated.context_critical_pct, 80);
    assert.equal(updated.ttl_warning_enabled, false);
    assert.equal(updated.ttl_warning_minutes, 1);
    assert.equal(updated.language, "zh");

    const saved = readConfig(state);
    assert.deepEqual(saved.cockpit_api, { enabled: false });
    assert.equal(saved.keep_me, 42);
    assert.equal(saved.default_executor, "claude");

    // Environment wins for a process, but the persisted user choice stays put.
    const effective = readUnifiedSettings(state, {
      env: {
        BRAWN_GRANULARITY: "coarse",
        BRAWN_DEFAULT_EXECUTOR: "codex",
        BRAWN_STRICT_DELEGATE: "1",
        BRAWN_POLL_GUARD_DISABLE: "false",
      },
      pluginRoot: plugins,
    });
    assert.equal(effective.delegation_granularity, "coarse");
    assert.equal(effective.default_executor, "codex");
    assert.equal(effective.strict_delegate, true);
    assert.equal(effective.poll_guard_enabled, true);
    assert.deepEqual(effective.env_overrides, {
      delegation_granularity: "BRAWN_GRANULARITY",
      default_executor: "BRAWN_DEFAULT_EXECUTOR",
      strict_delegate: "BRAWN_STRICT_DELEGATE",
      poll_guard_enabled: "BRAWN_POLL_GUARD_DISABLE",
    });
    assert.equal(readConfig(state).delegation_granularity, "fine");
    assert.equal(readConfig(state).default_executor, "claude");

    assert.equal(setDefaultExecutor(state, "codex", { env: {}, pluginRoot: plugins }), "codex");
    assert.equal(readConfig(state).default_executor, "codex");
    assert.equal(readConfig(state).keep_me, 42);

    const before = fs.readFileSync(configPath, "utf8");
    for (const [patch, pattern] of [
      [{ language: "klingon" }, /Invalid language/],
      [{ context_warn_pct: "high" }, /context_warn_pct/],
      [{ context_warn_pct: 999 }, /context_warn_pct must be between 30 and 90/],
      [{ context_critical_pct: 10 }, /context_critical_pct must be between 40 and 98/],
      [{ ttl_warning_minutes: 999 }, /ttl_warning_minutes must be between 1 and 30/],
    ] as Array<[Record<string, unknown>, RegExp]>) {
      assert.throws(
        () => updateUnifiedSettings(state, patch, { env: {}, pluginRoot: plugins }),
        pattern,
      );
      assert.equal(fs.readFileSync(configPath, "utf8"), before);
    }
  } finally {
    cleanup(base);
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

test("developer_tools_enabled defaults to false and persists through /api/settings", async () => {
  const fixture = setup();
  const server = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: new GenericHostAdapter(),
    mode: "standalone",
    token: "test-token",
  });
  const bound = await server.start(0);
  try {
    assert.equal(DEFAULT_UNIFIED_SETTINGS.developer_tools_enabled, false);
    assert.equal(
      readUnifiedSettings(fixture.state, { env: {}, pluginRoot: fixture.plugins })
        .developer_tools_enabled,
      false,
    );

    const response = await fetch(`${bound.url}/api/settings`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        settings: { developer_tools_enabled: true },
      }),
    });
    assert.equal(response.status, 200);
    const body = (await response.json()) as Dict;
    assert.equal(body.ok, true);
    assert.equal(body.settings.developer_tools_enabled, true);
    assert.equal(readConfig(fixture.state).developer_tools_enabled, true);
    assert.equal(
      readUnifiedSettings(fixture.state, { env: {}, pluginRoot: fixture.plugins })
        .developer_tools_enabled,
      true,
    );

    // Invalid types are rejected without clobbering the persisted value.
    const bad = await fetch(`${bound.url}/api/settings`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        settings: { developer_tools_enabled: "yes" },
      }),
    });
    assert.equal(bad.status, 400);
    assert.equal(readConfig(fixture.state).developer_tools_enabled, true);
  } finally {
    await server.stop();
    cleanup(fixture.base);
  }
});

test("updateUnifiedSettings validates developer_tools_enabled as a boolean", () => {
  const base = tmp();
  const state = path.join(base, "state");
  fs.mkdirSync(state, { recursive: true });
  try {
    const updated = updateUnifiedSettings(
      state,
      { developer_tools_enabled: true },
      { env: {}, pluginRoot: path.join(base, "plugins") },
    );
    assert.equal(updated.developer_tools_enabled, true);
    assert.throws(
      () =>
        updateUnifiedSettings(
          state,
          { developer_tools_enabled: 1 },
          { env: {}, pluginRoot: path.join(base, "plugins") },
        ),
      /developer_tools_enabled/,
    );
    assert.equal(readConfig(state).developer_tools_enabled, true);
  } finally {
    cleanup(base);
  }
});
})();

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "brawn-v6-"): string {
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
  fixture.manager.saveMeta(full);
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

test("pluginRoot config.json is ignored while state config and env overrides drive settings", () => {
  const fixture = setup();
  try {
    // Legacy <pluginRoot>/config.json must be ignored when state config is absent.
    fs.writeFileSync(
      path.join(fixture.plugins, "config.json"),
      JSON.stringify({
        delegation_granularity: "coarse",
        default_executor: "codex",
      }),
      "utf8",
    );
    assert.equal(
      resolveGranularity(fixture.state, { env: {}, pluginRoot: fixture.plugins }),
      DEFAULT_UNIFIED_SETTINGS.delegation_granularity,
    );
    assert.equal(
      resolveDefaultExecutor(fixture.plugins, fixture.state, {}),
      DEFAULT_UNIFIED_SETTINGS.default_executor,
    );

    fs.writeFileSync(
      path.join(fixture.state, "config.json"),
      JSON.stringify({
        delegation_granularity: "fine",
        default_executor: "claude",
      }),
      "utf8",
    );

    assert.equal(
      resolveGranularity(fixture.state, { env: {}, pluginRoot: fixture.plugins }),
      "fine",
    );
    assert.equal(
      resolveDefaultExecutor(fixture.plugins, fixture.state, {}),
      "claude",
    );
    const settings = readUnifiedSettings(fixture.state, {
      env: {},
      pluginRoot: fixture.plugins,
    });
    assert.equal(settings.delegation_granularity, "fine");
    assert.equal(settings.default_executor, "claude");
    assert.deepEqual(settings.env_overrides, {});

    // Explicit env still wins for the process.
    const overridden = readUnifiedSettings(fixture.state, {
      env: {
        BRAWN_GRANULARITY: "coarse",
        BRAWN_DEFAULT_EXECUTOR: "codex",
      },
      pluginRoot: fixture.plugins,
    });
    assert.equal(overridden.delegation_granularity, "coarse");
    assert.equal(overridden.default_executor, "codex");
    assert.deepEqual(overridden.env_overrides, {
      delegation_granularity: "BRAWN_GRANULARITY",
      default_executor: "BRAWN_DEFAULT_EXECUTOR",
    });
    assert.equal(readConfig(fixture.state).delegation_granularity, "fine");
    assert.equal(readConfig(fixture.state).default_executor, "claude");

    let state = cockpit(fixture);
    assert.equal(state.settings.delegation_granularity, "fine");
    assert.equal(state.settings.default_executor, "claude");
    assert.equal(state.delegation_granularity, "fine");
    assert.equal(state.default_executor, "claude");
    assert.equal(state.dashboard.delegation_granularity, "fine");
    assert.equal(state.dashboard.default_executor, "claude");
    assert.equal(state.context.settings.delegation_granularity, "fine");
    assert.equal(state.context.settings.default_executor, "claude");

    // A stale dashboard/manifest value must NOT overwrite the persisted choice.
    const original = fixture.manager.getDashboardState.bind(fixture.manager);
    (fixture.manager as Dict).getDashboardState = (options: Dict = {}) => ({
      ...original(options),
      delegation_granularity: "coarse",
      default_executor: "codex",
      settings: { delegation_granularity: "coarse", default_executor: "codex" },
    });
    state = cockpit(fixture);
    assert.equal(state.settings.delegation_granularity, "fine");
    assert.equal(state.settings.default_executor, "claude");
    assert.equal(state.delegation_granularity, "fine");
    assert.equal(state.default_executor, "claude");
    assert.equal(state.dashboard.delegation_granularity, "fine");
    assert.equal(state.dashboard.default_executor, "claude");
    (fixture.manager as Dict).getDashboardState = original;
  } finally {
    cleanup(fixture.base);
  }
});

test("backend settings enforce critical >= warn + 5 within the valid range", () => {
  const fixture = setup();
  try {
    const highWarn = updateUnifiedSettings(
      fixture.state,
      { context_warn_pct: 90, context_critical_pct: 80 },
      { env: {}, pluginRoot: fixture.plugins },
    );
    assert.equal(highWarn.context_warn_pct, 90);
    assert.equal(highWarn.context_critical_pct, 95);

    const lowCritical = updateUnifiedSettings(
      fixture.state,
      { context_warn_pct: 60, context_critical_pct: 62 },
      { env: {}, pluginRoot: fixture.plugins },
    );
    assert.equal(lowCritical.context_warn_pct, 60);
    assert.equal(lowCritical.context_critical_pct, 65);
    assert.equal(readConfig(fixture.state).context_critical_pct, 65);
  } finally {
    cleanup(fixture.base);
  }
});

test("disabled_executors normalizes canonically, validates strictly, and auto-failovers default_executor", () => {
  const fixture = setup();
  try {
    // Deduplicates and preserves canonical EXECUTOR_NAMES order.
    const saved = updateUnifiedSettings(
      fixture.state,
      { disabled_executors: ["agy", "claude", "agy"] },
      { env: {}, pluginRoot: fixture.plugins },
    );
    assert.deepEqual(saved.disabled_executors, ["claude", "agy"]);
    assert.equal(saved.default_executor, "dsh");

    // Disabling current default auto-switches to first remaining enabled & available executor.
    const switched = updateUnifiedSettings(
      fixture.state,
      { disabled_executors: ["dsh", "agy"] },
      {
        env: {},
        pluginRoot: fixture.plugins,
        availableExecutors: ["codex"],
      },
    );
    assert.deepEqual(switched.disabled_executors, ["dsh", "agy"]);
    assert.equal(switched.default_executor, "codex");

    // Without capability hints, disabling current default switches to first remaining enabled executor.
    const fallbackEnabled = updateUnifiedSettings(
      fixture.state,
      { disabled_executors: ["dsh", "codex"] },
      { env: {}, pluginRoot: fixture.plugins },
    );
    assert.equal(fallbackEnabled.default_executor, "claude");

    // Respects BRAWN_DEFAULT_EXECUTOR env override (does not rewrite persisted default_executor).
    updateUnifiedSettings(
      fixture.state,
      { disabled_executors: [], default_executor: "dsh" },
      { env: {}, pluginRoot: fixture.plugins },
    );
    const withEnv = updateUnifiedSettings(
      fixture.state,
      { disabled_executors: ["dsh"] },
      { env: { BRAWN_DEFAULT_EXECUTOR: "dsh" }, pluginRoot: fixture.plugins },
    );
    assert.equal(withEnv.default_executor, "dsh");
    assert.equal(readConfig(fixture.state).default_executor, "dsh");

    // Rejects setting a disabled executor as default_executor directly.
    assert.throws(
      () =>
        updateUnifiedSettings(
          fixture.state,
          { default_executor: "dsh" },
          { env: {}, pluginRoot: fixture.plugins },
        ),
      /Cannot set disabled executor/,
    );

    // Rejects malformed disabled_executors patches.
    assert.throws(
      () =>
        updateUnifiedSettings(
          fixture.state,
          { disabled_executors: "dsh" },
          { env: {}, pluginRoot: fixture.plugins },
        ),
      /must be an array/,
    );
    assert.throws(
      () =>
        updateUnifiedSettings(
          fixture.state,
          { disabled_executors: ["dsh", "bogus"] },
          { env: {}, pluginRoot: fixture.plugins },
        ),
      /Invalid disabled_executors/,
    );
  } finally {
    cleanup(fixture.base);
  }
});
})();
