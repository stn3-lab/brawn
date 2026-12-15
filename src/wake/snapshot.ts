// JobSnapshot reading, abnormal terminal detection, log tail, summary reading,
// and wake notification formatting.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  ABNORMAL_FAILURE_STATUSES,
  ACTIVE_TASK_STATUSES,
  TERMINAL_FAILURE_STATUSES,
} from "../jobs/status";
import type { OriginLs } from "./ls_hub";
import type { WakeAnchor } from "./wake_anchor";
import type { WakeDeliveryAudit } from "./delivery_state";

type Dict = Record<string, any>;

export const TERMINAL_STATUSES = new Set([
  "completed",
  ...TERMINAL_FAILURE_STATUSES,
]);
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

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expandUser(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

export function resolveStateDir(env: Record<string, string | undefined> = process.env): string {
  for (const key of ["PLUGIN_DATA", "BRAWN_STATE_DIR"]) {
    const value = env[key];
    if (value && !value.includes("${")) {
      return path.resolve(expandUser(value));
    }
  }
  return path.join(os.homedir(), ".gemini", "antigravity", "plugin_data", "brawn");
}

function clip(text: string, max: number): string {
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

export interface JobSnapshot {
  job_id: string;
  status: string;
  task_title: string | null;
  exit_code: number | null;
  summary: string | null;
  worktree_branch: string | null;
  batch_id: string | null;
  origin_conversation_id: string | null;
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
  origin_ls?: OriginLs | null;
  wake_delivery?: WakeDeliveryAudit | null;
}

/** Read the fields the notifier needs from one job's meta.json. */
export function readJobSnapshot(jobDir: string): JobSnapshot | null {
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(jobDir, "meta.json"), "utf8"));
    if (!isDict(raw)) {
      return null;
    }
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
  return {
    job_id: jobId,
    status: String(meta.status || "unknown").toLowerCase(),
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
    loop_health:
      typeof meta.loop_health === "string" ? meta.loop_health.toLowerCase() : null,
    timeout_reason:
      typeof meta.timeout_reason === "string"
        ? meta.timeout_reason.toLowerCase()
        : null,
    review_status: reviewStatus,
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
      ? {
          at: Number(meta.wake_delivery.at) || 0,
          target_hub_pid: Number.isInteger(meta.wake_delivery.target_hub_pid)
            ? Number(meta.wake_delivery.target_hub_pid)
            : null,
          target_http_port: Number.isInteger(meta.wake_delivery.target_http_port)
            ? Number(meta.wake_delivery.target_http_port)
            : null,
          target_ls_version:
            typeof meta.wake_delivery.target_ls_version === "string"
              ? meta.wake_delivery.target_ls_version
              : null,
          ...(isDict(meta.wake_delivery.target_hub)
            ? {
                target_hub: {
                  pid: Number.isInteger(meta.wake_delivery.target_hub.pid)
                    ? Number(meta.wake_delivery.target_hub.pid)
                    : null,
                  http_port: Number.isInteger(meta.wake_delivery.target_hub.http_port)
                    ? Number(meta.wake_delivery.target_hub.http_port)
                    : null,
                  ls_version:
                    typeof meta.wake_delivery.target_hub.ls_version === "string"
                      ? meta.wake_delivery.target_hub.ls_version
                      : null,
                },
              }
            : {}),
          resolution_reason:
            typeof meta.wake_delivery.resolution_reason === "string"
              ? meta.wake_delivery.resolution_reason
              : null,
          verified: meta.wake_delivery.verified === true,
          verification:
            typeof meta.wake_delivery.verification === "string"
              ? meta.wake_delivery.verification
              : "unknown",
          attempts: Number(meta.wake_delivery.attempts) || 0,
          last_error:
            typeof meta.wake_delivery.last_error === "string"
              ? meta.wake_delivery.last_error
              : null,
          next_retry_at:
            typeof meta.wake_delivery.next_retry_at === "number"
              ? meta.wake_delivery.next_retry_at
              : null,
          ...(typeof meta.wake_delivery.wake_token === "string"
            ? { wake_token: meta.wake_delivery.wake_token }
            : {}),
          ...(typeof meta.wake_delivery.last_wake_nonce === "string"
            ? { last_wake_nonce: meta.wake_delivery.last_wake_nonce }
            : {}),
          ...(meta.wake_delivery.exhausted === true ? { exhausted: true } : {}),
        }
      : null,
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

/**
 * Jobs that are finished, not yet announced, and traceable to a conversation.
 *
 * Jobs without an origin (dispatched before this feature existed, or from a
 * tool call whose hook never ran) are skipped rather than broadcast blindly.
 */
export function pendingNotifications(
  jobs: JobSnapshot[],
  options: { conversationId?: string | null; batchId?: string | null } = {},
): JobSnapshot[] {
  const conversationId = options.conversationId ?? null;
  const batchId = options.batchId ?? null;
  return jobs.filter((job) => {
    if (!TERMINAL_STATUSES.has(job.status)) return false;
    if (job.notified_at !== null) return false;
    if (!job.origin_conversation_id) return false;
    if (conversationId && job.origin_conversation_id !== conversationId) return false;
    if (batchId && job.batch_id !== batchId) return false;
    return true;
  });
}

function statusWord(status: string): string {
  switch (status) {
    case "completed":
      return "完成";
    case "failed":
      return "失败";
    case "timed_out":
      return "超时";
    case "canceled":
      return "已取消";
    case "cancelled":
      return "已取消";
    case "interrupted":
      return "已中断";
    default:
      return status;
  }
}

function needsFailureClosure(job: JobSnapshot): boolean {
  if (isAbnormalTerminalJob(job)) return true;
  const status = String(job.status ?? "").trim().toLowerCase();
  if (status === "changes_requested") return true;
  const review = String(job.review_status ?? "").trim().toLowerCase().replace(/-/g, "_");
  return review === "changes_requested" || review === "rejected";
}

/**
 * Build the wake-up message.
 *
 * Batch jobs that finished in the same window collapse into one message: the
 * cost of a wake-up is dominated by replaying the conversation, not by the
 * length of this text, so fewer messages beats shorter messages.
 */
export function buildNotification(
  jobs: JobSnapshot[],
  options: {
    maxChars?: number;
    wakeToken?: string | null;
    /** The user chatted about another topic while these jobs ran. */
    continuity?: boolean;
  } = {},
): string {
  const maxChars = options.maxChars ?? DEFAULT_MAX_MESSAGE_CHARS;
  const token = typeof options.wakeToken === "string" ? options.wakeToken.trim() : "";
  const lines: string[] = [];
  if (jobs.length === 1) {
    const job = jobs[0];
    const title = job.task_title ? `「${job.task_title}」` : job.job_id;
    const exit = job.exit_code === null ? "" : `，exit ${job.exit_code}`;
    lines.push(`[Brawn] ${title} ${statusWord(job.status)}（${job.job_id}${exit}）${token ? ` [wake:${token}]` : ""}`);
  } else {
    lines.push(`[Brawn] ${jobs.length} 个子任务已结束${token ? ` [wake:${token}]` : ""}：`);
    for (const job of jobs) {
      const title = job.task_title ? `「${job.task_title}」` : job.job_id;
      const exit = job.exit_code === null ? "" : ` exit ${job.exit_code}`;
      lines.push(`- ${title}：${statusWord(job.status)}（${job.job_id}${exit}）`);
    }
  }
  for (const job of jobs) {
    if (job.summary) {
      lines.push(`${job.job_id}: ${clip(job.summary, SUMMARY_MAX_CHARS)}`);
    }
  }
  const branches = jobs
    .filter((job) => job.worktree_branch)
    .map((job) => `${job.job_id}=${job.worktree_branch}`);
  if (branches.length > 0) {
    lines.push(`worktree: ${branches.join(", ")}`);
  }
  if (options.continuity === true) {
    lines.push(
      "说明：你在任务运行期间聊过别的话题；请先简洁汇报上面的结果，再自然接续当前对话，不要忽略用户刚说的事。",
    );
  }
  if (jobs.some(needsFailureClosure)) {
    lines.push(
      "失败闭环：请对异常或需修改任务明确闭环（resume_task / 修复重试，或调用 cancel_task 归档放弃的任务），避免未处理告警残留。",
    );
  }
  lines.push(
    "下一步：上面的 summary 通常够用，直接继续下一阶段；只有缺关键细节时才调用一次 inspect_task。" +
      "不要再 schedule 轮询。",
  );
  return clip(lines.join("\n"), maxChars);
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
  try {
    const size = fs.statSync(transcriptPath).size;
    const start = Math.max(0, size - 96 * 1024);
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buffer = Buffer.alloc(size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      return buffer
        .toString("utf8")
        .split("\n")
        .some((line) => line.includes("[Brawn]") && line.includes(jobId));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export function listJobDirs(stateDir: string): string[] {
  const jobsDir = path.join(stateDir, "jobs");
  try {
    return fs
      .readdirSync(jobsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(jobsDir, entry.name));
  } catch {
    return [];
  }
}
