import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { clearCapabilityCache, findExecutable, probeEnvironmentCapabilities, probeEnvironmentCapabilitiesAsync } from "./capabilities";
import * as jobs from "./jobs";
import { JobManager, missingExecutorMessage, resolveDefaultExecutor } from "./jobs";
import * as dsh from "./dsh";
import { dshBundleCandidates, resolveDshBin, resolveDshProfile } from "./dsh";
import { attentionForJobs, buildCockpitState, lifecycleFor } from "../cockpit/cockpit_bridge";
import { ContextMonitor, sessionUsageFromSteps } from "../cockpit/context_monitor";
import { dismissAttention } from "../wake/attention";
import { CockpitHarness } from "../../tests/helpers/cockpitHarness";
import { DEFAULT_UNIFIED_SETTINGS, readConfig, readUnifiedSettings, setDefaultExecutor, updateUnifiedSettings } from "../shared/settings";
import { atomicWriteJson, withFileLock } from "../shared/utils";
import { cleanup } from "../../tests/helpers/serverHarness";

type Dict = Record<string, any>;
// Focused tests for portable executor discovery and missing-CLI dispatch errors.



function tmp(prefix = "brawn-capabilities-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeExecutable(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function makeDshExecutable(filePath: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, "#!/bin/sh\necho 'dsh 0.2.2-rc.5'\nexit 0\n", {
    mode: 0o755,
  });
  fs.chmodSync(filePath, 0o755);
}

test("findExecutable resolves executables on PATH", () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    makeExecutable(path.join(bin, "claude"));
    assert.equal(findExecutable("claude", { PATH: bin, BRAWN_DISABLE_PATH_FALLBACKS: "1" }, "linux"), path.join(bin, "claude"));
    assert.equal(findExecutable("codex", { PATH: bin, BRAWN_DISABLE_PATH_FALLBACKS: "1" }, "linux"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("findExecutable ignores non-executable files", () => {
  const dir = tmp();
  try {
    const candidate = path.join(dir, "codex");
    fs.writeFileSync(candidate, "not executable\n", { mode: 0o644 });
    fs.chmodSync(candidate, 0o644);
    assert.equal(findExecutable("codex", { PATH: dir, BRAWN_DISABLE_PATH_FALLBACKS: "1" }, "linux"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("probeEnvironmentCapabilities prefers bundled agentapi and caches briefly", () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const bin = path.join(dir, "bin");
  const stateDir = path.join(dir, "state");
  const pluginRoot = path.join(dir, "plugin");
  const cache = new Map<string, { at: number; value: { claude: boolean; codex: boolean; dsh: boolean; agentapi: boolean } }>();
  let now = 1_000;
  try {
    makeExecutable(path.join(bin, "claude"));
    makeExecutable(path.join(home, ".gemini", "antigravity", "bin", "agentapi"));
    const first = probeEnvironmentCapabilities({
      env: { PATH: bin, HOME: home, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      platform: "linux",
      homeDir: home,
      stateDir,
      pluginRoot,
      cache,
      now: () => now,
      ttlMs: 500,
    });
    assert.equal(first.claude, true);
    assert.equal(first.codex, false);
    assert.equal(first.dsh, false);
    assert.equal(first.agentapi, true);
    assert.equal(first.executors?.length, 4);
    const firstClaude = first.executors?.find((item) => item.name === "claude");
    assert.equal(firstClaude?.available, true);
    assert.equal(firstClaude?.path, path.join(bin, "claude"));
    const firstDsh = first.executors?.find((item) => item.name === "dsh");
    assert.equal(firstDsh?.is_default, true);

    fs.rmSync(path.join(bin, "claude"));
    const cached = probeEnvironmentCapabilities({
      env: { PATH: bin, HOME: home, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      platform: "linux",
      homeDir: home,
      stateDir,
      pluginRoot,
      cache,
      now: () => now,
      ttlMs: 500,
    });
    assert.equal(cached.claude, true);

    now += 501;
    const refreshed = probeEnvironmentCapabilities({
      env: { PATH: bin, HOME: home, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      platform: "linux",
      homeDir: home,
      stateDir,
      pluginRoot,
      cache,
      now: () => now,
      ttlMs: 500,
    });
    assert.equal(refreshed.claude, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing executor dispatch fails before creating job state", () => {
  const dir = tmp();
  const state = path.join(dir, "state");
  const project = path.join(dir, "project");
  const emptyPath = path.join(dir, "empty-path");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(emptyPath, { recursive: true });
  try {
    const manager = new JobManager(state, {
      env: { PATH: emptyPath, HOME: dir, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
    });
    assert.throws(
      () => manager.dispatchTask({ executor: "codex", prompt: "fix", cwd: project }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /`codex` CLI was not found on PATH/);
        assert.match(message, /npm install -g @openai\/codex/);
        assert.match(message, /Context & Usage monitor and dashboard still work standalone/);
        return true;
      },
    );
    assert.deepEqual(fs.readdirSync(manager.jobsDir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing CLI message names claude and its install hint", () => {
  const message = missingExecutorMessage("claude");
  assert.match(message, /Claude Code/);
  assert.match(message, /`claude` CLI was not found/);
  assert.match(message, /npm install -g @anthropic-ai\/claude-code/);
  assert.match(message, /standalone/);
});

test("dsh binary resolution honours env overrides, PATH, and bundle fallback", () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    const onPath = path.join(bin, "dsh");
    makeExecutable(onPath);
    assert.equal(
      resolveDshBin({ env: { PATH: bin, BRAWN_DISABLE_PATH_FALLBACKS: "1" }, platform: "linux", homeDir: dir }),
      onPath,
    );

    const override = path.join(dir, "custom-dsh");
    makeExecutable(override);
    assert.equal(
      resolveDshBin({
        env: { PATH: "", BRAWN_DSH_BIN: `  ${override}  ` },
        platform: "linux",
        homeDir: dir,
      }),
      override,
    );
    assert.equal(
      resolveDshBin({
        env: { PATH: "", BRAWN_DSH_BIN: "  ", DSH_BIN: override },
        platform: "linux",
        homeDir: dir,
      }),
      override,
    );

    const home = path.join(dir, "home");
    const bundled = dshBundleCandidates(home)[1];
    makeExecutable(bundled);
    const resolvedBundle = resolveDshBin({
      env: { PATH: "", HOME: home, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      platform: "darwin",
      homeDir: home,
    });
    assert.ok(resolvedBundle);
    assert.ok(dshBundleCandidates(home).includes(resolvedBundle));
    assert.ok(fs.existsSync(resolvedBundle));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dsh profile defaults to headless and accepts a trimmed override", () => {
  assert.equal(resolveDshProfile({ env: {} }), "headless");
  assert.equal(resolveDshProfile({ env: { BRAWN_DSH_PROFILE: "  tui " } }), "tui");
});

test("capability cache invalidates when the dsh override changes", () => {
  clearCapabilityCache();
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    makeDshExecutable(path.join(bin, "dsh"));
    const cache = new Map<string, { at: number; value: { claude: boolean; codex: boolean; dsh: boolean; agentapi: boolean } }>();
    const base = { PATH: bin, HOME: dir, BRAWN_DISABLE_PATH_FALLBACKS: "1" };
    const first = probeEnvironmentCapabilities({
      env: { ...base, BRAWN_DSH_BIN: path.join(bin, "dsh") },
      platform: "linux",
      homeDir: dir,
      cache,
      now: () => 1_000,
      ttlMs: 60_000,
    });
    assert.equal(first.dsh, true);

    const second = probeEnvironmentCapabilities({
      env: { ...base, BRAWN_DSH_BIN: path.join(dir, "missing-dsh") },
      platform: "linux",
      homeDir: dir,
      cache,
      now: () => 1_000,
      ttlMs: 60_000,
    });
    assert.equal(second.dsh, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capability probe requires dsh --version to succeed", () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "broken-dsh");
    fs.writeFileSync(bin, "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    fs.chmodSync(bin, 0o755);
    const capabilities = probeEnvironmentCapabilities({
      env: { PATH: "", HOME: dir, BRAWN_DSH_BIN: bin, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      platform: "linux",
      homeDir: dir,
      cache: new Map(),
    });
    assert.equal(capabilities.dsh, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("capability probe marks claude/codex unavailable when --version fails", async () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ["claude", "codex"]) {
      const executable = path.join(bin, name);
      fs.writeFileSync(executable, "#!/bin/sh\nexit 7\n", { mode: 0o755 });
      fs.chmodSync(executable, 0o755);
    }
    const env = {
      PATH: bin,
      HOME: dir,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    };
    const sync = probeEnvironmentCapabilities({
      env,
      platform: "linux",
      homeDir: dir,
      cache: new Map(),
      forceRefresh: true,
    });
    assert.equal(sync.claude, false);
    assert.equal(sync.codex, false);
    assert.ok(sync.executors?.every((item) => item.available === false));

    const asyncProbe = await probeEnvironmentCapabilitiesAsync({
      env,
      platform: "linux",
      homeDir: dir,
      cache: new Map(),
      forceRefresh: true,
    });
    assert.equal(asyncProbe.claude, false);
    assert.equal(asyncProbe.codex, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("default executor is dsh and invalid config falls back safely", () => {
  const dir = tmp();
  try {
    const pluginRoot = path.join(dir, "plugin");
    const state = path.join(dir, "state");
    fs.mkdirSync(pluginRoot, { recursive: true });
    assert.equal(resolveDefaultExecutor(pluginRoot, state, {}), "dsh");

    fs.writeFileSync(path.join(pluginRoot, "config.json"), JSON.stringify({ default_executor: "codex" }));
    assert.equal(resolveDefaultExecutor(pluginRoot, state, {}), "codex");
    assert.equal(
      resolveDefaultExecutor(pluginRoot, state, { BRAWN_DEFAULT_EXECUTOR: "claude" }),
      "claude",
    );
    assert.throws(
      () => resolveDefaultExecutor(pluginRoot, state, { BRAWN_DEFAULT_EXECUTOR: "bogus" }),
      /Invalid default executor/,
    );

    fs.writeFileSync(path.join(pluginRoot, "config.json"), JSON.stringify({ default_executor: "bogus" }));
    assert.equal(resolveDefaultExecutor(pluginRoot, state, {}), "dsh");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dsh missing CLI error is actionable and distinct", () => {
  const message = missingExecutorMessage("dsh");
  assert.match(message, /DeepSeek Harness/);
  assert.match(message, /`dsh` CLI was not found/);
  assert.match(message, /BRAWN_DSH_BIN/);
});

test("omitted executor with no installed CLI reports every option", () => {
  const dir = tmp();
  const project = path.join(dir, "project");
  const emptyPath = path.join(dir, "empty-path");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(emptyPath, { recursive: true });
  try {
    const manager = new JobManager(path.join(dir, "state"), {
      env: {
        PATH: emptyPath,
        HOME: dir,
        BRAWN_DISABLE_PATH_FALLBACKS: "1",
        BRAWN_DSH_BIN: path.join(dir, "missing-dsh"),
      },
      pluginRoot: path.join(dir, "plugin"),
    });
    assert.throws(
      () => manager.dispatchTask({ prompt: "fix", cwd: project }),
      /none of the supported executor CLIs/i,
    );
    assert.deepEqual(fs.readdirSync(manager.jobsDir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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

test("executor probe reports all three CLIs with paths, versions and default", async () => {
  const base = tmp();
  const home = path.join(base, "home");
  const bin = path.join(base, "bin");
  try {
    makeExecutable(path.join(bin, "claude"), "claude 9.9.9");
    makeExecutable(path.join(bin, "codex"), "codex 1.2.3");
    makeExecutable(path.join(bin, "dsh"), "0.7.0");
    const cache = new Map();
    const options = {
      env: {
        PATH: bin,
        HOME: home,
        BRAWN_DISABLE_PATH_FALLBACKS: "1",
        BRAWN_DEFAULT_EXECUTOR: "codex",
      },
      platform: "linux" as NodeJS.Platform,
      homeDir: home,
      cache,
      now: () => 1_000,
      forceRefresh: true,
    };

    const probe = probeEnvironmentCapabilities(options);
    assert.equal(probe.executors?.length, 4);
    const byName = Object.fromEntries((probe.executors ?? []).map((item) => [item.name, item]));
    assert.equal(byName.dsh.available, true);
    assert.equal(byName.claude.available, true);
    assert.equal(byName.codex.available, true);
    assert.equal(byName.dsh.path, path.join(bin, "dsh"));
    assert.match(String(byName.claude.version), /9\.9\.9/);
    assert.equal(byName.codex.is_default, true);
    assert.equal(byName.dsh.is_default, false);

    // The short cache survives a deleted executable; forceRefresh notices it.
    fs.rmSync(path.join(bin, "claude"));
    const cached = probeEnvironmentCapabilities({ ...options, forceRefresh: false });
    assert.equal(cached.claude, true);
    const refreshed = probeEnvironmentCapabilities({ ...options, forceRefresh: true });
    assert.equal(refreshed.claude, false);
    assert.equal(refreshed.dsh, true);

    const asyncProbe = await probeEnvironmentCapabilitiesAsync({
      ...options,
      forceRefresh: true,
    });
    assert.equal(asyncProbe.executors?.length, 4);
    assert.equal(asyncProbe.codex, true);
  } finally {
    cleanup(base);
  }
});

test("executor probe never throws when every CLI is missing", () => {
  const base = tmp();
  try {
    const probe = probeEnvironmentCapabilities({
      env: { PATH: "", HOME: base, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      platform: "linux",
      homeDir: base,
      cache: new Map(),
      forceRefresh: true,
    });
    assert.equal(probe.dsh, false);
    assert.equal(probe.claude, false);
    assert.equal(probe.codex, false);
    assert.equal(probe.agy, false);
    assert.equal(probe.executors?.length, 4);
    assert.ok(probe.executors?.every((item) => item.available === false));
  } finally {
    cleanup(base);
  }
});

// ---------------------------------------------------------------------------
// Main vs subagent token comparison
// ---------------------------------------------------------------------------
})();
