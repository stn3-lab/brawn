// Subprocess lifecycle: spawn, the 1s monitor loop, 15s output heartbeat,
// 10s loop guard, wall/idle timeout termination, and finalize persistence.

import * as fs from "node:fs";
import * as path from "node:path";

import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";

import * as git_ops from "./git_ops";
import {
  inferOutcomeDetailsFromLog,
  logQuietSec,
  resolveTerminationFailureReason,
} from "../telemetry/outcome";
import {
  MODEL_SCAN_BYTES,
  extractAgyTranscriptModel,
  extractDshProfileModel,
  extractModel,
  normalizeModelName,
} from "../telemetry/parsers/model";
import { extractExecutedCommands } from "../telemetry/parsers/commands";
import {
  EARLY_SESSION_SCAN_BYTES,
  extractEarlySessionId,
} from "../telemetry/parsers/session";
import { seedSnapshotCache } from "../telemetry/parsers/tracker";
import * as telemetry from "../telemetry/telemetry";
import { buildVerificationReceipt } from "../telemetry/verification";
import {
  captureProcessStartToken,
  verifyProcessIdentity,
} from "../shared/process_identity";
import {
  PRIVATE_FILE_MODE,
  roundHalfEven,
  readBoundedTail,
  resolveSpawnCommand,
  terminateProcessGroup as terminatePidGroup,
} from "../shared/utils";
import {
  appendDiagnosticRecord,
  scrubDiagnosticLine,
} from "../daemon/diagnostics_log";
import {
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
import {
  invalidateExecutorAuthReadiness,
  isExecutorAuthMarkedExpired,
  markExecutorAuthExpired,
} from "./executors/auth_readiness";
import { classifyFailureCode, failureCodeFor } from "./text";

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

interface StdoutSnapshot {
  telemetryText: string;
  modelHead: string;
  modelTail: string | null;
  fullText: string | null;
  size: number;
  mtimeNs: bigint;
}

function readAll(fd: number, buffer: Buffer, position: number): number {
  let offset = 0;
  while (offset < buffer.length) {
    const read = fs.readSync(fd, buffer, offset, buffer.length - offset, position + offset);
    if (read <= 0) break;
    offset += read;
  }
  return offset;
}

function readStdoutSnapshot(stdoutPath: string, executor: string): StdoutSnapshot | null {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(stdoutPath, { bigint: true });
    if (!stat.isFile()) return null;
    const size = Number(stat.size);
    const scanTail = executor === "agy" || executor === "dsh";
    if (size === 0) {
      return { telemetryText: "", modelHead: "", modelTail: null, fullText: "", size: 0, mtimeNs: stat.mtimeNs };
    }
    fd = fs.openSync(stdoutPath, "r");
    if (size <= telemetry.MAX_SCAN_BYTES) {
      const buffer = Buffer.allocUnsafe(size);
      const read = readAll(fd, buffer, 0);
      const bytes = buffer.subarray(0, read);
      const text = bytes.toString("utf8");
      return {
        telemetryText: text,
        modelHead: bytes.subarray(0, Math.min(read, MODEL_SCAN_BYTES)).toString("utf8"),
        modelTail:
          scanTail && read > MODEL_SCAN_BYTES
            ? bytes.subarray(read - MODEL_SCAN_BYTES).toString("utf8")
            : null,
        fullText: text,
        size,
        mtimeNs: stat.mtimeNs,
      };
    }
    const headBuffer = Buffer.allocUnsafe(Math.min(MODEL_SCAN_BYTES, size));
    const headRead = readAll(fd, headBuffer, 0);
    const tailStart = Math.max(0, size - telemetry.MAX_SCAN_BYTES);
    const tailBuffer = Buffer.allocUnsafe(size - tailStart);
    const tailRead = readAll(fd, tailBuffer, tailStart);
    const tailBytes = tailBuffer.subarray(0, tailRead);
    return {
      telemetryText: tailBytes.toString("utf8"),
      modelHead: headBuffer.subarray(0, headRead).toString("utf8"),
      modelTail: scanTail
        ? tailBytes.subarray(Math.max(0, tailRead - MODEL_SCAN_BYTES)).toString("utf8")
        : null,
      fullText: null,
      size,
      mtimeNs: stat.mtimeNs,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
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
    host.saveMeta(latest);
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
  const identity = verifyProcessIdentity(
    pid,
    typeof meta.pid_started_at === "string" ? meta.pid_started_at : null,
  );
  if (identity === "match" || identity === "unknown") {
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
  const executor = typeof latest.executor === "string" ? latest.executor : null;
  const stdoutLogPath = path.join(host.jobsDir, jobId, "stdout.log");
  if (!(typeof latest.session_id === "string" && latest.session_id.trim())) {
    const backfilledSession = extractEarlySessionId(stdoutLogPath, executor);
    if (backfilledSession) {
      latest.session_id = backfilledSession;
    }
  }
  const terminatingAt = Number(latest.terminating_at);
  if (Number.isFinite(terminatingAt) && terminatingAt > 0) {
    latest.status = "timed_out";
    latest.timeout_reason =
      typeof latest.terminating_reason === "string" && latest.terminating_reason.trim()
        ? latest.terminating_reason.trim()
        : latest.timeout_reason ?? "wall_clock";
    if (!latest.finished_at) {
      latest.finished_at = host.clock();
    }
    if (!host.readOnly) {
      try {
        host.saveMeta(latest);
      } catch {
        // best effort
      }
    }
    return latest;
  }
  const inferred = inferOutcomeDetailsFromLog(
    path.join(host.jobsDir, jobId),
    executor,
    { persistSummary: !host.readOnly },
  );
  const orphanReason = identity === "mismatch" ? "worker_pid_reused" : "worker_exited";
  latest.status = "interrupted";
  if (inferred) {
    latest.status = inferred.status;
    latest.exit_code = inferred.exitCode;
    if (inferred.status === "interrupted" && identity === "mismatch") {
      latest.timeout_reason = latest.timeout_reason ?? "worker_pid_reused";
    }
  } else if (identity === "mismatch") {
    latest.timeout_reason = latest.timeout_reason ?? "worker_pid_reused";
  }
  const failureReason = resolveTerminationFailureReason({
    status: String(latest.status),
    existingReason: latest.failure_reason,
    inferredReason: inferred?.failureReason ?? null,
    timeoutReason:
      typeof latest.timeout_reason === "string" && latest.timeout_reason
        ? latest.timeout_reason
        : inferred === null
          ? orphanReason
          : null,
    executor,
  });
  if (failureReason) {
    latest.failure_reason = failureReason;
  }
  if (!latest.finished_at) {
    latest.finished_at = host.clock();
  }
  if (!host.readOnly) {
    try {
      host.saveMeta(latest);
    } catch {
      // best effort
    }
  }
  return latest;
}


/** Per-executor process-group termination grace timing. */
export function terminationOptionsForExecutor(executor?: string | null): {
  graceMs: number;
  leadMainPidMs?: number;
} {
  if (typeof executor === "string" && executor.trim().toLowerCase() === "agy") {
    return { graceMs: 8_000, leadMainPidMs: 3_000 };
  }
  return { graceMs: 5_000 };
}

export async function terminateProcessGroup(
  child: ChildProcess,
  executor?: string | null,
): Promise<void> {
  if (!child.pid || child.pid <= 0) {
    return;
  }
  const opts = terminationOptionsForExecutor(executor);
  await terminatePidGroup(
    child.pid,
    opts.graceMs,
    opts.leadMainPidMs ? { leadMainPidMs: opts.leadMainPidMs } : undefined,
  );
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Process already gone or handle closed.
    }
  }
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

const DEFAULT_FATAL_ERROR_GRACE_SEC = 15;
const FATAL_ERROR_SCAN_BYTES = 256 * 1024;
const DEFAULT_STARTUP_RETRY_DELAY_MS = 2_000;
const DEFAULT_STARTUP_MAX_RETRIES = 1;
const MAX_STARTUP_RETRIES_CAP = 5;

function startupRetryConfig(env: Record<string, string | undefined>): {
  maxRetries: number;
  delayMs: number;
} {
  let maxRetries = DEFAULT_STARTUP_MAX_RETRIES;
  const rawMax = env.BRAWN_STARTUP_MAX_RETRIES;
  if (typeof rawMax === "string" && rawMax.trim() !== "") {
    const parsed = Number(rawMax.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      maxRetries = Math.min(MAX_STARTUP_RETRIES_CAP, Math.trunc(parsed));
    }
  }
  let retryDelayMs = DEFAULT_STARTUP_RETRY_DELAY_MS;
  const rawDelay = env.BRAWN_STARTUP_RETRY_DELAY_MS;
  if (typeof rawDelay === "string" && rawDelay.trim() !== "") {
    const parsed = Number(rawDelay.trim());
    if (Number.isFinite(parsed) && parsed >= 0) {
      retryDelayMs = Math.trunc(parsed);
    }
  }
  return { maxRetries, delayMs: retryDelayMs };
}

async function hasZeroTouchedFilesForRetry(meta: Dict): Promise<boolean> {
  const baselineTree = workspaceBaselineTree(meta);
  const effectiveCwd = typeof meta.effective_cwd === "string" ? meta.effective_cwd : "";
  const worktreeMeta =
    isDict(meta.worktree) && Object.keys(meta.worktree).length > 0 ? meta.worktree : null;
  const worktreeRoot =
    worktreeMeta &&
    typeof worktreeMeta.worktree_root === "string" &&
    worktreeMeta.worktree_root
      ? worktreeMeta.worktree_root
      : "";
  const worktreeBaseCommit =
    worktreeMeta &&
    typeof worktreeMeta.base_commit === "string" &&
    worktreeMeta.base_commit
      ? worktreeMeta.base_commit
      : null;

  try {
    if (baselineTree !== null && effectiveCwd) {
      const diff = await git_ops.getIncrementalDiffSummary(effectiveCwd, baselineTree, false, 10);
      if (diff !== null) {
        return diff.changed_files.length === 0 && diff.changed_files_total === 0;
      }
    }
    if (worktreeRoot && fs.existsSync(worktreeRoot)) {
      const diff = await git_ops.getDiffSummary(worktreeRoot, false, 10, 0, worktreeBaseCommit);
      if (diff !== null && diff.is_git_repo === true) {
        const files = Array.isArray(diff.changed_files) ? diff.changed_files : [];
        const total =
          typeof diff.changed_files_total === "number" ? diff.changed_files_total : files.length;
        return files.length === 0 && total === 0;
      }
    }
  } catch {
    if (String(meta.mode ?? "").trim().toLowerCase() === "workspace_write") {
      return false;
    }
  }
  return true;
}

function fatalErrorGraceSec(env: Record<string, string | undefined>): number {
  const raw = env.BRAWN_FATAL_ERROR_GRACE_SEC;
  if (typeof raw !== "string" || !raw.trim()) {
    return DEFAULT_FATAL_ERROR_GRACE_SEC;
  }
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_FATAL_ERROR_GRACE_SEC;
}

/**
 * Return the newest complete JSONL event from a bounded stdout tail. A
 * trailing partial write falls back to the previous complete line.
 */
export function newestStdoutEvent(stdoutText: string): Dict | null {
  const lines = stdoutText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isDict(parsed)) return parsed;
    } catch {
      // A partial trailing write falls through to the previous complete line.
    }
  }
  return null;
}

function fatalStreamErrorMessage(event: Dict): string | null {
  if (event.type !== "error") return null;
  if (event.fatal === false) return null;
  const message =
    typeof event.message === "string"
      ? event.message
      : isDict(event.error) && typeof event.error.message === "string"
        ? event.error.message
        : "";
  const trimmed = message.trim();
  return trimmed ? trimmed : null;
}

const AGY_DELTA_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_creation_tokens",
  "output_tokens",
  "net_new_input_tokens",
  "total_tokens",
] as const;

function nonNegativeNumber(value: unknown): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : 0;
}

function loadImmediateParentTelemetry(host: JobManagerHost, meta: Dict): Dict | null {
  const parentId =
    typeof meta.parent_job_id === "string" ? meta.parent_job_id.trim() : "";
  if (!parentId) {
    return null;
  }
  try {
    const parent = host.loadMeta(parentId);
    if (isDict(parent.agy_raw_telemetry)) {
      return parent.agy_raw_telemetry;
    }
    return isDict(parent.telemetry) ? parent.telemetry : null;
  } catch {
    return null;
  }
}

/**
 * `agy --conversation` reports cumulative session usage. Persist the raw
 * counters for the next hop, then expose only this hop's delta.
 */
export function applyAgyResumeTelemetryDelta(
  meta: Dict,
  raw: Dict,
  parentRaw: Dict | null,
): Dict {
  meta.agy_raw_telemetry = { ...raw };
  meta.telemetry = raw;
  if (
    parentRaw === null ||
    nonNegativeNumber(raw.total_tokens) < nonNegativeNumber(parentRaw.total_tokens)
  ) {
    return meta;
  }

  const delta: Dict = { ...raw };
  for (const field of AGY_DELTA_FIELDS) {
    delta[field] = Math.max(
      0,
      nonNegativeNumber(raw[field]) - nonNegativeNumber(parentRaw[field]),
    );
  }
  const rawCost = raw.cost_usd;
  const parentCost = parentRaw.cost_usd;
  if (typeof rawCost === "number" && Number.isFinite(rawCost)) {
    delta.cost_usd =
      typeof parentCost === "number" && Number.isFinite(parentCost)
        ? roundHalfEven(Math.max(0, rawCost - parentCost), 6)
        : rawCost;
  }
  const input = nonNegativeNumber(delta.input_tokens);
  delta.cache_hit_rate =
    input > 0 ? roundHalfEven(nonNegativeNumber(delta.cached_input_tokens) / input, 4) : null;
  meta.telemetry = delta;
  return meta;
}

/**
 * Only the newest complete top-level `type: "error"` event counts. Tool
 * results that merely contain `status: "error"` are excluded, and any newer
 * status/tool_call/final event clears the condition.
 */
function terminalFatalStreamError(stdoutPath: string): string | null {
  const text = readBoundedTail(stdoutPath, FATAL_ERROR_SCAN_BYTES);
  if (!text) return null;
  return fatalStreamErrorMessage(newestStdoutEvent(text) ?? {});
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
  const { maxRetries: startupMaxRetries, delayMs: startupRetryDelayMs } = startupRetryConfig(
    host.environment(),
  );

  let exitCode = 1;
  let timedOut = false;
  let timeoutReason: string | null = null;
  let loopWarningReason: string | null = null;
  let preflightFailureReason: string | null = null;
  let diagnosticFatalError: string | null = null;
  let startupRetries = 0;
  let precomputedStdoutSnapshot: StdoutSnapshot | null | undefined = undefined;
  let precomputedExtractResult:
    | { sessionId: string | null; failed: boolean; failureReason: string | null }
    | undefined = undefined;

  for (let attempt = 0; attempt <= startupMaxRetries; attempt += 1) {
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
        host.saveMeta(meta);
      } catch {
        // ignore
      }
      completeDone(host, jobId);
      return;
    }

    exitCode = 1;
    timedOut = false;
    timeoutReason = null;
    loopWarningReason = null;
    preflightFailureReason = null;
    diagnosticFatalError = null;
    let child: ChildProcess | null = null;
    let closeOutputWatchers: (() => void) | null = null;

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
      // A just-spawned PID may reuse a token cached for a previous process.
      const pidStartedAt = pid > 0 ? captureProcessStartToken(pid, { bypassCache: true }) : null;

      // Cancel-while-spawning race guard: cancel may have landed before the
      // process became visible.
      let shouldCancel = false;
      let earlySessionPersisted = false;
      try {
        const latest = host.loadMeta(jobId);
        latest.pid = pid;
        if (pidStartedAt) {
          latest.pid_started_at = pidStartedAt;
        }
        host.saveMeta(latest);
        shouldCancel = latest.status === "canceled";
        earlySessionPersisted =
          typeof latest.session_id === "string" && latest.session_id.trim().length > 0;
      } catch {
        // ignore
      }
      host.procs.set(jobId, child);
      if (shouldCancel) {
        void terminateProcessGroup(child, executor);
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
      let resolveWake: (() => void) | null = null;
      let wakeRequested = false;
      const notify = (): void => {
        wakeRequested = true;
        const resolve = resolveWake;
        if (resolve) {
          resolveWake = null;
          resolve();
        }
      };
      const waitForWake = (): Promise<void> =>
        new Promise((resolve) => {
          if (wakeRequested) {
            wakeRequested = false;
            resolve();
          } else {
            resolveWake = resolve;
          }
        });
      child.once("exit", (code, signal) => {
        exitInfo = { code, signal };
        notify();
      });
      if (child.exitCode !== null || child.signalCode !== null) {
        exitInfo = { code: child.exitCode, signal: child.signalCode };
      }

      const startedAt = host.clock();
      let lastGrowthAt = startedAt;
      let stdoutSize = 0;
      let stderrSize = 0;
      let lastHeartbeatSaved = 0.0;
      let lastLoopCheck = 0.0;
      let fatalErrorAt: number | null = null;
      const fatalGraceSec = fatalErrorGraceSec(host.environment());
      let fatalGraceTimer: NodeJS.Timeout | null = null;
      const clearFatalGraceTimer = (): void => {
        if (fatalGraceTimer !== null) {
          clearTimeout(fatalGraceTimer);
          fatalGraceTimer = null;
        }
      };
      let signature: { size: number; mtimeNs: bigint } | null = null;
      const loopCheckIntervalSec =
        typeof host.loopCheckIntervalSec === "number" &&
        Number.isFinite(host.loopCheckIntervalSec) &&
        host.loopCheckIntervalSec > 0
          ? host.loopCheckIntervalSec
          : LOOP_CHECK_INTERVAL_SEC;
      const watchers: fs.FSWatcher[] = [];
      const watchLog = (logPath: string): void => {
        try {
          const watcher = fs.watch(logPath, { persistent: false }, () => notify());
          watcher.on("error", () => {
            // The fallback safety timer keeps liveness checks running.
          });
          watchers.push(watcher);
        } catch {
          // Missing/unwatchable logs rely on the fallback timer.
        }
      };
      watchLog(stdoutPath);
      watchLog(stderrPath);
      const fallbackIntervalMs = Math.min(
        2_000,
        Math.max(
          10,
          Math.round(
            Math.min(loopCheckIntervalSec, timeoutSec, idleTimeoutSec ?? Infinity) * 1000,
          ),
        ),
      );
      const fallbackTimer = setInterval(notify, fallbackIntervalMs);
      fallbackTimer.unref?.();
      closeOutputWatchers = () => {
        clearInterval(fallbackTimer);
        clearFatalGraceTimer();
        for (const watcher of watchers) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
        }
      };

      while (true) {
        if (exitInfo) {
          exitCode = toReturnCode(exitInfo.code, exitInfo.signal);
          break;
        }

        const now = host.clock();
        const currentStdoutSize = fileSize(stdoutPath);
        const currentStderrSize = fileSize(stderrPath);
        const stdoutGrew = currentStdoutSize !== stdoutSize;
        if (currentStdoutSize !== stdoutSize || currentStderrSize !== stderrSize) {
          stdoutSize = currentStdoutSize;
          stderrSize = currentStderrSize;
          lastGrowthAt = now;
          if (stdoutGrew) {
            if (!earlySessionPersisted) {
              const earlySessionId = extractEarlySessionId(stdoutPath, executor);
              if (earlySessionId) {
                try {
                  const latest = host.loadMeta(jobId);
                  if (!(typeof latest.session_id === "string" && latest.session_id.trim())) {
                    latest.session_id = earlySessionId;
                    host.saveMeta(latest);
                  }
                } catch {
                  // best effort
                }
                earlySessionPersisted = true;
              } else if (currentStdoutSize >= EARLY_SESSION_SCAN_BYTES) {
                earlySessionPersisted = true;
              }
            }
            const fatalMessage = terminalFatalStreamError(stdoutPath);
            if (fatalMessage) {
              if (fatalErrorAt === null) {
                fatalErrorAt = now;
              }
              diagnosticFatalError = fatalMessage;
            } else {
              fatalErrorAt = null;
              diagnosticFatalError = null;
            }
          }
          if (now - lastHeartbeatSaved >= OUTPUT_HEARTBEAT_INTERVAL_SEC) {
            persistOutputHeartbeat(host, jobId);
            lastHeartbeatSaved = now;
          }
        }

        if (fatalErrorAt !== null) {
          if (now - fatalErrorAt >= fatalGraceSec) {
            timedOut = true;
            timeoutReason = "fatal_stream_error";
            break;
          }
          if (fatalGraceTimer === null) {
            const remainingMs = Math.max(
              10,
              Math.ceil((fatalErrorAt + fatalGraceSec - now) * 1000),
            );
            fatalGraceTimer = setTimeout(() => {
              fatalGraceTimer = null;
              notify();
            }, remainingMs);
            fatalGraceTimer.unref?.();
          }
        } else {
          clearFatalGraceTimer();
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

        await waitForWake();
      }

      closeOutputWatchers?.();
      closeOutputWatchers = null;
      if (timedOut) {
        await terminateProcessGroup(child, executor);
        exitCode = await waitForExit(child, 5000);
        if (timeoutReason === "fatal_stream_error") {
          exitCode = 1;
        }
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
      closeOutputWatchers?.();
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

    // Bounded startup retry on 0-turn / 0-touched-file transient network/EOF failures
    // (e.g. AGY `loadCodeAssist: EOF`). Hold `finalizing` across the async check and
    // backoff sleep so `reconcileLiveness` cannot race to mark the job `interrupted`.
    if (
      attempt < startupMaxRetries &&
      !timedOut &&
      !preflightFailureReason &&
      child !== null
    ) {
      host.finalizing.add(jobId);
      host.procs.delete(jobId);
      let latestMeta: Dict | null = null;
      try {
        latestMeta = host.loadMeta(jobId);
      } catch {
        latestMeta = null;
      }
      const canceledOrTerminating =
        latestMeta === null ||
        latestMeta.status === "canceled" ||
        (Number.isFinite(Number(latestMeta.terminating_at)) && Number(latestMeta.terminating_at) > 0);
      if (!canceledOrTerminating && latestMeta !== null) {
        const attemptSnapshot = fs.existsSync(stdoutPath)
          ? readStdoutSnapshot(stdoutPath, executor)
          : null;
        precomputedStdoutSnapshot = attemptSnapshot;
        let peekReason: string | null = null;
        let attemptFailed = exitCode !== 0;
        if (!attemptFailed && adapter !== null && attemptSnapshot !== null) {
          try {
            if (attemptSnapshot.fullText !== null) {
              seedSnapshotCache(
                stdoutPath,
                attemptSnapshot.fullText,
                {
                  size: attemptSnapshot.size,
                  mtimeNs: attemptSnapshot.mtimeNs,
                },
                executor,
              );
            }
            const peek = adapter.extractResult(
              stdoutPath,
              lastMsgPath,
              attemptSnapshot.fullText ?? undefined,
            );
            precomputedExtractResult = {
              sessionId: peek.sessionId,
              failed: peek.failed === true,
              failureReason: peek.failureReason ?? null,
            };
            if (peek.failed === true) {
              attemptFailed = true;
              peekReason = peek.failureReason ?? null;
            }
          } catch {
            // ignore peek errors
          }
        }
        if (attemptFailed) {
          const stderrTail = readBoundedTail(stderrPath, 4096);
          const stdoutTail =
            attemptSnapshot !== null
              ? attemptSnapshot.telemetryText.slice(-4096)
              : "";
          const combinedFailure = [peekReason, stderrTail, stdoutTail].filter(Boolean).join("\n");
          if (classifyFailureCode("failed", "", "", combinedFailure) === "network_error") {
            const attemptTele =
              attemptSnapshot === null
                ? telemetry.analyzeStdout(stdoutPath, executor).telemetry
                : telemetry.analyzeStdout(stdoutPath, executor, attemptSnapshot.telemetryText).telemetry;
            const turns = Math.trunc(Number(attemptTele.turns || 0));
            const toolCalls = Math.trunc(Number(attemptTele.tool_calls || 0));
            if (turns === 0 && toolCalls === 0 && (await hasZeroTouchedFilesForRetry(latestMeta))) {
              startupRetries += 1;
              precomputedStdoutSnapshot = undefined;
              precomputedExtractResult = undefined;
              try {
                latestMeta.startup_retries = startupRetries;
                host.saveMeta(latestMeta);
              } catch {
                // best effort
              }
              try {
                fs.rmSync(lastMsgPath, { force: true });
              } catch {
                // ignore
              }
              if (startupRetryDelayMs > 0) {
                await delayMs(startupRetryDelayMs);
              }
              try {
                const afterSleep = host.loadMeta(jobId);
                if (
                  afterSleep.status === "canceled" ||
                  (Number.isFinite(Number(afterSleep.terminating_at)) &&
                    Number(afterSleep.terminating_at) > 0)
                ) {
                  break;
                }
              } catch {
                break;
              }
              host.finalizing.delete(jobId);
              continue;
            }
          }
        }
      }
    }
    break;
  }

  host.finalizing.add(jobId);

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

  // Freeze the real task-only diff against the pre-dispatch baseline while
  // log analysis runs in parallel. For worktree or workspace_write jobs
  // without a baseline tree, capture the git diff before terminal wake so
  // `final_diff_summary` and `verification.receipt` are materialized first.
  const baselineTree = workspaceBaselineTree(meta);
  const effectiveCwdForDiff =
    typeof meta.effective_cwd === "string" ? meta.effective_cwd : "";
  const worktreeMeta =
    isDict(meta.worktree) && Object.keys(meta.worktree).length > 0 ? meta.worktree : null;
  const worktreeRoot =
    worktreeMeta &&
    typeof worktreeMeta.worktree_root === "string" &&
    worktreeMeta.worktree_root
      ? worktreeMeta.worktree_root
      : "";
  const worktreeBaseCommit =
    worktreeMeta &&
    typeof worktreeMeta.base_commit === "string" &&
    worktreeMeta.base_commit
      ? worktreeMeta.base_commit
      : null;
  const needsMaterializedDiff =
    worktreeMeta !== null || meta.mode === "workspace_write";
  const diffCwdForWorktree =
    worktreeRoot && fs.existsSync(worktreeRoot) ? worktreeRoot : effectiveCwdForDiff;

  const finalDiffPromise: Promise<git_ops.IncrementalDiffSummary | null> =
    baselineTree !== null && effectiveCwdForDiff
      ? git_ops
          .getIncrementalDiffSummary(effectiveCwdForDiff, baselineTree, true, 500)
          .catch(() => null)
      : Promise.resolve(null);
  const supervisedTerminating =
    Number.isFinite(Number(meta.terminating_at)) && Number(meta.terminating_at) > 0;
  const likelyCompleted =
    meta.status !== "canceled" && !timedOut && !supervisedTerminating && exitCode === 0;
  const worktreeDiffPromise: Promise<Dict | null> =
    baselineTree === null &&
    likelyCompleted &&
    needsMaterializedDiff &&
    diffCwdForWorktree &&
    fs.existsSync(diffCwdForWorktree)
      ? git_ops
          .getDiffSummary(diffCwdForWorktree, true, 500, 0, worktreeBaseCommit)
          .catch(() => null)
      : Promise.resolve(null);

  const stdoutSnapshot =
    precomputedStdoutSnapshot !== undefined
      ? precomputedStdoutSnapshot
      : fs.existsSync(stdoutPath)
        ? readStdoutSnapshot(stdoutPath, executor)
        : null;
  let parsedSessionId: string | null = precomputedExtractResult?.sessionId ?? null;
  let adapterFailed = precomputedExtractResult?.failed ?? false;
  let adapterFailureReason: string | null = precomputedExtractResult?.failureReason ?? null;
  if (precomputedExtractResult === undefined) {
    try {
      if (fs.existsSync(stdoutPath)) {
        if (adapter !== null) {
          if (stdoutSnapshot !== null && stdoutSnapshot.fullText !== null) {
            seedSnapshotCache(
              stdoutPath,
              stdoutSnapshot.fullText,
              {
                size: stdoutSnapshot.size,
                mtimeNs: stdoutSnapshot.mtimeNs,
              },
              executor,
            );
          }
          const result = adapter.extractResult(
            stdoutPath,
            lastMsgPath,
            stdoutSnapshot?.fullText ?? undefined,
          );
          parsedSessionId = result.sessionId;
          adapterFailed = result.failed === true;
          adapterFailureReason = result.failureReason ?? null;
        }
      }
    } catch {
      parsedSessionId = null;
    }
  }

  const finishedAt = host.clock();
  if (meta.status === "canceled") {
    meta.exit_code = exitCode;
    meta.finished_at = finishedAt;
  } else {
    meta.exit_code = exitCode;
    meta.finished_at = finishedAt;
    if (timedOut) {
      if (timeoutReason === "fatal_stream_error") {
        meta.status = "failed";
        meta.timeout_reason = "fatal_stream_error";
        meta.failure_reason =
          adapterFailureReason ??
          diagnosticFatalError ??
          "Executor stream reported a terminal fatal error and stopped.";
      } else {
        meta.status = "timed_out";
        meta.timeout_reason = timeoutReason ?? "wall_clock";
      }
      if (timeoutReason === "loop_guard") {
        meta.status = "failed";
        meta.loop_health = "tripped";
        meta.loop_warning_reason = loopWarningReason;
      }
    } else if (supervisedTerminating) {
      meta.status = "timed_out";
      meta.timeout_reason =
        (typeof meta.terminating_reason === "string" && meta.terminating_reason.trim()) ||
        meta.timeout_reason ||
        "wall_clock";
    } else if (exitCode === 0) {
      // An executor can exit 0 while its own stream reports a semantic failure
      // (failed/denied final). Trust the terminal event over the shell code.
      if (adapterFailed) {
        const inferred =
          executor === "agy"
            ? inferOutcomeDetailsFromLog(path.dirname(stdoutPath), executor, { persistSummary: false })
            : null;
        const inferredInterrupted = inferred?.status === "interrupted";
        meta.status = inferredInterrupted ? "interrupted" : "failed";
        // Generic wording: the adapter reported a semantic failure with no
        // specific reason. `dsh` keeps its established wire value.
        const nextFailureReason =
          adapterFailureReason ??
          (inferredInterrupted
            ? resolveTerminationFailureReason({
                status: "interrupted",
                existingReason: meta.failure_reason,
                inferredReason: inferred?.failureReason ?? null,
                executor,
              })
            : `${executor}_semantic_failure`);
        if (nextFailureReason) {
          meta.failure_reason = nextFailureReason;
        }
      } else {
        meta.status = "completed";
      }
    } else {
      const inferred =
        !preflightFailureReason && executor === "agy"
          ? inferOutcomeDetailsFromLog(path.dirname(stdoutPath), executor, { persistSummary: false })
          : null;
      const inferredInterrupted = inferred?.status === "interrupted";
      meta.status = inferredInterrupted ? "interrupted" : "failed";
      if (preflightFailureReason) {
        meta.failure_reason = preflightFailureReason;
      } else if (adapterFailureReason) {
        meta.failure_reason = adapterFailureReason;
      } else if (inferredInterrupted) {
        const reason = resolveTerminationFailureReason({
          status: "interrupted",
          existingReason: meta.failure_reason,
          inferredReason: inferred?.failureReason ?? null,
          executor,
        });
        if (reason) {
          meta.failure_reason = reason;
        }
      }
    }
  }

  if (parsedSessionId) {
    meta.session_id = parsedSessionId;
  }

  if (!meta.resolved_model) {
    let discoveredModel =
      normalizeModelName(meta.model ?? null) ??
      extractModel(
        stdoutPath,
        executor,
        stdoutSnapshot === null
          ? undefined
          : {
              head: stdoutSnapshot.modelHead,
              tail: stdoutSnapshot.modelTail,
              fileSize: stdoutSnapshot.size,
            },
      );
    if (!discoveredModel && executor === "agy") {
      discoveredModel = extractAgyTranscriptModel(
        typeof meta.session_id === "string" ? meta.session_id : null,
        {
          antigravityDirs: host.appDataDir ? [host.appDataDir] : undefined,
          env: host.environment(),
        },
      );
    }
    if (!discoveredModel && executor === "dsh") {
      discoveredModel = extractDshProfileModel({
        jobDir: path.dirname(stdoutPath),
        env: host.childEnv(),
      });
    }
    if (discoveredModel) {
      meta.resolved_model = discoveredModel;
    }
  }

  const analysis =
    stdoutSnapshot === null
      ? telemetry.analyzeStdout(stdoutPath, executor)
      : telemetry.analyzeStdout(stdoutPath, executor, stdoutSnapshot.telemetryText);
  const tele = analysis.telemetry;
  if (executor === "agy") {
    applyAgyResumeTelemetryDelta(meta, tele, loadImmediateParentTelemetry(host, meta));
  } else {
    meta.telemetry = tele;
  }
  const effectiveTele = isDict(meta.telemetry) ? meta.telemetry : tele;
  if (meta.loop_health !== "tripped") {
    const [health, reason] = telemetry.evaluateLoopHealth(effectiveTele, {
      status: meta.status,
      timeoutReason: meta.timeout_reason,
      persisted: null,
    });
    meta.loop_health = health;
    meta.loop_warning_reason = reason;
  } else if (!meta.loop_warning_reason) {
    meta.loop_warning_reason = loopWarningReason;
  }

  try {
    const finalDiff = await finalDiffPromise;
    const worktreeDiff =
      finalDiff === null && meta.status === "completed"
        ? await worktreeDiffPromise
        : null;
    const rawDiff: Dict | null =
      finalDiff !== null
        ? finalDiff
        : worktreeDiff !== null && worktreeDiff.is_git_repo === true
          ? worktreeDiff
          : null;

    if (rawDiff !== null) {
      const stats = Array.isArray(rawDiff.changed_file_stats)
        ? rawDiff.changed_file_stats
        : [];
      const changedFilesRaw = Array.isArray(rawDiff.changed_files)
        ? rawDiff.changed_files.map(String)
        : [];
      const allChangedFiles = Array.from(
        new Set([
          ...stats
            .map((entry: unknown) => (isDict(entry) ? String(entry.path ?? "") : ""))
            .filter(Boolean),
          ...changedFilesRaw.filter(Boolean),
        ]),
      );
      const changedFilesTotal =
        typeof rawDiff.changed_files_total === "number" &&
        Number.isFinite(rawDiff.changed_files_total)
          ? Math.max(allChangedFiles.length, Math.trunc(rawDiff.changed_files_total))
          : allChangedFiles.length;
      const diffStat = typeof rawDiff.diff_stat === "string" ? rawDiff.diff_stat : "";
      const allowedPaths = Array.isArray(meta.allowed_paths)
        ? meta.allowed_paths.filter(
            (p: unknown): p is string => typeof p === "string" && p.trim().length > 0,
          )
        : null;
      const diffScope = telemetry.buildDiffScope(
        allChangedFiles,
        changedFilesTotal,
        diffStat,
        allowedPaths,
      );
      let statInsertions = 0;
      let statDeletions = 0;
      if (typeof rawDiff.insertions === "number" && Number.isFinite(rawDiff.insertions)) {
        statInsertions = Math.max(0, Math.trunc(rawDiff.insertions));
      } else {
        for (const entry of stats) {
          if (isDict(entry)) {
            statInsertions += Math.max(0, Math.trunc(Number(entry.additions) || 0));
          }
        }
      }
      if (typeof rawDiff.deletions === "number" && Number.isFinite(rawDiff.deletions)) {
        statDeletions = Math.max(0, Math.trunc(rawDiff.deletions));
      } else {
        for (const entry of stats) {
          if (isDict(entry)) {
            statDeletions += Math.max(0, Math.trunc(Number(entry.deletions) || 0));
          }
        }
      }
      diffScope.insertions = Math.max(diffScope.insertions, statInsertions);
      diffScope.deletions = Math.max(diffScope.deletions, statDeletions);

      meta.final_diff_summary = {
        is_git_repo: true,
        ...(typeof rawDiff.baseline_tree === "string"
          ? { baseline_tree: rawDiff.baseline_tree }
          : {}),
        ...(typeof rawDiff.end_tree === "string" ? { end_tree: rawDiff.end_tree } : {}),
        changed_files: changedFilesRaw,
        changed_files_total: changedFilesTotal,
        changed_file_stats: stats,
        insertions: diffScope.insertions,
        deletions: diffScope.deletions,
        diff_stat: diffStat,
        outside_allowed_paths: diffScope.outside_allowed_paths,
        captured_at: finishedAt,
      };

      if (meta.status === "completed") {
        const executedCommands = extractExecutedCommands(
          stdoutPath,
          20,
          stdoutSnapshot?.telemetryText,
        );
        const receipt = buildVerificationReceipt({
          commands: executedCommands,
          changedFiles: allChangedFiles,
          diffScope,
          diffText: typeof rawDiff.diff === "string" ? rawDiff.diff : "",
        });
        meta.verification = {
          ...(isDict(meta.verification) ? meta.verification : {}),
          diff_scope: diffScope,
          receipt,
        };
      }
    }
  } catch {
    // Diff and receipt materialization is fail-safe; never abort finalize.
  }

  if (meta.status === "completed") {
    delete meta.failure_code;
    if (isExecutorAuthMarkedExpired(executor)) {
      invalidateExecutorAuthReadiness(executor);
    }
  } else if (meta.status !== "canceled") {
    const stderrForCode = readBoundedTail(stderrPath, 2048);
    const resolvedFailureCode = failureCodeFor(
      String(meta.status ?? ""),
      meta,
      meta.loop_health ?? null,
      stderrForCode || null,
    );
    if (resolvedFailureCode === "auth_required" || resolvedFailureCode === "network_error") {
      meta.failure_code = resolvedFailureCode;
    }
    if (resolvedFailureCode === "auth_required") {
      markExecutorAuthExpired(executor);
    }
  }

  try {
    host.saveMeta(meta);
  } catch {
    // best effort
  }
  logAbnormalTerminalExit(host, jobId, executor, meta, stderrPath);
  host.procs.delete(jobId);
  host.finalizing.delete(jobId);
  completeDone(host, jobId);
  try {
    host.onJobFinalized?.(jobId, meta);
  } catch {
    // Finalization listeners (such as immediate wake triggers) must never throw into runner.
  }
}

const ABNORMAL_TERMINAL_STATUSES = new Set(["failed", "timed_out", "idle_timeout", "loop_guard"]);

function logAbnormalTerminalExit(
  host: JobManagerHost,
  jobId: string,
  executor: string,
  meta: Dict,
  stderrPath: string,
): void {
  try {
    const rawStatus = String(meta.status ?? "").trim().toLowerCase();
    if (!ABNORMAL_TERMINAL_STATUSES.has(rawStatus)) return;
    const status =
      meta.timeout_reason === "idle" ? "idle_timeout" : meta.timeout_reason === "loop_guard" ? "loop_guard" : rawStatus;
    const rawReason = String(meta.failure_reason ?? meta.loop_warning_reason ?? meta.timeout_reason ?? "").trim();
    const rawStderr = readBoundedTail(stderrPath, 1024).trim();
    const payload = JSON.stringify({
      job_id: jobId,
      executor,
      status,
      exit_code: meta.exit_code ?? null,
      failure_reason: rawReason ? scrubDiagnosticLine(rawReason).slice(0, 240) : null,
      stderr_tail: rawStderr ? scrubDiagnosticLine(rawStderr).slice(0, 400) : null,
    });
    if (host.diagnosticsLog) host.diagnosticsLog.log("job_abnormal_exit", payload);
    else appendDiagnosticRecord(host.stateDir, "job_abnormal_exit", payload);
  } catch {
    // Fail-safe: diagnostics must never disrupt worker finalization.
  }
}
