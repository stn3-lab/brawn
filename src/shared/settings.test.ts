import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { probeEnvironmentCapabilities } from "../jobs/capabilities";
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
        session_activation_mode: "always_on",
        default_executor: "claude",
        disabled_executors: ["codex"],
        sidebar_title_status: false,
        language: "zh",
        // Legacy/unknown keys in a patch are cleanly ignored.
        delegation_granularity: "fine",
        strict_delegate: false,
        context_warn_pct: 70,
      },
      { env: {}, pluginRoot: plugins },
    );
    assert.equal(updated.session_activation_mode, "always_on");
    assert.equal(updated.default_executor, "claude");
    assert.deepEqual(updated.disabled_executors, ["codex"]);
    assert.equal(updated.sidebar_title_status, false);
    assert.equal(updated.language, "zh");
    assert.equal("strict_delegate" in updated, false);
    assert.equal("context_warn_pct" in updated, false);

    const saved = readConfig(state);
    assert.deepEqual(saved.cockpit_api, { enabled: false });
    assert.equal(saved.keep_me, 42);
    assert.equal(saved.default_executor, "claude");
    assert.equal(saved.session_activation_mode, "always_on");
    assert.equal(saved.sidebar_title_status, false);
    assert.equal("strict_delegate" in saved, false);

    // Environment wins for a process, but the persisted user choice stays put.
    const effective = readUnifiedSettings(state, {
      env: {
        BRAWN_DEFAULT_EXECUTOR: "codex",
        BRAWN_SESSION_ACTIVATION_MODE: "opt_in",
        BRAWN_SIDEBAR_TITLE_STATUS: "true",
      },
      pluginRoot: plugins,
    });
    assert.equal(effective.default_executor, "codex");
    assert.equal(effective.session_activation_mode, "opt_in");
    assert.equal(effective.sidebar_title_status, true);
    assert.deepEqual(effective.env_overrides, {
      default_executor: "BRAWN_DEFAULT_EXECUTOR",
      session_activation_mode: "BRAWN_SESSION_ACTIVATION_MODE",
      sidebar_title_status: "BRAWN_SIDEBAR_TITLE_STATUS",
    });
    assert.equal(readConfig(state).default_executor, "claude");
    assert.equal(readConfig(state).session_activation_mode, "always_on");

    updateUnifiedSettings(state, { disabled_executors: [] }, { env: {}, pluginRoot: plugins });
    assert.equal(setDefaultExecutor(state, "codex", { env: {}, pluginRoot: plugins }), "codex");
    assert.equal(readConfig(state).default_executor, "codex");
    assert.equal(readConfig(state).keep_me, 42);

    const before = fs.readFileSync(configPath, "utf8");
    for (const [patch, pattern] of [
      [{ language: "klingon" }, /Invalid language/],
      [{ default_executor: "bogus" }, /Invalid default executor/],
      [{ session_activation_mode: "always" }, /Invalid session activation mode/],
      [{ sidebar_title_status: "yes" }, /sidebar_title_status must be a boolean/],
      [{ disabled_executors: "dsh" }, /disabled_executors must be an array/],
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
      "balanced",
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

    // Granularity is env-only now; persisted legacy key is ignored.
    assert.equal(
      resolveGranularity(fixture.state, { env: {}, pluginRoot: fixture.plugins }),
      "balanced",
    );
    assert.equal(
      resolveGranularity(fixture.state, {
        env: { BRAWN_GRANULARITY: "coarse" },
        pluginRoot: fixture.plugins,
      }),
      "coarse",
    );
    assert.equal(
      resolveDefaultExecutor(fixture.plugins, fixture.state, {}),
      "claude",
    );
    const settings = readUnifiedSettings(fixture.state, {
      env: {},
      pluginRoot: fixture.plugins,
    });
    assert.equal(settings.default_executor, "claude");
    assert.deepEqual(settings.env_overrides, {});

    // Explicit env still wins for the process.
    const overridden = readUnifiedSettings(fixture.state, {
      env: {
        BRAWN_DEFAULT_EXECUTOR: "codex",
      },
      pluginRoot: fixture.plugins,
    });
    assert.equal(overridden.default_executor, "codex");
    assert.deepEqual(overridden.env_overrides, {
      default_executor: "BRAWN_DEFAULT_EXECUTOR",
    });
    assert.equal(readConfig(fixture.state).default_executor, "claude");

    let state = cockpit(fixture);
    assert.equal(state.settings.default_executor, "claude");
    assert.equal(state.delegation_granularity, "balanced");
    assert.equal(state.default_executor, "claude");
    assert.equal(state.dashboard.default_executor, "claude");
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
    assert.equal(state.settings.default_executor, "claude");
    assert.equal(state.delegation_granularity, "balanced");
    assert.equal(state.default_executor, "claude");
    assert.equal(state.dashboard.default_executor, "claude");
    (fixture.manager as Dict).getDashboardState = original;
  } finally {
    cleanup(fixture.base);
  }
});

test("legacy keys in config.json never break readUnifiedSettings and are preserved on write", () => {
  const fixture = setup();
  try {
    fs.writeFileSync(
      path.join(fixture.state, "config.json"),
      JSON.stringify({
        developer_tools_enabled: true,
        context_warn_pct: 90,
        context_critical_pct: 40,
        sidebar_title_style: "symbols",
        strict_delegate: false,
        poll_guard_enabled: false,
        delegation_granularity: "fine",
        default_executor: "claude",
      }),
      "utf8",
    );
    const read = readUnifiedSettings(fixture.state, {
      env: {},
      pluginRoot: fixture.plugins,
    });
    assert.equal(read.default_executor, "claude");
    assert.equal(read.language, "auto");
    assert.equal(read.sidebar_title_status, true);
    assert.equal(read.session_activation_mode, "opt_in");
    assert.deepEqual(Object.keys(read).sort(), [
      "default_executor",
      "disabled_executors",
      "env_overrides",
      "language",
      "session_activation_mode",
      "sidebar_title_status",
    ]);

    updateUnifiedSettings(
      fixture.state,
      { language: "en" },
      { env: {}, pluginRoot: fixture.plugins },
    );
    const disk = readConfig(fixture.state);
    assert.equal(disk.language, "en");
    assert.equal(disk.developer_tools_enabled, true);
    assert.equal(disk.context_warn_pct, 90);
    assert.equal(disk.sidebar_title_style, "symbols");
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
