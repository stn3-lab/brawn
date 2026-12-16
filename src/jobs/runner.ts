// Subprocess lifecycle: spawn, the 1s monitor loop, 15s output heartbeat,
// 10s loop guard, wall/idle timeout termination, and finalize persistence.

import * as fs from "node:fs";
import * as path from "node:path";

import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";

import * as git_ops from "./git_ops";
import { getIncrementalDiffSummaryAsync } from "./git_ops_async";
import { inferOutcomeFromLog, logQuietSec } from "../telemetry/outcome";
import * as stream_parser from "../telemetry/stream_parser";
import * as telemetry from "../telemetry/telemetry";
import {
  PRIVATE_FILE_MODE,
  isPidAlive,
  resolveSpawnCommand,
  terminateProcessGroup as terminatePidGroup,
} from "../shared/utils";
import {
  IDLE_POLL_INTERVAL_SEC,
  LOOP_CHECK_INTERVAL_SEC,
  ORPHAN_LOG_SETTLE_SEC,
  OUTPUT_HEARTBEAT_INTERVAL_SEC,
  type Dict,
  type DoneEvent,
  type JobManagerHost,
} from "./types";
import { delayMs, fileSize, isDict, isoNow, toReturnCode } from "./helpers";
import { workspaceBaselineTree } from "./store";
import { getExecutorAdapter, missingExecutorMessage } from "./executors/registry";
import type { ExecutorAdapter } from "./executors/types";

export function createDoneEvent(host: JobManagerHost, jobId: string): DoneEvent {
  let resolveFn!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  const event: DoneEvent = { promise, resolve: resolveFn, done: false };
  host.doneEvents.set(jobId, event);
  return event;
}

export function completeDone(host: JobManagerHost, jobId: string): void {
  const event = host.doneEvents.get(jobId);
  if (event && !event.done) {
    event.done = true;
    event.resolve();
  }
}

export function persistOutputHeartbeat(host: JobManagerHost, jobId: string): void {
  let latest: Dict;
  try {
    latest = host.loadMeta(jobId);
  } catch {
    return;
  }
  const stamp = isoNow(host.clock());
  latest.last_output_at = stamp;
  latest.heartbeat_at = stamp;
  try {
    host._save_meta(latest);
  } catch {
    // best effort
  }
}

/**
 * Reconcile a `running` meta whose pid is gone.
 *
 * A worker can exit a moment before `finalize` runs, so the log is asked for
 * a verdict and only decided once it has stopped changing.
 */
export function reconcileLiveness(host: JobManagerHost, meta: Dict): Dict {
  if (!isDict(meta) || meta.status !== "running") {
    return meta;
  }
  const jobId = meta.job_id;
  if (!jobId || host.procs.has(jobId) || host.finalizing.has(jobId)) {
    return meta;
  }
  const pid = meta.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    return meta;
  }
  if (isPidAlive(pid)) {
    return meta;
  }

  let latest: Dict;
  try {
    latest = host.loadMeta(jobId);
  } catch {
    latest = { ...meta };
  }
  if (latest.status !== "running") {
    return latest;
  }
  if (host.procs.has(jobId) || host.finalizing.has(jobId)) {
    return latest;
  }
  // The pid being gone is not proof of a crash: the worker can exit a moment
  // before `finalize` runs, and a stale `CLOCK_SKEW`-free exit would otherwise
  // be reported as `interrupted`. Ask the log first, and only decide once it
  // has stopped changing.
  const quietSec = logQuietSec(path.join(host.jobsDir, jobId), host.clock());
  if (quietSec !== null && quietSec < ORPHAN_LOG_SETTLE_SEC) {
    return latest;
  }
  const inferred = inferOutcomeFromLog(
    path.join(host.jobsDir, jobId),
    typeof latest.executor === "string" ? latest.executor : null,
    { persistSummary: !host.readOnly },
  );
  latest.status = "interrupted";
  if (inferred) {
    latest.status = inferred.status;
    latest.exit_code = inferred.exitCode;
  }
  if (!latest.finished_at) {
    latest.finished_at = host.clock();
  }
  if (!host.readOnly) {
    try {
      host._save_meta(latest);
    } catch {
      // best effort
    }
  }
  return latest;
}


export async function terminateProcessGroup(child: ChildProcess): Promise<void> {
  if (!child.pid || child.pid <= 0) {
    return;
  }
  await terminatePidGroup(child.pid);
}

export async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      break;
    }
    await delayMs(50);
  }
  return toReturnCode(child.exitCode, child.signalCode);
}

export async function spawnWorker(
  host: JobManagerHost,
  jobId: string,
  executor: string,
  cmd: string[],
  stdinText: string | null,
  effectiveCwd: string,
  stdoutPath: string,
  stderrPath: string,
  lastMsgPath: string,
  timeoutSec: number,
  idleTimeoutSec: number | null,
  maxConsecutiveErrors: number,
  maxTurns: number,
  adapterOverride: ExecutorAdapter | null = null,
): Promise<void> {
  const adapter = adapterOverride ?? getExecutorAdapter(executor);
  let outFd: number;
  let errFd: number;
  try {
    outFd = fs.openSync(stdoutPath, "w", PRIVATE_FILE_MODE);
    errFd = fs.openSync(stderrPath, "w", PRIVATE_FILE_MODE);
    try {
      fs.fchmodSync(outFd, PRIVATE_FILE_MODE);
      fs.fchmodSync(errFd, PRIVATE_FILE_MODE);
    } catch {
      // Windows ignores POSIX modes; the open mode already handled creation.
    }
  } catch {
    // Cannot even open logs: record a failed meta and bail.
    try {
      const meta = host.loadMeta(jobId);
      meta.status = "failed";
      meta.exit_code = 1;
      meta.finished_at = host.clock();
      host._save_meta(meta);
        } catch {
      // ignore
    }
    completeDone(host, jobId);
    return;
  }

  let exitCode = 1;
  let timedOut = false;
  let timeoutReason: string | null = null;
  let loopWarningReason: string | null = null;
  let preflightFailureReason: string | null = null;
  let child: ChildProcess | null = null;

  try {
    const spawnEnv = adapter ? adapter.buildEnvironment(host.childEnv()) : host.childEnv();
    let skipSpawn = false;
    if (adapter?.beforeSpawn) {
      try {
        await adapter.beforeSpawn({
          cmd,
          env: spawnEnv,
          cwd: effectiveCwd,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        preflightFailureReason = message;
        try {
          fs.writeSync(errFd, Buffer.from(`${message}\n`, "utf8"));
        } catch {
          // ignore
        }
        exitCode = 1;
        skipSpawn = true;
      }
      if (!skipSpawn) {
        try {
          if (host.loadMeta(jobId).status === "canceled") {
            skipSpawn = true;
          }
        } catch {
          // ignore
        }
      }
    }

    const spawnResult = skipSpawn
      ? null
      : await new Promise<
      { ok: true; child: ChildProcess } | { ok: false; error: NodeJS.ErrnoException }
    >((resolve) => {
      let settled = false;
      let childProcess: ChildProcess;
      try {
        const invocation = resolveSpawnCommand(
          cmd[0],
          cmd.slice(1),
          process.platform,
          spawnEnv,
        );
        childProcess = spawn(invocation.command, invocation.args, {
          cwd: effectiveCwd,
          env: spawnEnv,
          stdio: [stdinText !== null ? "pipe" : "ignore", outFd, errFd],
          detached: process.platform !== "win32",
          windowsHide: true,
          shell: false,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        });
      } catch (error) {
        resolve({ ok: false, error: error as NodeJS.ErrnoException });
        return;
      }
      childProcess.once("spawn", () => {
        if (!settled) {
          settled = true;
          resolve({ ok: true, child: childProcess });
        }
      });
      childProcess.once("error", (error) => {
        if (!settled) {
          settled = true;
          resolve({ ok: false, error: error as NodeJS.ErrnoException });
        }
      });
    });

    if (spawnResult === null) {
      // Pre-flight aborted the spawn or the job was canceled before launch.
    } else if (!spawnResult.ok) {
      const message = spawnResult.error.code === "ENOENT"
        ? (adapter ? adapter.missingMessage() : missingExecutorMessage(executor))
        : `Runner error: ${spawnResult.error.message}`;
      try {
        fs.writeSync(errFd, Buffer.from(`${message}\n`, "utf8"));
      } catch {
        // ignore
      }
      exitCode = spawnResult.error.code === "ENOENT" ? 127 : 1;
    } else {
      child = spawnResult.child;
      const pid = child.pid ?? -1;

      // Cancel-while-spawning race guard: cancel may have landed before the
      // process became visible.
      let shouldCancel = false;
      try {
        const latest = host.loadMeta(jobId);
        latest.pid = pid;
        host._save_meta(latest);
        shouldCancel = latest.status === "canceled";
      } catch {
        // ignore
      }
      host.procs.set(jobId, child);
      if (shouldCancel) {
        void terminateProcessGroup(child);
      }

      if (stdinText !== null && child.stdin) {
        child.stdin.on("error", () => {
          // BrokenPipe equivalent: cancellation can close stdin first.
        });
        try {
          child.stdin.write(stdinText, "utf8");
          child.stdin.end();
        } catch {
          // ignore
        }
      }

      let exitInfo: { code: number | null; signal: string | null } | null = null;
      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      child.once("exit", (code, signal) => {
        exitInfo = { code, signal };
        resolveExit();
      });
      if (child.exitCode !== null || child.signalCode !== null) {
        exitInfo = { code: child.exitCode, signal: child.signalCode };
        resolveExit();
      }

      const startedAt = host.clock();
      let lastGrowthAt = startedAt;
      let stdoutSize = fileSize(stdoutPath);
      let stderrSize = fileSize(stderrPath);
      let lastHeartbeatSaved = 0.0;
      let lastLoopCheck = 0.0;
      let signature: { size: number; mtimeNs: bigint } | null = null;
      const loopCheckIntervalSec =
        typeof host.loopCheckIntervalSec === "number" &&
        Number.isFinite(host.loopCheckIntervalSec) &&
        host.loopCheckIntervalSec > 0
          ? host.loopCheckIntervalSec
          : LOOP_CHECK_INTERVAL_SEC;
      const pollIntervalMs = Math.max(
        10,
        Math.round(Math.min(IDLE_POLL_INTERVAL_SEC, loopCheckIntervalSec) * 1000),
      );

      while (true) {
        if (exitInfo) {
          exitCode = toReturnCode(exitInfo.code, exitInfo.signal);
          break;
        }

        const now = host.clock();
        const currentStdoutSize = fileSize(stdoutPath);
        const currentStderrSize = fileSize(stderrPath);
        if (currentStdoutSize !== stdoutSize || currentStderrSize !== stderrSize) {
          stdoutSize = currentStdoutSize;
          stderrSize = currentStderrSize;
          lastGrowthAt = now;
          if (now - lastHeartbeatSaved >= OUTPUT_HEARTBEAT_INTERVAL_SEC) {
            persistOutputHeartbeat(host, jobId);
            lastHeartbeatSaved = now;
          }
        }

        if (now - startedAt >= timeoutSec) {
          timedOut = true;
          timeoutReason = "wall_clock";
          break;
        }
        if (idleTimeoutSec !== null && now - lastGrowthAt >= idleTimeoutSec) {
          timedOut = true;
          timeoutReason = "idle";
          break;
        }

        if ((maxConsecutiveErrors > 0 || maxTurns > 0) && now - lastLoopCheck >= loopCheckIntervalSec) {
          lastLoopCheck = now;
          let currentSignature: { size: number; mtimeNs: bigint } | null = signature;
          try {
            const stat = fs.statSync(stdoutPath, { bigint: true });
            currentSignature = { size: Number(stat.size), mtimeNs: stat.mtimeNs };
          } catch {
            currentSignature = signature;
          }
          if (
            currentSignature !== null &&
            (signature === null ||
              currentSignature.size !== signature.size ||
              currentSignature.mtimeNs !== signature.mtimeNs)
          ) {
            signature = currentSignature;
            const loopTelemetry = telemetry.readTelemetry(stdoutPath, executor);
            const consecutive = Math.trunc(Number(loopTelemetry.consecutive_errors || 0));
            const turns = Math.trunc(Number(loopTelemetry.turns || 0));
            if (maxConsecutiveErrors > 0 && consecutive >= maxConsecutiveErrors) {
              timeoutReason = "loop_guard";
              loopWarningReason =
                `循环熔断：连续工具错误 ${consecutive} 次，达到上限 ` +
                `${maxConsecutiveErrors} (loop guard: consecutive_errors=` +
                `${consecutive}, max=${maxConsecutiveErrors})`;
            } else if (maxTurns > 0 && turns >= maxTurns) {
              timeoutReason = "loop_guard";
              loopWarningReason =
                `循环熔断：轮次 ${turns} 达到上限 ${maxTurns} ` +
                `(loop guard: turns=${turns}, max=${maxTurns})`;
            }
          }
          if (timeoutReason === "loop_guard") {
            timedOut = true;
            break;
          }
        }

        await Promise.race([delayMs(pollIntervalMs), exitPromise]);
      }

      if (timedOut) {
        await terminateProcessGroup(child);
        exitCode = await waitForExit(child, 5000);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      fs.writeSync(errFd, Buffer.from(`Runner error: ${message}\n`, "utf8"));
    } catch {
      // ignore
    }
    exitCode = 1;
  } finally {
    try {
      fs.closeSync(outFd);
    } catch {
      // ignore
    }
    try {
      fs.closeSync(errFd);
    } catch {
      // ignore
    }
  }

  host.finalizing.add(jobId);

  let parsedSessionId: string | null = null;
  let adapterFailed = false;
  let adapterFailureReason: string | null = null;
  try {
    if (fs.existsSync(stdoutPath)) {
      if (adapter !== null) {
        const result = adapter.extractResult(stdoutPath, lastMsgPath);
        parsedSessionId = result.sessionId;
        adapterFailed = result.failed === true;
        adapterFailureReason = result.failureReason ?? null;
      }
    }
  } catch {
    parsedSessionId = null;
  }

  let meta: Dict | null;
  try {
    meta = host.loadMeta(jobId);
  } catch {
    meta = null;
  }
  if (meta === null) {
    host.procs.delete(jobId);
    host.finalizing.delete(jobId);
    completeDone(host, jobId);
    return;
  }

  const finishedAt = host.clock();
  if (meta.status === "canceled") {
    meta.exit_code = exitCode;
    meta.finished_at = finishedAt;
  } else {
    meta.exit_code = exitCode;
    meta.finished_at = finishedAt;
    if (timedOut) {
      meta.status = "timed_out";
      meta.timeout_reason = timeoutReason ?? "wall_clock";
      if (timeoutReason === "loop_guard") {
        meta.status = "failed";
        meta.loop_health = "tripped";
        meta.loop_warning_reason = loopWarningReason;
      }
    } else if (exitCode === 0) {
      // An executor can exit 0 while its own stream reports a semantic failure
      // (failed/denied final). Trust the terminal event over the shell code.
      if (adapterFailed) {
        meta.status = "failed";
        // Generic wording: the adapter reported a semantic failure with no
        // specific reason. `dsh` keeps its established wire value.
        meta.failure_reason = adapterFailureReason ?? `${executor}_semantic_failure`;
      } else {
        meta.status = "completed";
      }
    } else {
      meta.status = "failed";
      if (preflightFailureReason) {
        meta.failure_reason = preflightFailureReason;
      } else if (adapterFailureReason) {
        meta.failure_reason = adapterFailureReason;
      }
    }
  }

  // The job just left "running"; any diff cached while it was live is stale.
  try {
    const effectiveCwdValue =
      typeof meta.effective_cwd === "string" ? meta.effective_cwd : "";
    if (effectiveCwdValue) {
      git_ops.invalidateDiffCache(effectiveCwdValue);
    }
    const originalCwdValue =
      typeof meta.original_cwd === "string" ? meta.original_cwd : "";
    if (originalCwdValue && originalCwdValue !== effectiveCwdValue) {
      git_ops.invalidateDiffCache(originalCwdValue);
    }
  } catch {
    // Cache invalidation is best effort; never block finalization.
  }

  if (parsedSessionId) {
    meta.session_id = parsedSessionId;
  }

  if (!meta.resolved_model) {
    let discoveredModel =
      stream_parser.normalizeModelName(meta.model ?? null) ??
      stream_parser.extractModel(stdoutPath, executor);
    if (!discoveredModel && executor === "agy") {
      discoveredModel = stream_parser.extractAgyTranscriptModel(
        typeof meta.session_id === "string" ? meta.session_id : null,
        {
          antigravityDirs: host.appDataDir ? [host.appDataDir] : undefined,
          env: host.environment(),
        },
      );
    }
    if (!discoveredModel && executor === "dsh") {
      discoveredModel = stream_parser.extractDshProfileModel({
        jobDir: path.dirname(stdoutPath),
        env: host.childEnv(),
      });
    }
    if (discoveredModel) {
      meta.resolved_model = discoveredModel;
    }
  }

  const analysis = telemetry.analyzeStdout(stdoutPath, executor);
  const tele = analysis.telemetry;
  meta.telemetry = tele;
  if (meta.loop_health !== "tripped") {
    const [health, reason] = telemetry.evaluateLoopHealth(tele, {
      status: meta.status,
      timeoutReason: meta.timeout_reason,
      persisted: null,
    });
    meta.loop_health = health;
    meta.loop_warning_reason = reason;
  } else if (!meta.loop_warning_reason) {
    meta.loop_warning_reason = loopWarningReason;
  }

  // Freeze the real task-only diff against the pre-dispatch baseline. Doing
  // it before the final meta write means every later poll reads the same
  // numbers even if the user keeps editing the workspace.
  const baselineTree = workspaceBaselineTree(meta);
  if (baselineTree !== null) {
    try {
      const effectiveCwdValue =
        typeof meta.effective_cwd === "string" ? meta.effective_cwd : "";
      const finalDiff = effectiveCwdValue
        ? await getIncrementalDiffSummaryAsync(effectiveCwdValue, baselineTree)
        : null;
      if (finalDiff !== null) {
        meta.final_diff_summary = {
          is_git_repo: true,
          baseline_tree: finalDiff.baseline_tree,
          end_tree: finalDiff.end_tree,
          changed_files: finalDiff.changed_files,
          changed_files_total: finalDiff.changed_files_total,
          changed_file_stats: finalDiff.changed_file_stats,
          insertions: finalDiff.insertions,
          deletions: finalDiff.deletions,
          diff_stat: finalDiff.diff_stat,
          captured_at: finishedAt,
        };
      }
    } catch {
      // A diff snapshot failure must never prevent the job from finalizing.
    }
  }

  try {
    host._save_meta(meta);
  } catch {
    // best effort
  }
  host.procs.delete(jobId);
  host.finalizing.delete(jobId);
  completeDone(host, jobId);
}
