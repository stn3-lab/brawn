import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as jobs from "../jobs/jobs";
import { JobManager } from "../jobs/jobs";
import * as server from "./server";
import { MCPServer } from "./server";
import {
  ContextMonitor,
  sessionUsageFromSteps,
  CLAUDE_CONTEXT_WINDOW,
  DEFAULT_CONTEXT_WINDOW,
  reconcileContextBuckets,
  windowLimitFor,
} from "../cockpit/context_monitor";
import {
  jsonl,
  sleepCommand,
  writeFile,
} from "../../tests/helpers/fakeCli";
import {
  callTool,
  cleanup,
  content,
  response,
  structured,
  tmp,
  waitFor,
  writeJob,
} from "../../tests/helpers/serverHarness";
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
import { dismissAttention } from "../wake/attention";
import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  setDefaultExecutor,
  updateUnifiedSettings,
  resolveDefaultExecutor,
  resolveGranularity,
} from "../shared/settings";
import {
  atomicWriteJson,
  withFileLock,
} from "../shared/utils";
import { runNotifierTick } from "../wake/notifier";
import { readPendingCompletions } from "../wake/pending_completions";

type Dict = Record<string, any>;
/// <reference lib="dom" />
// Unit coverage for the `app_job_action` / `manage_job` action surface and the
// dashboard payloads it returns: granularity, cockpit state, context monitor,
// open/refresh/detail/cancel, activity, resume chains and liveness.



function granularity(stateDir: string, pluginRoot: string, env: Record<string, string> = {}): string {
  return jobs.getDelegationGranularity(stateDir, { pluginRoot, env });
}

function dispatch(manager: jobs.JobManager, project: string, options: any = {}): any {
  return manager.dispatchTask({ prompt: "do the thing", cwd: project, ...options });
}

test("granularity defaults to balanced", () => {
  const stateDir = tmp();
  const pluginDir = tmp();
  try {
    assert.equal(granularity(stateDir, pluginDir, {}), "balanced");
  } finally {
    cleanup(stateDir, pluginDir);
  }
});

test("granularity environment override wins over config", () => {
  const stateDir = tmp();
  const pluginDir = tmp();
  try {
    writeFile(path.join(stateDir, "config.json"), JSON.stringify({ delegation_granularity: "fine" }));
    assert.equal(granularity(stateDir, pluginDir, { GEMINIRON_GRANULARITY: "coarse" }), "coarse");
  } finally {
    cleanup(stateDir, pluginDir);
  }
});

test("granularity plugin and state config precedence", () => {
  const stateDir = tmp();
  const pluginDir = tmp();
  try {
    writeFile(path.join(pluginDir, "config.json"), JSON.stringify({ delegation_granularity: "coarse" }));
    writeFile(path.join(stateDir, "config.json"), JSON.stringify({ delegation_granularity: "fine" }));
    // The persisted user choice always beats the shipped plugin default.
    assert.equal(granularity(stateDir, pluginDir, {}), "fine");
    fs.rmSync(path.join(stateDir, "config.json"));
    assert.equal(granularity(stateDir, pluginDir, {}), "coarse");
  } finally {
    cleanup(stateDir, pluginDir);
  }
});

test("granularity invalid values fall back to balanced", () => {
  const stateDir = tmp();
  const pluginDir = tmp();
  try {
    assert.equal(granularity(stateDir, pluginDir, { GEMINIRON_GRANULARITY: "maximum" }), "balanced");
    writeFile(path.join(stateDir, "config.json"), JSON.stringify({ delegation_granularity: "unbounded" }));
    assert.equal(granularity(stateDir, pluginDir, {}), "balanced");
  } finally {
    cleanup(stateDir, pluginDir);
  }
});

test("dashboard payload exposes granularity", () => {
  const stateDir = tmp();
  const pluginDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, {
      pluginRoot: pluginDir,
      env: { GEMINIRON_GRANULARITY: "fine" },
    });
    const state = manager.getDashboardState();
    assert.equal(state.delegation_granularity, "fine");
  } finally {
    cleanup(stateDir, pluginDir);
  }
});

test("set granularity action persists and refreshes dashboard", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  const pluginDir = tmp();
  try {
    writeFile(
      path.join(stateDir, "config.json"),
      JSON.stringify({ cockpit_api: { enabled: false }, keep_me: 42 }),
    );
    const manager = new jobs.JobManager(stateDir, {
      pluginRoot: pluginDir,
      env: {},
      buildCliCommand: () => sleepCommand(0.02),
    });
    const srv = new server.MCPServer(manager);
    const job = dispatch(manager, projectDir, { batchId: "batch-gran" });
    await manager.waitOrPoll([job.job_id], 5);
    const resp = response(
      await callTool(srv, "app_job_action", {
        action: "set_granularity",
        granularity: "fine",
        surface: "side_panel",
        batch_id: "batch-gran",
      }),
    );
    assert.equal(resp.result.isError, false);
    const structuredState = resp.result.structuredContent;
    assert.equal(structuredState.delegation_granularity, "fine");
    assert.equal(structuredState.surface, "side_panel");
    assert.equal(structuredState.focus_batch_id, "batch-gran");
    const summary = JSON.parse(resp.result.content[0].text);
    assert.equal(summary.action, "set_granularity");
    assert.equal(summary.granularity, "fine");
    const config = JSON.parse(fs.readFileSync(path.join(stateDir, "config.json"), "utf8"));
    assert.equal(config.delegation_granularity, "fine");
    assert.deepEqual(config.cockpit_api, { enabled: false });
    assert.equal(config.keep_me, 42);

    const invalid = response(
      await callTool(srv, "app_job_action", {
        action: "set_granularity",
        granularity: "maximum",
      }),
    );
    assert.equal(invalid.result.isError, true);
    assert.match(invalid.result.content[0].text, /Invalid granularity/);
  } finally {
    cleanup(stateDir, projectDir, pluginDir);
  }
});

test("get cockpit state action returns unified payload", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.02) });
    const srv = new server.MCPServer(manager);
    const job = dispatch(manager, projectDir, {
      taskTitle: "Cockpit job",
      batchId: "batch-cockpit",
      phase: "execute",
    });
    await manager.waitOrPoll([job.job_id], 5);
    const resp = response(
      await callTool(srv, "app_job_action", {
        action: "get_cockpit_state",
        project_root: projectDir,
        batch_id: "batch-cockpit",
        window: "since_reset",
        surface: "side_panel",
      }),
    );
    assert.equal(resp.result.isError, false);
    const state = resp.result.structuredContent;
    for (const key of [
      "generated_at",
      "project_root",
      "project_name",
      "capabilities",
      "delegation_granularity",
      "priority_state",
      "pulse",
      "topology",
      "context",
      "dashboard",
    ]) {
      assert.ok(key in state, `missing ${key}`);
    }
    assert.equal(state.dashboard.focus_batch_id, "batch-cockpit");
    assert.equal(state.priority_state, "done");
    assert.equal(state.topology.nodes[0].id, "brain");
    assert.ok(state.topology.nodes.some((node: Dict) => node.id === job.job_id));
    for (const key of [
      "conversations",
      "alerts",
      "details",
      "turns",
      "turn_summary",
      "usage_5h",
      "usage_since_reset",
      "usage_windows",
      "usage_window",
      "usage_window_label",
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
    const summary = JSON.parse(resp.result.content[0].text);
    assert.deepEqual(summary, {
      ok: true,
      unbound: false,
      priority_state: "done",
      jobs: 1,
      panel_open: null,
    });
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("app context monitor action refreshes and saves settings in the unified payload", async () => {
  const stateDir = tmp();
  const configDir = tmp();
  const antigravityDir = tmp();
  try {
    const conversationId = "conv-unified";
    const transcript = path.join(
      antigravityDir,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    writeFile(
      transcript,
      jsonl(
        {
          step_index: 1,
          source: "MODEL",
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: "2026-11-29T03:00:00.000Z",
          model: "gemini-4-hydrogen-tiered-high",
          input_tokens: 1000,
          cache_read_tokens: 9000,
          output_tokens: 200,
          content: "Unified side panel.",
        },
      ) + "\n",
    );
    const manager = new jobs.JobManager(stateDir, {
      pluginRoot: configDir,
      env: { ANTIGRAVITY_DIR: antigravityDir },
    });
    const monitor = new ContextMonitor({
      stateDir,
      antigravityDir,
      pluginsDir: configDir,
    });
    const srv = new server.MCPServer(manager, monitor);
    const refresh = response(
      await callTool(srv, "app_context_monitor_action", {
        action: "refresh",
        conversation_id: conversationId,
        window: "today",
      }),
    );
    assert.equal(refresh.result.isError, false);
    const refreshState = refresh.result.structuredContent;
    assert.equal(refreshState.surface, "context_monitor");
    assert.equal(refreshState.active_conversation_id, conversationId);
    assert.equal(refreshState.window, "today");
    assert.equal(refreshState.conversations[0].id, conversationId);
    assert.equal(refreshState.context.details.mcp_tools.total_count, 0);
    assert.ok(Array.isArray(refreshState.context.turns));
    assert.deepEqual(Object.keys(refreshState.usage).sort(), [
      "executors",
      "gemini",
    ]);
    assert.equal(refreshState.alerts.length, 0);

    const cockpitResp = response(
      await callTool(srv, "app_job_action", {
        action: "get_cockpit_state",
        conversation_id: conversationId,
        window: "today",
      }),
    );
    assert.equal(cockpitResp.result.isError, false);
    assert.deepEqual(Object.keys(cockpitResp.result.structuredContent.context.usage_windows).sort(), [
      "5h",
      "7d",
      "all",
      "since_reset",
      "today",
    ]);

    const update = response(
      await callTool(srv, "app_context_monitor_action", {
        action: "update_settings",
        settings: {
          context_warn_pct: 65,
          ttl_warning_minutes: 3,
          strict_delegate: false,
          poll_guard_enabled: false,
        },
        conversation_id: conversationId,
        window: "7d",
      }),
    );
    assert.equal(update.result.isError, false);
    const updateState = update.result.structuredContent;
    assert.equal(updateState.settings.context_warn_pct, 65);
    assert.equal(updateState.settings.ttl_warning_minutes, 3);
    assert.equal(updateState.settings.strict_delegate, false);
    assert.equal(updateState.settings.poll_guard_enabled, false);
    assert.equal(updateState.window, "7d");
    const persisted = JSON.parse(
      fs.readFileSync(path.join(stateDir, "config.json"), "utf8"),
    );
    assert.equal(persisted.context_warn_pct, 65);
    assert.equal(persisted.strict_delegate, false);
    assert.equal(
      fs.existsSync(path.join(stateDir, "monitor_settings.json")),
      false,
      "legacy split-brain settings file is retired",
    );
  } finally {
    cleanup(stateDir, configDir, antigravityDir);
  }
});

// ---------------------------------------------------------------------------
// Stream parser
// ---------------------------------------------------------------------------

test("dashboard payload exposes resolved model and orb state", () => {
  const stateDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {} });
    const jobId = "claude-model";
    const jobDir = path.join(manager.jobsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const now = Date.now() / 1000;
    const stdoutPath = path.join(jobDir, "stdout.log");
    writeFile(
      stdoutPath,
      jsonl(
        { type: "system", subtype: "init", model: "auto/deepseek-v4.1-flash[1m]" },
        {
          type: "assistant",
          timestamp: now,
          message: { content: [{ type: "thinking", thinking: "plan" }] },
        },
      ),
    );
    manager._save_meta({
      job_id: jobId,
      executor: "claude",
      role: "explorer",
      mode: "read_only",
      phase: "explore",
      status: "running",
      created_at: now - 30,
      finished_at: null,
      exit_code: null,
      session_id: null,
      effective_cwd: stateDir,
      stdout_path: stdoutPath,
      stderr_path: path.join(jobDir, "stderr.log"),
      last_msg_path: path.join(jobDir, "last_message.md"),
    });
    const job = manager._dashboard_job(manager.load_meta(jobId));
    assert.equal(job.vendor, "anthropic");
    assert.equal(job.resolved_model, "deepseek-v4.1-flash");
    assert.equal(job.model_provider, "deepseek");
    assert.equal(job.orb_state, "thinking");
    assert.ok(["Searching...", "Reasoning..."].includes(job.orb_status_text));

    const doneMeta = manager.load_meta(jobId);
    doneMeta.status = "completed";
    doneMeta.finished_at = now;
    manager._save_meta(doneMeta);
    const doneJob = manager._dashboard_job(manager.load_meta(jobId));
    assert.equal(doneJob.orb_state, "completed");
    assert.equal(doneJob.orb_status_text, "Done");
  } finally {
    cleanup(stateDir);
  }
});

// ---------------------------------------------------------------------------
// MCP protocol and async jobs
// ---------------------------------------------------------------------------

test("dashboard state includes batches and selected details", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.05) });
    const srv = new server.MCPServer(manager);
    const first = dispatch(manager, projectDir, {
      role: "explorer",
      taskTitle: "Explore",
      batchId: "batch-a",
      phase: "explore",
    });
    const second = dispatch(manager, projectDir, {
      role: "implementer",
      taskTitle: "Implement",
      batchId: "batch-a",
      phase: "execute",
      dependsOn: [first.job_id],
      assignmentReason: "Parallel work",
    });
    await manager.waitOrPoll([first.job_id, second.job_id], 5);

    const openResp = response(
      await callTool(srv, "app_get_dashboard_state", { project_root: projectDir }),
    );
    assert.equal(openResp.result.isError, false);
    const state = openResp.result.structuredContent;
    assert.equal(state.summary.total, 2);
    assert.equal(state.batches.length, 1);
    assert.equal(state.batches[0].batch_id, "batch-a");
    assert.deepEqual(state.batches[0].phases, ["execute", "explore"]);
    const jobsById = Object.fromEntries(state.jobs.map((job: Dict) => [job.job_id, job]));
    assert.deepEqual(jobsById[second.job_id].depends_on, [first.job_id]);
    assert.equal(jobsById[second.job_id].assignment_reason, "Parallel work");
    for (const field of ["generated_at", "focus_batch_id", "focus_job_id", "summary", "batches", "jobs", "selected_details"]) {
      assert.ok(field in state);
    }

    const stateResp = response(
      await callTool(srv, "app_get_dashboard_state", {
        selected_job_id: second.job_id,
        batch_id: "batch-a",
      }),
    );
    const appState = stateResp.result.structuredContent;
    assert.equal(appState.focus_batch_id, "batch-a");
    assert.equal(appState.focus_job_id, second.job_id);
    assert.equal(appState.selected_details.job_id, second.job_id);
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("app job action refresh returns dashboard state", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.05) });
    const srv = new server.MCPServer(manager);
    const job = dispatch(manager, projectDir, {
      role: "implementer",
      taskTitle: "Refresh me",
      batchId: "batch-refresh",
      phase: "execute",
    });
    await manager.waitOrPoll([job.job_id], 5);
    const resp = response(
      await callTool(srv, "app_job_action", {
        action: "refresh",
        batch_id: "batch-refresh",
        selected_job_id: job.job_id,
      }),
    );
    assert.equal(resp.result.isError, false);
    const state = resp.result.structuredContent;
    assert.equal(state.surface, "side_panel");
    assert.equal(state.focus_job_id, job.job_id);
    assert.equal(state.selected_details.job_id, job.job_id);
    assert.ok(state.jobs.some((item: Dict) => item.job_id === job.job_id));
    const summary = JSON.parse(resp.result.content[0].text);
    assert.equal(summary.action, "refresh");
    assert.equal(summary.surface, "side_panel");

    const direct = manager.appJobAction({ action: "refresh", batchId: "batch-refresh" });
    assert.equal((direct._structured as Dict).surface, "side_panel");
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("get details action and cancel", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { env: {}, buildCliCommand: () => sleepCommand(0.05) });
    const srv = new server.MCPServer(manager);
    const job = dispatch(manager, projectDir);
    await manager.waitOrPoll([job.job_id], 5);
    const detailsResp = response(
      await callTool(srv, "app_job_action", {
        action: "get_details",
        job_id: job.job_id,
        include_diff: false,
      }),
    );
    assert.equal(detailsResp.result.structuredContent.job_id, job.job_id);
    assert.equal(JSON.parse(detailsResp.result.content[0].text).action, "get_details");

    const cancelTarget = manager.dispatchTask({
      executor: "codex",
      prompt: "x",
      cwd: projectDir,
      idleTimeoutSec: 0,
    });
    const cancelResp = response(
      await callTool(srv, "app_job_action", { action: "cancel", job_id: cancelTarget.job_id }),
    );
    assert.ok(["canceled", "completed"].includes(cancelResp.result.structuredContent.status));
    assert.equal(manager.loadMeta(cancelTarget.job_id).status, "canceled");
    await manager.waitOrPoll([cancelTarget.job_id], 5);
  } finally {
    cleanup(stateDir, projectDir);
  }
});

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

function tmp(prefix = "geminiron-phase2-"): string {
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

test("app_job_action update_settings, probe_executors and dismiss_attention are wired", async () => {
  const fixture = setup();
  try {
    seedJob(fixture, {
      job_id: "action-failed",
      status: "failed",
      batch_id: "batch-actions",
    });
    const server = new MCPServer(fixture.manager, fixture.monitor);

    const updated = await server.callTool("app_job_action", {
      action: "update_settings",
      settings: { language: "en", ttl_warning_minutes: 7, context_warn_pct: 55 },
    });
    assert.equal(updated._content.ok, true);
    assert.equal(updated._content.settings.language, "en");
    assert.equal(updated._content.settings.ttl_warning_minutes, 7);
    assert.equal(readConfig(fixture.state).language, "en");

    const invalid = await server.callTool("app_job_action", {
      action: "update_settings",
      settings: { language: "klingon" },
    });
    assert.equal(invalid._isError, true);
    assert.equal(invalid.ok, false);
    assert.match(invalid.error, /Invalid language/);

    const missingSettings = await server.callTool("app_job_action", {
      action: "update_settings",
    });
    assert.equal(missingSettings._isError, true);
    assert.match(missingSettings.error, /settings must be an object/);

    const probed = await server.callTool("app_job_action", { action: "probe_executors" });
    assert.equal(probed._content.ok, true);
    assert.equal(probed._content.executors.length, 3);

    const missing = await server.callTool("app_job_action", {
      action: "dismiss_attention",
    });
    assert.equal(missing._isError, true);
    assert.match(missing.error, /job_id is required/);

    const dismissed = await server.callTool("app_job_action", {
      action: "dismiss_attention",
      job_id: "action-failed",
    });
    assert.equal(dismissed._content.ok, true);
    assert.equal(dismissed._structured.attention_open_count, 0);
    const node = dismissed._structured.topology.nodes.find(
      (item: Dict) => item.id === "action-failed",
    );
    assert.equal(node.attention.resolved_by, "dismissed");
  } finally {
    cleanup(fixture.base);
  }
});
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

test("app_job_action update_settings returns the freshly saved settings and snapshot", async () => {
  const fixture = setup();
  try {
    fs.writeFileSync(
      path.join(fixture.plugins, "config.json"),
      JSON.stringify({
        delegation_granularity: "coarse",
        default_executor: "codex",
      }),
      "utf8",
    );
    const server = new MCPServer(fixture.manager, fixture.monitor);
    const response = (await server.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "app_job_action",
        arguments: {
          action: "update_settings",
          settings: {
            delegation_granularity: "fine",
            default_executor: "claude",
            context_warn_pct: 55,
            language: "en",
          },
        },
      },
    })) as Dict;
    assert.equal(response.result.isError, false);
    const structured = response.result.structuredContent as Dict;
    assert.equal(structured.settings.delegation_granularity, "fine");
    assert.equal(structured.settings.default_executor, "claude");
    assert.equal(structured.settings.context_warn_pct, 55);
    assert.equal(structured.settings.language, "en");
    assert.equal(structured.default_executor, "claude");
    assert.equal(structured.delegation_granularity, "fine");
    assert.equal(structured.context.settings.delegation_granularity, "fine");
    const content = JSON.parse(response.result.content[0].text) as Dict;
    assert.equal(content.settings.delegation_granularity, "fine");
    assert.equal(content.settings_summary.default_executor, "claude");
    assert.deepEqual(content.settings_summary.env_overrides, {});
    assert.equal(readConfig(fixture.state).delegation_granularity, "fine");
    assert.equal(readConfig(fixture.state).default_executor, "claude");

    const followUp = cockpit(fixture);
    assert.equal(followUp.settings.delegation_granularity, "fine");
    assert.equal(followUp.settings.default_executor, "claude");
  } finally {
    cleanup(fixture.base);
  }
});

// ---------------------------------------------------------------------------
// 2. 512k window + authoritative used tokens + stable breakdown keys
// ---------------------------------------------------------------------------
})();
