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
import { terminateProcessGroupSync, type ProcessGroupTerminationHooks } from "../shared/utils";
import {
  inferOutcomeDetailsFromLog,
  logQuietSec,
  resolveTerminationFailureReason,
} from "../telemetry/outcome";

type Dict = Record<string, any>;

export interface ReconcileOptions {
  verifyIdentity?: (
    pid: number,
    expectedToken: string | null | undefined,
    opts?: { bypassCache?: boolean },
  ) => ProcessIdentityStatus;
  terminate?: (pid: number) => boolean;
}

function expectedStartToken(meta: Dict): string | null {
  return typeof meta.pid_started_at === "string" && meta.pid_started_at.trim()
    ? meta.pid_started_at.trim()
    : null;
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
 */
export function superviseRunningJob(
  jobDir: string,
  nowSec: number,
  options: ReconcileOptions = {},
): "ok" | "timed_out" | "skipped" {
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
  const pid = Number(meta.pid);
  const startToken = expectedStartToken(meta);
  const identity = verifyIdentity(Number.isInteger(pid) ? pid : -1, startToken);
  if (identity === "dead" || identity === "mismatch") {
    return "skipped";
  }
  const createdAt = Number(meta.created_at ?? 0);
  if (!(createdAt > 0)) {
    return "skipped";
  }

  const stdoutPath = path.join(jobDir, "stdout.log");
  // Only the worker's own output counts as activity. Falling back to
  // `created_at` here would let a job that has been silent since it started
  // look fresh forever, which defeats the idle budget after a restart.
  const activityAt = metaMtimeSec(stdoutPath) ?? createdAt;

  let reason: "wall_clock" | "idle" | null = null;
  const wallSec = Number(meta.timeout_sec);
  if (Number.isFinite(wallSec) && wallSec > 0 && nowSec - createdAt >= wallSec) {
    reason = "wall_clock";
  } else {
    const idleSec = Number(meta.idle_timeout_sec);
    if (Number.isFinite(idleSec) && idleSec > 0 && nowSec - activityAt >= idleSec) {
      reason = "idle";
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

  // Re-verify process identity right before signaling so a race between tick
  // check and timeout kill cannot terminate an unrelated reused PID. Always
  // bypass the tick memo and the short-TTL token cache for this kill gate.
  if (startToken) {
    const rechecked = verifyIdentity(pid, startToken, { bypassCache: true });
    if (rechecked === "mismatch") {
      return "skipped";
    }
  }
  if (!terminate(pid)) {
    // Leave the job running so the next supervision tick can retry; never
    // record a timeout for a worker that was not actually stopped.
    return "skipped";
  }
  try {
    const updated = updateJobMetaAtomic(stateDir, jobId, () => ({
      patch: {
        status: "timed_out",
        timeout_reason: reason,
        finished_at: nowSec,
        heartbeat_at: new Date(activityAt * 1000).toISOString(),
      },
      result: true,
    }));
    if (updated !== true) return "skipped";
  } catch (error) {
    reportStateDbDiagnostic("wake.supervise.timeout_write", error);
    return "skipped";
  }
  return "timed_out";
}
