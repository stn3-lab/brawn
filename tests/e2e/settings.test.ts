import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { JobManager } from "../../src/jobs/jobs";
import { ContextMonitor } from "../../src/cockpit/context_monitor";
import { buildCockpitState } from "../../src/cockpit/cockpit_bridge";
import { MCPServer, TOOL_DEFINITIONS, startManagedSidebarTitleReconciler } from "../../src/mcp/server";
import { DEFAULT_UNIFIED_SETTINGS, configPath, readConfig, readUnifiedSettings, resetUnifiedSettings, resolveDefaultExecutor, updateUnifiedSettings } from "../../src/shared/settings";
import { resetSidebarTitleRuntime } from "../../src/cockpit/sidebar_title";
import { normalizeCockpitState } from "../../ui/src/cockpit/cockpitContract";
import { EN, ZH, getLanguage, readStoredLanguage, setLanguage, storeLanguage } from "../../ui/src/i18n";
import { emptyState } from "../../ui/src/cockpit/cockpitView";
import { renderSettingsMarkup, SettingsView } from "../../ui/src/cockpit/settingsView";
import { applyStoredLanguageOnBoot, sanitizeCachedCockpit } from "../../ui/src/cockpit/firstPaint";
import { PLUGIN_ROOT } from "../helpers/pluginRoot";

/// <reference lib="dom" />
// End-to-end settings proof: every unified setting must persist, reload, reset,
// and genuinely change runtime behavior (cockpit, alerts, hook guards, title
// sync, language, developer tools, HTTP error propagation).
//
// The hook-guard cases spawn the real bundled `dist/hook-guard.mjs`, because the
// contract is a child process that hot-reads `<stateDir>/config.json`.



type Dict = Record<string, any>;

const ROOT = PLUGIN_ROOT;
const GUARD = path.join(ROOT, "dist", "hook-guard.mjs");
const PROJECT = "/srv/work/example-project";
const CONV = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;

const cleanupDirs: string[] = [];

function tmp(prefix = "geminiron-settings-e2e-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetSidebarTitleRuntime();
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (!dir) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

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

function plannerStep(createdMs: number, input: number, cached = 0, output = 100): Dict {
  return {
    step_index: 0,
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

function seedJob(stateDir: string, meta: Dict): void {
  const id = String(meta.job_id);
  const dir = path.join(stateDir, "jobs", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "meta.json"),
    JSON.stringify({
      executor: "dsh",
      role: "implementer",
      mode: "workspace_write",
      origin_conversation_id: CONV,
      created_at: NOW_SEC - 60,
      finished_at: NOW_SEC - 30,
      changed_files: [],
      changed_files_count: 0,
      batch_id: "batch-1",
      ...meta,
    }),
    "utf8",
  );
}

function writeConfig(stateDir: string, config: Dict): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(configPath(stateDir), JSON.stringify(config, null, 2), "utf8");
}

function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error("timed out waiting for condition"));
      setTimeout(tick, 10);
    };
    tick();
  });
}

/* ------------------------------------------------------------------ *
 * 1. Every setting: save → reload → disk → reset → defaults
 * ------------------------------------------------------------------ */

test("every unified setting saves, reloads from disk, and resets to defaults", () => {
  const cases: Array<{ key: string; value: unknown; verify: Dict }> = [
    { key: "default_executor", value: "codex", verify: { default_executor: "codex" } },
    { key: "delegation_granularity", value: "fine", verify: { delegation_granularity: "fine" } },
    { key: "strict_delegate", value: false, verify: { strict_delegate: false } },
    { key: "poll_guard_enabled", value: false, verify: { poll_guard_enabled: false } },
    {
      key: "context_warn_pct",
      value: 70,
      verify: { context_warn_pct: 70, context_critical_pct: 80 },
    },
    {
      key: "context_critical_pct",
      value: 90,
      verify: { context_warn_pct: 60, context_critical_pct: 90 },
    },
    { key: "ttl_warning_enabled", value: false, verify: { ttl_warning_enabled: false } },
    { key: "ttl_warning_minutes", value: 1, verify: { ttl_warning_minutes: 1 } },
    { key: "language", value: "en", verify: { language: "en" } },
    { key: "developer_tools_enabled", value: true, verify: { developer_tools_enabled: true } },
    { key: "sidebar_title_status", value: false, verify: { sidebar_title_status: false } },
  ];

  for (const entry of cases) {
    const base = tmp();
    const state = path.join(base, "state");
    const plugins = path.join(base, "plugins");
    fs.mkdirSync(plugins, { recursive: true });
    writeConfig(state, { cockpit_api: { enabled: true, port: 45678 }, keep_me: 42 });
    const options = { env: {}, pluginRoot: plugins };

    const saved = updateUnifiedSettings(state, { [entry.key]: entry.value }, options);
    for (const [key, value] of Object.entries(entry.verify)) {
      assert.deepEqual(
        (saved as unknown as Dict)[key],
        value,
        `${entry.key}: effective ${key} after save`,
      );
    }
    // Re-read from a fresh call (the "reload" path used by every surface).
    const reloaded = readUnifiedSettings(state, options);
    for (const [key, value] of Object.entries(entry.verify)) {
      assert.deepEqual((reloaded as unknown as Dict)[key], value, `${entry.key}: reloaded ${key}`);
      assert.deepEqual(readConfig(state)[key], value, `${entry.key}: persisted ${key}`);
    }

    const reset = resetUnifiedSettings(state, options);
    for (const key of [
      "default_executor",
      "delegation_granularity",
      "strict_delegate",
      "poll_guard_enabled",
      "context_warn_pct",
      "context_critical_pct",
      "ttl_warning_enabled",
      "ttl_warning_minutes",
      "language",
      "developer_tools_enabled",
      "sidebar_title_status",
    ] as const) {
      assert.deepEqual(
        (reset as unknown as Dict)[key],
        (DEFAULT_UNIFIED_SETTINGS as unknown as Dict)[key],
        `${entry.key} reset: ${key} restored to default`,
      );
      assert.deepEqual(
        readConfig(state)[key],
        (DEFAULT_UNIFIED_SETTINGS as unknown as Dict)[key],
        `${entry.key} reset: ${key} persisted default`,
      );
    }
    assert.deepEqual(readConfig(state).cockpit_api, { enabled: true, port: 45678 });
    assert.equal(readConfig(state).keep_me, 42);
  }
});

test("warn-only patches persist coherent thresholds; out-of-range values are rejected", () => {
  const base = tmp();
  const state = path.join(base, "state");
  const options = { env: {}, pluginRoot: path.join(base, "plugins") };
  fs.mkdirSync(options.pluginRoot, { recursive: true });

  // Raising only the warning line must lift the critical line on disk too.
  const raised = updateUnifiedSettings(state, { context_warn_pct: 85 }, options);
  assert.equal(raised.context_warn_pct, 85);
  assert.equal(raised.context_critical_pct, 90);
  assert.equal(readConfig(state).context_warn_pct, 85);
  assert.equal(readConfig(state).context_critical_pct, 90);

  // Critically low threshold patches are lifted to keep the 5-point gap.
  const lowered = updateUnifiedSettings(state, { context_critical_pct: 40 }, options);
  assert.equal(lowered.context_critical_pct, 90, "stays >= warning + 5");
  assert.equal(lowered.context_warn_pct, 85);

  // From the default pair, a low critical value is lifted to warn + 5.
  const freshState = path.join(base, "fresh-state");
  const lifted = updateUnifiedSettings(freshState, { context_critical_pct: 40 }, options);
  assert.equal(lifted.context_warn_pct, 60);
  assert.equal(lifted.context_critical_pct, 65);
  assert.ok(lifted.context_warn_pct < lifted.context_critical_pct);

  for (const [patch, pattern] of [
    [{ context_warn_pct: 29 }, /context_warn_pct must be between 30 and 90/],
    [{ context_warn_pct: 91 }, /context_warn_pct must be between 30 and 90/],
    [{ context_critical_pct: 99 }, /context_critical_pct must be between 40 and 98/],
    [{ ttl_warning_minutes: 0 }, /ttl_warning_minutes must be between 1 and 30/],
    [{ ttl_warning_minutes: 31 }, /ttl_warning_minutes must be between 1 and 30/],
    [{ ttl_warning_enabled: "yes" }, /ttl_warning_enabled must be a boolean/],
    [{ strict_delegate: "on" }, /strict_delegate must be a boolean/],
    [{ poll_guard_enabled: 0 }, /poll_guard_enabled must be a boolean/],
    [{ context_warn_pct: 40.5 }, /context_warn_pct must be an integer/],
    [{ context_critical_pct: 80.5 }, /context_critical_pct must be an integer/],
    [{ ttl_warning_minutes: 1.5 }, /ttl_warning_minutes must be an integer/],
    [{ context_warn_pct: Number.NaN }, /context_warn_pct must be a finite number/],
    [{ context_critical_pct: Number.POSITIVE_INFINITY }, /context_critical_pct must be a finite number/],
  ] as Array<[Dict, RegExp]>) {
    assert.throws(() => updateUnifiedSettings(state, patch, options), pattern);
  }
  // The failing writes never corrupt the coherent pair already on disk.
  assert.equal(readConfig(state).context_warn_pct, 85);
  assert.equal(readConfig(state).context_critical_pct, 90);
});

test("corrupt config.json warns on stderr and falls back to safe defaults", () => {
  const base = tmp();
  const state = path.join(base, "state");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(configPath(state), "{ this is not json", "utf8");
  const warnings: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const settings = readUnifiedSettings(state, { env: {}, pluginRoot: base });
    assert.equal(settings.default_executor, "dsh");
    assert.equal(settings.context_warn_pct, 60);
    const fixture = setup();
    seedJob(fixture.state, { job_id: "corrupt-safe", status: "completed" });
    assert.doesNotThrow(() => fixture.manager.getDashboardState({}));
    assert.doesNotThrow(() => buildCockpitState(fixture.manager, fixture.monitor, {}));
  } finally {
    console.error = original;
  }
  assert.ok(
    warnings.some((line) => line.includes("not valid JSON")),
    "a corrupt config must be diagnosed on stderr",
  );
});

/* ------------------------------------------------------------------ *
 * 2. Runtime proof: executor / granularity / cockpit payload
 * ------------------------------------------------------------------ */

test("default_executor drives dispatch resolution, dashboard, and cockpit", () => {
  const fixture = setup();
  updateUnifiedSettings(
    fixture.state,
    { default_executor: "codex" },
    { env: {}, pluginRoot: fixture.plugins },
  );
  assert.equal(fixture.manager.getDefaultExecutor(), "codex");
  // This is the exact resolver `dispatchTask` uses when no executor is given.
  assert.equal(resolveDefaultExecutor(fixture.plugins, fixture.state, {}), "codex");
  const dashboard = fixture.manager.getDashboardState({});
  assert.equal(dashboard.default_executor, "codex");
  assert.equal(dashboard.settings.default_executor, "codex");
  const cockpit = buildCockpitState(fixture.manager, fixture.monitor, {});
  assert.equal(cockpit.settings.default_executor, "codex");
  assert.equal(cockpit.default_executor, "codex");

  // Explicit env wins for this process; the persisted choice stays put.
  const envFixture = setup({ GEMINIRON_DEFAULT_EXECUTOR: "claude" });
  updateUnifiedSettings(
    envFixture.state,
    { default_executor: "codex" },
    { env: {}, pluginRoot: envFixture.plugins },
  );
  assert.equal(envFixture.manager.getDefaultExecutor(), "claude");
  assert.equal(
    envFixture.manager.getDashboardState({}).settings.env_overrides.default_executor,
    "GEMINIRON_DEFAULT_EXECUTOR",
  );
  assert.equal(readConfig(envFixture.state).default_executor, "codex");
});

test("malformed GEMINIRON_DEFAULT_EXECUTOR never crashes cockpit or dashboard", () => {
  const fixture = setup({ GEMINIRON_DEFAULT_EXECUTOR: "not-an-executor" });
  updateUnifiedSettings(
    fixture.state,
    { default_executor: "codex" },
    { env: {}, pluginRoot: fixture.plugins },
  );
  const warnings: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const dashboard = fixture.manager.getDashboardState({});
    assert.equal(dashboard.default_executor, "codex", "falls back to the persisted executor");
    const cockpit = buildCockpitState(fixture.manager, fixture.monitor, {});
    assert.equal(cockpit.settings.default_executor, "codex");
    const state = readUnifiedSettings(fixture.state, {
      env: { GEMINIRON_DEFAULT_EXECUTOR: "bogus" },
      pluginRoot: fixture.plugins,
    });
    assert.equal(state.default_executor, "codex");
    // A malformed env value is ignored by the resolver, so no lock is shown.
    assert.equal(state.env_overrides.default_executor, undefined);
  } finally {
    console.error = original;
  }
  assert.ok(
    warnings.some((line) => line.includes("GEMINIRON_DEFAULT_EXECUTOR")),
    "the malformed override is reported on stderr",
  );
});

test("delegation_granularity is reflected in cockpit/dashboard and env override", () => {
  const fixture = setup();
  updateUnifiedSettings(
    fixture.state,
    { delegation_granularity: "fine" },
    { env: {}, pluginRoot: fixture.plugins },
  );
  assert.equal(fixture.manager.getSettings().delegation_granularity, "fine");
  assert.equal(fixture.manager.getDashboardState({}).delegation_granularity, "fine");
  const cockpit = buildCockpitState(fixture.manager, fixture.monitor, {});
  assert.equal(cockpit.settings.delegation_granularity, "fine");
  assert.equal(cockpit.delegation_granularity, "fine");

  const envFixture = setup({ GEMINIRON_GRANULARITY: "coarse" });
  updateUnifiedSettings(
    envFixture.state,
    { delegation_granularity: "fine" },
    { env: {}, pluginRoot: envFixture.plugins },
  );
  assert.equal(envFixture.manager.getSettings().delegation_granularity, "coarse");
  assert.equal(
    envFixture.manager.getSettings().env_overrides.delegation_granularity,
    "GEMINIRON_GRANULARITY",
  );
  assert.equal(readConfig(envFixture.state).delegation_granularity, "fine");
});

/* ------------------------------------------------------------------ *
 * 3. Runtime proof: hook guards spawn dist/hook-guard.mjs
 * ------------------------------------------------------------------ */

function runHook(
  rawInput: string,
  env: Record<string, string | undefined>,
): { output: Dict; stderr: string } {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "PLUGIN_DATA",
    "GEMINIRON_STATE_DIR",
    "GEMINIRON_STRICT_DELEGATE",
    "GEMINIRON_POLL_GUARD_DISABLE",
    "GEMINIRON_POLL_GUARD_STATE",
    "GEMINIRON_DIRECT_EDIT_EMERGENCY",
    "AGY_DIRECT_EDIT_EMERGENCY",
  ]) {
    delete merged[key];
  }
  Object.assign(merged, env);
  const proc = spawnSync(process.execPath, [GUARD], {
    input: rawInput,
    encoding: "utf8",
    timeout: 20_000,
    env: merged,
  });
  assert.equal(proc.status, 0, proc.stderr);
  return { output: JSON.parse(proc.stdout || "{}") as Dict, stderr: proc.stderr };
}

function hookPayload(tool: string, args: Dict): Dict {
  return { toolCall: { id: "toolu_01", name: tool, args }, hookEventName: "PreToolUse" };
}

function waitOrPollPayload(jobIds: string[]): Dict {
  return hookPayload("call_mcp_tool", {
    ServerName: "geminiron_geminiron_bridge",
    ToolName: "wait_or_poll",
    Arguments: JSON.stringify({ job_ids: jobIds }),
  });
}

const EDIT_PATH = path.join(PROJECT, "src", "app.ts");
const LOG_PATH = path.join(
  os.homedir(),
  ".gemini",
  "antigravity",
  "plugin_data",
  "geminiron",
  "jobs",
  "claude-101010-abcdef",
  "stdout.log",
);

test("strict_delegate hot-reloads from config.json with env precedence", () => {
  assert.ok(fs.existsSync(GUARD), `missing ${GUARD}; run npm run build`);
  const state = tmp();
  const env = { GEMINIRON_STATE_DIR: state };

  // Default true → direct code edit denied.
  let result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), env);
  assert.equal(result.output.decision, "deny");

  // Hot reload: config false allows the very next invocation.
  writeConfig(state, { strict_delegate: false });
  result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), env);
  assert.equal(result.output.decision, "allow");

  // Explicit env wins over config in both directions.
  for (const value of ["1", "true", "on", "yes", "TRUE"]) {
    result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), {
      ...env,
      GEMINIRON_STRICT_DELEGATE: value,
    });
    assert.equal(result.output.decision, "deny", `GEMINIRON_STRICT_DELEGATE=${value}`);
  }
  writeConfig(state, { strict_delegate: true });
  for (const value of ["0", "false", "off", "no"]) {
    result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), {
      ...env,
      GEMINIRON_STRICT_DELEGATE: value,
    });
    assert.equal(result.output.decision, "allow", `GEMINIRON_STRICT_DELEGATE=${value}`);
  }

  // Emergency bypass stays intact.
  result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), {
    ...env,
    GEMINIRON_DIRECT_EDIT_EMERGENCY: "1",
  });
  assert.equal(result.output.decision, "allow");
});

test("poll_guard_enabled hot-reloads and normalizes GEMINIRON_POLL_GUARD_DISABLE", () => {
  assert.ok(fs.existsSync(GUARD), `missing ${GUARD}; run npm run build`);
  const state = tmp();
  const pollState = path.join(state, "polls.json");
  const baseEnv = { GEMINIRON_STATE_DIR: state, GEMINIRON_POLL_GUARD_STATE: pollState };
  const raw = JSON.stringify(waitOrPollPayload(["claude-101010-abcdef"]));

  // Default true → second poll for the same job set is blocked.
  fs.writeFileSync(pollState, "{}");
  assert.equal(runHook(raw, baseEnv).output.decision, "allow");
  assert.equal(runHook(raw, baseEnv).output.decision, "deny");

  // Hot reload: config false allows the poll loop immediately.
  writeConfig(state, { poll_guard_enabled: false });
  fs.writeFileSync(pollState, "{}");
  assert.equal(runHook(raw, baseEnv).output.decision, "allow");
  assert.equal(runHook(raw, baseEnv).output.decision, "allow");

  // Raw executor-log reads follow the same switch.
  const readPayload = JSON.stringify(hookPayload("read_file", { Path: LOG_PATH }));
  assert.equal(runHook(readPayload, baseEnv).output.decision, "allow");
  writeConfig(state, { poll_guard_enabled: true });
  assert.equal(runHook(readPayload, baseEnv).output.decision, "deny");

  // Env disable (inverted): truthy disables the guard, falsy explicitly enables.
  for (const value of ["1", "true", "on", "yes"]) {
    fs.writeFileSync(pollState, "{}");
    assert.equal(
      runHook(raw, { ...baseEnv, GEMINIRON_POLL_GUARD_DISABLE: value }).output.decision,
      "allow",
      `disable=${value} lets a poll loop through`,
    );
  }
  writeConfig(state, { poll_guard_enabled: false });
  for (const value of ["0", "false", "off", "no"]) {
    fs.writeFileSync(pollState, "{}");
    assert.equal(
      runHook(raw, { ...baseEnv, GEMINIRON_POLL_GUARD_DISABLE: value }).output.decision,
      "allow",
      `disable=${value} still allows the first call`,
    );
    assert.equal(
      runHook(raw, { ...baseEnv, GEMINIRON_POLL_GUARD_DISABLE: value }).output.decision,
      "deny",
      `disable=${value} keeps the guard enabled so the loop is blocked`,
    );
  }
});

test("hook guard tolerates corrupt config.json with safe defaults", () => {
  const state = tmp();
  fs.writeFileSync(configPath(state), "{corrupt", "utf8");
  const env = { GEMINIRON_STATE_DIR: state };
  const result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), env);
  assert.equal(result.output.decision, "deny", "corrupt config falls back to strict=true");
});

/* ------------------------------------------------------------------ *
 * 4. Runtime proof: context thresholds and TTL alerts
 * ------------------------------------------------------------------ */

test("context_warn_pct / context_critical_pct change the emitted alert level", () => {
  const fixture = setup();
  // 340K of a 512K window ≈ 66%.
  writeTranscript(fixture, "conv-thresholds", [plannerStep(NOW_MS - 10 * 60_000, 320_000, 20_000)]);
  let snapshot = fixture.monitor.snapshot("conv-thresholds", "since_reset", null) as Dict;
  assert.ok(snapshot.alerts.some((alert: Dict) => alert.id === "context_warning"));

  fixture.monitor.updateSettings({ context_warn_pct: 70, context_critical_pct: 75 });
  snapshot = fixture.monitor.snapshot("conv-thresholds", "since_reset", null) as Dict;
  assert.equal(snapshot.settings.context_warn_pct, 70);
  assert.equal(snapshot.settings.context_critical_pct, 75);
  assert.equal(
    snapshot.alerts.some((alert: Dict) => alert.id === "context_warning"),
    false,
    "raising the warning line above 66% clears the warning",
  );

  fixture.monitor.updateSettings({ context_warn_pct: 40, context_critical_pct: 60 });
  snapshot = fixture.monitor.snapshot("conv-thresholds", "since_reset", null) as Dict;
  assert.equal(
    snapshot.alerts.some((alert: Dict) => alert.id === "context_critical"),
    true,
  );
  assert.equal(readConfig(fixture.state).context_warn_pct, 40);
  assert.equal(readConfig(fixture.state).context_critical_pct, 60);
});

test("ttl_warning_enabled and ttl_warning_minutes shift/suppress TTL alerts", () => {
  const fixture = setup();
  writeTranscript(fixture, "conv-ttl", [plannerStep(NOW_MS - 4 * 60_000, 300_000)]);
  // Window 10 minutes: 4 min idle leaves 6 min, above the 35% warning band.
  let snapshot = fixture.monitor.snapshot("conv-ttl", "since_reset", null) as Dict;
  fixture.monitor.updateSettings({ ttl_warning_enabled: true, ttl_warning_minutes: 10 });
  snapshot = fixture.monitor.snapshot("conv-ttl", "since_reset", null) as Dict;
  assert.equal(snapshot.settings.ttl_warning_minutes, 10);
  assert.equal(
    snapshot.alerts.some((alert: Dict) => alert.id === "cache_ttl_risk"),
    false,
  );

  // Window 5 minutes: 4 min idle leaves 1 min, inside the band → alert.
  fixture.monitor.updateSettings({ ttl_warning_minutes: 5 });
  snapshot = fixture.monitor.snapshot("conv-ttl", "since_reset", null) as Dict;
  assert.equal(
    snapshot.alerts.some((alert: Dict) => alert.id === "cache_ttl_risk"),
    true,
  );

  // Turning it off suppresses the alert and preserves the 1-minute edge.
  fixture.monitor.updateSettings({ ttl_warning_enabled: false, ttl_warning_minutes: 1 });
  snapshot = fixture.monitor.snapshot("conv-ttl", "since_reset", null) as Dict;
  assert.equal(snapshot.settings.ttl_warning_enabled, false);
  assert.equal(snapshot.settings.ttl_warning_minutes, 1);
  assert.equal(snapshot.context.ttl_window_sec, 60);
  assert.equal(
    snapshot.alerts.some((alert: Dict) => alert.id === "cache_ttl_risk"),
    false,
  );
  assert.equal(readConfig(fixture.state).ttl_warning_enabled, false);
  assert.equal(readConfig(fixture.state).ttl_warning_minutes, 1);
});

/* ------------------------------------------------------------------ *
 * 5. Runtime proof: sidebar_title_status immediate sync
 * ------------------------------------------------------------------ */

interface MockLs {
  address: string;
  token: string;
  title: string;
  updates: string[];
  close: () => Promise<void>;
}

async function startMockLs(initialTitle: string): Promise<MockLs> {
  const state: MockLs = {
    address: "",
    token: "csrf-test",
    title: initialTitle,
    updates: [],
    close: async () => undefined,
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      res.setHeader("Content-Type", "application/json");
      if ((req.url ?? "").endsWith("/GetConversation")) {
        res.end(
          JSON.stringify({
            id: CONV,
            annotations: { title: state.title, tags: ["keep-me"], pinned: true },
            state: { summary: "My task" },
          }),
        );
        return;
      }
      if ((req.url ?? "").endsWith("/UpdateConversation")) {
        const title = String(body?.annotations?.title ?? "");
        state.title = title;
        state.updates.push(title);
        res.end("{}");
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  state.address = `http://127.0.0.1:${address.port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  return state;
}

test("sidebar_title_status applies immediately through the MCP server", async () => {
  const ls = await startMockLs("⚡ My task");
  try {
    const fixture = setup({
      ANTIGRAVITY_LS_ADDRESS: ls.address,
      ANTIGRAVITY_CSRF_TOKEN: ls.token,
    });
    seedJob(fixture.state, { job_id: "job-running", status: "running" });
    fs.writeFileSync(
      path.join(fixture.state, "sidebar_titles.json"),
      JSON.stringify({
        version: 1,
        entries: {
          [CONV]: {
            prefix: "⚡ ",
            had_custom_title: true,
            base_title: "My task",
            updated_at: NOW_SEC - 30,
          },
        },
      }),
    );
    const server = new MCPServer(fixture.manager, fixture.monitor);

    // MCP tool: OFF must immediately strip the managed prefix.
    const off = await server.callTool("app_job_action", {
      action: "update_settings",
      settings: { sidebar_title_status: false },
    });
    assert.equal(off._content.ok, true);
    await waitFor(() => ls.updates.includes("My task"));
    assert.equal(ls.title, "My task");
    assert.equal(readConfig(fixture.state).sidebar_title_status, false);

    // MCP tool: ON must immediately re-apply the running prefix.
    const on = await server.callTool("app_job_action", {
      action: "update_settings",
      settings: { sidebar_title_status: true },
    });
    assert.equal(on._content.ok, true);
    await waitFor(() => ls.updates.includes("⚡ My task"));
    assert.equal(ls.title, "⚡ My task");
    assert.equal(readConfig(fixture.state).sidebar_title_status, true);
  } finally {
    await ls.close();
  }
});

/* ------------------------------------------------------------------ *
 * 6. Runtime proof: language boot/cache and full developer-view i18n
 * ------------------------------------------------------------------ */

test("stored language initializes first paint and a stale cache never overrides settings", () => {
  const storage = new Map<string, string>();
  const original = (globalThis as Dict).localStorage;
  (globalThis as Dict).localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
  };
  try {
    storeLanguage("en");
    assert.equal(readStoredLanguage(), "en");
    setLanguage("auto");
    applyStoredLanguageOnBoot();
    assert.equal(getLanguage(), "en");

    // A stale cockpit cache carrying zh/developer-tools=false must not win.
    const cached = emptyState();
    cached.settings.language = "zh";
    cached.settings.developerToolsEnabled = false;
    cached.settings.strictDelegate = false;
    const sanitized = sanitizeCachedCockpit(cached);
    assert.ok(sanitized);
    assert.equal(sanitized.settings.language, "auto");
    assert.equal(sanitized.settings.developerToolsEnabled, false);
    assert.equal(sanitized.settings.strictDelegate, true);

    // A fresh backend snapshot (en + developer tools) then wins cleanly.
    setLanguage("zh");
    const fresh = emptyState();
    fresh.settings.language = "en";
    fresh.settings.developerToolsEnabled = true;
    setLanguage(fresh.settings.language);
    assert.equal(getLanguage(), "en");
  } finally {
    (globalThis as Dict).localStorage = original;
    setLanguage("auto");
  }
});

test("developer views and settings render with zero leftover Chinese in EN mode", () => {
  setLanguage("en");
  try {
    const settingsMarkup = renderSettingsMarkup(emptyState());
    // The language switcher intentionally shows the Chinese language name.
    const withoutLanguageName = settingsMarkup.replaceAll("简体中文", "");
    assert.doesNotMatch(withoutLanguageName, /[\u4e00-\u9fff]/u);
    assert.match(settingsMarkup, /Hook Safety Guards/);
    assert.match(settingsMarkup, /Reset to defaults/);

    // The active Developer Tools views must contain no hardcoded Chinese at all
    // (all copy goes through t()); a language switch can then translate the
    // entire panel. Matchers/comments are irrelevant to rendered text, so the
    // files are required to be fully CJK-free.
    for (const relative of ["ui/src/trajectoryView.ts", "ui/src/statsView.ts"]) {
      const source = fs.readFileSync(path.join(ROOT, relative), "utf8");
      assert.doesNotMatch(source, /[\u4e00-\u9fff]/u, `${relative} has hardcoded Chinese`);
    }

    // The Cockpit and the Context ledger surface must also be CJK-free in EN.
    const cockpitState = normalizeCockpitState({
      context: { total_used_tokens: 12_000, window_limit: 512_000 },
      dashboard: {
        jobs: [
          {
            job_id: "j-en",
            task_title: "Ship the feature",
            status: "running",
            executor: "dsh",
            role: "implementer",
            created_at: NOW_SEC,
            started_at: NOW_SEC,
            origin_conversation_id: CONV,
            changed_files: [],
            batch_id: "batch-en",
          },
        ],
      },
    });
    const visibleCockpit = JSON.stringify({
      pulseText: cockpitState.pulseText,
      pulseTip: cockpitState.pulseTip,
      progress: cockpitState.progress,
      nodes: cockpitState.nodes.map((node) => ({
        title: node.title,
        subtitle: node.subtitle,
        pill: node.pill,
        activity: node.activity,
        note: node.note,
      })),
      segments: cockpitState.context.segments.map((segment) => segment.label),
      savedNote: cockpitState.ledger.savedNote,
    });
    assert.doesNotMatch(visibleCockpit, /[\u4e00-\u9fff]/u, "Cockpit copy leaked Chinese in EN mode");

    // Every static `t("...")` key used by those views exists in both dictionaries.
    for (const relative of ["ui/src/trajectoryView.ts", "ui/src/statsView.ts"]) {
      const source = fs.readFileSync(path.join(ROOT, relative), "utf8");
      for (const match of source.matchAll(/(?<![A-Za-z0-9_.])t\("([^"$]+)"/g)) {
        const key = match[1];
        assert.ok(key in ZH, `${relative}: missing ZH key ${key}`);
        assert.ok(key in EN, `${relative}: missing EN key ${key}`);
      }
    }

    // The English dictionary itself must stay CJK-free (the language name is
    // the single intentional exception).
    for (const [key, value] of Object.entries(EN)) {
      if (key === "settings.language.zh") continue;
      assert.doesNotMatch(value, /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u, `EN[${key}]`);
    }
    assert.doesNotMatch(
      JSON.stringify(Object.fromEntries(Object.entries(EN).filter(([k]) => k !== "settings.language.zh"))),
      /[\u4e00-\u9fff]/u,
    );
  } finally {
    setLanguage("auto");
  }
});

test("developer_tools_enabled persists and gates the developer views", async () => {
  const fixture = setup();
  const enabled = updateUnifiedSettings(
    fixture.state,
    { developer_tools_enabled: true },
    { env: {}, pluginRoot: fixture.plugins },
  );
  assert.equal(enabled.developer_tools_enabled, true);
  const cockpit = buildCockpitState(fixture.manager, fixture.monitor, {});
  assert.equal(cockpit.settings.developer_tools_enabled, true);
  const markup = renderSettingsMarkup({
    settings: {
      delegationGranularity: cockpit.settings.delegation_granularity as "balanced",
      defaultExecutor: String(cockpit.settings.default_executor),
      strictDelegate: cockpit.settings.strict_delegate !== false,
      pollGuardEnabled: cockpit.settings.poll_guard_enabled !== false,
      contextWarnPct: Number(cockpit.settings.context_warn_pct),
      contextCriticalPct: Number(cockpit.settings.context_critical_pct),
      ttlWarningEnabled: cockpit.settings.ttl_warning_enabled !== false,
      ttlWarningMinutes: Number(cockpit.settings.ttl_warning_minutes),
      language: cockpit.settings.language as "auto",
      theme: "auto",
      developerToolsEnabled: cockpit.settings.developer_tools_enabled === true,
      sidebarTitleStatus: cockpit.settings.sidebar_title_status !== false,
      envOverrides: {},
    },
    executors: [],
  } as unknown as Parameters<typeof renderSettingsMarkup>[0]);
  assert.match(
    markup,
    /(?:data-setting="developer-tools"[^>]*aria-checked="true"|aria-checked="true"[^>]*data-setting="developer-tools")/,
  );

  // The shell gates the tab bar on this flag (DOM behavior).
  const sidePanel = fs.readFileSync(path.join(ROOT, "ui/src/sidePanel.ts"), "utf8");
  assert.match(sidePanel, /tabBar\.hidden = !this\.developerToolsEnabled/);
  assert.match(sidePanel, /!this\.developerToolsEnabled && requested !== "flow" \? "flow" : requested/);

  // SettingsView applies the toggle locally and persists it.
  const host = {
    hidden: false,
    innerHTML: "",
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
  const patches: Dict[] = [];
  const view = new SettingsView(host, {
    updateSettings: async (patch) => {
      patches.push(patch);
      return { settings: patch };
    },
    notify: () => undefined,
  }) as unknown as { state: Dict; persist(patch: Dict): Promise<void> };
  view.state = emptyState() as unknown as Dict;
  await view.persist({ developer_tools_enabled: true });
  assert.deepEqual(patches[0], { developer_tools_enabled: true });
  assert.equal(view.state.settings.developerToolsEnabled, true);
});

/* ------------------------------------------------------------------ *
 * 7. Settings save failures + SettingsView never reports "Saved"
 * ------------------------------------------------------------------ */

test("SettingsView renders save failures and never reports Settings saved", async () => {
  setLanguage("en");
  const notices: string[] = [];
  const host = {
    hidden: false,
    innerHTML: "",
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
  const view = new SettingsView(host, {
    updateSettings: async () => {
      throw new Error("ttl_warning_minutes must be between 1 and 30.");
    },
    notify: (message) => notices.push(message),
  }) as unknown as { state: Dict; show(state: unknown): void; persist(patch: Dict): Promise<void> };
  try {
    view.show(emptyState());
    await view.persist({ ttl_warning_minutes: 0 });
    assert.ok(
      notices.some((message) => message.includes("ttl_warning_minutes must be between 1 and 30")),
      `error must be visible, got: ${notices.join(" | ")}`,
    );
    assert.equal(
      notices.some((message) => message === "Settings saved"),
      false,
      "a rejected save must never report Saved",
    );
    assert.equal(view.state.settings.ttlWarningMinutes, 5, "optimistic value rolled back");
    assert.match(
      String(host.innerHTML),
      /data-settings-error[^>]*>ttl_warning_minutes must be between 1 and 30\./,
      "the drawer renders an inline error, not just a toast",
    );
  } finally {
    setLanguage("auto");
  }
});

test("SettingsView reset control restores defaults with visible feedback", async () => {
  const notices: string[] = [];
  const host = {
    hidden: false,
    innerHTML: "",
    addEventListener: () => undefined,
    querySelector: () => null,
    querySelectorAll: () => [],
  } as unknown as HTMLElement;
  const defaults = emptyState().settings;
  const view = new SettingsView(host, {
    resetSettings: async () => ({ settings: defaults }),
    notify: (message) => notices.push(message),
  }) as unknown as { state: Dict; resetToDefaults(): Promise<void> };
  view.state = emptyState() as unknown as Dict;
  view.state.settings.ttlWarningMinutes = 22;
  view.state.settings.language = "zh";
  setLanguage("en");
  await view.resetToDefaults();
  assert.ok(notices.includes("Defaults restored"), `reset feedback missing: ${notices.join(" | ")}`);
  assert.equal(view.state.settings.ttlWarningMinutes, 5);
  assert.equal(view.state.settings.language, "auto");

  // A rejected reset is surfaced and never claims success.
  const failing = new SettingsView(host, {
    resetSettings: async () => {
      throw new Error("reset endpoint unavailable");
    },
    notify: (message) => notices.push(message),
  }) as unknown as { state: Dict; resetToDefaults(): Promise<void> };
  failing.state = emptyState() as unknown as Dict;
  await failing.resetToDefaults();
  assert.ok(notices.some((message) => message.includes("reset endpoint unavailable")));
  assert.equal(
    notices.filter((message) => message === "Defaults restored").length,
    1,
    "a failed reset must not report success",
  );
  setLanguage("auto");
});

test("reset_settings via MCP restores defaults, keeps unrelated keys, and honours env locks", async () => {
  const fixture = setup({ GEMINIRON_GRANULARITY: "coarse" });
  writeConfig(fixture.state, {
    cockpit_api: { enabled: true, port: 45678 },
    delegation_granularity: "fine",
    context_warn_pct: 75,
    context_critical_pct: 80,
    sidebar_title_status: false,
    keep_me: 7,
  });
  const server = new MCPServer(fixture.manager, fixture.monitor);
  const result = await server.callTool("app_job_action", { action: "reset_settings" });
  assert.equal(result._content.ok, true);
  assert.equal(result._content.reset, true);
  const settings = result._content.settings;
  assert.equal(settings.context_warn_pct, 60);
  assert.equal(settings.context_critical_pct, 80);
  assert.equal(settings.sidebar_title_status, true);
  // Env-locked key keeps its persisted choice; the process still sees the env.
  assert.equal(settings.delegation_granularity, "coarse");
  assert.equal(readConfig(fixture.state).delegation_granularity, "fine");
  const config = readConfig(fixture.state);
  assert.deepEqual(config.cockpit_api, { enabled: true, port: 45678 });
  assert.equal(config.keep_me, 7);

  // reset: true on update_settings is equivalent.
  updateUnifiedSettings(fixture.state, { language: "en" }, { env: {}, pluginRoot: fixture.plugins });
  const viaFlag = await server.callTool("app_job_action", {
    action: "update_settings",
    settings: {},
    reset: true,
  });
  assert.equal(viaFlag._content.ok, true);
  assert.equal(viaFlag._content.settings.language, "auto");

  // `settings.reset === true` is accepted too.
  updateUnifiedSettings(fixture.state, { language: "zh" }, { env: {}, pluginRoot: fixture.plugins });
  const viaSettingsFlag = await server.callTool("app_job_action", {
    action: "update_settings",
    settings: { reset: true },
  });
  assert.equal(viaSettingsFlag._content.ok, true);
  assert.equal(viaSettingsFlag._content.settings.language, "auto");
});

test("MCP schemas expose every setting plus reset", () => {
  const jobTool = TOOL_DEFINITIONS.find((tool) => tool.name === "app_job_action");
  assert.ok(jobTool);
  const props = jobTool.inputSchema.properties;
  for (const key of [
    "default_executor",
    "delegation_granularity",
    "strict_delegate",
    "poll_guard_enabled",
    "context_warn_pct",
    "context_critical_pct",
    "ttl_warning_enabled",
    "ttl_warning_minutes",
    "language",
    "developer_tools_enabled",
    "sidebar_title_status",
    "reset",
  ]) {
    assert.ok(props.settings.properties[key], `settings schema missing ${key}`);
  }
  assert.ok(jobTool.inputSchema.properties.reset, "top-level reset flag missing");
  assert.ok(jobTool.inputSchema.properties.action.enum.includes("reset_settings"));

  const monitorTool = TOOL_DEFINITIONS.find((tool) => tool.name === "app_context_monitor_action");
  assert.ok(monitorTool);
  assert.ok(monitorTool.inputSchema.properties.action.enum.includes("reset_settings"));
  assert.ok(monitorTool.inputSchema.properties.reset);
});

test("built dashboard bundle stays strictly under the 10 MiB platform limit", () => {
  // Both UI URIs read this single artifact; a duplicate `side-panel.html` must
  // not exist.
  const dashboard = path.join(ROOT, "dist", "ui", "dashboard.html");
  assert.ok(!fs.existsSync(path.join(ROOT, "dist", "ui", "side-panel.html")));
  assert.ok(fs.existsSync(dashboard), `missing ${dashboard}; run npm run build:all`);

  // Two different ceilings: 1 MiB is our soft performance budget (warn only),
  // 10 MiB is the real Antigravity `ui://` resource hard limit (build fails).
  // A legitimate 1-10 MiB bundle must never break `npm run publish:local`.
  const MIB = 1024 * 1024;
  const PLATFORM_HARD_LIMIT_BYTES = 10 * MIB;
  const PERF_BUDGET_BYTES = 1 * MIB;
  const size = fs.statSync(dashboard).size;
  assert.ok(
    size < PLATFORM_HARD_LIMIT_BYTES,
    `${dashboard} is ${size} bytes (must be < ${PLATFORM_HARD_LIMIT_BYTES} bytes / 10 MiB)`,
  );

  // `ui/build.mjs` must keep applying the softer 1 MiB budget as a warning (not
  // a hard failure) while failing the build only above the 10 MiB hard limit.
  const build = fs.readFileSync(path.join(ROOT, "ui", "build.mjs"), "utf8");
  assert.match(build, /const PERF_BUDGET_BYTES = 1 \* MIB;/);
  assert.match(build, /const PLATFORM_HARD_LIMIT_BYTES = 10 \* MIB;/);
  assert.match(
    build,
    /if \(dashboardBytes > PERF_BUDGET_BYTES\) \{\s*warnings\.push\(/,
    "the 1 MiB performance budget must stay a soft warning",
  );
  assert.match(
    build,
    /if \(dashboardBytes > PLATFORM_HARD_LIMIT_BYTES\) \{\s*problems\.push\(/,
    "only the 10 MiB platform limit may fail the build",
  );
});

/* ------------------------------------------------------------------ *
 * 9. Review regressions: DOM reset confirmation, authoritative reset
 *    results, bridge 400s, malformed stored pairs, unreadable config
 * ------------------------------------------------------------------ */

class FakeClickElement {
  private readonly attrs = new Map<string, string>();
  textContent = "";

  constructor(private readonly isResetButton = false) {}

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  closest(selector: string): FakeClickElement | null {
    if (!this.isResetButton) return null;
    return selector === "[data-reset-defaults]" || selector === "button[data-reset-defaults]"
      ? this
      : null;
  }

  addEventListener(): void {
    /* no-op: the two-step flow is asserted through attributes + reset calls */
  }

  removeEventListener(): void {
    /* no-op */
  }

  focus(): void {
    /* no-op */
  }
}

class FakeClickHost {
  hidden = false;
  innerHTML = "";
  private readonly clickListeners: Array<(event: { target: unknown }) => void> = [];

  addEventListener(type: string, listener: (event: { target: unknown }) => void): void {
    if (type === "click") this.clickListeners.push(listener);
  }

  querySelector<T>(selector: string): T | null {
    void selector;
    return null;
  }

  querySelectorAll<T>(): T[] {
    return [];
  }

  contains(node: unknown): boolean {
    return node !== null && node !== undefined;
  }

  click(target: unknown): void {
    for (const listener of this.clickListeners) listener({ target });
  }
}

function installFakeDom(confirmImpl: () => boolean): () => void {
  const globals = globalThis as unknown as {
    HTMLElement?: unknown;
    Element?: unknown;
    window?: unknown;
  };
  const originalElement = globals.HTMLElement;
  const originalDomElement = globals.Element;
  const originalWindow = globals.window;
  globals.HTMLElement = FakeClickElement;
  globals.Element = FakeClickElement;
  globals.window = { confirm: confirmImpl };
  return () => {
    if (originalElement === undefined) delete globals.HTMLElement;
    else globals.HTMLElement = originalElement;
    if (originalDomElement === undefined) delete globals.Element;
    else globals.Element = originalDomElement;
    if (originalWindow === undefined) delete globals.window;
    else globals.window = originalWindow;
  };
}

test("Reset requires two in-DOM clicks even when window.confirm throws or returns false", async () => {
  for (const confirmImpl of [
    () => {
      throw new Error("SecurityError: confirm is not allowed in this webview");
    },
    () => false,
  ]) {
    setLanguage("en");
    const restore = installFakeDom(confirmImpl);
    try {
      let resetCalls = 0;
      const notices: string[] = [];
      const host = new FakeClickHost();
      const button = new FakeClickElement(true);
      const view = new SettingsView(host as unknown as HTMLElement, {
        resetSettings: async () => {
          resetCalls += 1;
          return { settings: emptyState().settings };
        },
        notify: (message) => notices.push(message),
      }) as unknown as {
        state: Dict;
        show(state: unknown): void;
        resetToDefaults(): Promise<void>;
        dispose(): void;
      };
      view.show(emptyState());

      host.click(button);
      assert.equal(
        button.getAttribute("data-confirming"),
        "true",
        "first click must only arm the in-DOM confirmation",
      );
      assert.equal(resetCalls, 0, "first click must never reset");
      assert.match(button.textContent, /Confirm reset/);
      assert.equal(
        notices.includes("Defaults restored"),
        false,
        "armed confirmation must not announce success",
      );

      host.click(button);
      await waitFor(() => resetCalls === 1);
      assert.equal(button.getAttribute("data-confirming"), null);
      assert.ok(notices.includes("Defaults restored"));
      view.dispose();
    } finally {
      restore();
      setLanguage("auto");
    }
  }
});

test("Reset prefers authoritative state.settings and normalizes partial patches", async () => {
  const host = new FakeClickHost();
  const base = emptyState();

  const authoritative = new SettingsView(host as unknown as HTMLElement, {
    resetSettings: async () => ({
      state: {
        ...base,
        settings: {
          ...base.settings,
          ttlWarningMinutes: 7,
          strictDelegate: false,
        },
      },
      // A stale/raw patch must never win over `state.settings`.
      settings: { ttlWarningMinutes: 99 },
    }),
    notify: () => undefined,
  }) as unknown as { state: Dict; resetToDefaults(): Promise<void> };
  authoritative.state = emptyState() as unknown as Dict;
  authoritative.state.settings.ttlWarningMinutes = 22;
  await authoritative.resetToDefaults();
  assert.equal(authoritative.state.settings.ttlWarningMinutes, 7);
  assert.equal(authoritative.state.settings.strictDelegate, false);

  const partial = new SettingsView(host as unknown as HTMLElement, {
    resetSettings: async () => ({
      // snake_case partial response, no authoritative state
      settings: { ttl_warning_minutes: 4, strict_delegate: true } as unknown as Dict,
    }),
    notify: () => undefined,
  }) as unknown as { state: Dict; resetToDefaults(): Promise<void> };
  partial.state = emptyState() as unknown as Dict;
  partial.state.settings.ttlWarningMinutes = 22;
  partial.state.settings.strictDelegate = false;
  await partial.resetToDefaults();
  assert.equal(partial.state.settings.ttlWarningMinutes, 4);
  assert.equal(partial.state.settings.strictDelegate, true);
  assert.equal(
    "ttl_warning_minutes" in partial.state.settings,
    false,
    "raw snake_case keys must not pollute CockpitUiSettings",
  );
});

test("Reset with no authoritative result shows an error and never claims success", async () => {
  setLanguage("en");
  try {
    for (const resetResult of [undefined, {} as Dict] as const) {
      const notices: string[] = [];
      const host = new FakeClickHost();
      const view = new SettingsView(host as unknown as HTMLElement, {
        resetSettings: async () => resetResult,
        notify: (message) => notices.push(message),
      }) as unknown as { state: Dict; show(state: unknown): void; resetToDefaults(): Promise<void> };
      view.state = emptyState() as unknown as Dict;
      view.show(emptyState());
      await view.resetToDefaults();
      assert.equal(notices.includes("Defaults restored"), false);
      assert.ok(
        notices.some((message) => message.includes("no authoritative settings")),
        `expected a reset failure message, got: ${notices.join(" | ")}`,
      );
      assert.match(host.innerHTML, /data-settings-error/);
    }
  } finally {
    setLanguage("auto");
  }
});

test("malformed stored threshold pairs always read back inside bounds", () => {
  const cases: Array<{ config: Dict; warn: number; critical: number }> = [
    { config: { context_warn_pct: 999, context_critical_pct: 999 }, warn: 90, critical: 98 },
    { config: { context_warn_pct: -10, context_critical_pct: 999 }, warn: 30, critical: 98 },
    { config: { context_warn_pct: 89, context_critical_pct: 40 }, warn: 89, critical: 94 },
    { config: { context_warn_pct: 90, context_critical_pct: 40 }, warn: 90, critical: 95 },
    { config: { context_warn_pct: 60, context_critical_pct: 1000 }, warn: 60, critical: 98 },
  ];
  for (const entry of cases) {
    const base = tmp();
    const state = path.join(base, "state");
    writeConfig(state, entry.config);
    const settings = readUnifiedSettings(state, {
      env: {},
      pluginRoot: path.join(base, "plugins"),
    });
    assert.equal(settings.context_warn_pct, entry.warn);
    assert.equal(settings.context_critical_pct, entry.critical);
    assert.ok(settings.context_warn_pct >= 30 && settings.context_warn_pct <= 90);
    assert.ok(settings.context_critical_pct >= 40 && settings.context_critical_pct <= 98);
    assert.ok(settings.context_critical_pct >= settings.context_warn_pct + 5);
  }
});

test("monitor.resetSettings honours scoped env options and rewrites config", () => {
  const fixture = setup();
  writeConfig(fixture.state, {
    delegation_granularity: "fine",
    context_warn_pct: 75,
    context_critical_pct: 80,
  });
  const reset = fixture.monitor.resetSettings({
    env: { GEMINIRON_GRANULARITY: "coarse" },
    pluginRoot: fixture.plugins,
  });
  assert.equal(reset.delegation_granularity, "coarse", "scoped env wins on the reset read");
  assert.equal(reset.context_warn_pct, 60);
  assert.equal(reset.context_critical_pct, 80);
  assert.equal(readConfig(fixture.state).delegation_granularity, "fine");
});

test("startup sidebar reconciler uses the manager environment", () => {
  const disabled = setup({ GEMINIRON_SIDEBAR_TITLE_RECONCILE_DISABLE: "1" });
  assert.equal(startManagedSidebarTitleReconciler(disabled.manager), null);
  const enabled = setup();
  const handle = startManagedSidebarTitleReconciler(enabled.manager);
  assert.ok(handle, "enabled manager must start the reconciler");
  handle.stop();
});

test("hook guard fails safe when config.json is unreadable (EISDIR)", () => {
  const state = tmp();
  // A directory where config.json should be makes readFileSync fail with EISDIR.
  fs.mkdirSync(configPath(state));
  const result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), {
    GEMINIRON_STATE_DIR: state,
  });
  assert.equal(result.output.decision, "deny");
  assert.ok(
    result.stderr.includes("could not read") || result.stderr.includes("config"),
    "the unreadable config is diagnosed without crashing the guard",
  );
});

/* ------------------------------------------------------------------ *
 * 10. Real-DOM delegation regression: an ancestor `data-language` (the
 *     live cockpit root) must never hijack every click in the drawer.
 * ------------------------------------------------------------------ */

test("every Settings control dispatches its own payload inside an ancestor data-language root", async () => {
  const { installMiniDom, createAppRoot, flush } = await import("../helpers/miniDom");
  const dom = installMiniDom();
  setLanguage("zh");
  try {
    // Mirror the real app shape: `.gi-root` carried `data-language="zh"` and
    // contained the settings host, so `closest("[data-language]")` matched it
    // for EVERY click. The drawer must stay correct regardless.
    const { root, host } = createAppRoot(dom.document, {
      class: "gi-cockpit gi-root",
      "data-language": "zh",
    });

    const payloads: Dict[] = [];
    let resetCalls = 0;
    let probeCalls = 0;
    const notices: string[] = [];
    const base = emptyState();
    const state = {
      ...base,
      settings: { ...base.settings, language: "zh" as const },
      executors: ["dsh", "claude", "codex"].map((name) => ({
        name,
        available: true,
        path: `/usr/bin/${name}`,
        version: "1.0.0",
        isDefault: name === "dsh",
      })),
    };
    const view = new SettingsView(host as unknown as HTMLElement, {
      updateSettings: async (patch) => {
        payloads.push(patch);
        return { settings: patch };
      },
      resetSettings: async () => {
        resetCalls += 1;
        return { settings: emptyState().settings };
      },
      probeExecutors: async () => {
        probeCalls += 1;
        return state.executors;
      },
      notify: (message) => notices.push(message),
    }) as unknown as {
      state: Dict;
      show(state: unknown): void;
      persist(patch: Dict): Promise<void>;
    };
    view.show(state);
    await flush();

    const q = (selector: string) => {
      const found = host.querySelector(selector);
      assert.ok(found, `missing control: ${selector}`);
      return found!;
    };
    const click = async (selector: string): Promise<void> => {
      q(selector).click();
      await flush();
    };

    // 1. Granularity segments.
    for (const granularity of ["coarse", "balanced", "fine"] as const) {
      await click(`button[data-gran-opt="${granularity}"]`);
      assert.deepEqual(payloads.at(-1), { delegation_granularity: granularity });
    }

    // 2. Five toggle switches.
    await click('button[data-setting="strict-delegate"]');
    assert.deepEqual(payloads.at(-1), { strict_delegate: false });
    await click('button[data-setting="poll-guard"]');
    assert.deepEqual(payloads.at(-1), { poll_guard_enabled: false });
    await click('button[data-setting="ttl"]');
    assert.deepEqual(payloads.at(-1), { ttl_warning_enabled: false });
    await click('button[data-setting="sidebar-title"]');
    assert.deepEqual(payloads.at(-1), { sidebar_title_status: false });
    await click('button[data-setting="developer-tools"]');
    assert.deepEqual(payloads.at(-1), { developer_tools_enabled: true });

    // 3. Sliders (change events, not clicks).
    const warn = q('[data-range="warn"]');
    warn.value = "70";
    warn.emit("change");
    await flush();
    assert.deepEqual(payloads.at(-1), { context_warn_pct: 70, context_critical_pct: 80 });

    const critical = q('[data-range="critical"]');
    critical.value = "90";
    critical.emit("change");
    await flush();
    assert.deepEqual(payloads.at(-1), { context_warn_pct: 70, context_critical_pct: 90 });

    const ttlMinutes = q('[data-range="ttl-minutes"]');
    ttlMinutes.value = "12";
    ttlMinutes.emit("change");
    await flush();
    assert.deepEqual(payloads.at(-1), { ttl_warning_minutes: 12 });

    // 4. Executor selection + Re-check.
    // The active executor renders as a badge, so start from the non-default
    // ones and finish by re-selecting dsh (which becomes a button again).
    for (const executor of ["claude", "codex", "dsh"] as const) {
      await click(`button[data-executor="${executor}"]`);
      assert.deepEqual(payloads.at(-1), { default_executor: executor });
    }
    const beforeProbe = payloads.length;
    await click("button[data-probe]");
    assert.equal(probeCalls, 1, "Re-check must probe executors");
    assert.equal(payloads.length, beforeProbe, "Re-check must not persist a setting");

    // 5. Language switch emits exactly its own payload, and the saved toast
    //    is rendered in the NEW language (never a stale Chinese "设置已保存").
    const noticesBeforeLanguage = notices.length;
    await click('button[data-language="en"]');
    assert.deepEqual(payloads.at(-1), { language: "en" });
    assert.equal(
      notices.at(-1),
      "Settings saved",
      "the save toast must use the newly selected language",
    );
    assert.equal(
      notices
        .slice(noticesBeforeLanguage)
        .some((message) => /[\u4e00-\u9fff]/u.test(message)),
      false,
      "no toast after switching to English may contain Chinese",
    );
    // At 360px the three language segments must not ellipsize.
    assert.match(host.innerHTML, /data-language="auto">Auto</);
    assert.match(host.innerHTML, /data-language="zh">简体中文</);
    assert.match(host.innerHTML, /data-language="en">English</);
    assert.doesNotMatch(host.innerHTML, /Follow system/);
    // Guard rows keep explicit vertical spacing.
    const css = fs.readFileSync(path.join(ROOT, "ui/src/cockpit/cockpit.css"), "utf8");
    assert.match(css, /\.gi-settings-guards\s*\{[^}]*gap:\s*10px/);

    // 6. Two-step Reset.
    const reset = q("button[data-reset-defaults]");
    reset.click();
    await flush();
    assert.equal(reset.getAttribute("data-confirming"), "true");
    assert.equal(resetCalls, 0, "first click only arms the confirmation");
    reset.click();
    await flush();
    assert.equal(resetCalls, 1, "second click performs the reset");

    // The killer assertion: no control may ever leak a language payload.
    const languagePayloads = payloads.filter((patch) => "language" in patch);
    assert.deepEqual(languagePayloads, [{ language: "en" }]);
    assert.equal(
      payloads.some((patch) => patch.language === "zh"),
      false,
      "no click may be hijacked by the ancestor data-language=zh",
    );
    // Every payload is one of the expected single-control shapes.
    for (const patch of payloads) {
      assert.ok(Object.keys(patch).length >= 1);
      assert.equal(Object.keys(patch).includes("data-language"), false);
    }
    assert.ok(notices.some((message) => message.length > 0));
    assert.ok(root.getAttribute("data-language") === "zh");
  } finally {
    dom.restore();
    setLanguage("auto");
  }
});
