import { test } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  atomicWriteJson,
  expandHomePath,
  fileStatSig,
  formatCommaInt,
  formatLocalIso,
  isPidAlive,
  parseIsoTimestamp,
  readBoundedFile,
  readBoundedTail,
  readHeadBytes,
  readTailBytes,
  renameWithRetry,
  resolveSpawnCommand,
  rmWithRetry,
  roundHalfEven,
  safeRealpath,
  withFileLock,
  __testReclaimStaleLock,
} from "./utils";
import { probeEnvironmentCapabilities } from "../jobs/capabilities";
import { attentionForJobs } from "../cockpit/bridge/attention";
import { buildCockpitState } from "../cockpit/bridge/state_builder";
import { lifecycleFor } from "../cockpit/bridge/jobs_view";
import { ContextMonitor } from "../cockpit/context/monitor";
import { sessionUsageFromSteps } from "../cockpit/context/helpers";
import { dismissAttention } from "../wake/attention";
import { JobManager } from "../jobs/manager";
import { GenericHostAdapter } from "../adapters/generic_adapter";
import { createDaemonServer } from "../daemon/server";
import {
  DEFAULT_UNIFIED_SETTINGS,
  readConfig,
  readUnifiedSettings,
  setDefaultExecutor,
  updateUnifiedSettings,
} from "./settings";
// Unit coverage for the shared helpers in `src/shared/utils.ts`.
//
// Covers banker's rounding, ISO formatting/parsing, realpath resolution, shell
// splitting, atomic writes, comma grouping, and file/process stat helpers.



type Dict = Record<string, any>;

function jsonl(...events: Dict[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}

function tmpDir(prefix = "brawn-util-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

function initRepo(): string {
  const repo = tmpDir("brawn-git-");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "tests@brawn.local"]);
  git(repo, ["config", "user.name", "Brawn Tests"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n", "utf8");
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  fs.writeFileSync(path.join(repo, "sub", "inner.txt"), "inner\n", "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

// ---------------------------------------------------------------------------
// utils
// ---------------------------------------------------------------------------

test("roundHalfEven matches Python banker's rounding", () => {
  assert.equal(roundHalfEven(0.5), 0);
  assert.equal(roundHalfEven(1.5), 2);
  assert.equal(roundHalfEven(2.5), 2);
  assert.equal(roundHalfEven(3.5), 4);
  assert.equal(roundHalfEven(-0.5), 0);
  assert.equal(roundHalfEven(-1.5), -2);
  assert.equal(roundHalfEven(-2.5), -2);
  assert.equal(roundHalfEven(1500 / 1725, 4), 0.8696);
  assert.equal(roundHalfEven(0.125, 2), 0.12);
});

test("formatLocalIso emits second-precision local ISO", () => {
  const date = new Date(2026, 10, 28, 14, 3, 5, 999);
  const formatted = formatLocalIso(date);
  assert.match(formatted, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.equal(formatted, "2026-11-28T14:03:05" + formatted.slice(-6));
  const reparsed = Date.parse(formatted);
  assert.equal(reparsed, new Date(2026, 10, 28, 14, 3, 5, 0).getTime());
});

test("parseIsoTimestamp handles Z and numeric offsets", () => {
  assert.equal(parseIsoTimestamp("2026-11-25T05:07:10Z"), 1795583230);
  assert.equal(parseIsoTimestamp("2026-11-25T13:07:10+08:00"), 1795583230);
  assert.equal(parseIsoTimestamp("2026-11-25T05:07:11.500Z"), 1795583231.5);
  assert.equal(parseIsoTimestamp("not a timestamp"), null);
});

test("safeRealpath resolves symlinks and missing leaves", () => {
  const base = tmpDir();
  try {
    const target = path.join(base, "real");
    fs.mkdirSync(target);
    const link = path.join(base, "link");
    fs.symlinkSync(target, link, "dir");
    const resolved = safeRealpath(path.join(link, "missing", "leaf.txt"));
    const realTarget = fs.realpathSync.native(target);
    assert.equal(resolved, path.join(realTarget, "missing", "leaf.txt"));
  } finally {
    cleanup(base);
  }
});

test("expandHomePath handles POSIX and Windows separators", () => {
  const home = "/home/alice";
  assert.equal(expandHomePath("~", home), home);
  assert.equal(expandHomePath("~/project", home), path.join(home, "project"));
  assert.equal(expandHomePath("~\\project", home), path.join(home, "project"));
  assert.equal(expandHomePath("/absolute/path", home), "/absolute/path");
  assert.equal(expandHomePath("relative/path", home), "relative/path");
  assert.equal(expandHomePath("~other/path", home), "~other/path");
});

test("expandHomePath never returns a relative path when HOME is unset", () => {
  const saved = process.env.HOME;
  try {
    delete process.env.HOME;
    const expanded = expandHomePath("~");
    assert.ok(expanded.length > 0);
    assert.equal(path.isAbsolute(expanded), true);
  } finally {
    if (saved === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = saved;
    }
  }
});

test("resolveSpawnCommand runs POSIX and Windows executables directly", () => {
  assert.deepEqual(resolveSpawnCommand("/usr/bin/node", ["a"], "linux"), {
    command: "/usr/bin/node",
    args: ["a"],
    shell: false,
  });
  assert.deepEqual(resolveSpawnCommand("C:\\Tools\\node.exe", ["-v"], "win32"), {
    command: "C:\\Tools\\node.exe",
    args: ["-v"],
    shell: false,
  });
});

test("resolveSpawnCommand unwraps npm .cmd shims and allows multiline args", () => {
  const dir = tmpDir();
  try {
    const script = path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "console.log('cli')\n", "utf8");

    const placeholders = ["%dp0%", "%~dp0%", "%~dp0"];
    for (let index = 0; index < placeholders.length; index += 1) {
      const placeholder = placeholders[index];
      const shim = path.join(dir, `claude-${index}.cmd`);
      fs.writeFileSync(
        shim,
        [
          "@ECHO off",
          "SETLOCAL",
          'SET "_prog=node"',
          `"%_prog%" "${placeholder}\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*`,
          "",
        ].join("\r\n"),
        "utf8",
      );
      const multiline = "line one\r\nline two";
      const resolved = resolveSpawnCommand(shim, ["-p", multiline], "win32");
      assert.equal(resolved.command, process.execPath);
      assert.deepEqual(resolved.args, [script, "-p", multiline]);
      assert.equal(resolved.shell, false);
      assert.equal(resolved.windowsVerbatimArguments, undefined);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSpawnCommand does not unwrap custom batch files that merely mention a JS file", () => {
  const dir = tmpDir();
  try {
    const helper = path.join(dir, "helper.js");
    fs.writeFileSync(helper, "console.log('helper')\n", "utf8");
    const shim = path.join(dir, "custom.cmd");
    fs.writeFileSync(
      shim,
      [
        "@ECHO off",
        'SET "HELPER=%~dp0\\helper.js"',
        'echo "%~dp0\\helper.js" %*',
        'call custom-wrapper "%~dp0\\helper.js" %*',
        "",
      ].join("\r\n"),
      "utf8",
    );
    const resolved = resolveSpawnCommand(shim, ["-p", "hello"], "win32");
    assert.equal(resolved.command, process.env.ComSpec || "cmd.exe");
    assert.deepEqual(resolved.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(resolved.windowsVerbatimArguments, true);

    // A multi-step custom batch that invokes node twice is still not a
    // package-manager shim: unwrapping the final command would skip the step.
    const multiStep = path.join(dir, "multi-step.cmd");
    fs.writeFileSync(
      multiStep,
      [
        "@ECHO off",
        `node "%~dp0\\prepare.js"`,
        `node "%~dp0\\helper.js" %*`,
        "",
      ].join("\r\n"),
      "utf8",
    );
    fs.writeFileSync(path.join(dir, "prepare.js"), "console.log('prepare')\n", "utf8");
    const multi = resolveSpawnCommand(multiStep, ["-p", "hello"], "win32");
    assert.equal(multi.command, process.env.ComSpec || "cmd.exe");
    assert.deepEqual(multi.args.slice(0, 3), ["/d", "/s", "/c"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSpawnCommand rejects CR/LF for non-shim cmd.exe fallback only", () => {
  const dir = tmpDir();
  try {
    const shim = path.join(dir, "native-tool.cmd");
    fs.writeFileSync(shim, "@ECHO off\r\ncall tool.exe %*\r\n", "utf8");
    assert.throws(
      () => resolveSpawnCommand(shim, ["line one\r\nline two"], "win32"),
      /newline-containing argument to cmd\.exe|CR\/LF/i,
    );

    const exe = resolveSpawnCommand("C:\\Tools\\node.exe", ["line one\r\nline two"], "win32");
    assert.equal(exe.command, "C:\\Tools\\node.exe");
    assert.deepEqual(exe.args, ["line one\r\nline two"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSpawnCommand quotes a spaced batch executable without caret-escaping spaces", () => {
  const dir = tmpDir();
  try {
    const spacedDir = path.join(dir, "Program Files", "My Tool");
    fs.mkdirSync(spacedDir, { recursive: true });
    const shim = path.join(spacedDir, "cli.cmd");
    fs.writeFileSync(shim, "@ECHO off\r\ncall tool.exe %*\r\n", "utf8");

    const resolved = resolveSpawnCommand(shim, ["hello"], "win32");
    const line = resolved.args[3];
    assert.ok(line.includes(`"${shim}"`), line);
    assert.ok(!line.includes("Program^ Files"), line);
    assert.doesNotMatch(line, /My\^ Tool/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveSpawnCommand quotes Windows DeepSeek Harness space-in-path dsh.cmd with outer /s quotes", () => {
  const dshCmd =
    "C:\\Users\\san-x\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd";
  const versionRun = resolveSpawnCommand(dshCmd, ["--version"], "win32", {
    ComSpec: "C:\\Windows\\system32\\cmd.exe",
  });
  assert.equal(versionRun.command, "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(versionRun.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(versionRun.shell, false);
  assert.equal(versionRun.windowsVerbatimArguments, true);
  const versionLine = versionRun.args[3];
  assert.ok(versionLine.startsWith(`""${dshCmd}" `), versionLine);
  assert.ok(versionLine.endsWith('"'), versionLine);
  assert.ok(!versionLine.includes("DeepSeek^ Harness"), versionLine);

  // Multiple arguments including a spaced --add-dir path remain wrapped in outer quotes for /s.
  const workerRun = resolveSpawnCommand(
    dshCmd,
    ["--profile", "headless", "--add-dir", "C:\\Users\\san-x\\My Project", "-"],
    "win32",
    { COMSPEC: "C:\\Windows\\system32\\cmd.exe" },
  );
  assert.equal(workerRun.command, "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(workerRun.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(workerRun.windowsVerbatimArguments, true);
  assert.ok(workerRun.args[3].startsWith(`""${dshCmd}" `), workerRun.args[3]);
  assert.ok(workerRun.args[3].endsWith('"'), workerRun.args[3]);

  // Empty args still keep outer quotes so cmd.exe /s strips only the outer pair.
  const noArgs = resolveSpawnCommand(dshCmd, [], "win32");
  assert.equal(noArgs.args[3], `""${dshCmd}""`);

  // .bat and uppercase .CMD follow the exact same safe wrapping.
  const upperBat = "C:\\Program Files (x86)\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\DSH.BAT";
  const batRun = resolveSpawnCommand(upperBat, ["--version"], "win32");
  assert.deepEqual(batRun.args.slice(0, 3), ["/d", "/s", "/c"]);
  assert.equal(batRun.windowsVerbatimArguments, true);
  assert.ok(batRun.args[3].startsWith(`""${upperBat}" `), batRun.args[3]);
});

test("resolveSpawnCommand escapes cmd metacharacters for native .cmd wrappers", () => {
  const dir = tmpDir();
  try {
    const shim = path.join(dir, "native-tool.cmd");
    fs.writeFileSync(shim, "@ECHO off\r\ncall tool.exe %*\r\n", "utf8");
    const resolved = resolveSpawnCommand(shim, ["a & b", "c | d", 'say "hi"'], "win32");
    assert.equal(resolved.command, process.env.ComSpec || "cmd.exe");
    assert.deepEqual(resolved.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.equal(resolved.args.length, 4);
    assert.equal(resolved.shell, false);
    assert.equal(resolved.windowsVerbatimArguments, true);
    const line = resolved.args[3];
    assert.match(line, /\^+&/);
    assert.match(line, /\^+\|/);
    assert.match(line, /\^+"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("filesystem retry helpers remove and rename paths", () => {
  const dir = tmpDir();
  try {
    const nested = path.join(dir, "nested", "deeper");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "file.txt"), "x", "utf8");
    rmWithRetry(path.join(dir, "nested"));
    assert.equal(fs.existsSync(path.join(dir, "nested")), false);

    const from = path.join(dir, "from.txt");
    const to = path.join(dir, "to.txt");
    fs.writeFileSync(from, "x", "utf8");
    renameWithRetry(from, to);
    assert.equal(fs.existsSync(from), false);
    assert.equal(fs.readFileSync(to, "utf8"), "x");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("atomicWriteJson writes atomically without leftover temp files", () => {
  const dir = tmpDir();
  try {
    const filePath = path.join(dir, "state.json");
    atomicWriteJson(filePath, { a: 1, b: [2, 3] });
    assert.deepEqual(JSON.parse(fs.readFileSync(filePath, "utf8")), { a: 1, b: [2, 3] });
    assert.deepEqual(fs.readdirSync(dir), ["state.json"]);
  } finally {
    cleanup(dir);
  }
});

test("formatCommaInt matches Python comma grouping", () => {
  assert.equal(formatCommaInt(0), "0");
  assert.equal(formatCommaInt(999), "999");
  assert.equal(formatCommaInt(1000), "1,000");
  assert.equal(formatCommaInt(1234567), "1,234,567");
  assert.equal(formatCommaInt(-1234), "-1,234");
});

test("fileStatSig and isPidAlive reflect filesystem/process state", () => {
  const dir = tmpDir();
  try {
    const filePath = path.join(dir, "sig.txt");
    fs.writeFileSync(filePath, "hello", "utf8");
    const sig = fileStatSig(filePath);
    assert.ok(sig);
    assert.equal(sig?.size, 5);
    assert.equal(typeof sig?.mtimeNs, "bigint");
    assert.equal(fileStatSig(path.join(dir, "missing.txt")), null);
  } finally {
    cleanup(dir);
  }
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(-1), false);
});

// ---------------------------------------------------------------------------
// git_ops
// ---------------------------------------------------------------------------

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

test("M5 atomic writes create missing dirs and locks recover stale writers", () => {
  const base = tmp();
  try {
    const nested = path.join(base, "missing", "nested", "config.json");
    atomicWriteJson(nested, { ok: true });
    assert.deepEqual(JSON.parse(fs.readFileSync(nested, "utf8")), { ok: true });
    assert.equal(
      fs.readdirSync(path.dirname(nested)).some((name) => name.endsWith(".tmp")),
      false,
    );

    // A crashed writer must not deadlock later updates forever.
    const lock = `${nested}.lock`;
    fs.writeFileSync(lock, "stale\n", "utf8");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const value = withFileLock(nested, () => {
      const current = JSON.parse(fs.readFileSync(nested, "utf8"));
      current.locked = true;
      atomicWriteJson(nested, current);
      return current.locked;
    });
    assert.equal(value, true);
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(nested, "utf8")), {
      ok: true,
      locked: true,
    });
  } finally {
    cleanup(base);
  }
});

test("an empty stale lock is reclaimed instead of deadlocking writers", () => {
  const base = tmp();
  try {
    const target = path.join(base, "state.json");
    const lock = `${target}.lock`;
    fs.writeFileSync(lock, "", "utf8");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const started = Date.now();
    const value = withFileLock(target, () => 42);
    assert.equal(value, 42);
    assert.ok(Date.now() - started < 5_000, "reclaim must not wait for the deadline");
    assert.equal(fs.existsSync(lock), false);
    assert.equal(fs.existsSync(`${lock}.reclaim`), false);
  } finally {
    cleanup(base);
  }
});

test("a second reclaimer cannot unlink a freshly acquired live lock", () => {
  const base = tmp();
  try {
    const target = path.join(base, "state.json");
    const lock = `${target}.lock`;
    // Waiter B observed this stale empty file...
    fs.writeFileSync(lock, "", "utf8");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const observed = fs.statSync(lock);
    // ...but waiter A already reclaimed it and acquired a fresh live lock.
    fs.unlinkSync(lock);
    fs.writeFileSync(lock, `${process.pid}:fresh-owner\n`, "utf8");
    assert.equal(__testReclaimStaleLock(lock, observed), false);
    assert.ok(fs.existsSync(lock), "the fresh live lock must survive");
    assert.match(fs.readFileSync(lock, "utf8"), /^\d+:fresh-owner/);
    assert.equal(fs.existsSync(`${lock}.reclaim`), false);
  } finally {
    cleanup(base);
  }
});

test("the file lock never unlinks a lock reclaimed by another owner", () => {
  const base = tmp();
  try {
    const target = path.join(base, "state.json");
    const lock = `${target}.lock`;
    withFileLock(target, () => {
      // Simulate a stale-lock reclaimer: another writer now owns the path.
      fs.writeFileSync(lock, "other-owner\n999\n", "utf8");
    });
    assert.ok(fs.existsSync(lock), "a foreign lock must survive our release");
    assert.match(fs.readFileSync(lock, "utf8"), /^other-owner/);
  } finally {
    cleanup(base);
  }
});

test("M1 dismiss_attention accepts an explicit polled conversation that differs from the hook binding", async () => {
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
    seedJob(fixture, {
      job_id: "polled-dismiss",
      batch_id: "batch-polled",
      status: "failed",
      loop_health: "tripped",
      timeout_reason: "loop_guard",
      created_at: NOW_SEC - 20,
      finished_at: NOW_SEC - 10,
    });
    fs.writeFileSync(
      fixture.manager.conversationBindingPath,
      JSON.stringify({ conversation_id: "hook-binding-conv", at: NOW_SEC }),
      "utf8",
    );
    const res = await fetch(`${bound.url}/api/actions/dismiss-attention`, {
      method: "POST",
      headers: {
        Authorization: "Bearer test-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        job_id: "polled-dismiss",
        node_id: "polled-dismiss",
        conversation_id: "polled-conv",
      }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as Dict;
    assert.equal(body.ok, true);

    const cockpitRes = await fetch(
      `${bound.url}/api/state/cockpit?scope=project&project_root=${encodeURIComponent(fixture.project)}&batch_id=batch-polled&conversation_id=polled-conv`,
      { headers: { Authorization: "Bearer test-token" } },
    );
    assert.equal(cockpitRes.status, 200);
    const cockpit = (await cockpitRes.json()) as Dict;
    assert.equal(cockpit.attention_open_count, 0);
    assert.equal(cockpit.lifecycle, "idle");
    const stored = JSON.parse(
      fs.readFileSync(path.join(fixture.state, "attention_dismissed.json"), "utf8"),
    );
    const records = Object.values(stored.items) as Dict[];
    assert.equal(records[0]?.conversation_id, "polled-conv");
    assert.equal(records[0]?.node_id, "polled-dismiss");
  } finally {
    await server.stop();
    cleanup(fixture.base);
  }
});

test("readTailBytes, readBoundedTail, readHeadBytes, and readBoundedFile handle empty, missing, oversized single-line, and split UTF-8 boundaries", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-bounded-read-"));
  try {
    // (a) Missing, directory (unreadable as regular file), and empty files
    const missing = path.join(base, "missing.txt");
    const dirPath = path.join(base, "subdir");
    const emptyFile = path.join(base, "empty.txt");
    fs.mkdirSync(dirPath);
    fs.writeFileSync(emptyFile, "", "utf8");

    assert.equal(readTailBytes(missing, 64), null);
    assert.equal(readBoundedTail(missing, 64), "");
    assert.equal(readHeadBytes(missing, 64), null);
    assert.equal(readBoundedFile(missing, 64), null);

    assert.equal(readHeadBytes(dirPath, 64), null);
    assert.equal(readBoundedFile(dirPath, 64), null);
    assert.equal(readBoundedTail(dirPath, 64), "");

    assert.deepEqual(readTailBytes(emptyFile, 64), { text: "", truncatedFromStart: 0 });
    assert.equal(readBoundedTail(emptyFile, 64, true), "");
    assert.deepEqual(readHeadBytes(emptyFile, 64), { text: "", fileSize: 0 });
    assert.equal(readBoundedFile(emptyFile, 64), "");

    // (b) Oversized single-line file (no newline inside tail window) & maxBytes cap
    const singleLine = path.join(base, "single-line.txt");
    fs.writeFileSync(singleLine, "x".repeat(120), "utf8");
    assert.equal(readBoundedFile(singleLine, 64), null);
    assert.equal(readBoundedFile(singleLine, 120), "x".repeat(120));
    assert.deepEqual(readHeadBytes(singleLine, 16), { text: "x".repeat(16), fileSize: 120 });

    const strictTail = readTailBytes(singleLine, 32, { dropPartialFirstLine: "strict" });
    assert.deepEqual(strictTail, { text: "", truncatedFromStart: 120 });
    assert.equal(readBoundedTail(singleLine, 32, true), "");
    assert.equal(readBoundedTail(singleLine, 32, false), "x".repeat(32));
    // Default readTailBytes keeps the partial line when no newline exists in window.
    assert.deepEqual(readTailBytes(singleLine, 32), {
      text: "x".repeat(32),
      truncatedFromStart: 88,
    });

    // (c) Multi-byte UTF-8 split across head and tail read boundaries
    // "你好世界\n第二行🎉\n" -> "你好世界" = 12 bytes, "\n" = 1 byte, "第二行🎉\n" = 14 bytes (total 27 bytes)
    const utf8File = path.join(base, "utf8.txt");
    const utf8Content = "你好世界\n第二行🎉\n";
    fs.writeFileSync(utf8File, utf8Content, "utf8");
    const totalBytes = Buffer.byteLength(utf8Content, "utf8");
    assert.equal(totalBytes, 27);

    // Tail window of 16 bytes starts at offset 11 (mid-character inside "界", bytes 9..11).
    // Dropping the partial first line discards the broken character and newline, yielding exact "第二行🎉\n".
    const strictUtf8 = readTailBytes(utf8File, 16, { dropPartialFirstLine: "strict" });
    assert.equal(strictUtf8?.text, "第二行🎉\n");
    assert.equal(readBoundedTail(utf8File, 16, true), "第二行🎉\n");

    // Non-dropping tail/head across a mid-codepoint boundary decodes lossily (U+FFFD) without throwing.
    const rawUtf8Tail = readBoundedTail(utf8File, 16, false);
    assert.ok(rawUtf8Tail.endsWith("\n第二行🎉\n"));
    assert.ok(rawUtf8Tail.includes("\uFFFD"));

    const splitHead = readHeadBytes(utf8File, 5); // splits "好" (bytes 3..5)
    assert.equal(splitHead?.fileSize, totalBytes);
    assert.ok(splitHead?.text.startsWith("你"));
    assert.ok(splitHead?.text.includes("\uFFFD"));
  } finally {
    cleanup(base);
  }
});
})();
