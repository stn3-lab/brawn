import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  execFile,
  spawn,
  spawnSync,
} from "node:child_process";
import * as jobs from "./jobs";
import { ROLE_PREAMBLES } from "./types";
import * as dsh from "./dsh";
import * as git_ops from "./git_ops";
import * as stream_parser from "../telemetry/stream_parser";
import { ContextMonitor } from "../cockpit/context_monitor";
import * as pending from "../wake/pending_completions";
import { safeRealpath } from "../shared/utils";
import {
  tmp,
  cleanup,
  real,
  writeJob,
  waitFor,
  initRepo,
  runEntrypoint,
} from "../../tests/helpers/serverHarness";
import {
  jsonl,
  sleepCommand,
  writeFile,
  fakeCommand,
  writeDshBinary,
} from "../../tests/helpers/fakeCli";
/// <reference lib="dom" />

(() => {
type Dict = Record<string, any>;

function jsonl(...events: Dict[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}

function tmp(prefix = "brawn-srv-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** macOS `/var` is a symlink to `/private/var`; compare canonical paths. */
function real(target: string, ...segments: string[]): string {
  return fs.realpathSync.native(path.resolve(target, ...segments));
}

function writeFile(filePath: string, text: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, "utf8");
  return filePath;
}

/** Node command that writes a literal stdout payload. */
function fakeCommand(payload: string): [string[], string | null] {
  return [[process.execPath, "-e", `process.stdout.write(${JSON.stringify(payload)})`], null];
}

function sleepCommand(seconds = 0.05): [string[], string | null] {
  return [[process.execPath, "-e", `setTimeout(() => {}, ${Math.round(seconds * 1000)})`], null];
}

function withEnv<T>(values: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function withEnvAsync<T>(values: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(values)) {
    saved[key] = process.env[key];
    if (values[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = values[key];
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

/** Build a fake `dsh` executable that replays a fixed NDJSON payload, exit 0. */
function writeDshBinary(binDir: string, payload: string): string {
  const bin = path.join(binDir, "dsh");
  writeFile(path.join(binDir, "payload.ndjson"), payload);
  const script = [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then echo "dsh 0.2.2-rc.5"; exit 0; fi',
    "cat >/dev/null",
    'cat "$(dirname "$0")/payload.ndjson"',
    "exit 0",
  ].join("\n");
  fs.writeFileSync(bin, `${script}\n`, { mode: 0o755 });
  fs.chmodSync(bin, 0o755);
  return bin;
}

function writeJob(mgr: jobs.JobManager, meta: Dict, stdout = "", summary = ""): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(mgr.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  fs.writeFileSync(stdoutPath, stdout, "utf8");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(lastMsgPath, summary, "utf8");
  const now = Date.now() / 1000;
  meta.executor ??= "codex";
  meta.role ??= "implementer";
  meta.mode ??= "workspace_write";
  meta.status ??= "completed";
  meta.created_at ??= now;
  meta.finished_at ??= now;
  meta.exit_code ??= 0;
  meta.session_id ??= null;
  meta.effective_cwd ??= mgr.stateDir;
  meta.stdout_path ??= stdoutPath;
  meta.stderr_path ??= path.join(jobDir, "stderr.log");
  meta.last_msg_path ??= lastMsgPath;
  mgr.saveMeta(meta);
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(predicate(), "timed out waiting for condition");
}

function initRepo(root: string, name = "repo"): string {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) =>
    spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(git("init").status, 0);
  assert.equal(git("config", "user.email", "test@example.com").status, 0);
  assert.equal(git("config", "user.name", "Tester").status, 0);
  fs.writeFileSync(path.join(repo, "app.txt"), "v1\n", "utf8");
  assert.equal(git("add", "app.txt").status, 0);
  assert.equal(git("commit", "-m", "init").status, 0);
  return repo;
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

/** Run a bundled entrypoint with all stdio captured and hard-cleaned up. */
async function runEntrypoint(
  args: string[],
  stdin: string,
  env: Record<string, string | undefined> = {},
  timeoutMs = 20000,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(env)) {
    saved[key] = process.env[key];
    if (env[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = env[key];
    }
  }
  try {
    return await new Promise((resolve, reject) => {
      const child = execFile(
        process.execPath,
        args,
        {
          timeout: timeoutMs,
          maxBuffer: 16 * 1024 * 1024,
          env: process.env,
          encoding: "utf8",
        },
        (error, stdout, stderr) => {
          if (error && (error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
            reject(new Error(`entrypoint timed out: ${args.join(" ")}`));
            return;
          }
          resolve({ stdout, stderr, code: error ? (error.code as number) ?? null : 0 });
        },
      );
      child.stdin?.on("error", () => {
        // EPIPE is expected when the child exits before consuming stdin.
      });
      child.stdin?.end(stdin);
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test("dashboard activity idle and last activity", () => {
  const stateDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir);
    const now = Date.now() / 1000;
    const jobId = "codex-activity";
    const jobDir = path.join(manager.jobsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const stdoutPath = path.join(jobDir, "stdout.log");
    writeFile(
      stdoutPath,
      jsonl(
        { type: "system", subtype: "init", session_id: "activity-1", timestamp: now - 30 },
        {
          type: "assistant",
          timestamp: now - 8,
          message: { content: [{ type: "thinking", thinking: "planning" }] },
        },
      ),
    );
    manager.saveMeta({
      job_id: jobId,
      executor: "claude",
      role: "explorer",
      mode: "read_only",
      status: "running",
      created_at: now - 100,
      finished_at: null,
      exit_code: null,
      session_id: null,
      effective_cwd: stateDir,
      stdout_path: stdoutPath,
      stderr_path: path.join(jobDir, "stderr.log"),
      last_msg_path: path.join(jobDir, "last_message.md"),
    });
    const dashboardJob = manager._dashboardJob(manager.loadMeta(jobId));
    assert.equal(dashboardJob.stage, "thinking");
    assert.equal(dashboardJob.activity_label, "梳理方案与代码…");
    assert.equal(dashboardJob.last_activity_at, now - 8);
    assert.ok(Math.abs(dashboardJob.idle_sec - 8) <= 0.5);
    assert.equal(dashboardJob.idle_state, "active");

    const fileJobId = "codex-file-activity";
    const fileJobDir = path.join(manager.jobsDir, fileJobId);
    fs.mkdirSync(fileJobDir, { recursive: true });
    const fileStdout = path.join(fileJobDir, "stdout.log");
    writeFile(fileStdout, "plain log without stream events");
    fs.utimesSync(fileStdout, now - 5, now - 5);
    manager.saveMeta({
      job_id: fileJobId,
      executor: "codex",
      role: "implementer",
      mode: "read_only",
      status: "running",
      created_at: now - 100,
      finished_at: null,
      exit_code: null,
      session_id: null,
      effective_cwd: stateDir,
      stdout_path: fileStdout,
      stderr_path: path.join(fileJobDir, "stderr.log"),
      last_msg_path: path.join(fileJobDir, "last_message.md"),
    });
    const fileJob = manager._dashboardJob(manager.loadMeta(fileJobId));
    assert.ok(Math.abs(fileJob.last_activity_at - (now - 5)) < 0.1);
    assert.ok(Math.abs(fileJob.idle_sec - 5) <= 0.5);
    assert.equal(fileJob.idle_state, "active");
    assert.equal(fileJob.stage, "preparing");

    const doneJob = manager._dashboardJob({ ...manager.loadMeta(jobId), status: "completed" });
    assert.equal(doneJob.idle_sec, 0.0);
    assert.equal(doneJob.idle_state, null);
    assert.equal(doneJob.stage, "done");
  } finally {
    cleanup(stateDir);
  }
});

test("dashboard idle state warn and stalled from heartbeat", () => {
  const stateDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir);
    const now = Date.now() / 1000;
    for (const [jobId, idleSec, expected] of [
      ["running-active", 30, "active"],
      ["running-warn", 300, "warn"],
      ["running-stalled", 1000, "stalled"],
    ] as Array<[string, number, string]>) {
      const jobDir = path.join(manager.jobsDir, jobId);
      fs.mkdirSync(jobDir, { recursive: true });
      const heartbeat = new Date((now - idleSec) * 1000).toISOString();
      manager.saveMeta({
        job_id: jobId,
        executor: "codex",
        role: "implementer",
        mode: "workspace_write",
        status: "running",
        created_at: now - idleSec - 100,
        finished_at: null,
        last_output_at: heartbeat,
        heartbeat_at: heartbeat,
        exit_code: null,
        session_id: null,
        effective_cwd: stateDir,
        stdout_path: path.join(jobDir, "stdout.log"),
        stderr_path: path.join(jobDir, "stderr.log"),
        last_msg_path: path.join(jobDir, "last_message.md"),
      });
      const dashboardJob = manager._dashboardJob(manager.loadMeta(jobId));
      assert.ok(Math.abs(dashboardJob.idle_sec - idleSec) < 0.5);
      assert.equal(dashboardJob.idle_state, expected);
    }
  } finally {
    cleanup(stateDir);
  }
});

test("resume chain aggregates root and attempts", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { buildCliCommand: () => sleepCommand(0.02) });
    const first = await manager.dispatchTask({
      executor: "codex",
      prompt: "plan",
      cwd: projectDir,
      role: "explorer",
      taskTitle: "规划任务",
      batchId: "batch-chain",
      phase: "explore",
    });
    await manager.waitOrPoll([first.job_id], 5, 25);
    const firstMeta = manager.loadMeta(first.job_id);
    firstMeta.session_id = "thread-chain";
    manager.saveMeta(firstMeta);
    const second = await manager.resumeTask(first.job_id, "continue");
    await manager.waitOrPoll([second.job_id], 5, 25);
    const secondMeta = manager.loadMeta(second.job_id);
    secondMeta.session_id = "thread-chain";
    manager.saveMeta(secondMeta);
    const third = await manager.resumeTask(second.job_id, "continue again");
    await manager.waitOrPoll([third.job_id], 5, 25);

    const state = manager.getDashboardState({ batchId: "__all__" });
    const jobsById = Object.fromEntries(state.jobs.map((job: Dict) => [job.job_id, job]));
    for (const [jobId, index] of [
      [first.job_id, 0],
      [second.job_id, 1],
      [third.job_id, 2],
    ] as Array<[string, number]>) {
      const job = jobsById[jobId];
      assert.equal(job.root_job_id, first.job_id);
      assert.equal(job.attempt_index, index);
      assert.equal(job.attempt_count, 3);
    }
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("orphaned running job is reconciled as interrupted", async () => {
  const stateDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir);
    const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
    const deadPid = dead.pid!;
    const jobId = "codex-orphan";
    const jobDir = path.join(manager.jobsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    manager.saveMeta({
      job_id: jobId,
      executor: "codex",
      role: "implementer",
      mode: "read_only",
      status: "running",
      pid: deadPid,
      created_at: Date.now() / 1000 - 10,
      finished_at: null,
      exit_code: null,
      session_id: null,
      effective_cwd: stateDir,
      stdout_path: path.join(jobDir, "stdout.log"),
      stderr_path: path.join(jobDir, "stderr.log"),
      last_msg_path: path.join(jobDir, "last_message.md"),
    });
    await waitFor(() => {
      try {
        process.kill(deadPid, 0);
        return false;
      } catch {
        return true;
      }
    });
    const state = manager.getDashboardState({ batchId: "__all__" });
    const job = state.jobs.find((item: Dict) => item.job_id === jobId);
    assert.equal(job.status, "interrupted");
    assert.equal(job.stage, "blocked");
    assert.equal(job.activity_label, "已中断");
    assert.notEqual(job.finished_at, null);
    const persisted = manager.loadMeta(jobId);
    assert.equal(persisted.status, "interrupted");
    assert.notEqual(persisted.finished_at, null);
    const listed = (await manager.manageJob("list")).jobs[0];
    assert.equal(listed.status, "interrupted");
    assert.equal((await manager.waitOrPoll([jobId], 0))[0].status, "interrupted");
  } finally {
    cleanup(stateDir);
  }
});

test("liveness reads a finished turn from the log instead of guessing interrupted", async () => {
  const stateDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir);
    const dead = spawn(process.execPath, ["-e", "process.exit(0)"]);
    await new Promise<void>((resolve) => dead.once("exit", () => resolve()));
    const deadPid = dead.pid!;
    const jobId = "codex-finished";
    const jobDir = path.join(manager.jobsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    // A worker that exits cleanly can be observed by the manager a beat before
    // `finalize` stamps meta.json. The log already says the turn completed.
    fs.writeFileSync(
      path.join(jobDir, "stdout.log"),
      `${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } })}\n` +
        `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10 } })}\n`,
    );
    const settled = Date.now() / 1000 - 60;
    fs.utimesSync(path.join(jobDir, "stdout.log"), settled, settled);
    manager.saveMeta({
      job_id: jobId,
      executor: "codex",
      role: "implementer",
      mode: "read_only",
      status: "running",
      pid: deadPid,
      created_at: Date.now() / 1000 - 120,
      finished_at: null,
      exit_code: null,
      session_id: null,
      effective_cwd: stateDir,
      stdout_path: path.join(jobDir, "stdout.log"),
      stderr_path: path.join(jobDir, "stderr.log"),
      last_msg_path: path.join(jobDir, "last_message.md"),
    });
    await waitFor(() => {
      try {
        process.kill(deadPid, 0);
        return false;
      } catch {
        return true;
      }
    });
    const job = manager.getDashboardState({ batchId: "__all__" }).jobs.find(
      (item: Dict) => item.job_id === jobId,
    );
    assert.equal(job.status, "completed");
    assert.equal(job.exit_code, 0);
    assert.equal(manager.loadMeta(jobId).status, "completed");
  } finally {
    cleanup(stateDir);
  }
});

test("liveness ignores jobs without pid and live pids", async () => {
  const stateDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir);
    for (const [jobId, pid] of [
      ["codex-no-pid", null],
      ["codex-live-pid", process.pid],
    ] as Array<[string, number | null]>) {
      const jobDir = path.join(manager.jobsDir, jobId);
      fs.mkdirSync(jobDir, { recursive: true });
      const meta: Dict = {
        job_id: jobId,
        executor: "codex",
        role: "implementer",
        mode: "read_only",
        status: "running",
        created_at: Date.now() / 1000,
        finished_at: null,
        exit_code: null,
        session_id: null,
        effective_cwd: stateDir,
        stdout_path: path.join(jobDir, "stdout.log"),
        stderr_path: path.join(jobDir, "stderr.log"),
        last_msg_path: path.join(jobDir, "last_message.md"),
      };
      if (pid !== null) {
        meta.pid = pid;
      }
      manager.saveMeta(meta);
      const state = manager.getDashboardState({ batchId: "__all__" });
      const job = state.jobs.find((item: Dict) => item.job_id === jobId);
      assert.equal(job.status, "running");
    }
  } finally {
    cleanup(stateDir);
  }
});

// ---------------------------------------------------------------------------
// Timeouts
// ---------------------------------------------------------------------------

test("timeout defaults clamps and zero idle disable", async () => {
  assert.equal(jobs.normalizeTimeout(null), 14400);
  assert.equal(jobs.normalizeTimeout(5), 30);
  assert.equal(jobs.normalizeTimeout(999999), 86400);
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir, { buildCliCommand: () => sleepCommand(0) });
    const defaultJob = await manager.dispatchTask({ executor: "codex", prompt: "default", cwd: projectDir });
    const disabledJob = await manager.dispatchTask({
      executor: "codex",
      prompt: "no idle kill",
      cwd: projectDir,
      idleTimeoutSec: 0,
    });
    const defaultMeta = manager.loadMeta(defaultJob.job_id);
    assert.equal(defaultMeta.timeout_sec, 14400);
    assert.equal(defaultMeta.idle_timeout_sec, 1080);
    assert.ok(fs.statSync(defaultJob.log_dir).isDirectory());
    assert.equal(defaultJob.wait_command, undefined);
    assert.equal(defaultJob.end_your_turn, true);
    assert.equal(manager.loadMeta(disabledJob.job_id).idle_timeout_sec, 0);
    await manager.waitOrPoll([defaultJob.job_id, disabledJob.job_id], 5, 25);
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("idle timeout marks reason idle", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    assert.equal(jobs.normalizeIdleTimeout(null), 1080);
    assert.equal(jobs.normalizeIdleTimeout(5), 60);
    assert.equal(jobs.normalizeIdleTimeout(5000), 5000);
    assert.equal(jobs.normalizeIdleTimeout(0), 0);
    assert.equal(jobs.normalizeIdleTimeout(99999), 7200);
    // The normalizer clamps below 60; accelerate the injected clock so the
    // dispatcher observes a genuinely idle 60-second window in milliseconds.
    // Step by 30s/poll so idle (60s) trips before wall clock (120s).
    let fakeNow = Date.now() / 1000;
    const manager = new jobs.JobManager(stateDir, {
      buildCliCommand: () => [[process.execPath, "-e", "setTimeout(() => {}, 30000)"], null],
      now: () => {
        const value = fakeNow;
        fakeNow += 30;
        return value;
      },
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "stay silent",
      cwd: projectDir,
      idleTimeoutSec: 60,
      timeoutSec: 120,
    });
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && manager.loadMeta(job.job_id).status === "running") {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const meta = manager.loadMeta(job.job_id);
    assert.equal(meta.idle_timeout_sec, 60);
    assert.equal(meta.status, "timed_out");
    assert.equal(meta.timeout_reason, "idle");
    const dashboardJob = manager._dashboardJob(meta);
    assert.equal(dashboardJob.timeout_reason, "idle");
    assert.equal(dashboardJob.stage, "blocked");
    assert.equal(dashboardJob.activity_label, "执行超时");
  } finally {
    cleanup(stateDir, projectDir);
  }
});

// ---------------------------------------------------------------------------
// Git worktrees
// ---------------------------------------------------------------------------

test("cancel while spawn waits for lock is not lost", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  try {
    const manager = new jobs.JobManager(stateDir);
    const jobId = "codex-race";
    const jobDir = path.join(manager.jobsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    const stdoutPath = path.join(jobDir, "stdout.log");
    const stderrPath = path.join(jobDir, "stderr.log");
    manager.saveMeta({
      job_id: jobId,
      executor: "codex",
      role: "implementer",
      mode: "workspace_write",
      status: "running",
      created_at: Date.now() / 1000,
      finished_at: null,
      exit_code: null,
      session_id: null,
      original_cwd: projectDir,
      effective_cwd: projectDir,
      worktree: null,
      worktree_status: "none",
      stdout_path: stdoutPath,
      stderr_path: stderrPath,
      last_msg_path: path.join(jobDir, "last_message.md"),
    });

    // Cancel immediately after spawn is requested; the worker must observe the
    // canceled status before it finishes attaching.
    await manager.manageJob("cancel", jobId);
    await (manager as any).spawnWorker(
      jobId,
      "codex",
      [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
      null,
      projectDir,
      stdoutPath,
      stderrPath,
      path.join(jobDir, "last_message.md"),
      30,
      0,
      0,
      0,
    );
    const meta = manager.loadMeta(jobId);
    assert.equal(meta.status, "canceled");
    assert.notEqual(meta.exit_code, null);
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("cancel after a server restart kills the detached worker pid", async () => {
  const stateDir = tmp();
  const projectDir = tmp();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  try {
    const manager = new jobs.JobManager(stateDir);
    const jobId = "codex-detached";
    const jobDir = path.join(manager.jobsDir, jobId);
    fs.mkdirSync(jobDir, { recursive: true });
    manager.saveMeta({
      job_id: jobId,
      executor: "codex",
      role: "implementer",
      mode: "workspace_write",
      status: "running",
      created_at: Date.now() / 1000,
      finished_at: null,
      exit_code: null,
      session_id: null,
      original_cwd: projectDir,
      effective_cwd: projectDir,
      worktree: null,
      worktree_status: "none",
      stdout_path: path.join(jobDir, "stdout.log"),
      stderr_path: path.join(jobDir, "stderr.log"),
      last_msg_path: path.join(jobDir, "last_message.md"),
      pid: child.pid,
    });

    assert.notEqual(child.pid, undefined);
    const result = await manager.manageJob("cancel", jobId);
    assert.equal(result.status, "canceled");

    const deadline = Date.now() + 5000;
    let alive = true;
    while (Date.now() < deadline) {
      try {
        process.kill(child.pid as number, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, "detached worker should be gone after cancel");
  } finally {
    try {
      if (child.pid) process.kill(child.pid, "SIGKILL");
    } catch {
      // already gone
    }
    cleanup(stateDir, projectDir);
  }
});

// ---------------------------------------------------------------------------
// Project isolation
// ---------------------------------------------------------------------------

async function dispatchAndWait(manager: jobs.JobManager, project: string, options: Dict = {}): Promise<Dict> {
  const job = await manager.dispatchTask({
    executor: "codex",
    prompt: "x",
    cwd: project,
    role: "explorer",
    ...options,
  });
  await manager.waitOrPoll([job.job_id], 5, 25);
  return job;
}

test("dispatchTask and resumeTask hard-enforce disabled_executors and never fall back to disabled executors", async () => {
  const stateDir = tmp("brawn-disabled-state-");
  const projectDir = tmp("brawn-disabled-proj-");
  const pluginDir = tmp("brawn-disabled-plugin-");
  try {
    const launched: string[] = [];
    const manager = new jobs.JobManager(stateDir, {
      pluginRoot: pluginDir,
      env: {},
      probeCapabilities: () => ({
        dsh: true,
        claude: true,
        codex: true,
        agy: false,
        agentapi: true,
      }),
      buildCliCommand: (executor, _prompt, _cwd, _mode, lastMsgPath) => {
        launched.push(executor);
        return [
          [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(lastMsgPath)}, "ok"); console.log(JSON.stringify({type:"thread.started",thread_id:"sess-1"}));`,
          ],
          null,
        ];
      },
    });

    // 1. Disabling dsh & claude: explicit request for disabled executor rejects immediately.
    manager.updateSettings({ disabled_executors: ["dsh", "claude"] });
    assert.equal(manager.getSettings().default_executor, "codex");
    await assert.rejects(
      () => manager.dispatchTask({ executor: "dsh", prompt: "hi", cwd: projectDir }),
      /Executor 'dsh' is disabled/,
    );
    await assert.rejects(
      () => manager.dispatchTask({ executor: "claude", prompt: "hi", cwd: projectDir }),
      /Executor 'claude' is disabled/,
    );

    // 2. Omitted executor selects enabled codex; never falls back to disabled executors.
    const job = await manager.dispatchTask({ prompt: "run", cwd: projectDir, role: "explorer" });
    assert.equal(job.executor, "codex");
    await manager.waitOrPoll([job.job_id], 5, 25);
    assert.deepEqual(launched, ["codex"]);

    // 3. Seed session_id so resumeTask can be tested; disabling codex rejects resumeTask immediately.
    const meta = manager.loadMeta(job.job_id);
    meta.session_id = "sess-codex-1";
    meta.status = "completed";
    manager.saveMeta(meta);
    manager.updateSettings({ disabled_executors: ["dsh", "claude", "codex"] });
    await assert.rejects(
      () => manager.resumeTask({ jobId: job.job_id, prompt: "continue" }),
      /Cannot resume job .* because executor 'codex' is disabled/,
    );

    // 4. With default CLI builder + capabilities:
    //    4a. When agy is still enabled in Settings (only dsh/claude/codex disabled) but agy is
    //        unavailable, never fall back to disabled executors and NEVER tell the user that
    //        no enabled local agents exist in Settings — name the enabled executor ('agy') instead.
    const capManager = new jobs.JobManager(stateDir, {
      pluginRoot: pluginDir,
      env: {},
      probeCapabilities: () => ({
        dsh: true,
        claude: true,
        codex: true,
        agy: false,
        agentapi: true,
      }),
    });
    await assert.rejects(
      () => capManager.dispatchTask({ prompt: "run", cwd: projectDir }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /enabled executor 'agy'/i);
        assert.doesNotMatch(message, /no enabled local agents are available/i);
        return true;
      },
    );

    //    4b. Only when ALL executors are disabled does dispatch throw the Settings message.
    manager.updateSettings({ disabled_executors: ["dsh", "claude", "codex", "agy"] });
    await assert.rejects(
      () => capManager.dispatchTask({ prompt: "run", cwd: projectDir }),
      /no enabled local agents are available/i,
    );

    // 5. BRAWN_DEFAULT_EXECUTOR pointing to a disabled executor is still hard-rejected.
    const pinnedManager = new jobs.JobManager(stateDir, {
      pluginRoot: pluginDir,
      env: { BRAWN_DEFAULT_EXECUTOR: "dsh" },
      probeCapabilities: () => ({
        dsh: true,
        claude: true,
        codex: true,
        agy: false,
        agentapi: true,
      }),
    });
    await assert.rejects(
      () => pinnedManager.dispatchTask({ prompt: "run", cwd: projectDir }),
      /Executor 'dsh' .* is disabled/,
    );
  } finally {
    cleanup(stateDir, projectDir, pluginDir);
  }
});

test("dispatchTask retries once with forceRefresh on cached probe failure and reports accurate diagnostic on persistent failure", async () => {
  const stateDir = tmp("brawn-refresh-state-");
  const projectDir = tmp("brawn-refresh-proj-");
  const pluginDir = tmp("brawn-refresh-plugin-");
  const binDir = tmp("brawn-refresh-bin-");
  try {
    // Create a fake `agy` binary that runs cleanly when spawned by dispatchTask.
    const agyBin = process.platform === "win32" ? path.join(binDir, "agy.cmd") : path.join(binDir, "agy");
    if (process.platform === "win32") {
      fs.writeFileSync(agyBin, "@echo off\r\nexit /b 0\r\n", "utf8");
    } else {
      fs.writeFileSync(agyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      fs.chmodSync(agyBin, 0o755);
    }

    // 1. Cached check returns agy: false; forceRefresh retry returns agy: true -> dispatch succeeds.
    const refreshFlags: boolean[] = [];
    const recoveringManager = new jobs.JobManager(stateDir, {
      pluginRoot: pluginDir,
      env: { PATH: binDir, BRAWN_AGY_BIN: agyBin, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      probeCapabilities: (options) => {
        const forced = options?.forceRefresh === true;
        refreshFlags.push(forced);
        return {
          dsh: true,
          claude: true,
          codex: true,
          agy: forced,
          agentapi: true,
          executors: [
            { name: "dsh", available: true, path: "/bin/dsh", version: "1.0", is_default: false },
            { name: "claude", available: true, path: "/bin/claude", version: "1.0", is_default: false },
            { name: "codex", available: true, path: "/bin/codex", version: "1.0", is_default: false },
            { name: "agy", available: forced, path: agyBin, version: forced ? "1.0" : null, is_default: true },
          ],
        };
      },
    });
    recoveringManager.updateSettings({
      default_executor: "agy",
      disabled_executors: ["dsh", "claude", "codex"],
    });
    refreshFlags.length = 0;
    const dispatched = await recoveringManager.dispatchTask({ prompt: "run", cwd: projectDir });
    assert.equal(dispatched.executor, "agy");
    assert.deepEqual(refreshFlags, [false, true]);
    await recoveringManager.waitOrPoll([dispatched.job_id], 5, 25);

    // 2. When enabled agy binary exists on disk but fails probe even after forceRefresh,
    //    error names 'agy' and its probe failure instead of blaming Settings.
    const failingFlags: boolean[] = [];
    const failingManager = new jobs.JobManager(stateDir, {
      pluginRoot: pluginDir,
      env: { PATH: binDir, BRAWN_AGY_BIN: agyBin, BRAWN_DISABLE_PATH_FALLBACKS: "1" },
      probeCapabilities: (options) => {
        failingFlags.push(options?.forceRefresh === true);
        return {
          dsh: true,
          claude: true,
          codex: true,
          agy: false,
          agentapi: true,
          executors: [
            { name: "dsh", available: true, path: "/bin/dsh", version: "1.0", is_default: false },
            { name: "claude", available: true, path: "/bin/claude", version: "1.0", is_default: false },
            { name: "codex", available: true, path: "/bin/codex", version: "1.0", is_default: false },
            { name: "agy", available: false, path: agyBin, version: null, is_default: true },
          ],
        };
      },
    });
    await assert.rejects(
      () => failingManager.dispatchTask({ prompt: "run", cwd: projectDir }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /enabled executor 'agy'/i);
        assert.match(message, /probe|timed out/i);
        assert.doesNotMatch(message, /no enabled local agents are available/i);
        return true;
      },
    );
    assert.deepEqual(failingFlags, [false, true]);
  } finally {
    cleanup(stateDir, projectDir, pluginDir, binDir);
  }
});

test("resume_task preserves parent origin_conversation_id so auto-wakeup works", async () => {
  const dir = tmp("brawn-resume-origin-");
  try {
    const stateDir = path.join(dir, "state");
    const projectDir = path.join(dir, "proj");
    fs.mkdirSync(path.join(stateDir, "jobs", "parent-1"), { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const manager = new jobs.JobManager(stateDir, {
      env: {},
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    fs.writeFileSync(
      path.join(stateDir, "jobs", "parent-1", "meta.json"),
      JSON.stringify({
        job_id: "parent-1",
        executor: "codex",
        role: "reviewer",
        mode: "read_only",
        status: "completed",
        session_id: "sess-123",
        effective_cwd: projectDir,
        project_root: projectDir,
        origin_conversation_id: "conv-origin-999",
        created_at: 1_700_000_000,
      }),
      "utf8",
    );
    const resumed = await manager.resumeTask({ jobId: "parent-1", prompt: "Re-review" });
    try {
      const childMeta = JSON.parse(
        fs.readFileSync(path.join(stateDir, "jobs", resumed.job_id, "meta.json"), "utf8"),
      );
      assert.equal(childMeta.origin_conversation_id, "conv-origin-999");
    } finally {
      await manager.waitOrPoll([resumed.job_id], 5, 25);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("ROLE_PREAMBLES.reviewer enforces tight adversarial blast-radius audit contract", () => {
  const prompt = ROLE_PREAMBLES.reviewer;
  assert.ok(prompt.length < 500, `reviewer preamble must stay < 500 chars (got ${prompt.length})`);
  assert.match(prompt, /callers\/consumers/i);
  assert.match(prompt, /cross-file regressions/i);
  assert.match(prompt, /praise|sycophancy/i);
  assert.match(prompt, /APPROVED/);
  assert.match(prompt, /max 5/i);
  assert.match(prompt, /file:line/);
});

test("saveMeta writes atomically without meta.json.tmp and loadMeta deep-clones cached nested objects", () => {
  const stateDir = tmp("brawn-meta-cache-");
  const projectDir = tmp("brawn-meta-proj-");
  try {
    const manager = new jobs.JobManager(stateDir);
    const jobId = "codex-cache-safety";
    manager.saveMeta({
      job_id: jobId,
      executor: "codex",
      role: "implementer",
      mode: "workspace_write",
      status: "completed",
      created_at: 1_700_000_000,
      original_cwd: projectDir,
      effective_cwd: projectDir,
      worktree: {
        repo_root: projectDir,
        worktree_root: path.join(stateDir, "wt", jobId),
        branch: `brawn/${jobId}`,
        base_commit: "a".repeat(40),
      },
      telemetry: { total_tokens: 100 },
    });

    const jobDir = path.join(manager.jobsDir, jobId);
    assert.equal(fs.existsSync(path.join(jobDir, "meta.json")), true);
    assert.equal(fs.existsSync(path.join(jobDir, "meta.json.tmp")), false);

    // Mutate nested fields on first load (cold miss -> cache populated).
    const first = manager.loadMeta(jobId);
    first.worktree.branch = "mutated-cold";
    first.telemetry.total_tokens = 999_999;

    // Second load hits metaCache and must see pristine nested values.
    const second = manager.loadMeta(jobId);
    assert.equal(second.worktree.branch, `brawn/${jobId}`);
    assert.equal(second.telemetry.total_tokens, 100);

    // Mutating the cache-hit object must also not pollute subsequent reads.
    second.worktree.base_commit = "corrupted";
    const third = manager.loadMeta(jobId);
    assert.equal(third.worktree.base_commit, "a".repeat(40));
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("write-through saveMeta populates index, detects external disk edits, and reconciles only activeJobIds", () => {
  const stateDir = tmp("brawn-index-");
  const projectDir = tmp("brawn-index-proj-");
  try {
    const manager = new jobs.JobManager(stateDir);
    const termId = "codex-terminal-1";
    const runId = "codex-running-1";
    manager.saveMeta({
      job_id: termId,
      executor: "codex",
      role: "implementer",
      mode: "workspace_write",
      status: "completed",
      created_at: 1_700_000_001,
      original_cwd: projectDir,
      effective_cwd: projectDir,
    });
    manager.saveMeta({
      job_id: runId,
      executor: "codex",
      role: "implementer",
      mode: "workspace_write",
      status: "running",
      pid: process.pid,
      created_at: 1_700_000_002,
      original_cwd: projectDir,
      effective_cwd: projectDir,
    });

    // Write-through: index and activeJobIds updated immediately without re-scanning.
    assert.equal(manager.metaIndex.entries.has(termId), true);
    assert.equal(manager.metaIndex.entries.has(runId), true);
    assert.equal(manager.activeJobIds.has(runId), true);
    assert.equal(manager.activeJobIds.has(termId), false);

    // reconcileLiveness is invoked ONLY for activeJobIds, never for terminal jobs.
    const reconciled: string[] = [];
    const origReconcile = manager.reconcileLiveness.bind(manager);
    manager.reconcileLiveness = (meta) => {
      reconciled.push(String(meta.job_id));
      return origReconcile(meta);
    };
    const firstAll = manager.loadAllMetas();
    assert.equal(firstAll.length, 2);
    assert.deepEqual(reconciled, [runId]);

    // External in-place overwrite on disk is detected on next read/scan.
    const termMetaFile = path.join(manager.jobsDir, termId, "meta.json");
    const edited = JSON.parse(fs.readFileSync(termMetaFile, "utf8"));
    edited.task_title = "externally-updated-title";
    edited.status = "failed";
    fs.writeFileSync(termMetaFile, JSON.stringify(edited, null, 2), "utf8");

    // External new job directory creation on disk is detected on next scan.
    const extId = "dsh-external-1";
    const extDir = path.join(manager.jobsDir, extId);
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, "meta.json"),
      JSON.stringify({
        job_id: extId,
        executor: "dsh",
        role: "explorer",
        mode: "read_only",
        status: "completed",
        created_at: 1_700_000_003,
        original_cwd: projectDir,
        effective_cwd: projectDir,
      }),
      "utf8",
    );

    const afterExternal = manager.loadAllMetas();
    assert.equal(afterExternal.length, 3);
    assert.equal(afterExternal.find((m) => m.job_id === termId)?.task_title, "externally-updated-title");
    assert.equal(afterExternal.find((m) => m.job_id === termId)?.status, "failed");
    assert.ok(afterExternal.some((m) => m.job_id === extId));

    // External deletion is reflected immediately as well.
    fs.rmSync(extDir, { recursive: true, force: true });
    assert.equal(manager.loadAllMetas().some((m) => m.job_id === extId), false);
    manager.dispose();
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("job index picks up meta.json created later inside a pre-existing empty job directory", () => {
  const stateDir = tmp("brawn-pending-dir-");
  const projectDir = tmp("brawn-pending-proj-");
  try {
    const manager = new jobs.JobManager(stateDir);
    const pendingId = "dsh-preexisting-empty";
    const pendingDir = path.join(manager.jobsDir, pendingId);
    fs.mkdirSync(pendingDir, { recursive: true });

    // Initial scan sees the empty directory and tracks it in pendingDirs.
    assert.equal(manager.loadAllMetas().length, 0);
    assert.equal(manager.metaIndex.pendingDirs.has(pendingId), true);

    // Another process later writes meta.json inside the pre-existing directory
    // (jobsDir's own stat signature does not change).
    fs.writeFileSync(
      path.join(pendingDir, "meta.json"),
      JSON.stringify({
        job_id: pendingId,
        executor: "dsh",
        role: "explorer",
        mode: "read_only",
        status: "completed",
        created_at: 1_700_000_010,
        original_cwd: projectDir,
        effective_cwd: projectDir,
      }),
      "utf8",
    );

    const metas = manager.loadAllMetas();
    assert.equal(metas.length, 1);
    assert.equal(metas[0]?.job_id, pendingId);
    assert.equal(manager.metaIndex.pendingDirs.has(pendingId), false);
    manager.dispose();
  } finally {
    cleanup(stateDir, projectDir);
  }
});

test("jobsDir watcher recovers from error and is never recreated after dispose", () => {
  const stateDir = tmp("brawn-watcher-lifecycle-");
  try {
    const manager = new jobs.JobManager(stateDir, { watchJobsDir: true });
    manager.loadAllMetas();
    const firstWatcher = manager.metaIndex.watcher;
    assert.ok(firstWatcher !== null, "expected watcher to attach when watchJobsDir is true");

    // Emitting an error closes and clears the dead watcher so the next scan recreates it.
    firstWatcher.emit("error", new Error("simulated watcher failure"));
    assert.equal(manager.metaIndex.watcher, null);
    assert.equal(manager.metaIndex.dirty, true);

    manager.loadAllMetas();
    const secondWatcher = manager.metaIndex.watcher;
    assert.ok(secondWatcher !== null && secondWatcher !== firstWatcher);

    // Disposing marks the index disposed so post-dispose reads (e.g. shutdown title sync)
    // never recreate fs.watch(jobsDir).
    manager.dispose();
    assert.equal(manager.metaIndex.disposed, true);
    assert.equal(manager.metaIndex.watcher, null);

    manager.loadAllMetas();
    assert.equal(manager.metaIndex.watcher, null);
  } finally {
    cleanup(stateDir);
  }
});
})();
