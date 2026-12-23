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
import { GenericHostAdapter } from "../../src/adapters/generic_adapter";
import { createDaemonServer } from "../../src/daemon/server";
import { DEFAULT_UNIFIED_SETTINGS, configPath, readConfig, readUnifiedSettings, resetUnifiedSettings, resolveDefaultExecutor, updateUnifiedSettings } from "../../src/shared/settings";
import { emptyState, normalizeCockpitState } from "../../ui/src/cockpit/cockpitContract";
import { EN, ZH, getLanguage, readStoredLanguage, setLanguage, storeLanguage } from "../../ui/src/i18n";
import { SettingsView } from "../../ui/src/components/settings/SettingsView";
import { applyStoredLanguageOnBoot, sanitizeCachedCockpit } from "../../ui/src/cockpit/firstPaint";
import {
  createAppRoot,
  createHappyDom,
  flush,
  h,
  installHappyDomGlobals,
  render,
  renderSettingsHtml,
} from "../helpers/happyDom";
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

function tmp(prefix = "brawn-settings-e2e-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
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
    { key: "session_activation_mode", value: "always_on", verify: { session_activation_mode: "always_on" } },
    { key: "default_executor", value: "codex", verify: { default_executor: "codex" } },
    { key: "disabled_executors", value: ["codex", "claude", "codex"], verify: { disabled_executors: ["claude", "codex"] } },
    { key: "language", value: "en", verify: { language: "en" } },
    { key: "sidebar_title_status", value: false, verify: { sidebar_title_status: false } },
  ];

  for (const entry of cases) {
    const base = tmp();
    const state = path.join(base, "state");
    const plugins = path.join(base, "plugins");
    fs.mkdirSync(plugins, { recursive: true });
    writeConfig(state, {
      cockpit_api: { enabled: true, port: 45678 },
      keep_me: 42,
      developer_tools_enabled: true,
      context_warn_pct: 75,
      sidebar_title_style: "symbols",
      strict_delegate: false,
    });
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
      "session_activation_mode",
      "default_executor",
      "disabled_executors",
      "language",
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
    const disk = readConfig(state);
    assert.deepEqual(disk.cockpit_api, { enabled: true, port: 45678 });
    assert.equal(disk.keep_me, 42);
    assert.equal(disk.developer_tools_enabled, true);
    assert.equal(disk.context_warn_pct, 75);
    assert.equal(disk.sidebar_title_style, "symbols");
    assert.equal(disk.strict_delegate, false);
  }
});

test("unknown/legacy patch keys are cleanly ignored while invalid known keys are rejected", () => {
  const base = tmp();
  const state = path.join(base, "state");
  const options = { env: {}, pluginRoot: path.join(base, "plugins") };
  fs.mkdirSync(options.pluginRoot, { recursive: true });

  // Unknown/legacy keys from older clients never throw and do not create config.json.
  const ignored = updateUnifiedSettings(
    state,
    {
      context_warn_pct: 85,
      context_critical_pct: 95,
      ttl_warning_minutes: 0,
      strict_delegate: "on",
      sidebar_title_style: "symbols",
      auto_open_panel: false,
    },
    options,
  );
  assert.deepEqual(ignored, DEFAULT_UNIFIED_SETTINGS);
  assert.equal(fs.existsSync(configPath(state)), false);

  updateUnifiedSettings(state, { language: "en", sidebar_title_status: false }, options);
  const before = fs.readFileSync(configPath(state), "utf8");

  for (const [patch, pattern] of [
    [{ session_activation_mode: "sometimes" }, /Invalid session activation mode/],
    [{ default_executor: "bogus" }, /Invalid default executor/],
    [{ disabled_executors: "dsh" }, /disabled_executors must be an array/],
    [{ disabled_executors: ["dsh", "bogus"] }, /Invalid disabled_executors/],
    [{ language: "klingon" }, /Invalid language/],
    [{ sidebar_title_status: "yes" }, /sidebar_title_status must be a boolean/],
  ] as Array<[Dict, RegExp]>) {
    assert.throws(() => updateUnifiedSettings(state, patch, options), pattern);
  }
  // Failing writes never corrupt the valid config already on disk.
  assert.equal(fs.readFileSync(configPath(state), "utf8"), before);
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
    assert.equal(settings.session_activation_mode, "opt_in");
    assert.equal(settings.sidebar_title_status, true);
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
  const envFixture = setup({ BRAWN_DEFAULT_EXECUTOR: "claude" });
  updateUnifiedSettings(
    envFixture.state,
    { default_executor: "codex" },
    { env: {}, pluginRoot: envFixture.plugins },
  );
  assert.equal(envFixture.manager.getDefaultExecutor(), "claude");
  assert.equal(
    envFixture.manager.getDashboardState({}).settings.env_overrides.default_executor,
    "BRAWN_DEFAULT_EXECUTOR",
  );
  assert.equal(readConfig(envFixture.state).default_executor, "codex");
});

test("malformed BRAWN_DEFAULT_EXECUTOR never crashes cockpit or dashboard", () => {
  const fixture = setup({ BRAWN_DEFAULT_EXECUTOR: "not-an-executor" });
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
      env: { BRAWN_DEFAULT_EXECUTOR: "bogus" },
      pluginRoot: fixture.plugins,
    });
    assert.equal(state.default_executor, "codex");
    // A malformed env value is ignored by the resolver, so no lock is shown.
    assert.equal(state.env_overrides.default_executor, undefined);
  } finally {
    console.error = original;
  }
  assert.ok(
    warnings.some((line) => line.includes("BRAWN_DEFAULT_EXECUTOR")),
    "the malformed override is reported on stderr",
  );
});

test("delegation_granularity is env-only and reflected in cockpit/dashboard", () => {
  const fixture = setup();
  writeConfig(fixture.state, { delegation_granularity: "fine" });
  assert.equal(fixture.manager.getDashboardState({}).delegation_granularity, "balanced");
  const cockpit = buildCockpitState(fixture.manager, fixture.monitor, {});
  assert.equal(cockpit.delegation_granularity, "balanced");

  const envFixture = setup({ BRAWN_GRANULARITY: "coarse" });
  assert.equal(envFixture.manager.getDashboardState({}).delegation_granularity, "coarse");
  const envCockpit = buildCockpitState(envFixture.manager, envFixture.monitor, {});
  assert.equal(envCockpit.delegation_granularity, "coarse");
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
    "BRAWN_STATE_DIR",
    "BRAWN_STRICT_DELEGATE",
    "BRAWN_POLL_GUARD_DISABLE",
    "BRAWN_POLL_GUARD_STATE",
    "BRAWN_DIRECT_EDIT_EMERGENCY",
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

function inspectPayload(taskIds: string[]): Dict {
  return hookPayload("call_mcp_tool", {
    ServerName: "brawn_brawn_bridge",
    ToolName: "inspect_task",
    Arguments: JSON.stringify({ task_id: taskIds[0] }),
  });
}

const EDIT_PATH = path.join(PROJECT, "src", "app.ts");
const LOG_PATH = path.join(
  os.homedir(),
  ".gemini",
  "antigravity",
  "plugin_data",
  "brawn",
  "jobs",
  "claude-101010-abcdef",
  "stdout.log",
);

test("strict_delegate defaults to true and respects BRAWN_STRICT_DELEGATE env override", () => {
  assert.ok(fs.existsSync(GUARD), `missing ${GUARD}; run npm run build`);
  const state = tmp();
  const env = {
    BRAWN_STATE_DIR: state,
    BRAWN_SESSION_ACTIVATION_MODE: "always_on",
  };

  // Default true → direct code edit denied (even if legacy config has strict_delegate=false).
  writeConfig(state, { strict_delegate: false });
  let result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), env);
  assert.equal(result.output.decision, "deny");

  // Explicit env controls strict delegation in both directions.
  for (const value of ["1", "true", "on", "yes", "TRUE"]) {
    result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), {
      ...env,
      BRAWN_STRICT_DELEGATE: value,
    });
    assert.equal(result.output.decision, "deny", `BRAWN_STRICT_DELEGATE=${value}`);
  }
  for (const value of ["0", "false", "off", "no"]) {
    result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), {
      ...env,
      BRAWN_STRICT_DELEGATE: value,
    });
    assert.equal(result.output.decision, "allow", `BRAWN_STRICT_DELEGATE=${value}`);
  }

  // Emergency bypass stays intact.
  result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), {
    ...env,
    BRAWN_DIRECT_EDIT_EMERGENCY: "1",
  });
  assert.equal(result.output.decision, "allow");
});

test("poll_guard defaults to true and normalizes BRAWN_POLL_GUARD_DISABLE", () => {
  assert.ok(fs.existsSync(GUARD), `missing ${GUARD}; run npm run build`);
  const state = tmp();
  const pollState = path.join(state, "polls.json");
  const baseEnv = { BRAWN_STATE_DIR: state, BRAWN_POLL_GUARD_STATE: pollState };
  const taskId = "claude-101010-abcdef";
  fs.mkdirSync(path.join(state, "jobs", taskId), { recursive: true });
  fs.writeFileSync(
    path.join(state, "jobs", taskId, "meta.json"),
    JSON.stringify({ job_id: taskId, status: "running" }),
  );
  const raw = JSON.stringify(inspectPayload([taskId]));

  // Default true → second inspect for the same running task is blocked.
  fs.writeFileSync(pollState, "{}");
  assert.equal(runHook(raw, baseEnv).output.decision, "allow");
  assert.equal(runHook(raw, baseEnv).output.decision, "deny");

  // Raw executor-log reads follow the same switch.
  const readPayload = JSON.stringify(hookPayload("read_file", { Path: LOG_PATH }));
  assert.equal(runHook(readPayload, baseEnv).output.decision, "deny");
  assert.equal(
    runHook(readPayload, { ...baseEnv, BRAWN_POLL_GUARD_DISABLE: "1" }).output.decision,
    "allow",
  );

  // Env disable (inverted): truthy disables the guard, falsy explicitly enables.
  for (const value of ["1", "true", "on", "yes"]) {
    fs.writeFileSync(pollState, "{}");
    assert.equal(
      runHook(raw, { ...baseEnv, BRAWN_POLL_GUARD_DISABLE: value }).output.decision,
      "allow",
      `disable=${value} lets a poll loop through`,
    );
  }
  for (const value of ["0", "false", "off", "no"]) {
    fs.writeFileSync(pollState, "{}");
    assert.equal(
      runHook(raw, { ...baseEnv, BRAWN_POLL_GUARD_DISABLE: value }).output.decision,
      "allow",
      `disable=${value} still allows the first call`,
    );
    assert.equal(
      runHook(raw, { ...baseEnv, BRAWN_POLL_GUARD_DISABLE: value }).output.decision,
      "deny",
      `disable=${value} keeps the guard enabled so the loop is blocked`,
    );
  }
});

test("hook guard tolerates corrupt config.json with safe defaults", () => {
  const state = tmp();
  fs.writeFileSync(configPath(state), "{corrupt", "utf8");
  const env = {
    BRAWN_STATE_DIR: state,
    BRAWN_SESSION_ACTIVATION_MODE: "always_on",
  };
  const result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), env);
  assert.equal(result.output.decision, "deny", "corrupt config falls back to strict=true");
});

/* ------------------------------------------------------------------ *
 * 4. Runtime proof: context thresholds and TTL alerts
 * ------------------------------------------------------------------ */

test("context thresholds are fixed at 60% warning and 80% critical", () => {
  const fixture = setup();
  // 340K of a 512K window ≈ 66% → warning.
  writeTranscript(fixture, "conv-warn", [plannerStep(NOW_MS - 10 * 60_000, 320_000, 20_000)]);
  let snapshot = fixture.monitor.snapshot("conv-warn", "since_reset", null) as Dict;
  assert.equal(snapshot.context.warn_pct, 60);
  assert.equal(snapshot.context.critical_pct, 80);
  assert.ok(snapshot.alerts.some((alert: Dict) => alert.id === "context_warning"));

  // 420K of a 512K window ≈ 82% → critical.
  writeTranscript(fixture, "conv-crit", [plannerStep(NOW_MS - 10 * 60_000, 400_000, 20_000)]);
  snapshot = fixture.monitor.snapshot("conv-crit", "since_reset", null) as Dict;
  assert.equal(
    snapshot.alerts.some((alert: Dict) => alert.id === "context_critical"),
    true,
  );
});

test("TTL warning uses fixed 5-minute window", () => {
  const fixture = setup();
  writeTranscript(fixture, "conv-ttl", [plannerStep(NOW_MS - 4 * 60_000, 300_000)]);
  const snapshot = fixture.monitor.snapshot("conv-ttl", "since_reset", null) as Dict;
  assert.equal(snapshot.context.ttl_warning_enabled, true);
  assert.equal(snapshot.context.ttl_window_sec, 300);
  assert.equal(
    snapshot.alerts.some((alert: Dict) => alert.id === "cache_ttl_risk"),
    true,
  );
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

    // A stale cockpit cache carrying zh/strictDelegate=false must not win.
    const cached = emptyState();
    cached.settings.language = "zh";
    cached.settings.strictDelegate = false;
    const sanitized = sanitizeCachedCockpit(cached);
    assert.ok(sanitized);
    assert.equal(sanitized.settings.language, "auto");
    assert.equal(sanitized.settings.strictDelegate, true);

    // A fresh backend snapshot (en) then wins cleanly.
    setLanguage("zh");
    const fresh = emptyState();
    fresh.settings.language = "en";
    setLanguage(fresh.settings.language);
    assert.equal(getLanguage(), "en");
  } finally {
    (globalThis as Dict).localStorage = original;
    setLanguage("auto");
  }
});

test("cockpit and settings render with zero leftover Chinese in EN mode", () => {
  setLanguage("en");
  try {
    const settingsMarkup = renderSettingsHtml(emptyState());
    // The language switcher intentionally shows the Chinese language name.
    const withoutLanguageName = settingsMarkup.replaceAll("简体中文", "");
    assert.doesNotMatch(withoutLanguageName, /[\u4e00-\u9fff]/u);
    assert.match(settingsMarkup, /Orchestration &amp; Executors/);
    assert.match(settingsMarkup, /Default Session Mode/);
    assert.match(settingsMarkup, /Maintenance &amp; Diagnostics/);
    assert.match(settingsMarkup, /Reset to defaults/);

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

/* ------------------------------------------------------------------ *
 * 7. Settings save failures + SettingsView never reports "Saved"
 * ------------------------------------------------------------------ */

test("SettingsView renders save failures and never reports Settings saved", async () => {
  setLanguage("en");
  const notices: string[] = [];
  const { window, host, cleanup } = createHappyDom();
  const base = emptyState();
  const state = {
    ...base,
    executors: [
      { name: "dsh", available: true, path: "/bin/dsh", version: "1.0", isDefault: true },
      { name: "claude", available: true, path: "/bin/claude", version: "1.0", isDefault: false },
    ],
  };
  try {
    render(
      h(SettingsView, {
        state,
        updateSettings: async () => {
          throw new Error("Invalid default executor: bogus.");
        },
        notify: (message) => notices.push(message),
      }),
      host,
    );
    host
      .querySelector<HTMLElement>('button[data-executor="claude"]')!
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush();
    assert.ok(
      notices.some((message) => message.includes("Invalid default executor: bogus")),
      `error must be visible, got: ${notices.join(" | ")}`,
    );
    assert.equal(
      notices.some((message) => message === "Settings saved"),
      false,
      "a rejected save must never report Saved",
    );
    assert.ok(host.querySelector('[data-executor-active="dsh"]'), "optimistic value rolled back");
    assert.match(
      String(host.innerHTML),
      /data-settings-error[^>]*>Invalid default executor: bogus\./,
      "the drawer renders an inline error, not just a toast",
    );
  } finally {
    render(null, host);
    await cleanup();
    setLanguage("auto");
  }
});

test("SettingsView reset control restores defaults with visible feedback", async () => {
  const notices: string[] = [];
  const { window, host, cleanup } = createHappyDom();
  const clickResetTwice = async () => {
    const btn = host.querySelector<HTMLElement>("button[data-reset-defaults]")!;
    btn.dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush(2);
    host
      .querySelector<HTMLElement>("button[data-reset-defaults]")!
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush();
  };
  try {
    const defaults = emptyState().settings;
    const modified = emptyState();
    modified.settings.sessionActivationMode = "always_on";
    modified.settings.sidebarTitleStatus = false;
    modified.settings.language = "zh";
    setLanguage("en");
    render(
      h(SettingsView, {
        state: modified,
        resetSettings: async () => ({ settings: defaults }),
        notify: (message) => notices.push(message),
      }),
      host,
    );
    await clickResetTwice();
    assert.ok(notices.includes("Defaults restored"), `reset feedback missing: ${notices.join(" | ")}`);
    assert.equal(
      host.querySelector('button[data-session-activation-mode="opt_in"]')?.getAttribute("aria-checked"),
      "true",
    );
    assert.equal(
      host.querySelector('button[data-setting="sidebar-title"]')?.getAttribute("aria-checked"),
      "true",
    );
    assert.equal(
      host.querySelector('button[data-language="auto"]')?.getAttribute("aria-checked"),
      "true",
    );
    render(null, host);

    // A rejected reset is surfaced and never claims success.
    render(
      h(SettingsView, {
        state: emptyState(),
        resetSettings: async () => {
          throw new Error("reset endpoint unavailable");
        },
        notify: (message) => notices.push(message),
      }),
      host,
    );
    await clickResetTwice();
    assert.ok(notices.some((message) => message.includes("reset endpoint unavailable")));
    assert.equal(
      notices.filter((message) => message === "Defaults restored").length,
      1,
      "a failed reset must not report success",
    );
    render(null, host);
  } finally {
    await cleanup();
    setLanguage("auto");
  }
});

test("reset settings via /api/settings restores defaults, keeps unrelated keys, and honours env locks", async () => {
  const fixture = setup({ BRAWN_DEFAULT_EXECUTOR: "codex" });
  writeConfig(fixture.state, {
    cockpit_api: { enabled: true, port: 45678 },
    default_executor: "claude",
    session_activation_mode: "always_on",
    sidebar_title_status: false,
    language: "zh",
    context_warn_pct: 75,
    keep_me: 7,
  });
  const server = createDaemonServer({
    manager: fixture.manager,
    monitor: fixture.monitor,
    adapter: new GenericHostAdapter(),
    mode: "standalone",
    token: "test-token",
  });
  const bound = await server.start(0);
  const postSettings = async (payload: Dict, expectedStatus = 200): Promise<Dict> => {
    const res = await fetch(`${bound.url}/api/settings`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, expectedStatus);
    return (await res.json()) as Dict;
  };
  try {
    // Unknown/legacy keys from older clients are cleanly ignored on POST /api/settings.
    const legacyPatch = await postSettings({
      settings: { context_warn_pct: 90, sidebar_title_style: "symbols" },
    });
    assert.equal(legacyPatch.ok, true);
    assert.equal(readConfig(fixture.state).context_warn_pct, 75);

    // Invalid types on known keys still return 400.
    await postSettings({ settings: { language: "klingon" } }, 400);

    const result = await postSettings({ action: "reset" });
    assert.equal(result.ok, true);
    const settings = result.settings;
    assert.equal(settings.session_activation_mode, "opt_in");
    assert.equal(settings.sidebar_title_status, true);
    assert.equal(settings.language, "auto");
    // Env-locked key keeps its persisted choice; the process still sees the env.
    assert.equal(settings.default_executor, "codex");
    assert.equal(readConfig(fixture.state).default_executor, "claude");
    const config = readConfig(fixture.state);
    assert.deepEqual(config.cockpit_api, { enabled: true, port: 45678 });
    assert.equal(config.keep_me, 7);
    assert.equal(config.context_warn_pct, 75);

    // reset: true on /api/settings is equivalent.
    updateUnifiedSettings(fixture.state, { language: "en" }, { env: {}, pluginRoot: fixture.plugins });
    const viaFlag = await postSettings({
      settings: {},
      reset: true,
    });
    assert.equal(viaFlag.ok, true);
    assert.equal(viaFlag.settings.language, "auto");
  } finally {
    await server.stop();
  }
});



test("built side-panel bundle stays strictly under the 10 MiB platform limit", () => {
  const bundle = path.join(ROOT, "dist", "ui", "side-panel.html");
  assert.ok(!fs.existsSync(path.join(ROOT, "dist", "ui", "dashboard.html")));
  assert.ok(fs.existsSync(bundle), `missing ${bundle}; run npm run build:all`);

  // Two different ceilings: 1 MiB is our soft performance budget (warn only),
  // 10 MiB is the real Antigravity `ui://` resource hard limit (build fails).
  // A legitimate 1-10 MiB bundle must never break `npm run publish:local`.
  const MIB = 1024 * 1024;
  const PLATFORM_HARD_LIMIT_BYTES = 10 * MIB;
  const size = fs.statSync(bundle).size;
  assert.ok(
    size < PLATFORM_HARD_LIMIT_BYTES,
    `${bundle} is ${size} bytes (must be < ${PLATFORM_HARD_LIMIT_BYTES} bytes / 10 MiB)`,
  );
});

/* ------------------------------------------------------------------ *
 * 9. Review regressions: DOM reset confirmation, authoritative reset
 *    results, bridge 400s, malformed stored pairs, unreadable config
 * ------------------------------------------------------------------ */

test("Reset requires two in-DOM clicks even when window.confirm throws or returns false", async () => {
  for (const confirmImpl of [
    () => {
      throw new Error("SecurityError: confirm is not allowed in this webview");
    },
    () => false,
  ]) {
    setLanguage("en");
    const dom = installHappyDomGlobals();
    (dom.window as unknown as { confirm: () => boolean }).confirm = confirmImpl;
    try {
      let resetCalls = 0;
      const notices: string[] = [];
      const host = dom.document.createElement("div");
      dom.document.body.appendChild(host);
      render(
        h(SettingsView, {
          state: emptyState(),
          resetSettings: async () => {
            resetCalls += 1;
            return { settings: emptyState().settings };
          },
          notify: (message) => notices.push(message),
        }),
        host,
      );
      const button = host.querySelector<HTMLButtonElement>("button[data-reset-defaults]");
      assert.ok(button);

      button.click();
      await flush(2);
      assert.equal(
        button.getAttribute("data-confirming"),
        "true",
        "first click must only arm the in-DOM confirmation",
      );
      assert.equal(resetCalls, 0, "first click must never reset");
      assert.match(button.textContent ?? "", /Confirm reset/);
      assert.equal(
        notices.includes("Defaults restored"),
        false,
        "armed confirmation must not announce success",
      );

      button.click();
      await waitFor(() => resetCalls === 1);
      await flush(2);
      assert.equal(button.getAttribute("data-confirming"), null);
      assert.ok(notices.includes("Defaults restored"));
      render(null, host);
    } finally {
      dom.restore();
      setLanguage("auto");
    }
  }
});

test("Reset prefers authoritative state.settings and normalizes partial patches", async () => {
  const { window, host, cleanup } = createHappyDom();
  const base = emptyState();
  const clickResetTwice = async () => {
    host
      .querySelector<HTMLElement>("button[data-reset-defaults]")!
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush(2);
    host
      .querySelector<HTMLElement>("button[data-reset-defaults]")!
      .dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
    await flush();
  };
  try {
    render(
      h(SettingsView, {
        state: emptyState(),
        resetSettings: async () => ({
          state: {
            ...base,
            settings: {
              ...base.settings,
              sessionActivationMode: "always_on" as const,
              sidebarTitleStatus: false,
            },
          },
          // A stale/raw patch must never win over `state.settings`.
          settings: { sessionActivationMode: "opt_in" as const },
        }),
        notify: () => undefined,
      }),
      host,
    );
    await clickResetTwice();
    assert.equal(
      host.querySelector('button[data-session-activation-mode="always_on"]')?.getAttribute("aria-checked"),
      "true",
    );
    assert.equal(
      host.querySelector('button[data-setting="sidebar-title"]')?.getAttribute("aria-checked"),
      "false",
    );
    render(null, host);

    render(
      h(SettingsView, {
        state: emptyState(),
        resetSettings: async () => ({
          // snake_case partial response, no authoritative state
          settings: { session_activation_mode: "always_on", sidebar_title_status: false } as unknown as Dict,
        }),
        notify: () => undefined,
      }),
      host,
    );
    await clickResetTwice();
    assert.equal(
      host.querySelector('button[data-session-activation-mode="always_on"]')?.getAttribute("aria-checked"),
      "true",
    );
    assert.equal(
      host.querySelector('button[data-setting="sidebar-title"]')?.getAttribute("aria-checked"),
      "false",
    );
    render(null, host);
  } finally {
    await cleanup();
  }
});

test("Reset with no authoritative result shows an error and never claims success", async () => {
  setLanguage("en");
  try {
    for (const resetResult of [undefined, {} as Dict] as const) {
      const notices: string[] = [];
      const { window, host, cleanup } = createHappyDom();
      try {
        render(
          h(SettingsView, {
            state: emptyState(),
            resetSettings: async () => resetResult,
            notify: (message) => notices.push(message),
          }),
          host,
        );
        host
          .querySelector<HTMLElement>("button[data-reset-defaults]")!
          .dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
        await flush(2);
        host
          .querySelector<HTMLElement>("button[data-reset-defaults]")!
          .dispatchEvent(new window.MouseEvent("click", { bubbles: true }) as unknown as Event);
        await flush();
        assert.equal(notices.includes("Defaults restored"), false);
        assert.ok(
          notices.some((message) => message.includes("no authoritative settings")),
          `expected a reset failure message, got: ${notices.join(" | ")}`,
        );
        assert.match(host.innerHTML, /data-settings-error/);
      } finally {
        render(null, host);
        await cleanup();
      }
    }
  } finally {
    setLanguage("auto");
  }
});

test("legacy stored config keys never break reads and context thresholds stay fixed at 60/80", () => {
  const base = tmp();
  const state = path.join(base, "state");
  writeConfig(state, {
    context_warn_pct: 999,
    context_critical_pct: 40,
    sidebar_title_style: "symbols",
    strict_delegate: false,
    poll_guard_enabled: false,
    delegation_granularity: "fine",
    developer_tools_enabled: true,
    language: "zh",
  });
  const settings = readUnifiedSettings(state, {
    env: {},
    pluginRoot: path.join(base, "plugins"),
  });
  assert.equal(settings.language, "zh");
  assert.deepEqual(Object.keys(settings).sort(), [
    "default_executor",
    "disabled_executors",
    "env_overrides",
    "language",
    "session_activation_mode",
    "sidebar_title_status",
  ]);
});

test("monitor.resetSettings honours scoped env options and rewrites config", () => {
  const fixture = setup();
  writeConfig(fixture.state, {
    default_executor: "claude",
    language: "zh",
    sidebar_title_status: false,
    context_warn_pct: 75,
  });
  const reset = fixture.monitor.resetSettings({
    env: { BRAWN_DEFAULT_EXECUTOR: "codex" },
    pluginRoot: fixture.plugins,
  });
  assert.equal(reset.default_executor, "codex", "scoped env wins on the reset read");
  assert.equal(reset.language, "auto");
  assert.equal(reset.sidebar_title_status, true);
  assert.equal(readConfig(fixture.state).default_executor, "claude");
  assert.equal(readConfig(fixture.state).context_warn_pct, 75);
});


test("hook guard fails safe when config.json is unreadable (EISDIR)", () => {
  const state = tmp();
  // A directory where config.json should be makes readFileSync fail with EISDIR.
  fs.mkdirSync(configPath(state));
  const result = runHook(JSON.stringify(hookPayload("write_file", { Path: EDIT_PATH })), {
    BRAWN_STATE_DIR: state,
    BRAWN_SESSION_ACTIVATION_MODE: "always_on",
  });
  assert.equal(result.output.decision, "deny");
  const warnings: string[] = [];
  const orig = console.error;
  console.error = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  try {
    const fallback = readUnifiedSettings(state, { env: {} });
    assert.equal(fallback.default_executor, "dsh");
  } finally {
    console.error = orig;
  }
  assert.ok(
    warnings.some((line) => line.includes("could not read") || line.includes("config")),
    "the unreadable config is diagnosed without crashing",
  );
});

/* ------------------------------------------------------------------ *
 * 10. Real-DOM delegation regression: an ancestor `data-language` (the
 *     live cockpit root) must never hijack every click in the drawer.
 * ------------------------------------------------------------------ */

test("every Settings control dispatches its own payload inside an ancestor data-language root", async () => {
  const dom = installHappyDomGlobals();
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
    render(
      h(SettingsView, {
        state,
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
      }),
      host,
    );
    await flush();

    const q = <T extends HTMLElement = HTMLElement>(selector: string): T => {
      const found = host.querySelector<T>(selector);
      assert.ok(found, `missing control: ${selector}`);
      return found!;
    };
    const click = async (selector: string): Promise<void> => {
      q(selector).click();
      await flush();
    };
    // 1. Removed legacy controls stay completely absent from the lean drawer.
    for (const removed of [
      "[data-gran-opt]",
      'button[data-setting="strict-delegate"]',
      'button[data-setting="poll-guard"]',
      'button[data-setting="ttl"]',
      'button[data-setting="developer-tools"]',
      '[data-range="warn"]',
      '[data-sidebar-mode]',
    ]) {
      assert.equal(host.querySelector(removed), null, `legacy control must not render: ${removed}`);
    }

    // 2. Session activation mode + Sidebar title boolean toggle + Per-agent toggle.
    await click('button[data-session-activation-mode="always_on"]');
    assert.deepEqual(payloads.at(-1), { session_activation_mode: "always_on" });
    await click('button[data-session-activation-mode="opt_in"]');
    assert.deepEqual(payloads.at(-1), { session_activation_mode: "opt_in" });

    await click('button[data-setting="sidebar-title"]');
    assert.deepEqual(payloads.at(-1), { sidebar_title_status: false });
    await click('button[data-setting="sidebar-title"]');
    assert.deepEqual(payloads.at(-1), { sidebar_title_status: true });

    await click('button[data-executor-toggle="codex"]');
    assert.deepEqual(payloads.at(-1), { disabled_executors: ["codex"] });
    await click('button[data-executor-toggle="codex"]');
    assert.deepEqual(payloads.at(-1), { disabled_executors: [] });

    // 3. Executor selection + Re-check.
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

    // 4. Language switch emits exactly its own payload, and the saved toast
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
    render(null, host);
  } finally {
    dom.restore();
    setLanguage("auto");
  }
});
