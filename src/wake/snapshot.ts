// JobSnapshot reading, abnormal terminal detection, log tail, summary reading,
// and wake notification formatting.

import * as fs from "node:fs";
import * as path from "node:path";

import {
  ABNORMAL_FAILURE_STATUSES,
  ACTIVE_TASK_STATUSES,
  TERMINAL_JOB_STATUSES,
} from "../jobs/status";
import { failureCodeFor, readTail, type FailureCode } from "../jobs/text";
import { getJobMeta, jobIdFromDir, listJobIds } from "../shared/state_db";
import { isDict, readBoundedTail } from "../shared/utils";
import { extractExecutedCommands } from "../telemetry/parsers/commands";
import { buildDiffScope, buildVerificationReceipt } from "../telemetry/verification";
import type { OriginLs, WakeAnchor } from "../adapters/types";
import type { WakeDeliveryAudit } from "./delivery_state";

export { resolveStateDir } from "../shared/constants";

type Dict = Record<string, any>;

export const TERMINAL_STATUSES = TERMINAL_JOB_STATUSES;
export const RUNNING_STATUSES = ACTIVE_TASK_STATUSES;

/**
 * Terminal statuses that are alarms rather than routine completions.
 *
 * Failures/timeouts/interrupted work must be surfaced after idle + a short
 * quiet window; intentional cancellations are silent instead.
 */
const ABNORMAL_TERMINAL_STATUSES = ABNORMAL_FAILURE_STATUSES;

export const SUMMARY_MAX_CHARS = 900;
export const LOG_TAIL_MAX_CHARS = 400;
export const DEFAULT_MAX_MESSAGE_CHARS = 1600;

export function clip(text: string, max: number): string {
  const flat = text.replace(/\r/g, "").trim();
  if (flat.length <= max) {
    return flat;
  }
  return `${flat.slice(0, max - 1)}…`;
}

/** Last meaningful line of executor output, used only when no summary exists. */
export function logTail(text: string, max = LOG_TAIL_MAX_CHARS): string {
  const lines = text
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return clip(lines.slice(-6).join("\n"), max);
}

export interface VerificationDigest {
  risk_level: "low" | "medium" | "high";
  files_changed: number;
  insertions: number;
  deletions: number;
  commands_passed: number;
  commands_failed: number;
  outside_allowed_paths: number;
  risk_reasons?: string[];
  fast_path_eligible?: boolean;
}

export interface JobSnapshot {
  job_id: string;
  status: string;
  task_title: string | null;
  exit_code: number | null;
  summary: string | null;
  worktree_branch: string | null;
  batch_id: string | null;
  origin_conversation_id: string | null;
  origin_host?: string | null;
  /** Dispatch timestamp (epoch seconds); absent on synthetic snapshots. */
  created_at?: number;
  notified_at: number | null;
  pid?: number | null;
  finished_at?: number | null;
  wake_anchor?: WakeAnchor | null;
  wake_idle_since?: number | null;
  wake_idle_user_turns?: number | null;
  wake_idle_last_user_ts?: number | null;
  wake_deferred_at?: number | null;
  wake_deferred_reason?: string | null;
  loop_health?: string | null;
  timeout_reason?: string | null;
  review_status?: string | null;
  executor?: string | null;
  failure_code?: FailureCode;
  failure_reason?: string | null;
  origin_ls?: OriginLs | null;
  wake_delivery?: WakeDeliveryAudit | null;
  verification_digest?: VerificationDigest | null;
}

function asNonNegInt(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : fallback;
}

export function deriveVerificationDigest(meta: Dict, jobDir: string): VerificationDigest | null {
  if (String(meta.status ?? "").trim().toLowerCase() !== "completed") {
    return null;
  }
  const verification = isDict(meta.verification) ? meta.verification : null;
  const persistedReceipt = isDict(verification?.receipt) ? verification.receipt : null;
  const finalDiff = isDict(meta.final_diff_summary) ? meta.final_diff_summary : null;
  const persistedScope = isDict(verification?.diff_scope)
    ? verification.diff_scope
    : isDict(meta.diff_scope)
      ? meta.diff_scope
      : null;

  const worktree = isDict(meta.worktree) ? meta.worktree : null;
  const hasActiveWorktree =
    worktree !== null &&
    typeof worktree.branch === "string" &&
    worktree.branch.trim().length > 0;
  const missingWorktreeDiff =
    hasActiveWorktree && finalDiff === null && persistedScope === null;

  const finalizeDigest = (digest: VerificationDigest): VerificationDigest => {
    if (!hasActiveWorktree) {
      return digest;
    }
    if (missingWorktreeDiff) {
      const reasons = [...(digest.risk_reasons ?? [])];
      if (!reasons.includes("missing_diff_summary")) {
        reasons.push("missing_diff_summary");
      }
      return {
        ...digest,
        risk_level: digest.risk_level === "low" ? "medium" : digest.risk_level,
        risk_reasons: reasons,
        fast_path_eligible: false,
      };
    }
    if (digest.files_changed === 0) {
      return {
        ...digest,
        fast_path_eligible: false,
      };
    }
    return digest;
  };

  if (
    persistedReceipt &&
    (persistedReceipt.risk_level === "low" ||
      persistedReceipt.risk_level === "medium" ||
      persistedReceipt.risk_level === "high")
  ) {
    const scope = persistedScope ?? finalDiff;
    const fallbackFiles =
      asNonNegInt(persistedReceipt.source_files_changed) +
      asNonNegInt(persistedReceipt.test_files_changed);
    const filesChanged = scope
      ? asNonNegInt(scope.files_changed ?? scope.changed_files_total, fallbackFiles)
      : fallbackFiles;
    const insertions = scope ? asNonNegInt(scope.insertions) : 0;
    const deletions = scope ? asNonNegInt(scope.deletions) : 0;
    const riskReasons = Array.isArray(persistedReceipt.risk_reasons)
      ? persistedReceipt.risk_reasons.map(String).filter(Boolean)
      : undefined;
    return finalizeDigest({
      risk_level: persistedReceipt.risk_level,
      files_changed: filesChanged,
      insertions,
      deletions,
      commands_passed: asNonNegInt(persistedReceipt.commands_passed),
      commands_failed: asNonNegInt(persistedReceipt.commands_failed),
      outside_allowed_paths: asNonNegInt(persistedReceipt.outside_allowed_paths),
      ...(riskReasons && riskReasons.length > 0 ? { risk_reasons: riskReasons } : {}),
    });
  }

  const stdoutPath =
    typeof meta.stdout_path === "string" && meta.stdout_path
      ? meta.stdout_path
      : path.join(jobDir, "stdout.log");
  const commands = fs.existsSync(stdoutPath) ? extractExecutedCommands(stdoutPath, 20) : [];

  if (finalDiff === null && persistedScope === null && commands.length === 0) {
    return null;
  }

  const allowedPaths = Array.isArray(meta.allowed_paths)
    ? meta.allowed_paths.filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0)
    : null;

  let diffScope = buildDiffScope([], 0, "", allowedPaths);
  if (finalDiff !== null) {
    diffScope = buildDiffScope(
      Array.isArray(finalDiff.changed_files) ? finalDiff.changed_files.map(String) : [],
      asNonNegInt(finalDiff.changed_files_total, 0),
      typeof finalDiff.diff_stat === "string" ? finalDiff.diff_stat : "",
      allowedPaths,
    );
    if (diffScope.insertions === 0 && typeof finalDiff.insertions === "number") {
      diffScope.insertions = asNonNegInt(finalDiff.insertions);
    }
    if (diffScope.deletions === 0 && typeof finalDiff.deletions === "number") {
      diffScope.deletions = asNonNegInt(finalDiff.deletions);
    }
  } else if (persistedScope !== null) {
    const outside = Array.isArray(persistedScope.outside_allowed_paths)
      ? persistedScope.outside_allowed_paths.map(String).filter(Boolean)
      : [];
    diffScope = {
      files_changed: asNonNegInt(persistedScope.files_changed),
      insertions: asNonNegInt(persistedScope.insertions),
      deletions: asNonNegInt(persistedScope.deletions),
      outside_allowed_paths: outside,
    };
  }

  const changedFiles: string[] = [];
  if (finalDiff && Array.isArray(finalDiff.changed_file_stats) && finalDiff.changed_file_stats.length > 0) {
    for (const entry of finalDiff.changed_file_stats) {
      if (isDict(entry) && typeof entry.path === "string" && entry.path) {
        changedFiles.push(entry.path);
      }
    }
  } else if (finalDiff && Array.isArray(finalDiff.changed_files) && finalDiff.changed_files.length > 0) {
    for (const entry of finalDiff.changed_files) {
      if (typeof entry === "string" && entry) changedFiles.push(entry);
    }
  } else if (Array.isArray(meta.changed_files) && meta.changed_files.length > 0) {
    for (const entry of meta.changed_files) {
      if (typeof entry === "string" && entry) changedFiles.push(entry);
    }
  }

  const receipt = buildVerificationReceipt({
    commands,
    changedFiles,
    diffScope,
  });

  return finalizeDigest({
    risk_level: receipt.risk_level,
    files_changed: diffScope.files_changed,
    insertions: diffScope.insertions,
    deletions: diffScope.deletions,
    commands_passed: receipt.commands_passed,
    commands_failed: receipt.commands_failed,
    outside_allowed_paths: receipt.outside_allowed_paths,
    ...(receipt.risk_reasons.length > 0 ? { risk_reasons: receipt.risk_reasons } : {}),
  });
}

/** Read the fields the notifier needs from one job's stored metadata. */
export function readJobSnapshot(jobDir: string): JobSnapshot | null {
  let meta: Dict;
  try {
    const { stateDir, jobId } = jobIdFromDir(jobDir);
    const raw = getJobMeta(stateDir, jobId);
    if (!raw) return null;
    meta = raw;
  } catch {
    return null;
  }
  const jobId = typeof meta.job_id === "string" && meta.job_id ? meta.job_id : path.basename(jobDir);
  const worktree = isDict(meta.worktree) ? meta.worktree : {};
  const verification = isDict(meta.verification) ? meta.verification : null;
  const review = isDict(verification?.review)
    ? verification.review
    : isDict(meta.review)
      ? meta.review
      : null;
  const reviewStatusRaw =
    typeof review?.status === "string"
      ? review.status
      : typeof meta.review_status === "string"
        ? meta.review_status
        : "";
  const reviewStatus = reviewStatusRaw.trim().toLowerCase().replace(/-/g, "_") || null;
  const notified = typeof meta.notified_at === "number" ? meta.notified_at : null;
  const verificationDigest = deriveVerificationDigest(meta, jobDir);
  const normalizedStatus = String(meta.status || "unknown").toLowerCase();
  const loopHealth =
    typeof meta.loop_health === "string" ? meta.loop_health.toLowerCase() : null;
  let failureCode = failureCodeFor(normalizedStatus, meta, loopHealth);
  if (failureCode === "failed") {
    const stderrPath =
      typeof meta.stderr_path === "string" && meta.stderr_path
        ? meta.stderr_path
        : path.join(jobDir, "stderr.log");
    const stderrTail = readTail(stderrPath, 8);
    if (stderrTail) {
      failureCode = failureCodeFor(normalizedStatus, meta, loopHealth, stderrTail);
    }
  }
  const failureReason =
    typeof meta.failure_reason === "string" && meta.failure_reason.trim()
      ? meta.failure_reason.trim()
      : null;
  const executor =
    typeof meta.executor === "string" && meta.executor.trim()
      ? meta.executor.trim().toLowerCase()
      : null;
  return {
    job_id: jobId,
    status: normalizedStatus,
    task_title: typeof meta.task_title === "string" && meta.task_title.trim() ? meta.task_title.trim() : null,
    exit_code: typeof meta.exit_code === "number" ? meta.exit_code : null,
    summary: null,
    worktree_branch:
      typeof worktree.branch === "string" && worktree.branch ? worktree.branch : null,
    batch_id: typeof meta.batch_id === "string" && meta.batch_id ? meta.batch_id : null,
    origin_conversation_id:
      typeof meta.origin_conversation_id === "string" && meta.origin_conversation_id
        ? meta.origin_conversation_id
        : null,
    origin_host:
      typeof meta.origin_host === "string" && meta.origin_host.trim()
        ? meta.origin_host.trim().toLowerCase()
        : null,
    created_at: typeof meta.created_at === "number" ? meta.created_at : 0,
    notified_at: notified,
    pid: Number.isInteger(meta.pid) ? Number(meta.pid) : null,
    finished_at: typeof meta.finished_at === "number" ? meta.finished_at : null,
    wake_anchor: isDict(meta.wake_anchor)
      ? {
          user_turns: Number(meta.wake_anchor.user_turns) || 0,
          last_user_ts:
            typeof meta.wake_anchor.last_user_ts === "number"
              ? meta.wake_anchor.last_user_ts
              : null,
          step_count: Number(meta.wake_anchor.step_count) || 0,
          captured_at: Number(meta.wake_anchor.captured_at) || 0,
          ...(meta.wake_anchor.reliable === false ? { reliable: false } : {}),
        }
      : null,
    wake_idle_since:
      typeof meta.wake_idle_since === "number" ? meta.wake_idle_since : null,
    wake_idle_user_turns:
      typeof meta.wake_idle_user_turns === "number"
        ? meta.wake_idle_user_turns
        : null,
    wake_idle_last_user_ts:
      typeof meta.wake_idle_last_user_ts === "number"
        ? meta.wake_idle_last_user_ts
        : null,
    wake_deferred_at:
      typeof meta.wake_deferred_at === "number" ? meta.wake_deferred_at : null,
    wake_deferred_reason:
      typeof meta.wake_deferred_reason === "string"
        ? meta.wake_deferred_reason
        : null,
    loop_health: loopHealth,
    timeout_reason:
      typeof meta.timeout_reason === "string"
        ? meta.timeout_reason.toLowerCase()
        : null,
    review_status: reviewStatus,
    ...(executor ? { executor } : {}),
    ...(failureCode !== null ? { failure_code: failureCode } : {}),
    ...(failureReason ? { failure_reason: failureReason } : {}),
    origin_ls: isDict(meta.origin_ls)
      ? {
          pid: Number.isInteger(meta.origin_ls.pid) ? Number(meta.origin_ls.pid) : null,
          http_port: Number.isInteger(meta.origin_ls.http_port)
            ? Number(meta.origin_ls.http_port)
            : null,
          https_port: Number.isInteger(meta.origin_ls.https_port)
            ? Number(meta.origin_ls.https_port)
            : null,
          hub_file:
            typeof meta.origin_ls.hub_file === "string" ? meta.origin_ls.hub_file : null,
          ls_version:
            typeof meta.origin_ls.ls_version === "string"
              ? meta.origin_ls.ls_version
              : null,
          project_id:
            typeof meta.origin_ls.project_id === "string"
              ? meta.origin_ls.project_id
              : null,
          workspace:
            typeof meta.origin_ls.workspace === "string"
              ? meta.origin_ls.workspace
              : null,
          captured_at: Number(meta.origin_ls.captured_at) || 0,
        }
      : null,
    wake_delivery: isDict(meta.wake_delivery)
      ? (() => {
          const wd = meta.wake_delivery;
          const targetHub = isDict(wd.target_hub)
            ? {
                pid: Number.isInteger(wd.target_hub.pid)
                  ? Number(wd.target_hub.pid)
                  : null,
                http_port: Number.isInteger(wd.target_hub.http_port)
                  ? Number(wd.target_hub.http_port)
                  : null,
                ls_version:
                  typeof wd.target_hub.ls_version === "string"
                    ? wd.target_hub.ls_version
                    : null,
              }
            : null;
          return {
            at: Number(wd.at) || 0,
            target_hub: targetHub,
            resolution_reason:
              typeof wd.resolution_reason === "string"
                ? wd.resolution_reason
                : null,
            verified: wd.verified === true,
            verification:
              typeof wd.verification === "string"
                ? wd.verification
                : "unknown",
            attempts: Number(wd.attempts) || 0,
            last_error:
              typeof wd.last_error === "string"
                ? wd.last_error
                : null,
            next_retry_at:
              typeof wd.next_retry_at === "number"
                ? wd.next_retry_at
                : null,
            ...(typeof wd.wake_token === "string"
              ? { wake_token: wd.wake_token }
              : {}),
            ...(typeof wd.last_wake_nonce === "string"
              ? { last_wake_nonce: wd.last_wake_nonce }
              : {}),
            ...(wd.exhausted === true ? { exhausted: true } : {}),
          };
        })()
      : null,
    ...(verificationDigest !== null ? { verification_digest: verificationDigest } : {}),
  };
}

/**
 * True for terminal jobs whose outcome is an alarm, not a routine completion.
 *
 * Abnormal terminal jobs also break the same-batch barrier so the Brain sees
 * the failure before its still-running siblings settle.
 */
export function isAbnormalTerminalJob(
  job: Pick<JobSnapshot, "status" | "loop_health" | "timeout_reason">,
): boolean {
  const status = String(job.status ?? "").trim().toLowerCase();
  if (ABNORMAL_TERMINAL_STATUSES.has(status)) {
    return true;
  }
  if (String(job.loop_health ?? "").trim().toLowerCase() === "tripped") {
    return true;
  }
  return String(job.timeout_reason ?? "").trim().toLowerCase() === "loop_guard";
}

/** Read the bounded summary the executor wrote for this job. */
export function readSummary(jobDir: string, max = SUMMARY_MAX_CHARS): string | null {
  for (const name of ["last_message.md", "last_message.txt"]) {
    try {
      const text = fs.readFileSync(path.join(jobDir, name), "utf8").trim();
      if (text) {
        return clip(text, max);
      }
    } catch {
      // fall through
    }
  }
  return null;
}

/**
 * True only when the transcript already shows one of our own wake-up lines for
 * this job. A bare job id is not enough: `dispatch_task` echoes the id back in
 * its result, so matching ids alone would suppress the real completion wake-up
 * for every task the main session dispatched.
 */
export function alreadyAcknowledged(transcriptPath: string | null, jobId: string): boolean {
  if (!transcriptPath) return false;
  return readBoundedTail(transcriptPath, 96 * 1024)
    .split("\n")
    .some((line) => line.includes("[Brawn]") && line.includes(jobId));
}

export function listJobDirs(stateDir: string): string[] {
  const jobsDir = path.join(stateDir, "jobs");
  try {
    return listJobIds(stateDir).map((id) => path.join(jobsDir, id));
  } catch {
    return [];
  }
}
