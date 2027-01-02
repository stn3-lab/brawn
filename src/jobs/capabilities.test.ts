import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  clearCapabilityCache,
  findExecutable,
  probeEnvironmentCapabilities,
  probeSingleExecutor,
  setVersionProbeTimeoutMsForTests,
  VERSION_PROBE_TIMEOUT_MS,
  type EnvironmentCapabilities,
} from "./capabilities";
import { agyFallbackDirs, resolveAgyBin } from "./executors/agy";
import { invalidateExecutorAuthReadiness } from "./executors/auth_readiness";
import { setWindowsRegistryPathReader } from "../shared/executable";
import { JobManager } from "./manager";
import { missingExecutorMessage } from "./executors/registry";
import { resolveDefaultExecutor } from "./helpers";
import * as dsh from "./dsh";
import { dshBundleCandidates, resolveDshBin, resolveDshProfile } from "./dsh";
import { attentionForJobs } from "../cockpit/bridge/attention";
import { buildCockpitState } from "../cockpit/bridge/state_builder";
import { lifecycleFor } from "../cockpit/bridge/jobs_view";
import { ContextMonitor } from "../cockpit/context/monitor";
import { sessionUsageFromSteps } from "../cockpit/context/helpers";
import { dismissAttention } from "../wake/attention";
import { DEFAULT_UNIFIED_SETTINGS, readConfig, readUnifiedSettings, setDefaultExecutor, updateUnifiedSettings } from "../shared/settings";
import { atomicWriteJson, resolveSpawnCommand, withFileLock,
  rmWithRetry,
} from "../shared/utils";
import { cleanup } from "../../tests/helpers/serverHarness";

type Dict = Record<string, any>;
// Focused tests for portable executor discovery and missing-CLI dispatch errors.



function tmp(prefix = "brawn-capabilities-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const IS_WIN = process.platform === "win32";

function testEnv(
  extra: Record<string, string | undefined>,
): Record<string, string | undefined> {
  if (!IS_WIN) {
    return extra;
  }
  return {
    ComSpec: process.env.ComSpec,
    SystemRoot: process.env.SystemRoot,
    ...extra,
  };
}

function assertSamePath(actual: string | null | undefined, expected: string): void {
  if (IS_WIN) {
    assert.equal(actual?.toLowerCase(), expected.toLowerCase());
  } else {
    assert.equal(actual, expected);
  }
}

function makeExecutable(filePath: string, output?: string, exitCode = 0): string {
  const actual =
    IS_WIN && !/\.(?:cmd|bat|exe|com)$/i.test(filePath)
      ? `${filePath}.cmd`
      : filePath;
  fs.mkdirSync(path.dirname(actual), { recursive: true });
  if (IS_WIN) {
    const lines = ["@echo off"];
    if (output) lines.push(`echo ${output}`);
    lines.push(`exit /b ${exitCode}`);
    fs.writeFileSync(actual, `${lines.join("\r\n")}\r\n`, "utf8");
  } else {
    const lines = ["#!/bin/sh"];
    if (output) lines.push(`echo '${output}'`);
    lines.push(`exit ${exitCode}`);
    fs.writeFileSync(actual, `${lines.join("\n")}\n`, { mode: 0o755 });
    fs.chmodSync(actual, 0o755);
  }
  return actual;
}

function makeDshExecutable(filePath: string): string {
  return makeExecutable(filePath, "dsh 0.2.2-rc.5", 0);
}

function makeNodeCli(filePath: string, script: string): string {
  const jsPath = `${filePath}.cjs`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(jsPath, script, "utf8");
  if (IS_WIN) {
    const cmdPath = /\.(?:cmd|bat)$/i.test(filePath) ? filePath : `${filePath}.cmd`;
    writeNodeCmdShim(cmdPath, jsPath);
    return cmdPath;
  }
  const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  fs.writeFileSync(
    filePath,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(jsPath)} "$@"\n`,
    { mode: 0o755 },
  );
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

function writeNodeCmdShim(cmdPath: string, jsPath: string): void {
  fs.writeFileSync(
    cmdPath,
    [
      "@ECHO off",
      "SETLOCAL",
      `SET "_prog=${process.execPath}"`,
      `"%_prog%" "%~dp0\\${path.basename(jsPath)}" %*`,
      "",
    ].join("\r\n"),
    "utf8",
  );
}

test("Windows Node CLI shim unwraps multiline arguments", () => {
  const dir = tmp();
  try {
    const jsPath = path.join(dir, "claude.cjs");
    const cmdPath = path.join(dir, "claude.cmd");
    fs.writeFileSync(jsPath, "console.log('claude')\n", "utf8");
    writeNodeCmdShim(cmdPath, jsPath);
    const resolved = resolveSpawnCommand(cmdPath, ["line1\nline2"], "win32");
    assert.equal(resolved.command, process.execPath);
    assert.deepEqual(resolved.args, [jsPath, "line1\nline2"]);
    assert.equal(resolved.shell, false);
  } finally {
    rmWithRetry(dir);
  }
});

test("findExecutable resolves executables on PATH", () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    const claude = makeExecutable(path.join(bin, "claude"));
    assertSamePath(
      findExecutable("claude", { PATH: bin, BRAWN_DISABLE_PATH_FALLBACKS: "1" }, process.platform),
      claude,
    );
    assert.equal(findExecutable("codex", { PATH: bin, BRAWN_DISABLE_PATH_FALLBACKS: "1" }, process.platform), null);
  } finally {
    rmWithRetry(dir);
  }
});

test("findExecutable ignores non-executable files", () => {
  const dir = tmp();
  try {
    const candidate = path.join(dir, "codex");
    fs.writeFileSync(candidate, "not executable\n", { mode: 0o644 });
    fs.chmodSync(candidate, 0o644);
    assert.equal(findExecutable("codex", { PATH: dir, BRAWN_DISABLE_PATH_FALLBACKS: "1" }, process.platform), null);
  } finally {
    rmWithRetry(dir);
  }
});

test("probeEnvironmentCapabilities prefers bundled agentapi and caches briefly", async () => {
  const dir = tmp();
  const home = path.join(dir, "home");
  const bin = path.join(dir, "bin");
  const stateDir = path.join(dir, "state");
  const pluginRoot = path.join(dir, "plugin");
  const cache = new Map<string, { at: number; value: EnvironmentCapabilities }>();
  let now = 1_000;
  try {
    const claude = makeExecutable(path.join(bin, "claude"));
    makeExecutable(path.join(home, ".gemini", "antigravity", "bin", "agentapi"));
    const env = testEnv({
      PATH: bin,
      HOME: home,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
      BRAWN_HOST: "agy",
    });
    const first = await probeEnvironmentCapabilities({
      env,
      platform: process.platform,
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
    assertSamePath(firstClaude?.path, claude);
    const firstDsh = first.executors?.find((item) => item.name === "dsh");
    assert.equal(firstDsh?.is_default, true);

    fs.rmSync(claude);
    const cached = await probeEnvironmentCapabilities({
      env,
      platform: process.platform,
      homeDir: home,
      stateDir,
      pluginRoot,
      cache,
      now: () => now,
      ttlMs: 500,
    });
    assert.equal(cached.claude, true);

    now += 501;
    const refreshed = await probeEnvironmentCapabilities({
      env,
      platform: process.platform,
      homeDir: home,
      stateDir,
      pluginRoot,
      cache,
      now: () => now,
      ttlMs: 500,
    });
    assert.equal(refreshed.claude, false);
  } finally {
    rmWithRetry(dir);
  }
});

test("probeEnvironmentCapabilities deduplicates concurrent probes in flight", async () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    const home = path.join(dir, "home");
    const counter = path.join(dir, "calls.log");
    const claude = makeNodeCli(
      path.join(bin, "claude"),
      `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(counter)}, "1\\n");
setTimeout(() => {
  console.log("claude 1.2.3");
}, 120);
`,
    );
    fs.mkdirSync(home, { recursive: true });
    const env = testEnv({
      PATH: bin,
      HOME: home,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    });
    const cache = new Map();
    const options = {
      env,
      platform: process.platform,
      homeDir: home,
      cache,
      now: () => 1_000,
      ttlMs: 60_000,
    };
    const [first, second] = await Promise.all([
      probeEnvironmentCapabilities(options),
      probeEnvironmentCapabilities(options),
    ]);
    assert.equal(first.claude, true);
    assert.equal(second.claude, true);
    assert.equal(
      fs
        .readFileSync(counter, "utf8")
        .split(/\r?\n/)
        .filter(Boolean).length,
      1,
    );
    assertSamePath(first.executors?.find((item) => item.name === "claude")?.path, claude);
  } finally {
    rmWithRetry(dir);
  }
});

test("probeSingleExecutor force refresh is not shadowed by a still-fresh full cache", async () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    const home = path.join(dir, "home");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(home, { recursive: true });
    const claude = makeExecutable(path.join(bin, "claude"), undefined, 1);
    const env = testEnv({
      PATH: bin,
      HOME: home,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    });
    let now = 50_000;
    const cache = new Map<string, { at: number; value: EnvironmentCapabilities }>();
    const options = {
      env,
      platform: process.platform,
      homeDir: home,
      stateDir,
      defaultExecutor: "dsh",
      cache,
      now: () => now,
    };
    const initial = await probeEnvironmentCapabilities(options);
    assert.equal(initial.claude, false);

    makeExecutable(claude, "claude 2.1.0", 0);
    now += 500;
    const refreshed = await probeSingleExecutor("claude", { ...options, forceRefresh: true });
    assert.equal(refreshed.claude, true);

    now += 100;
    const cached = await probeSingleExecutor("claude", options);
    assert.equal(cached.claude, true, "stale full cache must not shadow refreshed single probe");
  } finally {
    rmWithRetry(dir);
  }
});

test("forceRefresh bypasses in-flight deduplication for single and full probes", async () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    const home = path.join(dir, "home");
    const stateDir = path.join(dir, "state");
    fs.mkdirSync(home, { recursive: true });
    const counter = path.join(dir, "calls.log");
    makeNodeCli(
      path.join(bin, "claude"),
      `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(counter)}, "1\\n");
setTimeout(() => {
  console.log("claude 3.0.0");
}, 80);
`,
    );
    const env = testEnv({
      PATH: bin,
      HOME: home,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    });
    const base = {
      env,
      platform: process.platform,
      homeDir: home,
      stateDir,
      defaultExecutor: "dsh",
      now: () => 1_000,
      ttlMs: 60_000,
    };
    const count = (): number =>
      fs.existsSync(counter)
        ? fs
            .readFileSync(counter, "utf8")
            .split(/\r?\n/)
            .filter(Boolean).length
        : 0;

    const singleCache = new Map<string, { at: number; value: EnvironmentCapabilities }>();
    const singles = await Promise.all([
      probeSingleExecutor("claude", { ...base, cache: singleCache, forceRefresh: true }),
      probeSingleExecutor("claude", { ...base, cache: singleCache, forceRefresh: true }),
    ]);
    assert.equal(singles[0].claude, true);
    assert.equal(singles[1].claude, true);
    assert.equal(count(), 2, "concurrent forced single probes must each spawn");

    const fullCache = new Map<string, { at: number; value: EnvironmentCapabilities }>();
    await Promise.all([
      probeEnvironmentCapabilities({ ...base, cache: fullCache, forceRefresh: true }),
      probeEnvironmentCapabilities({ ...base, cache: fullCache, forceRefresh: true }),
    ]);
    assert.equal(count(), 4, "concurrent forced full probes must each spawn");

    fs.writeFileSync(counter, "", "utf8");
    const dedupedCache = new Map<string, { at: number; value: EnvironmentCapabilities }>();
    await Promise.all([
      probeSingleExecutor("claude", { ...base, cache: dedupedCache }),
      probeSingleExecutor("claude", { ...base, cache: dedupedCache }),
    ]);
    assert.equal(count(), 1, "non-forced single probes should still deduplicate");
  } finally {
    rmWithRetry(dir);
  }
});

test("probeSingleExecutor only spawns the requested CLI", async () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    const home = path.join(dir, "home");
    const claudeCounter = path.join(dir, "claude.log");
    const codexMarker = path.join(dir, "codex-called");
    makeNodeCli(
      path.join(bin, "claude"),
      `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(claudeCounter)}, "1\\n");
console.log("claude 2.0.0");
`,
    );
    makeNodeCli(
      path.join(bin, "codex"),
      `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(codexMarker)}, "called");
console.log("codex 9.9.9");
`,
    );
    fs.mkdirSync(home, { recursive: true });
    const capabilities = await probeSingleExecutor("claude", {
      env: testEnv({
        PATH: bin,
        HOME: home,
        BRAWN_DISABLE_PATH_FALLBACKS: "1",
      }),
      platform: process.platform,
      homeDir: home,
      cache: new Map(),
    });
    assert.equal(capabilities.claude, true);
    assert.equal(capabilities.codex, false);
    assert.equal(capabilities.executors?.length, 4);
    assert.equal(fs.existsSync(codexMarker), false);
    const status = capabilities.executors?.find((item) => item.name === "claude");
    assert.equal(status?.available, true);
    assert.equal(status?.version, "claude 2.0.0");
  } finally {
    rmWithRetry(dir);
  }
});

test("explicit-executor dispatch probes only the selected CLI", async () => {
  const dir = tmp();
  const stateDir = path.join(dir, "state");
  const projectDir = path.join(dir, "project");
  try {
    const bin = path.join(dir, "bin");
    const home = path.join(dir, "home");
    const claudeLog = path.join(dir, "claude.log");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    makeNodeCli(
      path.join(bin, "claude"),
      `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(claudeLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv.includes("--version")) {
  console.log("claude 2.1.0");
  process.exit(0);
}
process.exit(0);
`,
    );
    for (const name of ["codex", "dsh", "agy"]) {
      const marker = path.join(dir, `${name}-probed`);
      makeNodeCli(
        path.join(bin, name),
        `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(marker)}, "probed");
console.log("${name} 1.0.0");
`,
      );
    }
    const manager = new JobManager(stateDir, {
      env: testEnv({
        PATH: bin,
        HOME: home,
        BRAWN_DISABLE_PATH_FALLBACKS: "1",
      }),
    });
    const job = await manager.dispatchTask({
      executor: "claude",
      prompt: "run directly",
      cwd: projectDir,
      useWorktree: false,
    });
    await manager.waitOrPoll([String(job.job_id)], 5, 25);
    assert.equal(manager.loadMeta(String(job.job_id)).status, "completed");
    for (const name of ["codex", "dsh", "agy"]) {
      assert.equal(fs.existsSync(path.join(dir, `${name}-probed`)), false);
    }
    const calls = fs
      .readFileSync(claudeLog, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
    assert.equal(calls.filter((args) => args.includes("--version")).length, 1);
  } finally {
    rmWithRetry(dir);
  }
});

test("missing executor dispatch fails before creating job state", async () => {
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
    await assert.rejects(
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
    rmWithRetry(dir);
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
    const onPath = makeExecutable(path.join(bin, "dsh"));
    assertSamePath(
      resolveDshBin({ env: { PATH: bin, BRAWN_DISABLE_PATH_FALLBACKS: "1" }, platform: process.platform, homeDir: dir }),
      onPath,
    );

    const override = makeExecutable(path.join(dir, "custom-dsh"));
    assertSamePath(
      resolveDshBin({
        env: { PATH: "", BRAWN_DSH_BIN: `  ${override}  ` },
        platform: process.platform,
        homeDir: dir,
      }),
      override,
    );
    assertSamePath(
      resolveDshBin({
        env: { PATH: "", BRAWN_DSH_BIN: "  ", DSH_BIN: override },
        platform: process.platform,
        homeDir: dir,
      }),
      override,
    );

    const home = path.join(dir, "home");
    const bundled = dshBundleCandidates(home)[1];
    fs.mkdirSync(path.dirname(bundled), { recursive: true });
    fs.writeFileSync(bundled, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    if (!IS_WIN) fs.chmodSync(bundled, 0o755);
    const resolvedBundle = resolveDshBin({
      env: { PATH: "", HOME: home, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      platform: "darwin",
      homeDir: home,
    });
    assert.ok(resolvedBundle);
    assert.ok(dshBundleCandidates(home).includes(resolvedBundle));
    assert.ok(fs.existsSync(resolvedBundle));
  } finally {
    rmWithRetry(dir);
  }
});

test("dsh profile defaults to headless and accepts a trimmed override", () => {
  assert.equal(resolveDshProfile({ env: {} }), "headless");
  assert.equal(resolveDshProfile({ env: { BRAWN_DSH_PROFILE: "  tui " } }), "tui");
});

test("capability cache invalidates when the dsh override changes", async () => {
  clearCapabilityCache();
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    const dshBin = makeDshExecutable(path.join(bin, "dsh"));
    const cache = new Map<string, { at: number; value: EnvironmentCapabilities }>();
    const base = testEnv({ PATH: bin, HOME: dir, BRAWN_DISABLE_PATH_FALLBACKS: "1" });
    const first = await probeEnvironmentCapabilities({
      env: { ...base, BRAWN_DSH_BIN: dshBin },
      platform: process.platform,
      homeDir: dir,
      cache,
      now: () => 1_000,
      ttlMs: 60_000,
    });
    assert.equal(first.dsh, true);

    const second = await probeEnvironmentCapabilities({
      env: { ...base, BRAWN_DSH_BIN: path.join(dir, "missing-dsh") },
      platform: process.platform,
      homeDir: dir,
      cache,
      now: () => 1_000,
      ttlMs: 60_000,
    });
    assert.equal(second.dsh, false);
  } finally {
    rmWithRetry(dir);
  }
});

test("capability probe requires dsh --version to succeed", async () => {
  const dir = tmp();
  try {
    const bin = makeExecutable(path.join(dir, "broken-dsh"), undefined, 7);
    const capabilities = await probeEnvironmentCapabilities({
      env: testEnv({ PATH: "", HOME: dir, BRAWN_DSH_BIN: bin, BRAWN_DISABLE_PATH_FALLBACKS: "1" }),
      platform: process.platform,
      homeDir: dir,
      cache: new Map(),
    });
    assert.equal(capabilities.dsh, false);
  } finally {
    rmWithRetry(dir);
  }
});

test("capability probe marks claude/codex unavailable when --version fails", async () => {
  const dir = tmp();
  try {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ["claude", "codex"]) {
      makeExecutable(path.join(bin, name), undefined, 7);
    }
    const env = testEnv({
      PATH: bin,
      HOME: dir,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    });
    const probe = await probeEnvironmentCapabilities({
      env,
      platform: process.platform,
      homeDir: dir,
      cache: new Map(),
      forceRefresh: true,
    });
    assert.equal(probe.claude, false);
    assert.equal(probe.codex, false);
    assert.ok(probe.executors?.every((item) => item.available === false));
  } finally {
    rmWithRetry(dir);
  }
});

test("default executor is dsh, ignores legacy pluginRoot config, and invalid state config falls back safely", () => {
  const dir = tmp();
  try {
    const pluginRoot = path.join(dir, "plugin");
    const state = path.join(dir, "state");
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    assert.equal(resolveDefaultExecutor(pluginRoot, state, {}), "dsh");

    // Legacy <pluginRoot>/config.json is ignored.
    fs.writeFileSync(path.join(pluginRoot, "config.json"), JSON.stringify({ default_executor: "codex" }));
    assert.equal(resolveDefaultExecutor(pluginRoot, state, {}), "dsh");

    // Canonical <state>/config.json wins over built-in defaults; env wins over state.
    fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ default_executor: "codex" }));
    assert.equal(resolveDefaultExecutor(pluginRoot, state, {}), "codex");
    assert.equal(
      resolveDefaultExecutor(pluginRoot, state, { BRAWN_DEFAULT_EXECUTOR: "claude" }),
      "claude",
    );
    assert.throws(
      () => resolveDefaultExecutor(pluginRoot, state, { BRAWN_DEFAULT_EXECUTOR: "bogus" }),
      /Invalid default executor/,
    );

    fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ default_executor: "bogus" }));
    assert.equal(resolveDefaultExecutor(pluginRoot, state, {}), "dsh");
  } finally {
    rmWithRetry(dir);
  }
});

test("dsh missing CLI error is actionable and distinct", () => {
  const message = missingExecutorMessage("dsh");
  assert.match(message, /DeepSeek Harness/);
  assert.match(message, /`dsh` CLI was not found/);
  assert.match(message, /BRAWN_DSH_BIN/);
});

test("omitted executor with no installed CLI reports every option", async () => {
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
    await assert.rejects(
      () => manager.dispatchTask({ prompt: "fix", cwd: project }),
      /none of the supported executor CLIs/i,
    );
    assert.deepEqual(fs.readdirSync(manager.jobsDir), []);
  } finally {
    rmWithRetry(dir);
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
      rmWithRetry(dir);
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

function makeVersionedExecutable(target: string, version = "1.2.3"): string {
  return makeExecutable(target, version, 0);
}

// ---------------------------------------------------------------------------
// Unified settings
// ---------------------------------------------------------------------------

test("executor probe reports all three CLIs with paths, versions and default", async () => {
  const base = tmp();
  const home = path.join(base, "home");
  const bin = path.join(base, "bin");
  try {
    const claudeBin = makeVersionedExecutable(path.join(bin, "claude"), "claude 9.9.9");
    makeVersionedExecutable(path.join(bin, "codex"), "codex 1.2.3");
    const dshBin = makeVersionedExecutable(path.join(bin, "dsh"), "0.7.0");
    const cache = new Map();
    const options = {
      env: testEnv({
        PATH: bin,
        HOME: home,
        BRAWN_DISABLE_PATH_FALLBACKS: "1",
        BRAWN_DEFAULT_EXECUTOR: "codex",
      }),
      platform: process.platform,
      homeDir: home,
      cache,
      now: () => 1_000,
      forceRefresh: true,
    };

    const probe = await probeEnvironmentCapabilities(options);
    assert.equal(probe.executors?.length, 4);
    const byName = Object.fromEntries((probe.executors ?? []).map((item) => [item.name, item]));
    assert.equal(byName.dsh.available, true);
    assert.equal(byName.claude.available, true);
    assert.equal(byName.codex.available, true);
    assertSamePath(byName.dsh.path, dshBin);
    assert.match(String(byName.claude.version), /9\.9\.9/);
    assert.equal(byName.codex.is_default, true);
    assert.equal(byName.dsh.is_default, false);

    // The short cache survives a deleted executable; forceRefresh notices it.
    fs.rmSync(claudeBin);
    const cached = await probeEnvironmentCapabilities({ ...options, forceRefresh: false });
    assert.equal(cached.claude, true);
    const refreshed = await probeEnvironmentCapabilities({ ...options, forceRefresh: true });
    assert.equal(refreshed.claude, false);
    assert.equal(refreshed.dsh, true);
  } finally {
    cleanup(base);
  }
});

test("executor probe never throws when every CLI is missing", async () => {
  const base = tmp();
  try {
    const probe = await probeEnvironmentCapabilities({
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

test("resolveAgyBin discovers Windows and macOS fallback locations and honours BRAWN_DISABLE_PATH_FALLBACKS", () => {
  const winEnv = {
    PATH: "C:\\Windows\\System32",
    USERPROFILE: "C:\\Users\\san-x",
    LOCALAPPDATA: "C:\\Users\\san-x\\AppData\\Local",
    ProgramFiles: "C:\\Program Files",
  };
  const winAgyDirs = agyFallbackDirs(winEnv, "win32", "C:\\Users\\san-x");
  assert.ok(winAgyDirs.includes("C:\\Users\\san-x\\AppData\\Local\\Programs\\Antigravity\\bin"));
  assert.ok(winAgyDirs.includes("C:\\Users\\san-x\\AppData\\Local\\Programs\\Antigravity\\resources\\app\\bin"));
  assert.ok(winAgyDirs.includes("C:\\Users\\san-x\\.antigravity\\bin"));
  assert.ok(winAgyDirs.includes("C:\\Users\\san-x\\.gemini\\antigravity\\bin"));

  const winTarget = "C:\\Users\\san-x\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.cmd";
  assert.equal(
    resolveAgyBin(winEnv, "win32", {
      homeDir: "C:\\Users\\san-x",
      probe: (candidate) => candidate === winTarget,
    }),
    winTarget,
  );
  assert.equal(
    resolveAgyBin({ ...winEnv, BRAWN_DISABLE_PATH_FALLBACKS: "1" }, "win32", {
      homeDir: "C:\\Users\\san-x",
      probe: (candidate) => candidate === winTarget,
    }),
    null,
  );

  const macTarget = "/Applications/Antigravity.app/Contents/Resources/app/bin/agy";
  assert.equal(
    resolveAgyBin({ PATH: "/usr/bin", HOME: "/Users/alice" }, "darwin", {
      homeDir: "/Users/alice",
      probe: (candidate) => candidate === macTarget,
    }),
    macTarget,
  );
  assert.equal(
    resolveAgyBin(
      { PATH: "/usr/bin", HOME: "/Users/alice", BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      "darwin",
      {
        homeDir: "/Users/alice",
        probe: (candidate) => candidate === macTarget,
      },
    ),
    null,
  );
});

test("capability forceRefresh clears cached Windows Registry PATH and rediscovers CLIs", async () => {
  const base = tmp();
  const home = path.join(base, "home");
  const bin = path.join(base, "newly-installed");
  let userRegPath = "";
  let regReads = 0;
  setWindowsRegistryPathReader(() => {
    regReads += 1;
    return { user: userRegPath, machine: "" };
  });
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    const cache = new Map();
    const env = {
      PATH: "C:\\Windows\\System32",
      USERPROFILE: home,
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
    };
    const before = await probeEnvironmentCapabilities({
      env,
      platform: "win32",
      homeDir: home,
      cache,
      now: () => 1_000,
    });
    assert.equal(before.claude, false);
    assert.equal(regReads, 1);

    // Simulate installing a CLI into a new dir written to HKCU\Environment\Path.
    userRegPath = bin;
    const cached = await probeEnvironmentCapabilities({
      env,
      platform: "win32",
      homeDir: home,
      cache,
      now: () => 1_500,
    });
    assert.equal(cached.claude, false);
    assert.equal(regReads, 1);

    // forceRefresh (Recheck) clears the Windows Registry PATH cache and re-reads.
    await probeEnvironmentCapabilities({
      env,
      platform: "win32",
      homeDir: home,
      cache,
      now: () => 1_500,
      forceRefresh: true,
    });
    assert.equal(regReads, 2);
  } finally {
    setWindowsRegistryPathReader(null);
    cleanup(base);
  }
});

test("capability probe reports dsh readiness and dsh_tui_available while keeping capabilities.dsh true", async () => {
  const base = tmp();
  const home = path.join(base, "home");
  const bin = path.join(base, "bin");
  try {
    makeDshExecutable(path.join(bin, "dsh"));
    const desktopDir = path.join(home, ".dsh", "profiles", "desktop");
    fs.mkdirSync(desktopDir, { recursive: true });
    fs.writeFileSync(
      path.join(desktopDir, "cordis.patch.yml"),
      "- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: deepseek-flash\n",
      "utf8",
    );
    const cache = new Map();
    const baseEnv = testEnv({
      PATH: bin,
      HOME: home,
      BRAWN_DISABLE_PATH_FALLBACKS: "1",
    });

    const desktopOnly = await probeEnvironmentCapabilities({
      env: baseEnv,
      platform: process.platform,
      homeDir: home,
      cache,
      forceRefresh: true,
    });
    assert.equal(desktopOnly.dsh, true);
    assert.equal(desktopOnly.dsh_tui_available, false);
    const dshEntry = desktopOnly.executors?.find((item) => item.name === "dsh");
    assert.equal(dshEntry?.available, true);
    assert.equal(dshEntry?.readiness, "needs_setup");
    assert.equal(dshEntry?.readiness_reason, "desktop_account_only");
    assert.equal(dshEntry?.native_open_supported, false);

    // Providing DEEPSEEK_API_KEY and a tui profile flips readiness and dsh_tui_available.
    fs.mkdirSync(path.join(home, ".dsh", "profiles", "tui"), { recursive: true });
    const readyProbe = await probeEnvironmentCapabilities({
      env: { ...baseEnv, DEEPSEEK_API_KEY: "sk-test-ready" },
      platform: process.platform,
      homeDir: home,
      cache,
      forceRefresh: true,
    });
    assert.equal(readyProbe.dsh, true);
    assert.equal(readyProbe.dsh_tui_available, true);
    const dshReady = readyProbe.executors?.find((item) => item.name === "dsh");
    assert.equal(dshReady?.readiness, "ready");
    assert.equal(dshReady?.readiness_reason, null);
    assert.equal(dshReady?.native_open_supported, true);
  } finally {
    cleanup(base);
  }
});

test("capability probe uses a 5s timeout, retries once on timeout, retains last-known-good, and avoids poisoning 30s cache", async () => {
  assert.equal(VERSION_PROBE_TIMEOUT_MS, 5_000);
  const base = tmp();
  const home = path.join(base, "home");
  const bin = path.join(base, "bin");
  const agyPath = IS_WIN ? path.join(bin, "agy.cmd") : path.join(bin, "agy");
  const counterFile = path.join(base, "calls.txt");
  const modeFile = path.join(base, "mode.txt");
  const readCount = (): number =>
    fs.existsSync(counterFile)
      ? fs
          .readFileSync(counterFile, "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean).length
      : 0;
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  // Record each invocation directly in the lightweight native wrapper (before any
  // sleep/hang) so slow CI runners never race Node.js cold-start against the probe timeout.
  if (IS_WIN) {
    fs.writeFileSync(
      agyPath,
      [
        "@echo off",
        "setlocal",
        `>>"${counterFile}" echo 1`,
        'set "mode=ok"',
        `if exist "${modeFile}" set /p mode=<"${modeFile}"`,
        "set count=0",
        `for /f "usebackq delims=" %%A in ("${counterFile}") do set /a count+=1`,
        'if "%mode%"=="hang" goto hang',
        'if "%mode%"=="hang-once" if %count%==1 goto hang',
        "echo agy 1.4.2",
        "exit /b 0",
        ":hang",
        `"${process.execPath}" -e "setTimeout(() => process.exit(0), 10000)"`,
        "exit /b 0",
        "",
      ].join("\r\n"),
      "utf8",
    );
  } else {
    const shQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
    fs.writeFileSync(
      agyPath,
      [
        "#!/bin/sh",
        `printf '1\\n' >> ${shQuote(counterFile)}`,
        'mode="ok"',
        `if [ -f ${shQuote(modeFile)} ]; then IFS= read -r mode < ${shQuote(modeFile)} || true; fi`,
        "count=0",
        `while IFS= read -r _; do count=$((count + 1)); done < ${shQuote(counterFile)}`,
        'if [ "$mode" = "hang" ] || { [ "$mode" = "hang-once" ] && [ "$count" -eq 1 ]; }; then',
        `  exec ${shQuote(process.execPath)} -e "setTimeout(() => process.exit(0), 10000)"`,
        "fi",
        "printf 'agy 1.4.2\\n'",
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    fs.chmodSync(agyPath, 0o755);
  }

  const env = testEnv({
    PATH: bin,
    HOME: home,
    BRAWN_DISABLE_PATH_FALLBACKS: "1",
    BRAWN_AGY_BIN: agyPath,
  });
  const cache = new Map();
  let now = 1_000;
  setVersionProbeTimeoutMsForTests(600);
  try {
    // 1. Cold timeout on both attempts returns available: false without poisoning the 30s cache.
    fs.writeFileSync(modeFile, "hang", "utf8");
    const coldTimeout = await probeEnvironmentCapabilities({
      env,
      platform: process.platform,
      homeDir: home,
      cache,
      now: () => now,
      ttlMs: 30_000,
    });
    assert.equal(coldTimeout.agy, false);
    assert.equal(readCount(), 2);

    // Immediately after recovery (same timestamp, no forceRefresh), probe must NOT serve poisoned false.
    fs.rmSync(counterFile, { force: true });
    fs.writeFileSync(modeFile, "hang-once", "utf8");
    // 2. First attempt times out, single retry succeeds -> available: true.
    const retried = await probeEnvironmentCapabilities({
      env,
      platform: process.platform,
      homeDir: home,
      cache,
      now: () => now,
      ttlMs: 30_000,
    });
    assert.equal(retried.agy, true);
    assert.equal(readCount(), 2);
    const agyEntry = retried.executors?.find((item) => item.name === "agy");
    assert.equal(agyEntry?.version, "agy 1.4.2");

    // 3. Previously known-good binary still on disk retains available: true across transient timeout.
    now += 31_000;
    fs.rmSync(counterFile, { force: true });
    fs.writeFileSync(modeFile, "hang", "utf8");
    const retained = await probeEnvironmentCapabilities({
      env,
      platform: process.platform,
      homeDir: home,
      cache,
      now: () => now,
      ttlMs: 30_000,
    });
    assert.equal(retained.agy, true);
    assert.equal(readCount(), 2);
    assert.equal(retained.executors?.find((item) => item.name === "agy")?.version, "agy 1.4.2");

    // 4. Deleting the binary from disk still transitions available to false on refresh.
    fs.rmSync(agyPath);
    const deleted = await probeEnvironmentCapabilities({
      env,
      platform: process.platform,
      homeDir: home,
      cache,
      now: () => now,
      forceRefresh: true,
    });
    assert.equal(deleted.agy, false);
  } finally {
    setVersionProbeTimeoutMsForTests(null);
    cleanup(base);
  }
});

test("probeEnvironmentCapabilities wires anti-false-positive auth readiness while keeping dsh readiness unchanged", async () => {
  const dir = tmp("brawn-cap-auth-");
  const home = path.join(dir, "home");
  const bin = path.join(dir, "bin");
  try {
    makeExecutable(path.join(bin, "codex"), "codex 0.50.0");
    makeExecutable(path.join(bin, "claude"), "claude 1.0.0");
    makeExecutable(path.join(bin, "agy"), "agy 1.5.30");
    makeDshExecutable(path.join(bin, "dsh"));

    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".codex", "config.toml"),
      'model_provider = "magpie"\n',
      "utf8",
    );

    const probedBins: string[] = [];
    const caps = await probeEnvironmentCapabilities({
      env: testEnv({
        PATH: bin,
        HOME: home,
        BRAWN_DISABLE_PATH_FALLBACKS: "1",
      }),
      platform: process.platform,
      homeDir: home,
      cache: new Map(),
      authProbe: async (binPath, args) => {
        probedBins.push(`${path.basename(binPath)}:${args.join(" ")}`);
        if (args[0] === "auth") {
          return {
            exitCode: 1,
            stdout: JSON.stringify({ loggedIn: false, apiKeySource: "none" }),
            stderr: "",
          };
        }
        return {
          exitCode: 1,
          stdout: "",
          stderr: "Post https://oauth2.googleapis.com/token: TLS handshake timeout",
        };
      },
    });

    const byName = new Map((caps.executors ?? []).map((e) => [e.name, e]));
    // Codex uses custom magpie provider -> ready without probing `codex login status`.
    assert.equal(byName.get("codex")?.readiness, "ready");
    assert.equal(byName.get("codex")?.readiness_reason, null);
    assert.ok(!probedBins.some((entry) => entry.startsWith("codex")));

    // Claude explicitly reported loggedIn: false without apiKeySource -> auth_expired.
    assert.equal(byName.get("claude")?.readiness, "needs_setup");
    assert.equal(byName.get("claude")?.readiness_reason, "auth_expired");

    // AGY hit transient TLS timeout -> fails open as ready.
    assert.equal(byName.get("agy")?.readiness, "ready");
    assert.equal(byName.get("agy")?.readiness_reason, null);

    // DSH retains its existing missing_api_key readiness rule untouched.
    assert.equal(byName.get("dsh")?.readiness, "needs_setup");
    assert.equal(byName.get("dsh")?.readiness_reason, "missing_api_key");
  } finally {
    invalidateExecutorAuthReadiness();
    rmWithRetry(dir);
  }
});

// ---------------------------------------------------------------------------
// Main vs subagent token comparison
// ---------------------------------------------------------------------------
})();
