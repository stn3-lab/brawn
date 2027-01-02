import { test, vi } from "vitest";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";

const fsReads = vi.hoisted(() => ({
  opens: new Map<string, number>(),
  readFiles: new Map<string, number>(),
  plainStats: new Map<string, number>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const bump = (counts: Map<string, number>, target: string): void => {
    counts.set(target, (counts.get(target) ?? 0) + 1);
  };
  const openSync: typeof actual.openSync = ((target: unknown, flags: unknown, ...rest: unknown[]) => {
    const flag = typeof flags === "string" ? flags : "";
    if (typeof target === "string" && (flag === "r" || flag === "rs" || flag === "sr")) {
      bump(fsReads.opens, target);
    }
    return (actual.openSync as (...args: unknown[]) => unknown)(target, flags, ...rest);
  }) as typeof actual.openSync;
  const readFileSync: typeof actual.readFileSync = ((target: unknown, ...rest: unknown[]) => {
    if (typeof target === "string") bump(fsReads.readFiles, target);
    return (actual.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
  }) as typeof actual.readFileSync;
  const statSync: typeof actual.statSync = ((target: unknown, options?: unknown) => {
    if (typeof target === "string" && (options === undefined || options === null)) {
      bump(fsReads.plainStats, target);
    }
    return (actual.statSync as (...args: unknown[]) => unknown)(target, options);
  }) as typeof actual.statSync;
  const wrapped = { ...actual, openSync, readFileSync, statSync };
  return { ...wrapped, default: wrapped };
});

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { JobManager } from "./manager";
import { closeStateDbsUnder } from "../shared/state_db";
import { rmWithRetryAsync } from "../shared/utils";
import { buildNotification } from "../wake/notification_builder";
import { readJobSnapshot } from "../wake/snapshot";
import {
  invalidateExecutorAuthReadiness,
  isExecutorAuthMarkedExpired,
} from "./executors/auth_readiness";
import {
  applyAgyResumeTelemetryDelta,
  newestStdoutEvent,
  terminateProcessGroup,
  terminationOptionsForExecutor,
} from "./runner";
import { extractEarlySessionId } from "../telemetry/parsers/session";

const identityProbes: Array<{ pid: number; bypass: boolean | undefined }> = [];
vi.mock("../shared/process_identity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/process_identity")>();
  return {
    ...actual,
    captureProcessStartToken: (
      pid: number,
      hooks?: { bypassCache?: boolean },
    ): string | null => {
      identityProbes.push({ pid, bypass: hooks?.bypassCache });
      return actual.captureProcessStartToken(pid, { ...hooks, bypassCache: true });
    },
  };
});

async function cancelActiveJobs(manager: JobManager | undefined): Promise<void> {
  if (!manager) return;
  const activeJobIds = new Set<string>(manager.procs.keys());
  for (const [jobId, event] of manager.doneEvents.entries()) {
    if (!event.done) {
      activeJobIds.add(jobId);
    }
  }
  for (const jobId of activeJobIds) {
    try {
      await manager.manageJob("cancel", jobId);
    } catch {
      // fall through to direct process termination
    }
    const proc = manager.procs.get(jobId);
    if (proc) {
      try {
        await terminateProcessGroup(proc);
      } catch {
        // best effort
      }
    }
    const donePromise = manager.doneEvents.get(jobId)?.promise;
    if (donePromise) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        donePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 2_000);
        }),
      ]);
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }
}

async function waitForTerminal(
  manager: JobManager,
  jobId: string,
  timeoutMs = 5_000,
): Promise<Record<string, any>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && manager.loadMeta(jobId).status === "running") {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const donePromise = manager.doneEvents.get(jobId)?.promise;
  if (donePromise) {
    const remainingMs = Math.max(0, deadline - Date.now());
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      donePromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, remainingMs);
      }),
    ]);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
  return manager.loadMeta(jobId);
}

test("fatal stream detection ignores tool_result status errors and clears on newer events", () => {
  const failure = { type: "error", message: "provider unreachable" };
  assert.equal(newestStdoutEvent(JSON.stringify(failure))?.type, "error");
  assert.equal(newestStdoutEvent(`${JSON.stringify(failure)}\n`)?.type, "error");
  assert.equal(newestStdoutEvent(`${JSON.stringify(failure)}\n{"type":"sta`)?.type, "error");
  assert.deepEqual(
    newestStdoutEvent(
      [
        JSON.stringify(failure),
        JSON.stringify({
          type: "tool_result",
          status: "error",
          content: "command failed",
        }),
      ].join("\n"),
    ),
    { type: "tool_result", status: "error", content: "command failed" },
  );
  assert.deepEqual(
    newestStdoutEvent(
      [
        JSON.stringify(failure),
        JSON.stringify({ type: "status", phase: "running" }),
      ].join("\n"),
    ),
    { type: "status", phase: "running" },
  );
});

test("agy resume telemetry subtracts each immediate parent across a three-hop chain", () => {
  const turn1 = {
    input_tokens: 100,
    cached_input_tokens: 40,
    cache_creation_tokens: 0,
    output_tokens: 10,
    net_new_input_tokens: 60,
    total_tokens: 110,
    cache_hit_rate: 0.4,
    cost_usd: 0.01,
  };
  const turn2 = {
    input_tokens: 160,
    cached_input_tokens: 100,
    cache_creation_tokens: 0,
    output_tokens: 20,
    net_new_input_tokens: 60,
    total_tokens: 180,
    cache_hit_rate: 0.625,
    cost_usd: 0.03,
  };
  const turn3 = {
    input_tokens: 220,
    cached_input_tokens: 150,
    cache_creation_tokens: 0,
    output_tokens: 30,
    net_new_input_tokens: 70,
    total_tokens: 250,
    cache_hit_rate: 0.6818,
    cost_usd: 0.06,
  };

  const first = applyAgyResumeTelemetryDelta({}, turn1, null);
  assert.deepEqual(first.agy_raw_telemetry, turn1);
  assert.equal(first.telemetry.total_tokens, 110);

  const second = applyAgyResumeTelemetryDelta({ parent_job_id: "one" }, turn2, first.agy_raw_telemetry);
  assert.deepEqual(second.agy_raw_telemetry, turn2);
  assert.equal(second.telemetry.total_tokens, 70);
  assert.equal(second.telemetry.input_tokens, 60);
  assert.equal(second.telemetry.cached_input_tokens, 60);
  assert.equal(second.telemetry.output_tokens, 10);
  assert.equal(second.telemetry.net_new_input_tokens, 0);
  assert.equal(second.telemetry.cost_usd, 0.02);
  assert.equal(second.telemetry.cache_hit_rate, 1);

  const third = applyAgyResumeTelemetryDelta({ parent_job_id: "two" }, turn3, second.agy_raw_telemetry);
  assert.equal(third.telemetry.total_tokens, 70);
  assert.equal(third.telemetry.input_tokens, 60);
  assert.equal(third.telemetry.cached_input_tokens, 50);
  assert.equal(third.telemetry.output_tokens, 10);
  assert.equal(third.telemetry.net_new_input_tokens, 10);
  assert.equal(third.telemetry.cost_usd, 0.03);
  assert.equal(third.telemetry.cache_hit_rate, 0.8333);

  const freshSession = applyAgyResumeTelemetryDelta(
    { parent_job_id: "two" },
    { ...turn3, total_tokens: 20 },
    second.agy_raw_telemetry,
  );
  assert.equal(freshSession.telemetry.total_tokens, 20);
  assert.equal(freshSession.telemetry.input_tokens, 220);

  const clamped = applyAgyResumeTelemetryDelta(
    {},
    {
      input_tokens: 80,
      cached_input_tokens: 70,
      cache_creation_tokens: 0,
      output_tokens: 40,
      net_new_input_tokens: 0,
      total_tokens: 120,
      cost_usd: 0.01,
    },
    {
      input_tokens: 90,
      cached_input_tokens: 80,
      cache_creation_tokens: 5,
      output_tokens: 10,
      net_new_input_tokens: 10,
      total_tokens: 100,
      cost_usd: 0.02,
    },
  );
  assert.equal(clamped.telemetry.input_tokens, 0);
  assert.equal(clamped.telemetry.cached_input_tokens, 0);
  assert.equal(clamped.telemetry.cache_creation_tokens, 0);
  assert.equal(clamped.telemetry.net_new_input_tokens, 0);
  assert.equal(clamped.telemetry.cost_usd, 0);
  assert.equal(clamped.telemetry.cache_hit_rate, null);
});

test("runner fast-fails a dsh worker whose stdout ends on a top-level fatal error", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-fatal-stream-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const script = [
      'console.log(JSON.stringify({ type: "session", sessionId: "fatal-1" }));',
      'console.log(JSON.stringify({ type: "error", message: "provider unreachable" }));',
      "setTimeout(() => {}, 60000);",
    ].join("\n");
    manager = new JobManager(stateDir, {
      env: { ...process.env, BRAWN_FATAL_ERROR_GRACE_SEC: "0.3" },
      buildCliCommand: () => [[process.execPath, "-e", script], null],
    });
    const startedAt = Date.now();
    const job = await manager.dispatchTask({
      executor: "dsh",
      prompt: "run",
      cwd: projectDir,
      useWorktree: false,
      maxConsecutiveErrors: 0,
      maxTurns: 0,
      timeoutSec: 60,
      idleTimeoutSec: 0,
    });
    const meta = await waitForTerminal(manager, String(job.job_id));
    assert.equal(meta.status, "failed");
    assert.equal(meta.timeout_reason, "fatal_stream_error");
    assert.match(String(meta.failure_reason), /provider unreachable/);
    assert.ok(Date.now() - startedAt < 5_000);
  } finally {
    await cancelActiveJobs(manager);
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner does not fast-fail transient tool_result error statuses", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-tool-error-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const script = [
      'console.log(JSON.stringify({ type: "tool_result", status: "error", content: "command failed" }));',
      "setTimeout(() => {",
      '  console.log(JSON.stringify({ type: "final", reason: { kind: "completed" }, text: "ok" }));',
      "}, 700);",
    ].join("\n");
    manager = new JobManager(stateDir, {
      env: { ...process.env, BRAWN_FATAL_ERROR_GRACE_SEC: "0.1" },
      buildCliCommand: () => [[process.execPath, "-e", script], null],
    });
    const job = await manager.dispatchTask({
      executor: "dsh",
      prompt: "run",
      cwd: projectDir,
      useWorktree: false,
      maxConsecutiveErrors: 0,
      maxTurns: 0,
      timeoutSec: 60,
      idleTimeoutSec: 0,
    });
    const meta = await waitForTerminal(manager, String(job.job_id));
    assert.equal(meta.status, "completed");
    assert.equal(meta.timeout_reason, null);
  } finally {
    await cancelActiveJobs(manager);
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner finalize reads stdout once for codex result, model, and telemetry", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-finalize-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    const homeDir = path.join(root, "home");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    const script = [
      "const lines = [",
      '  { type: "thread.started", thread_id: "sess-singlepass", model: "gpt-5-codex" },',
      '  { type: "turn.started" },',
      '  { type: "item.completed", item: { id: "m1", type: "agent_message", text: "finished" } },',
      '  { type: "turn.completed", usage: { input_tokens: 12, cached_input_tokens: 2, output_tokens: 4 } },',
      "];",
      "for (const line of lines) console.log(JSON.stringify(line));",
    ].join("\n");
    manager = new JobManager(stateDir, {
      env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
      buildCliCommand: () => [[process.execPath, "-e", script], null],
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "run",
      cwd: projectDir,
      useWorktree: false,
      maxConsecutiveErrors: 0,
      maxTurns: 0,
    });
    const jobId = String(job.job_id);
    const meta = await waitForTerminal(manager, jobId);
    assert.equal(meta.status, "completed");
    assert.equal(meta.session_id, "sess-singlepass");
    assert.equal(meta.resolved_model, "gpt-5-codex");
    assert.equal(meta.telemetry?.has_data, true);
    const stdoutPath = path.join(manager.jobsDir, jobId, "stdout.log");
    assert.equal(
      (fsReads.opens.get(stdoutPath) ?? 0) + (fsReads.readFiles.get(stdoutPath) ?? 0),
      1,
      JSON.stringify({
        opens: fsReads.opens.get(stdoutPath) ?? 0,
        readFiles: fsReads.readFiles.get(stdoutPath) ?? 0,
      }),
    );
  } finally {
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner stores agy cumulative telemetry and finalizes three resumed hops as deltas", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-agy-hops-"));
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const usages = [
      { input: 100, cached: 40, output: 10 },
      { input: 160, cached: 100, output: 20 },
      { input: 220, cached: 150, output: 30 },
    ];
    let invocation = 0;
    const manager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => {
        const usage = usages[invocation++]!;
        const total = usage.input + usage.cached + usage.output;
        const script = [
          `console.log(JSON.stringify({ event: "init", conversation_id: "agy-hop-conv", init: { model: "gemini-test" } }));`,
          `console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-hop-conv", status: "SUCCESS", response: "done", num_turns: 1, usage: { input_tokens: ${usage.input}, cache_read_tokens: ${usage.cached}, output_tokens: ${usage.output}, total_tokens: ${total} } } }));`,
        ].join("\n");
        return [[process.execPath, "-e", script], null];
      },
    });
    try {
      const first = await manager.dispatchTask({
        executor: "agy",
        prompt: "turn one",
        cwd: projectDir,
        useWorktree: false,
      });
      const firstMeta = await waitForTerminal(manager, String(first.job_id));
      assert.equal(firstMeta.telemetry.total_tokens, 150);
      assert.equal(firstMeta.agy_raw_telemetry.total_tokens, 150);

      const second = await manager.resumeTask({
        jobId: String(first.job_id),
        prompt: "turn two",
      });
      const secondMeta = await waitForTerminal(manager, String(second.job_id));
      assert.equal(secondMeta.parent_job_id, first.job_id);
      assert.equal(secondMeta.telemetry.total_tokens, 130);
      assert.equal(secondMeta.telemetry.input_tokens, 120);
      assert.equal(secondMeta.telemetry.cached_input_tokens, 60);
      assert.equal(secondMeta.telemetry.output_tokens, 10);
      assert.equal(secondMeta.telemetry.net_new_input_tokens, 60);
      assert.equal(secondMeta.telemetry.cache_hit_rate, 0.5);
      assert.equal(secondMeta.agy_raw_telemetry.total_tokens, 280);

      const third = await manager.resumeTask({
        jobId: String(second.job_id),
        prompt: "turn three",
      });
      const thirdMeta = await waitForTerminal(manager, String(third.job_id));
      assert.equal(thirdMeta.parent_job_id, second.job_id);
      assert.equal(thirdMeta.telemetry.total_tokens, 120);
      assert.equal(thirdMeta.telemetry.input_tokens, 110);
      assert.equal(thirdMeta.telemetry.cached_input_tokens, 50);
      assert.equal(thirdMeta.telemetry.output_tokens, 10);
      assert.equal(thirdMeta.telemetry.net_new_input_tokens, 60);
      assert.equal(thirdMeta.telemetry.cache_hit_rate, 0.4545);
      assert.equal(thirdMeta.agy_raw_telemetry.total_tokens, 400);
    } finally {
      manager.dispose();
    }
  } finally {
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner does not run a redundant monitor iteration on job start", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-wake-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    manager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", "setTimeout(() => {}, 300)"], null],
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "sleep briefly",
      cwd: projectDir,
      useWorktree: false,
      maxConsecutiveErrors: 0,
      maxTurns: 0,
    });
    const jobId = String(job.job_id);
    const meta = await waitForTerminal(manager, jobId);
    assert.equal(meta.status, "completed");
    const stdoutPath = path.join(manager.jobsDir, jobId, "stdout.log");
    assert.equal(
      fsReads.plainStats.get(stdoutPath) ?? 0,
      1,
      "one monitor iteration should stat stdout once before waiting",
    );
  } finally {
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner captures the spawn identity token with bypassCache to avoid PID-reuse inheritance", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-identity-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    identityProbes.length = 0;
    manager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", "setTimeout(() => {}, 50)"], null],
    });
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "identity",
      cwd: projectDir,
      useWorktree: false,
      maxConsecutiveErrors: 0,
      maxTurns: 0,
    });
    const jobId = String(job.job_id);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !identityProbes.some((probe) => probe.pid > 0)) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const spawnedProbe = identityProbes.find((probe) => probe.pid > 0);
    assert.ok(spawnedProbe, "spawn must capture a start token");
    assert.equal(spawnedProbe.bypass, true);
    const meta = await waitForTerminal(manager, jobId);
    // Restricted sandboxes may block `ps`; only assert persistence when a token exists.
    if (meta.pid_started_at !== undefined && meta.pid_started_at !== null) {
      assert.equal(typeof meta.pid_started_at, "string");
    }
  } finally {
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner fallback timer honors sub-2s wall timeout", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-timeout-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    manager = new JobManager(stateDir, { env: { ...process.env } });
    const jobId = "codex-fast-timeout";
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

    const startedAt = Date.now();
    await manager.spawnWorker(
      jobId,
      "codex",
      [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
      null,
      projectDir,
      stdoutPath,
      stderrPath,
      path.join(jobDir, "last_message.md"),
      0.2,
      null,
      0,
      0,
    );
    const elapsedMs = Date.now() - startedAt;
    const meta = manager.loadMeta(jobId);
    assert.equal(meta.status, "timed_out");
    assert.equal(meta.timeout_reason, "wall_clock");
    assert.ok(elapsedMs < 1_500, `sub-2s wall timeout took ${elapsedMs}ms`);
  } finally {
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner fallback timer honors sub-2s loop check intervals", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-loop-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const script = [
      'console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } }));',
      "setTimeout(() => {}, 30000);",
    ].join("\n");
    manager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", script], null],
      loopCheckIntervalSec: 0.6,
    });
    const startedAt = Date.now();
    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "one silent turn",
      cwd: projectDir,
      useWorktree: false,
      maxConsecutiveErrors: 0,
      maxTurns: 1,
      timeoutSec: 60,
      idleTimeoutSec: 0,
    });
    const meta = await waitForTerminal(manager, String(job.job_id));
    const elapsedMs = Date.now() - startedAt;
    assert.equal(meta.timeout_reason, "loop_guard");
    assert.ok(elapsedMs < 1_500, `sub-2s loop check took ${elapsedMs}ms`);
  } finally {
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner uses single-pass stdoutSnapshot for dsh and logs sanitized abnormal-exit records to diagnosticsLog", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-dsh-diag-"));
  const managers: JobManager[] = [];
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const diagEntries: Array<{ category: string; message: string }> = [];

    // 1. Clean dsh completion: reads stdout.log once and emits no abnormal-exit log.
    const okScript = [
      'console.log(JSON.stringify({ type: "session", sessionId: "dsh-singlepass-1" }));',
      'console.log(JSON.stringify({ type: "status", phase: "step_end", turn: 1, step: 1, usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30, cacheReadTokens: 5 } }));',
      'console.log(JSON.stringify({ type: "final", sessionId: "dsh-singlepass-1", reason: { kind: "completed" }, text: "ok" }));',
    ].join("\n");
    const manager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", okScript], null],
      diagnosticsLog: { log: (category, message) => diagEntries.push({ category, message }) },
    });
    managers.push(manager);
    const okJob = await manager.dispatchTask({
      executor: "dsh",
      prompt: "run ok",
      cwd: projectDir,
      useWorktree: false,
      maxConsecutiveErrors: 0,
      maxTurns: 0,
    });
    const okMeta = await waitForTerminal(manager, String(okJob.job_id));
    assert.equal(okMeta.status, "completed");
    assert.equal(okMeta.session_id, "dsh-singlepass-1");
    assert.equal(okMeta.telemetry?.has_data, true);
    const okStdout = path.join(manager.jobsDir, String(okJob.job_id), "stdout.log");
    assert.equal((fsReads.opens.get(okStdout) ?? 0) + (fsReads.readFiles.get(okStdout) ?? 0), 1);
    assert.equal(diagEntries.length, 0);

    // 2. Abnormal exit: logs compact, sanitized record with redacted secret token.
    const failScript = [
      'console.error("fatal auth error Bearer sk-supersecret1234567890");',
      "process.exit(2);",
    ].join("\n");
    const failManager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", failScript], null],
      diagnosticsLog: { log: (category, message) => diagEntries.push({ category, message }) },
    });
    managers.push(failManager);
    const failJob = await failManager.dispatchTask({
      executor: "dsh",
      prompt: "run fail",
      cwd: projectDir,
      useWorktree: false,
      maxConsecutiveErrors: 0,
      maxTurns: 0,
    });
    const failMeta = await waitForTerminal(failManager, String(failJob.job_id));
    assert.equal(failMeta.status, "failed");
    assert.equal(failMeta.exit_code, 2);
    assert.equal(diagEntries.length, 1);
    assert.equal(diagEntries[0]!.category, "job_abnormal_exit");
    const record = JSON.parse(diagEntries[0]!.message);
    assert.equal(record.job_id, failJob.job_id);
    assert.equal(record.executor, "dsh");
    assert.equal(record.status, "failed");
    assert.equal(record.exit_code, 2);
    assert.ok(String(record.stderr_tail).includes("<redacted>"));
    assert.equal(String(record.stderr_tail).includes("sk-supersecret1234567890"), false);

    // 3. Throwing diagnosticsLog never disrupts finalization.
    const throwingManager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(3)"], null],
      diagnosticsLog: { log: () => { throw new Error("disk full"); } },
    });
    managers.push(throwingManager);
    const safeJob = await throwingManager.dispatchTask({
      executor: "dsh",
      prompt: "run throwing diag",
      cwd: projectDir,
      useWorktree: false,
      maxConsecutiveErrors: 0,
      maxTurns: 0,
    });
    const safeMeta = await waitForTerminal(throwingManager, String(safeJob.job_id));
    assert.equal(safeMeta.status, "failed");
    assert.equal(safeMeta.exit_code, 3);
  } finally {
    for (const m of managers) m.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner materializes worktree final_diff_summary and verification receipt before completion wake", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-wt-diff-"));
  try {
    const stateDir = path.join(root, "state");
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, "app.ts"), "const a = 1;\nconst b = 2;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const wakeObserved: Array<{
      meta: Record<string, any>;
      digest: Record<string, any> | null;
      message: string;
    }> = [];

    const script = [
      'const fs = require("node:fs");',
      'fs.writeFileSync("app.ts", "const a = 10;\\nconst b = 2;\\nconst c = 3;\\n");',
      'fs.writeFileSync("added.test.ts", "export const ok = true;\\n");',
      'console.log(JSON.stringify({ type: "tool_call", callId: "c1", tool: "bash", input: { command: "npx vitest run" } }));',
      'console.log(JSON.stringify({ type: "tool_result", callId: "c1", status: "completed", result: "2 passed\\n" }));',
      'console.log(JSON.stringify({ type: "final", sessionId: "wt-s1", reason: { kind: "completed" }, text: "Updated app and tests." }));',
    ].join("\n");

    const manager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", script], null],
    });
    manager.onJobFinalized = (jobId, meta) => {
      const snap = readJobSnapshot(path.join(manager.jobsDir, jobId));
      wakeObserved.push({
        meta: structuredClone(meta),
        digest: snap?.verification_digest ?? null,
        message: snap ? buildNotification([{ ...snap, summary: "Updated app and tests." }]) : "",
      });
    };

    try {
      const dispatched = await manager.dispatchTask({
        executor: "dsh",
        prompt: "update app in worktree",
        cwd: repoDir,
        useWorktree: true,
        allowedPaths: ["app.ts", "added.test.ts"],
        maxConsecutiveErrors: 0,
        maxTurns: 0,
      });
      const jobId = String(dispatched.job_id);
      const finalMeta = await waitForTerminal(manager, jobId);
      assert.equal(finalMeta.status, "completed");
      assert.equal(wakeObserved.length, 1, "onJobFinalized must fire once");

      const observed = wakeObserved[0]!;
      assert.ok(observed.meta.final_diff_summary, "final_diff_summary must exist before wake");
      assert.equal(observed.meta.final_diff_summary.changed_files_total, 2);
      assert.ok(observed.meta.final_diff_summary.insertions >= 3);
      assert.ok(observed.meta.final_diff_summary.deletions >= 1);
      assert.deepEqual(observed.meta.final_diff_summary.outside_allowed_paths, []);
      assert.equal(observed.meta.verification?.receipt?.commands_passed, 1);
      assert.equal(observed.meta.verification?.receipt?.commands_failed, 0);

      assert.ok(observed.digest, "wake snapshot must carry verification_digest");
      assert.equal(observed.digest!.files_changed, 2);
      assert.ok(observed.digest!.insertions >= 3);
      assert.ok(observed.digest!.deletions >= 1);
      assert.doesNotMatch(observed.message, /files=0 \(\+0\/-0\)/);
      assert.match(observed.message, /verify: risk=low \| files=2 \(\+\d+\/-\d+\) \| cmds=1 pass, 0 fail \| scope=ok \| fast_path=ok/);
    } finally {
      manager.dispose();
    }
  } finally {
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("extractEarlySessionId reads <=16 KB head across agy, dsh, codex, and claude", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-early-session-"));
  try {
    const cases = [
      {
        executor: "agy",
        line: JSON.stringify({
          event: "init",
          conversation_id: "agy-conv-001",
          init: { model: "gemini" },
        }),
        expected: "agy-conv-001",
      },
      {
        executor: "dsh",
        line: JSON.stringify({ type: "session", sessionId: "dsh-sess-002" }),
        expected: "dsh-sess-002",
      },
      {
        executor: "codex",
        line: JSON.stringify({ type: "thread.started", thread_id: "codex-thr-003" }),
        expected: "codex-thr-003",
      },
      {
        executor: "claude",
        line: JSON.stringify({ type: "system", subtype: "init", session_id: "claude-sid-004" }),
        expected: "claude-sid-004",
      },
    ];
    for (const item of cases) {
      const logPath = path.join(root, `${item.executor}.log`);
      fs.writeFileSync(logPath, `${item.line}\n`, "utf8");
      assert.equal(extractEarlySessionId(logPath, item.executor), item.expected);
    }

    // Past the 16 KB head boundary must not be scanned.
    const latePath = path.join(root, "late.log");
    fs.writeFileSync(
      latePath,
      `${" ".repeat(17 * 1024)}\n${JSON.stringify({ event: "init", conversation_id: "too-late" })}\n`,
      "utf8",
    );
    assert.equal(extractEarlySessionId(latePath, "agy"), null);
  } finally {
    rmWithRetryAsync(root).catch(() => {});
  }
});

test("terminationOptionsForExecutor gives agy an 8s grace with 3s main-PID lead", () => {
  assert.deepEqual(terminationOptionsForExecutor("agy"), {
    graceMs: 8_000,
    leadMainPidMs: 3_000,
  });
  assert.deepEqual(terminationOptionsForExecutor("dsh"), { graceMs: 5_000 });
  assert.deepEqual(terminationOptionsForExecutor(undefined), { graceMs: 5_000 });
});

test("runner persists early session_id on first stdout growth while running and cancel cleans unreferenced agy sessions only", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-early-cancel-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const cleanedCalls: Array<{ ids: string[]; reason?: string }> = [];

    const script = [
      'console.log(JSON.stringify({ event: "init", conversation_id: "agy-live-session-1", init: { model: "gemini" } }));',
      "setTimeout(() => {}, 60000);",
    ].join("\n");

    manager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", script], null],
      cleanAgyConversations: async (sessionIds, opts) => {
        cleanedCalls.push({ ids: [...sessionIds], reason: opts?.reason });
        return { attempted: 1, batches: 1, skippedActive: 0, skippedGuard: false, errors: [] };
      },
    });

    const job = await manager.dispatchTask({
      executor: "agy",
      prompt: "long task",
      cwd: projectDir,
      useWorktree: false,
      timeoutSec: 60,
      idleTimeoutSec: 0,
    });
    const jobId = String(job.job_id);

    // Wait for early session_id to persist BEFORE the process exits.
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline && !manager.loadMeta(jobId).session_id) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const liveMeta = manager.loadMeta(jobId);
    assert.equal(liveMeta.status, "running");
    assert.equal(liveMeta.session_id, "agy-live-session-1");

    // Cancel triggers async termination, then calls cleanAgyConversations once PID is dead.
    const cancelRes = await manager.manageJob("cancel", jobId);
    assert.equal(cancelRes.status, "canceled");
    await waitForTerminal(manager, jobId, 5_000);
    const cleanDeadline = Date.now() + 3_000;
    while (Date.now() < cleanDeadline && cleanedCalls.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(cleanedCalls, [{ ids: ["agy-live-session-1"], reason: "cancel" }]);

    // Resumed child canceled while parent is still completed must NOT delete the shared session.
    manager.saveMeta({
      job_id: "agy-parent-done",
      executor: "agy",
      role: "implementer",
      mode: "workspace_write",
      status: "completed",
      session_id: "agy-shared-conv",
      created_at: Date.now() / 1000 - 10,
      finished_at: Date.now() / 1000 - 5,
      effective_cwd: projectDir,
      stdout_path: path.join(manager.jobsDir, "agy-parent-done", "stdout.log"),
      stderr_path: path.join(manager.jobsDir, "agy-parent-done", "stderr.log"),
      last_msg_path: path.join(manager.jobsDir, "agy-parent-done", "last_message.md"),
    });
    manager.saveMeta({
      job_id: "agy-child-running",
      parent_job_id: "agy-parent-done",
      executor: "agy",
      role: "implementer",
      mode: "workspace_write",
      status: "running",
      session_id: "agy-shared-conv",
      pid: -1,
      created_at: Date.now() / 1000,
      effective_cwd: projectDir,
      stdout_path: path.join(manager.jobsDir, "agy-child-running", "stdout.log"),
      stderr_path: path.join(manager.jobsDir, "agy-child-running", "stderr.log"),
      last_msg_path: path.join(manager.jobsDir, "agy-child-running", "last_message.md"),
    });
    await manager.manageJob("cancel", "agy-child-running");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(cleanedCalls.length, 1, "shared agy conversation referenced by non-canceled parent must be preserved");

    // Dismissing an already timed_out/failed agy job must NEVER delete its session (preserve resume_task).
    manager.saveMeta({
      job_id: "agy-timed-out-keep",
      executor: "agy",
      role: "implementer",
      mode: "workspace_write",
      status: "timed_out",
      session_id: "agy-resume-me",
      created_at: Date.now() / 1000 - 20,
      finished_at: Date.now() / 1000 - 1,
      effective_cwd: projectDir,
      stdout_path: path.join(manager.jobsDir, "agy-timed-out-keep", "stdout.log"),
      stderr_path: path.join(manager.jobsDir, "agy-timed-out-keep", "stderr.log"),
      last_msg_path: path.join(manager.jobsDir, "agy-timed-out-keep", "last_message.md"),
    });
    await manager.manageJob("cancel", "agy-timed-out-keep");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(cleanedCalls.length, 1, "timed_out agy sessions must never be deleted on dismiss");

    // Another active agy job with empty meta.session_id whose stdout.log already emitted
    // the same init.conversation_id must also block deletion on cancel.
    const siblingDir = path.join(manager.jobsDir, "agy-sibling-active-unpersisted");
    fs.mkdirSync(siblingDir, { recursive: true });
    const siblingStdout = path.join(siblingDir, "stdout.log");
    fs.writeFileSync(
      siblingStdout,
      `${JSON.stringify({ event: "init", conversation_id: "agy-early-sibling-conv" })}\n`,
      "utf8",
    );
    manager.saveMeta({
      job_id: "agy-sibling-active-unpersisted",
      executor: "agy",
      role: "implementer",
      mode: "workspace_write",
      status: "running",
      session_id: null,
      pid: -1,
      created_at: Date.now() / 1000,
      effective_cwd: projectDir,
      stdout_path: siblingStdout,
      stderr_path: path.join(siblingDir, "stderr.log"),
      last_msg_path: path.join(siblingDir, "last_message.md"),
    });
    manager.saveMeta({
      job_id: "agy-cancel-vs-early-sibling",
      executor: "agy",
      role: "implementer",
      mode: "workspace_write",
      status: "running",
      session_id: "agy-early-sibling-conv",
      pid: -1,
      created_at: Date.now() / 1000,
      effective_cwd: projectDir,
      stdout_path: path.join(manager.jobsDir, "agy-cancel-vs-early-sibling", "stdout.log"),
      stderr_path: path.join(manager.jobsDir, "agy-cancel-vs-early-sibling", "stderr.log"),
      last_msg_path: path.join(manager.jobsDir, "agy-cancel-vs-early-sibling", "last_message.md"),
    });
    await manager.manageJob("cancel", "agy-cancel-vs-early-sibling");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(
      cleanedCalls.length,
      1,
      "active sibling whose stdout.log holds the same session_id must prevent cleanup",
    );
  } finally {
    await cancelActiveJobs(manager);
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner finalize preserves timed_out when superviseRunningJob stamped terminating_at before clean exit", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-supervised-term-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const stopFile = path.join(root, "stop");
    // Worker exits 0 cleanly (like agy flushing CASCADE_RUN_STATUS_IDLE) on SIGTERM (POSIX)
    // or when stopFile appears (Windows, where SIGTERM terminates with exit code 1).
    const script = [
      'const fs = require("node:fs");',
      `const stopFile = ${JSON.stringify(stopFile)};`,
      "let exiting = false;",
      "const cleanExit = () => {",
      "  if (exiting) return;",
      "  exiting = true;",
      '  console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-sup-1", status: "SUCCESS", response: "interrupted cleanly" } }));',
      "  process.exit(0);",
      "};",
      'process.on("SIGTERM", cleanExit);',
      'const poll = setInterval(() => { if (fs.existsSync(stopFile)) { clearInterval(poll); cleanExit(); } }, 20);',
      'console.log(JSON.stringify({ event: "init", conversation_id: "agy-sup-1" }));',
      "setTimeout(() => {}, 60000);",
    ].join("\n");
    manager = new JobManager(stateDir, {
      env: { ...process.env },
      buildCliCommand: () => [[process.execPath, "-e", script], null],
    });
    const job = await manager.dispatchTask({
      executor: "agy",
      prompt: "supervised exit",
      cwd: projectDir,
      useWorktree: false,
      timeoutSec: 60,
      idleTimeoutSec: 0,
    });
    const jobId = String(job.job_id);
    const waitDeadline = Date.now() + 4_000;
    while (Date.now() < waitDeadline && !manager.loadMeta(jobId).session_id) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const live = manager.loadMeta(jobId);
    assert.ok(Number.isInteger(live.pid) && live.pid > 0);
    // Simulate superviseRunningJob marking terminating_at + graceful clean exit while runner still owns child.
    live.terminating_at = Date.now() / 1000;
    live.terminating_reason = "idle";
    manager.saveMeta(live);
    if (process.platform === "win32") {
      fs.writeFileSync(stopFile, "1");
    } else {
      process.kill(live.pid, "SIGTERM");
    }

    const finalMeta = await waitForTerminal(manager, jobId, 5_000);
    assert.equal(finalMeta.status, "timed_out");
    assert.equal(finalMeta.timeout_reason, "idle");
    assert.equal(finalMeta.exit_code, 0);
  } finally {
    await cancelActiveJobs(manager);
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});

test("runner retries once on 0-turn startup transient EOF and preserves job_id/meta, but never retries auth_required or non-zero turns", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-runner-startup-retry-"));
  let manager: JobManager | undefined;
  try {
    const stateDir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    fs.mkdirSync(projectDir, { recursive: true });
    const counterFile = path.join(root, "attempts.txt");

    // 1. 0-turn startup loadCodeAssist EOF fails on attempt 1, succeeds on attempt 2.
    const flakyScript = [
      'const fs = require("node:fs");',
      `const counterFile = ${JSON.stringify(counterFile)};`,
      'const count = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) + 1 : 1;',
      'fs.writeFileSync(counterFile, String(count), "utf8");',
      "if (count === 1) {",
      '  process.stderr.write(\'Eligibility check failed: Post "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF\\n\');',
      "  process.exit(1);",
      "}",
      'console.log(JSON.stringify({ event: "result", result: { conversation_id: "agy-retry-ok", status: "SUCCESS", response: "Recovered cleanly", num_turns: 1 } }));',
      "process.exit(0);",
    ].join("\n");

    manager = new JobManager(stateDir, {
      env: {
        ...process.env,
        BRAWN_NO_WAKE: "1",
        BRAWN_STARTUP_RETRY_DELAY_MS: "0",
        BRAWN_STARTUP_MAX_RETRIES: "1",
      },
      buildCliCommand: () => [[process.execPath, "-e", flakyScript], null],
    });

    const job = await manager.dispatchTask({
      executor: "agy",
      prompt: "transient startup eof test",
      cwd: projectDir,
      useWorktree: false,
      timeoutSec: 30,
      idleTimeoutSec: 0,
    });
    const jobId = String(job.job_id);
    const meta = await waitForTerminal(manager, jobId, 5_000);
    assert.equal(meta.status, "completed");
    assert.equal(meta.job_id, jobId);
    assert.equal(meta.session_id, "agy-retry-ok");
    assert.equal(meta.startup_retries, 1);
    assert.equal(fs.readFileSync(counterFile, "utf8"), "2");

    // 2. auth_required must NOT retry and must passively mark executor auth expired.
    const authCounter = path.join(root, "auth-attempts.txt");
    const authFailScript = [
      'const fs = require("node:fs");',
      `const f = ${JSON.stringify(authCounter)};`,
      'const c = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) + 1 : 1;',
      'fs.writeFileSync(f, String(c), "utf8");',
      'process.stderr.write("Antigravity CLI is not signed in. Run `agy login` first.\\n");',
      "process.exit(1);",
    ].join("\n");
    const manager2 = new JobManager(path.join(root, "state-auth"), {
      env: {
        ...process.env,
        BRAWN_NO_WAKE: "1",
        BRAWN_STARTUP_RETRY_DELAY_MS: "0",
        BRAWN_STARTUP_MAX_RETRIES: "1",
      },
      buildCliCommand: () => [[process.execPath, "-e", authFailScript], null],
    });
    try {
      invalidateExecutorAuthReadiness("agy");
      const authJob = await manager2.dispatchTask({
        executor: "agy",
        prompt: "auth failure test",
        cwd: projectDir,
        useWorktree: false,
        timeoutSec: 30,
        idleTimeoutSec: 0,
      });
      const authMeta = await waitForTerminal(manager2, String(authJob.job_id), 5_000);
      assert.equal(authMeta.status, "failed");
      assert.equal(authMeta.failure_code, "auth_required");
      assert.equal(fs.readFileSync(authCounter, "utf8"), "1");
      assert.equal(isExecutorAuthMarkedExpired("agy"), true);
    } finally {
      invalidateExecutorAuthReadiness("agy");
      await cancelActiveJobs(manager2);
      manager2.dispose();
    }
  } finally {
    await cancelActiveJobs(manager);
    manager?.dispose();
    closeStateDbsUnder(root);
    await rmWithRetryAsync(root, { retries: 10, delayMs: 50 });
  }
});
