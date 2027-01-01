// Orphan job reconciliation, detached worker supervision, and process tree termination.

import * as fs from "node:fs";
import * as path from "node:path";

import { ORPHAN_LOG_SETTLE_SEC } from "../jobs/types";
import { ACTIVE_TASK_STATUSES } from "../jobs/status";
import {
  verifyProcessIdentity,
  type ProcessIdentityStatus,
} from "../shared/process_identity";
import {
  getJobMeta,
  jobIdFromDir,
  reportStateDbDiagnostic,
  updateJobMetaAtomic,
} from "../shared/state_db";
import {
  isPidAlive,
  signalProcessGraceful,
  terminateProcessGroupSync,
  type ProcessGroupTerminationHooks,
} from "../shared/utils";
import {
  inferOutcomeDetailsFromLog,
  logQuietSec,
  resolveTerminationFailureReason,
} from "../telemetry/outcome";
import { extractEarlySessionId } from "../telemetry/parsers/session";

type Dict = Record<string, any>;

export const DEFAULT_SUPERVISE_GRACE_SEC = 10;
const OWNER_HEARTBEAT_FRESH_SEC = 20;
const OWNER_DEFER_WINDOW_SEC = 5;

export interface ReconcileOptions {
  verifyIdentity?: (
    pid: number,
    expectedToken: string | null | undefined,
    opts?: { bypassCache?: boolean },
  ) => ProcessIdentityStatus;
  /** Phase-1 graceful SIGTERM hook (default: `signalProcessGraceful`). */
  signalGraceful?: (pid: number, options?: { mainPidOnly?: boolean }) => boolean;
  /** Phase-2 hard termination hook after grace expires (default: `terminateJobProcess`). */
  terminate?: (pid: number) => boolean;
  /** Grace window in seconds between SIGTERM and SIGKILL escalation (default: 10). */
  graceSec?: number;
  /** Platform override for deterministic tests (default: `process.platform`). */
  platform?: NodeJS.Platform;
}

function expectedStartToken(meta: Dict): string | null {
  return typeof meta.pid_started_at === "string" && meta.pid_started_at.trim()
    ? meta.pid_started_at.trim()
    : null;
}

function hasRecordedSessionId(meta: Dict): boolean {
  return typeof meta.session_id === "string" && meta.session_id.trim().length > 0;
}

/**
 * Close out jobs whose executor died while the server was not watching.
 *
 * The worker is detached, so it usually outlives an Antigravity restart. But if
 * it was killed at the same time (or the server died mid-finalize), job state
 * would stay `running` forever and the conversation would never be woken.
 * Treating a dead or reused pid as interrupted recovers that case; a job that
 * actually finished already has a terminal status and is untouched.
 */
export function reconcileOrphanedJob(
  jobDir: string,
  nowSec: number,
  options: ReconcileOptions = {},
): boolean {
  const { stateDir, jobId } = jobIdFromDir(jobDir);
  let meta: Dict | null;
  try {
    meta = getJobMeta(stateDir, jobId);
  } catch (error) {
    reportStateDbDiagnostic("wake.reconcile.read", error);
    return false;
  }
  if (!meta || !ACTIVE_TASK_STATUSES.has(String(meta.status || "").toLowerCase())) {
    return false;
  }
  // A job already in supervised graceful termination is finalized by
  // `superviseRunningJob` as `timed_out`, never downgraded to `interrupted`.
  const terminatingAt = Number(meta.terminating_at);
  if (Number.isFinite(terminatingAt) && terminatingAt > 0) {
    return false;
  }
  const startedAt = Number(meta.created_at ?? 0);
  // Give a freshly spawned worker time to publish its pid and start running.
  // Without a creation stamp there is nothing to reason about; leave it be.
  if (!(startedAt > 0) || nowSec - startedAt < 30) {
    return false;
  }
  const verifyIdentity = options.verifyIdentity ?? verifyProcessIdentity;
  const pid = Number.isInteger(meta.pid) ? Number(meta.pid) : -1;
  const identity = verifyIdentity(pid, expectedStartToken(meta));
  if (identity === "match" || identity === "unknown") {
    return false;
  }
  // The worker is gone (or the PID now belongs to an unrelated process), but
  // the server that owned it may have been restarted before `finalize` wrote
  // the real outcome. Ask the worker's own log first.
  const quietSec = logQuietSec(jobDir, nowSec);
  if (quietSec !== null && quietSec < ORPHAN_LOG_SETTLE_SEC) {
    return false;
  }
  const executor = typeof meta.executor === "string" ? meta.executor : null;
  const inferred = inferOutcomeDetailsFromLog(jobDir, executor);
  const backfilledSessionId = hasRecordedSessionId(meta)
    ? null
    : extractEarlySessionId(path.join(jobDir, "stdout.log"), executor);
  const orphanReason = identity === "mismatch" ? "worker_pid_reused" : "worker_exited";
  try {
    return (
      updateJobMetaAtomic(stateDir, jobId, (current) => {
        if (!ACTIVE_TASK_STATUSES.has(String(current.status || "").toLowerCase())) {
          return { result: false };
        }
        const nextStatus = inferred ? inferred.status : "interrupted";
        const nextTimeoutReason =
          inferred && inferred.status !== "interrupted"
            ? null
            : current.timeout_reason ?? orphanReason;
        const failureReason = resolveTerminationFailureReason({
          status: nextStatus,
          existingReason: current.failure_reason,
          inferredReason: inferred?.failureReason ?? null,
          timeoutReason:
            inferred === null
              ? orphanReason
              : typeof nextTimeoutReason === "string" && nextTimeoutReason
                ? nextTimeoutReason
                : null,
          executor,
        });
        return {
          next: {
            ...current,
            status: nextStatus,
            exit_code: inferred ? inferred.exitCode : current.exit_code,
            timeout_reason: nextTimeoutReason,
            ...(failureReason ? { failure_reason: failureReason } : {}),
            ...(backfilledSessionId && !hasRecordedSessionId(current)
              ? { session_id: backfilledSessionId }
              : {}),
            finished_at: current.finished_at ?? nowSec,
          },
          result: true,
        };
      }) === true
    );
  } catch (error) {
    reportStateDbDiagnostic("wake.reconcile.write", error);
    return false;
  }
}

function metaMtimeSec(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs / 1000;
  } catch {
    return null;
  }
}

function latestLogActivitySec(stdoutPath: string, stderrPath: string, fallbackSec: number): number {
  const stdoutMtime = metaMtimeSec(stdoutPath);
  const stderrMtime = metaMtimeSec(stderrPath);
  if (stdoutMtime !== null && stderrMtime !== null) {
    return Math.max(stdoutMtime, stderrMtime);
  }
  return stdoutMtime ?? stderrMtime ?? fallbackSec;
}

function finalizeTimedOutJob(
  stateDir: string,
  jobId: string,
  stdoutPath: string,
  executor: string | null,
  reason: string,
  nowSec: number,
  activityAt: number,
  existingSessionId: unknown,
): "timed_out" | "skipped" {
  const hasSessionId =
    typeof existingSessionId === "string" && existingSessionId.trim().length > 0;
  const backfilledSessionId = hasSessionId
    ? null
    : extractEarlySessionId(stdoutPath, executor);
  try {
    const updated = updateJobMetaAtomic(stateDir, jobId, (current) => {
      if (!ACTIVE_TASK_STATUSES.has(String(current.status || "").toLowerCase())) {
        return { result: false };
      }
      const patch: Dict = {
        status: "timed_out",
        timeout_reason: reason,
        finished_at: nowSec,
        heartbeat_at: new Date(activityAt * 1000).toISOString(),
      };
      if (backfilledSessionId && !hasRecordedSessionId(current)) {
        patch.session_id = backfilledSessionId;
      }
      return { patch, result: true };
    });
    if (updated !== true) return "skipped";
  } catch (error) {
    reportStateDbDiagnostic("wake.supervise.timeout_write", error);
    return "skipped";
  }
  return "timed_out";
}

export type TerminationHooks = ProcessGroupTerminationHooks;

/** Stop a detached job, verifying liveness before reporting success. */
export function terminateJobProcess(
  pid: number,
  hooks: TerminationHooks = {},
): boolean {
  return terminateProcessGroupSync(pid, hooks);
}

/**
 * Keep supervising a job whose owning MCP process is gone.
 *
 * The worker is detached and keeps running, but the supervisor loop that
 * refreshes `heartbeat_at` and enforces idle/wall-clock budgets dies with the
 * server. Without this, a restarted app would show a stale heartbeat forever
 * and a hung executor would never be reaped.
 *
 * Uses two-phase graceful termination: phase 1 sends `SIGTERM` (main PID first
 * for `agy`) and records `terminating_at`; phase 2 waits up to `graceSec`
 * (default 10s) for a clean exit before escalating to `SIGKILL`.
 */
export function superviseRunningJob(
  jobDir: string,
  nowSec: number,
  options: ReconcileOptions = {},
): "ok" | "terminating" | "timed_out" | "skipped" {
  const { stateDir, jobId } = jobIdFromDir(jobDir);
  let meta: Dict | null;
  try {
    meta = getJobMeta(stateDir, jobId);
  } catch (error) {
    reportStateDbDiagnostic("wake.supervise.read", error);
    return "skipped";
  }
  if (!meta || !ACTIVE_TASK_STATUSES.has(String(meta.status || "").toLowerCase())) {
    return "skipped";
  }
  const verifyIdentity = options.verifyIdentity ?? verifyProcessIdentity;
  const terminate = options.terminate ?? terminateJobProcess;
  const signalGraceful =
    options.signalGraceful ??
    ((targetPid: number, opts?: { mainPidOnly?: boolean }) =>
      signalProcessGraceful(targetPid, "SIGTERM", {
        mainPidOnly: opts?.mainPidOnly,
      }));
  const graceSec =
    typeof options.graceSec === "number" &&
    Number.isFinite(options.graceSec) &&
    options.graceSec >= 0
      ? options.graceSec
      : DEFAULT_SUPERVISE_GRACE_SEC;
  const platform = options.platform ?? process.platform;

  const pid = Number(meta.pid);
  const startToken = expectedStartToken(meta);
  const executor = typeof meta.executor === "string" ? meta.executor : null;
  const identity = verifyIdentity(Number.isInteger(pid) ? pid : -1, startToken);
  const createdAt = Number(meta.created_at ?? 0);
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const activityAt = latestLogActivitySec(
    stdoutPath,
    stderrPath,
    createdAt > 0 ? createdAt : nowSec,
  );

  // Phase 2: already terminating — wait for clean exit or escalate after graceSec.
  const terminatingAt = Number(meta.terminating_at);
  if (Number.isFinite(terminatingAt) && terminatingAt > 0) {
    const termReason =
      typeof meta.terminating_reason === "string" && meta.terminating_reason.trim()
        ? meta.terminating_reason.trim()
        : "wall_clock";
    if (identity === "dead" || identity === "mismatch") {
      return finalizeTimedOutJob(
        stateDir,
        jobId,
        stdoutPath,
        executor,
        termReason,
        nowSec,
        activityAt,
        meta.session_id,
      );
    }
    if (nowSec - terminatingAt < graceSec) {
      return "terminating";
    }
    if (startToken) {
      const rechecked = verifyIdentity(pid, startToken, { bypassCache: true });
      if (rechecked === "dead" || rechecked === "mismatch") {
        return finalizeTimedOutJob(
          stateDir,
          jobId,
          stdoutPath,
          executor,
          termReason,
          nowSec,
          activityAt,
          meta.session_id,
        );
      }
    }
    if (!terminate(pid)) {
      return "skipped";
    }
    return finalizeTimedOutJob(
      stateDir,
      jobId,
      stdoutPath,
      executor,
      termReason,
      nowSec,
      activityAt,
      meta.session_id,
    );
  }

  if (identity === "dead" || identity === "mismatch") {
    return "skipped";
  }
  if (!(createdAt > 0)) {
    return "skipped";
  }

  let reason: "wall_clock" | "idle" | null = null;
  let overBySec = 0;
  const wallSec = Number(meta.timeout_sec);
  if (Number.isFinite(wallSec) && wallSec > 0 && nowSec - createdAt >= wallSec) {
    reason = "wall_clock";
    overBySec = nowSec - createdAt - wallSec;
  } else {
    const idleSec = Number(meta.idle_timeout_sec);
    if (Number.isFinite(idleSec) && idleSec > 0 && nowSec - activityAt >= idleSec) {
      reason = "idle";
      overBySec = nowSec - activityAt - idleSec;
    }
  }

  if (reason === null) {
    // Mirror the owner's heartbeat so the UI and other readers see liveness.
    // Skip it when the live owner already wrote a recent stamp, otherwise the
    // two writers would overwrite each other on every tick.
    const stamp = new Date(activityAt * 1000).toISOString();
    const existing = Date.parse(String(meta.heartbeat_at ?? ""));
    const ownerIsFresh = Number.isFinite(existing) && Math.abs(existing / 1000 - activityAt) <= 30;
    if (!ownerIsFresh && meta.last_output_at !== stamp) {
      try {
        updateJobMetaAtomic(stateDir, jobId, () => ({
          patch: { last_output_at: stamp, heartbeat_at: stamp },
          result: true,
        }));
      } catch {
        // best effort
      }
    }
    return "ok";
  }

  // Defer briefly when the owning runner.ts recently heartbeated and the budget
  // was just crossed, letting runner.ts run its own async graceful shutdown first.
  const existingHeartbeatMs = Date.parse(String(meta.heartbeat_at ?? ""));
  const heartbeatAgeSec = Number.isFinite(existingHeartbeatMs)
    ? nowSec - existingHeartbeatMs / 1000
    : Infinity;
  if (
    heartbeatAgeSec >= -5 &&
    heartbeatAgeSec <= OWNER_HEARTBEAT_FRESH_SEC &&
    overBySec < OWNER_DEFER_WINDOW_SEC
  ) {
    return "ok";
  }

  // Re-verify process identity right before signaling so a race between tick
  // check and timeout signal cannot touch an unrelated reused PID. Always
  // bypass the tick memo and the short-TTL token cache for this gate.
  if (startToken) {
    const rechecked = verifyIdentity(pid, startToken, { bypassCache: true });
    if (rechecked === "mismatch" || rechecked === "dead") {
      return "skipped";
    }
  }

  // Backward-compatibility path for legacy unit tests that inject only a custom
  // `terminate` hook (often with `pid: process.pid`) without `signalGraceful` or
  // `graceSec`. Production callers never inject `options.terminate`.
  const legacySinglePhase =
    options.terminate !== undefined &&
    options.signalGraceful === undefined &&
    options.graceSec === undefined;
  if (legacySinglePhase) {
    if (!terminate(pid)) {
      return "skipped";
    }
    return finalizeTimedOutJob(
      stateDir,
      jobId,
      stdoutPath,
      executor,
      reason,
      nowSec,
      activityAt,
      meta.session_id,
    );
  }

  // Phase 1: send graceful SIGTERM (main PID first for `agy`), then enter grace window.
  const mainPidOnly =
    typeof executor === "string" && executor.trim().toLowerCase() === "agy";
  const signaled = signalGraceful(pid, { mainPidOnly });
  if (!signaled) {
    const postIdentity = verifyIdentity(pid, startToken, { bypassCache: true });
    if (postIdentity === "dead" || postIdentity === "mismatch") {
      return finalizeTimedOutJob(
        stateDir,
        jobId,
        stdoutPath,
        executor,
        reason,
        nowSec,
        activityAt,
        meta.session_id,
      );
    }
    if (platform === "win32") {
      if (!terminate(pid)) {
        return "skipped";
      }
      return finalizeTimedOutJob(
        stateDir,
        jobId,
        stdoutPath,
        executor,
        reason,
        nowSec,
        activityAt,
        meta.session_id,
      );
    }
    return "skipped";
  }

  const alreadyDead = options.verifyIdentity
    ? options.verifyIdentity(pid, startToken, { bypassCache: true }) === "dead"
    : !isPidAlive(pid);
  if (alreadyDead) {
    return finalizeTimedOutJob(
      stateDir,
      jobId,
      stdoutPath,
      executor,
      reason,
      nowSec,
      activityAt,
      meta.session_id,
    );
  }

  try {
    const marked = updateJobMetaAtomic(stateDir, jobId, (current) => {
      if (!ACTIVE_TASK_STATUSES.has(String(current.status || "").toLowerCase())) {
        return { result: false };
      }
      return {
        patch: {
          terminating_at: nowSec,
          terminating_reason: reason,
        },
        result: true,
      };
    });
    if (marked !== true) return "skipped";
  } catch (error) {
    reportStateDbDiagnostic("wake.supervise.terminating_write", error);
    return "skipped";
  }
  return "terminating";
}
