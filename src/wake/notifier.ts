// Zero-token completion notifier for Brawn executor jobs.
//
// The orchestrating conversation should not poll: it dispatches, says what it
// is waiting on, and ends its turn. This daemon watches `jobs/*/meta.json`
// (pure filesystem reads, no model calls) and, the moment a job reaches a
// terminal state, injects one short message into the originating Antigravity
// conversation through `agentapi send-message`. The conversation then resumes
// once, with everything it needs to review or dispatch the next phase.
//
// Design rules that keep this cheap:
//   * one notification per job, ever (`notified_at` stamped into meta.json)
//   * batch coalescing, so five parallel jobs cost one wake-up, not five
//   * a compact payload — the model re-reads the whole conversation on wake-up,
//     so every extra character of this message is paid for at full context size
//   * idle-gated: never interrupt a conversation that is mid-turn or the user
//     is actively typing into; retry on the next tick instead

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

import {
  findExecutableInPath,
  isExecutableFile,
  lookupWindowsEnv,
  pathFallbacksEnabled,
} from "../shared/executable";
import { resolveSpawnCommand, type SpawnCommand } from "../shared/utils";
import { conversationIdlePath } from "../shared/constants";
import {
  captureOriginLs,
  readHub,
  refreshHub,
  resolveTargetHubsForConversation,
  normalizeHub,
  type HubTargetResolution,
  type LsHubInfo,
  type LsHubInput,
  type OriginLs,
} from "./ls_hub";
import {
  conversationHeadAdvanced,
  conversationTranscriptPath,
  findWakeMarker,
  readConversationStepHead,
  type ConversationStepHead,
} from "./conversation_store";
import { normalizeLoopbackUrl } from "./platform_discovery";
import { ORPHAN_LOG_SETTLE_SEC } from "../jobs/jobs";
import { inferOutcomeFromLog, logQuietSec, readLogTail } from "../telemetry/outcome";
import {
  addPendingCompletion,
  confirmPendingCompletions,
  conversationTopicSwitched,
  latestConversationFinishedMs,
  listPendingCompletions,
  patchPendingCompletions,
  readConversationJobs,
  readPendingCompletions,
  type PendingCompletion,
} from "./pending_completions";
import {
  readWakeAnchor,
  wakeAnchorAdvanced,
  type WakeAnchor,
} from "./wake_anchor";
import {
  beginWakeInflight,
  cancelWakeInflight,
  claimWakeInflight,
} from "../shared/panel_session";
import { readUnifiedSettings, type InterjectedWakeMode } from "../shared/settings";
import { readSessionOrchestrationState } from "../shared/session_orchestration";
import {
  ABNORMAL_FAILURE_STATUSES,
  ACTIVE_TASK_STATUSES,
  SILENT_TERMINAL_STATUSES,
  TERMINAL_FAILURE_STATUSES,
} from "../jobs/status";
import {
  BRAIN_HOOK_FRESH_SEC,
  queryConversationRunState,
  readBrainHookState,
  readTranscriptTail,
} from "../cockpit/brain_state";

type Dict = Record<string, any>;

export interface WakeDeliveryAudit {
  at: number;
  target_hub_pid: number | null;
  target_http_port: number | null;
  target_ls_version: string | null;
  /** Nested alias for readers that prefer a hub object. */
  target_hub?: { pid: number | null; http_port: number | null; ls_version: string | null } | null;
  resolution_reason: string | null;
  verified: boolean;
  verification: string;
  attempts: number;
  last_error: string | null;
  next_retry_at: number | null;
  wake_token?: string | null;
  /** Nonce from the most recent send, rechecked before any retry. */
  last_wake_nonce?: string | null;
  /** True once MAX_WAKE_ATTEMPTS is reached; stops retry loops. */
  exhausted?: boolean;
}

export const WAKE_VERIFY_TIMEOUT_MS = 9_000;
export const WAKE_VERIFY_POLL_MS = 250;
export const WAKE_RETRY_BASE_SEC = 35;
export const WAKE_RETRY_MAX_SEC = 300;
export const MAX_WAKE_ATTEMPTS = 8;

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

const SUMMARY_MAX_CHARS = 900;
const LOG_TAIL_MAX_CHARS = 400;
const DEFAULT_IDLE_GRACE_SEC = 8;
// A Stop-hook verdict older than this is treated as stale (app crash, sleep),
// so the transcript-mtime fallback takes over again.
const DEFAULT_STOP_MAX_AGE_SEC = 600;
// A negative verdict ("still running") only holds for a short window: if AGY
// never sends another Stop hook we must not block the wake-up indefinitely.
const DEFAULT_STOP_BUSY_MAX_AGE_SEC = 120;
const DEFAULT_MAX_MESSAGE_CHARS = 1600;
// Staggered completions must not each pay for a full context replay. If this
// conversation was woken very recently, hold the remaining jobs for the next
// tick so they land in one message instead of three.
const DEFAULT_WAKE_COALESCE_SEC = 45;
// After the brain returns to IDLE, wait this long with no new user turn before
// delivering a completion the user chatted past. Short, configurable, and
// never a permanent suppression.
export const DEFAULT_WAKE_IDLE_DEBOUNCE_SEC = 5;
// A stuck queued/pending/running sibling must not block a finished sibling's
// wake forever. After this bounded settle window, wake the finished work.
export const DEFAULT_BATCH_SETTLE_MAX_SEC = 900;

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

function wakeStampPath(stateDir: string): string {
  return path.join(stateDir, "wake_sent.json");
}

/** Last wake-up time per conversation, so bursts of completions cost one wake. */
export function lastWakeAt(stateDir: string, conversationId: string): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(wakeStampPath(stateDir), "utf8"));
    if (!isDict(raw)) return null;
    const value = raw[conversationId];
    return typeof value === "number" ? value : null;
  } catch {
    return null;
  }
}

function stampWake(stateDir: string, conversationId: string, nowSec: number): void {
  let current: Dict = {};
  try {
    const raw = JSON.parse(fs.readFileSync(wakeStampPath(stateDir), "utf8"));
    if (isDict(raw)) current = raw;
  } catch {
    // Missing or corrupt state simply starts a fresh map.
  }
  const pruned: Dict = {};
  for (const [key, value] of Object.entries(current)) {
    if (typeof value === "number" && nowSec - value < 24 * 3600) {
      pruned[key] = value;
    }
  }
  pruned[conversationId] = nowSec;
  try {
    const target = wakeStampPath(stateDir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(pruned)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch {
    // Coalescing is an optimisation; failing to record it only costs tokens.
  }
}

/** True when the conversation's transcript has been quiet long enough to inject. */
export function transcriptIdle(
  transcriptPath: string | null | undefined,
  nowSec: number,
  graceSec = DEFAULT_IDLE_GRACE_SEC,
): boolean {
  if (graceSec <= 0) {
    return true;
  }
  if (!transcriptPath) {
    return true;
  }
  try {
    const stat = fs.statSync(transcriptPath);
    return nowSec - stat.mtimeMs / 1000 >= graceSec;
  } catch (error) {
    // A missing transcript means there is no pending turn to protect. Any
    // other stat failure is transient/unreadable: fail safe and re-check next
    // tick instead of injecting mid-turn.
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/**
 * Idle verdict for a conversation.
 *
 * Antigravity's `Stop` hook reports the authoritative `fullyIdle` flag; when it
 * has reported for this conversation we trust it (a stamp older than the grace
 * window is treated as stale so a killed app cannot wedge the notifier). Only
 * when no Stop hook has ever run do we fall back to transcript quiet time.
 */
export function conversationIdle(
  conversationId: string,
  transcriptPath: string | null | undefined,
  nowSec: number,
  options: { stateDir: string; graceSec?: number; stopMaxAgeSec?: number; stopBusyMaxAgeSec?: number },
): boolean {
  const graceSec = options.graceSec ?? DEFAULT_IDLE_GRACE_SEC;
  if (graceSec <= 0) {
    return true;
  }
  try {
    const raw = JSON.parse(
      fs.readFileSync(conversationIdlePath(conversationId, options.stateDir), "utf8"),
    );
    if (isDict(raw) && typeof raw.at === "number") {
      const age = nowSec - raw.at;
      const idle = raw.fully_idle === true;
      const maxAge = idle
        ? options.stopMaxAgeSec ?? DEFAULT_STOP_MAX_AGE_SEC
        : options.stopBusyMaxAgeSec ?? DEFAULT_STOP_BUSY_MAX_AGE_SEC;
      if (age <= maxAge) {
        return idle;
      }
    }
  } catch {
    // no Stop hook recorded yet; fall through
  }
  return transcriptIdle(transcriptPath, nowSec, graceSec);
}

export { readHub, conversationTranscriptPath };

/** Short, unique wake correlation token embedded in the injected message. */
export function createWakeToken(): string {
  return `gmw-${randomBytes(4).toString("hex")}`;
}

/** Persist the concise delivery audit; never marks the job notified. */
export function recordWakeDelivery(
  jobDir: string,
  audit: Partial<WakeDeliveryAudit> & { attempts?: number } = {},
): WakeDeliveryAudit | null {
  const metaPath = path.join(jobDir, "meta.json");
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (!isDict(raw)) return null;
    meta = raw;
  } catch {
    return null;
  }
  const previous: Dict = isDict(meta.wake_delivery) ? meta.wake_delivery : {};
  const attempts = Math.max(
    1,
    Number(audit.attempts ?? previous.attempts ?? 0) + (audit.attempts === undefined ? 1 : 0),
  );
  const next: WakeDeliveryAudit = {
    at: audit.at ?? Date.now() / 1000,
    target_hub_pid: audit.target_hub_pid ?? null,
    target_http_port: audit.target_http_port ?? null,
    target_ls_version: audit.target_ls_version ?? null,
    target_hub: audit.target_hub ?? (
      audit.target_http_port !== null && audit.target_http_port !== undefined
        ? {
            pid: audit.target_hub_pid ?? null,
            http_port: audit.target_http_port ?? null,
            ls_version: audit.target_ls_version ?? null,
          }
        : null
    ),
    resolution_reason: audit.resolution_reason ?? null,
    verified: audit.verified === true,
    verification: audit.verification ?? "unknown",
    attempts,
    last_error: audit.last_error ?? null,
    next_retry_at: audit.next_retry_at ?? null,
    ...(audit.wake_token ? { wake_token: audit.wake_token } : {}),
    ...(audit.last_wake_nonce
      ? { last_wake_nonce: audit.last_wake_nonce }
      : previous.last_wake_nonce
        ? { last_wake_nonce: String(previous.last_wake_nonce) }
        : {}),
    ...(audit.exhausted === true || previous.exhausted === true
      ? { exhausted: true }
      : {}),
  };
  const tmp = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({ ...meta, wake_delivery: next }, null, 2)}\n`,
      "utf8",
    );
    fs.renameSync(tmp, metaPath);
    return next;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
    return null;
  }
}

/** Bounded exponential backoff for an unverified/pending wake. */
export function wakeRetryDelaySec(attempts: number): number {
  const exponent = Math.max(0, Math.min(5, Math.trunc(attempts) - 1));
  return Math.min(WAKE_RETRY_MAX_SEC, WAKE_RETRY_BASE_SEC * 2 ** exponent);
}

/** Stamp `notified_at` so a job is announced exactly once, even across restarts. */
export function markNotified(jobDir: string, nowSec: number): boolean {
  const metaPath = path.join(jobDir, "meta.json");
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (!isDict(raw)) return false;
    meta = raw;
  } catch {
    return false;
  }
  if (typeof meta.notified_at === "number") {
    return true;
  }
  const tmp = `${metaPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify({ ...meta, notified_at: nowSec }, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, metaPath);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // best-effort cleanup
    }
    return false;
  }
}

/**
 * Record why a job's wake was deferred without changing its terminal outcome.
 *
 * Used by the soft-drain path when session orchestration is paused: the
 * completion is parked in the pending inbox and the job carries the reason so
 * the cockpit can explain why nothing was injected.
 */
export function markWakeDeferred(
  jobDir: string,
  nowSec: number,
  reason: string,
): boolean {
  const metaPath = path.join(jobDir, "meta.json");
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (!isDict(raw)) return false;
    meta = raw;
  } catch {
    return false;
  }
  const next = {
    ...meta,
    wake_deferred_at: nowSec,
    wake_deferred_reason: reason,
  };
  const tmp = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, metaPath);
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup
    }
    return false;
  }
}

/**
 * Record the first post-idle observation of a job whose conversation moved on.
 *
 * The timestamp is the debounce anchor: later ticks compare it with the
 * conversation's current wake anchor and only deliver after a quiet window.
 */
export function markWakeIdleDebounce(
  jobDir: string,
  nowSec: number,
  anchor: WakeAnchor | null,
): boolean {
  const metaPath = path.join(jobDir, "meta.json");
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (!isDict(raw)) return false;
    meta = raw;
  } catch {
    return false;
  }
  const next = {
    ...meta,
    wake_idle_since: nowSec,
    wake_idle_user_turns: anchor?.user_turns ?? null,
    wake_idle_last_user_ts: anchor?.last_user_ts ?? null,
  };
  const tmp = `${metaPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, metaPath);
    return true;
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup
    }
    return false;
  }
}

const AGENTAPI_WRAPPER_MAX_BYTES = 4096;
const AGENTAPI_WINDOWS_BIN_NAMES = [
  "agentapi.bat",
  "agentapi.cmd",
  "agentapi.exe",
  "agentapi",
] as const;
const AGENTAPI_BATCH_TRIVIAL_LINE_RE =
  /^\s*(?:@?echo\s+off|rem(?:\s|$)|::|@?setlocal\b|@?endlocal\b)/i;
const AGENTAPI_BATCH_QUOTED_EXE_RE =
  /^\s*@?(?:call\s+)?"((?:[^"\r\n]*[\\/])?language_server[^"\\/\r\n]*\.exe)"\s+agentapi\s+%\*\s*$/i;
const AGENTAPI_BATCH_UNQUOTED_EXE_RE =
  /^\s*@?(?:call\s+)?((?:[^\s"&|<>^\r\n]*[\\/])?language_server[^\s"&|<>^\\/\r\n]*\.exe)\s+agentapi\s+%\*\s*$/i;

export interface ResolveAgentapiOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  /** Injectable existence check for deterministic cross-platform tests. */
  existsSync?: (filePath: string) => boolean;
  /** Injectable file reader for deterministic cross-platform tests. */
  readFileSync?: (filePath: string, encoding: "utf8") => string;
}

function readAgentapiWrapper(
  filePath: string,
  readFileSyncImpl?: (filePath: string, encoding: "utf8") => string,
): string | null {
  if (readFileSyncImpl) {
    try {
      const raw = readFileSyncImpl(filePath, "utf8");
      return typeof raw === "string"
        ? raw.slice(0, AGENTAPI_WRAPPER_MAX_BYTES)
        : null;
    } catch {
      return null;
    }
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0) {
      return null;
    }
    const length = Math.min(stat.size, AGENTAPI_WRAPPER_MAX_BYTES);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = fs.readSync(fd, buffer, offset, length - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function extractLanguageServerFromAgentapiWrapper(content: string): string | null {
  let matchedExe: string | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || AGENTAPI_BATCH_TRIVIAL_LINE_RE.test(line)) {
      continue;
    }
    const quoted = AGENTAPI_BATCH_QUOTED_EXE_RE.exec(line);
    const unquoted = quoted ? null : AGENTAPI_BATCH_UNQUOTED_EXE_RE.exec(line);
    const exePath = quoted?.[1] ?? unquoted?.[1] ?? null;
    if (!exePath || matchedExe !== null) {
      return null;
    }
    matchedExe = exePath;
  }
  return matchedExe;
}

function resolveWindowsAgentapiCandidate(
  candidate: string,
  args: string[],
  env: Record<string, string | undefined>,
  exists: (filePath: string) => boolean,
  readFileSyncImpl?: (filePath: string, encoding: "utf8") => string,
): SpawnCommand {
  const ext = path.win32.extname(candidate).toLowerCase();
  if (ext === ".bat" || ext === ".cmd") {
    const content = readAgentapiWrapper(candidate, readFileSyncImpl);
    const exePath = content
      ? extractLanguageServerFromAgentapiWrapper(content)
      : null;
    if (exePath && exists(exePath)) {
      return {
        command: exePath,
        args: ["agentapi", ...args],
        shell: false,
        windowsVerbatimArguments: false,
      };
    }
    return resolveSpawnCommand(candidate, args, "win32", env);
  }
  return {
    command: candidate,
    args: [...args],
    shell: false,
    windowsVerbatimArguments: false,
  };
}

/**
 * Resolve how to invoke `agentapi` cleanly across POSIX and Windows.
 *
 * On Windows, Antigravity ships `~/.gemini/antigravity/bin/agentapi.bat` as a
 * thin wrapper around `"<install>\resources\bin\language_server.exe" agentapi %*`.
 * Unwrapping that `.bat`/`.cmd` directly to `language_server.exe` with
 * `shell: false` prevents `cmd.exe` from truncating or mangling multi-line
 * wake messages containing quotes, non-ASCII characters, `&`, `|`, or `%`.
 */
export function resolveAgentapiInvocation(
  args: string[],
  options: ResolveAgentapiOptions = {},
): SpawnCommand {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists =
    options.existsSync ??
    ((candidate: string): boolean => isExecutableFile(candidate, platform));

  if (platform === "win32") {
    const homeDir =
      (options.homeDir && options.homeDir.trim()) ||
      lookupWindowsEnv(env, "USERPROFILE", "HOME") ||
      os.homedir();
    const agyBinDir = path.win32.join(homeDir, ".gemini", "antigravity", "bin");
    for (const name of AGENTAPI_WINDOWS_BIN_NAMES) {
      const candidate = path.win32.join(agyBinDir, name);
      if (exists(candidate)) {
        return resolveWindowsAgentapiCandidate(
          candidate,
          args,
          env,
          exists,
          options.readFileSync,
        );
      }
    }

    const localAppData =
      lookupWindowsEnv(env, "LOCALAPPDATA") ||
      path.win32.join(homeDir, "AppData", "Local");
    const programFiles =
      lookupWindowsEnv(env, "ProgramFiles") ||
      (pathFallbacksEnabled(env) ? "C:\\Program Files" : "");
    const directLanguageServers = [
      path.win32.join(
        localAppData,
        "Programs",
        "antigravity",
        "resources",
        "bin",
        "language_server.exe",
      ),
      ...(programFiles
        ? [
            path.win32.join(
              programFiles,
              "antigravity",
              "resources",
              "bin",
              "language_server.exe",
            ),
          ]
        : []),
    ];
    for (const lsExe of directLanguageServers) {
      if (exists(lsExe)) {
        return {
          command: lsExe,
          args: ["agentapi", ...args],
          shell: false,
          windowsVerbatimArguments: false,
        };
      }
    }

    const onPath = findExecutableInPath("agentapi", env, {
      platform: "win32",
      homeDir,
      probe: exists,
    });
    if (onPath) {
      return resolveWindowsAgentapiCandidate(
        onPath,
        args,
        env,
        exists,
        options.readFileSync,
      );
    }

    return { command: "agentapi", args: [...args], shell: false };
  }

  const homeDir =
    (options.homeDir && options.homeDir.trim()) ||
    (typeof env.HOME === "string" && env.HOME.trim()) ||
    os.homedir();
  const posixCandidate = path.posix.join(
    homeDir,
    ".gemini",
    "antigravity",
    "bin",
    "agentapi",
  );
  if (exists(posixCandidate)) {
    return { command: posixCandidate, args: [...args], shell: false };
  }
  return { command: "agentapi", args: [...args], shell: false };
}

export interface SendResult {
  ok: boolean;
  detail: string;
}

/**
 * Remove CSRF material from anything that may be logged or persisted.
 *
 * Child processes sometimes echo the request they made, which would otherwise
 * put a live token into `wake_delivery.last_error` or stderr logs.
 */
export function scrubWakeDetail(
  text: string,
  secrets: Array<string | null | undefined> = [],
): string {
  let value = String(text ?? "");
  for (const secret of secrets) {
    const token = typeof secret === "string" ? secret.trim() : "";
    if (token.length >= 4) {
      value = value.split(token).join("[redacted]");
    }
  }
  value = value.replace(
    /(ANTIGRAVITY_CSRF_TOKEN\s*[=:]\s*)[^\s"'`]+/gi,
    "$1[redacted]",
  );
  value = value.replace(
    /((?:x-antigravity-csrf-token|csrf-token|csrfToken)\s*[:=]\s*)[^\s"',;}]+/gi,
    "$1[redacted]",
  );
  return value;
}

/**
 * Inject one message into an Antigravity conversation.
 *
 * `agentapi send-message` goes through the language server, so the target
 * conversation resumes exactly as if the user had typed it — no extra
 * conversation, no extra system prompt.
 */
export async function sendWake(
  conversationId: string,
  message: string,
  options: {
    timeoutMs?: number;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    homeDir?: string;
    existsSync?: (filePath: string) => boolean;
    readFileSync?: (filePath: string, encoding: "utf8") => string;
    /** Owner hub resolved for this conversation; never an arbitrary first hub. */
    hub?: LsHubInput | null;
    daemonDir?: string;
    /** Injectable spawn for unit tests (child stdout/stderr redaction). */
    spawnImpl?: typeof spawn;
  } = {},
): Promise<SendResult> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  let hub: LsHubInfo | null;
  if (options.hub) {
    // Re-read the descriptor at wake time: tokens rotate and a stale in-memory
    // copy must never be trusted. A dead owner is a hard failure, not a retry
    // through another live hub (that would split the conversation's cursor).
    hub = refreshHub(options.hub);
    if (!hub) {
      return { ok: false, detail: "owner language server hub is no longer alive" };
    }
  } else {
    const address = normalizeLoopbackUrl(String(env.ANTIGRAVITY_LS_ADDRESS ?? ""));
    const token = String(env.ANTIGRAVITY_CSRF_TOKEN ?? "").trim();
    hub = address && token
      ? {
          httpPort: Number(address.match(/:(\d+)(?:\/)?$/)?.[1]) || 0,
          csrfToken: token,
          pid: null,
          httpsPort: null,
          lsVersion: null,
          hubFile: null,
          projectId: null,
          workspace: null,
        }
      : readHub(options.daemonDir);
    if (!hub || !hub.httpPort || !hub.csrfToken) {
      return { ok: false, detail: "language server hub descriptor not found" };
    }
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ANTIGRAVITY_LS_ADDRESS: `http://127.0.0.1:${hub.httpPort}`,
    ANTIGRAVITY_CSRF_TOKEN: hub.csrfToken,
  };
  if (env.PATH) {
    childEnv.PATH = env.PATH;
  }
  const runChild = options.spawnImpl ?? spawn;
  let invocation: SpawnCommand;
  try {
    invocation = resolveAgentapiInvocation(
      ["send-message", conversationId, message],
      {
        platform,
        env: options.env ?? childEnv,
        homeDir: options.homeDir,
        existsSync: options.existsSync,
        readFileSync: options.readFileSync,
      },
    );
  } catch (error) {
    return {
      ok: false,
      detail: scrubWakeDetail(
        error instanceof Error ? error.message : String(error),
        [hub?.csrfToken, env.ANTIGRAVITY_CSRF_TOKEN],
      ),
    };
  }
  return await new Promise<SendResult>((resolve) => {
    const child = runChild(invocation.command, invocation.args, {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      ...(platform === "win32" ? { windowsHide: true } : {}),
      ...(invocation.windowsVerbatimArguments !== undefined
        ? { windowsVerbatimArguments: invocation.windowsVerbatimArguments }
        : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 15000);
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        detail: scrubWakeDetail(error.message, [
          hub?.csrfToken,
          env.ANTIGRAVITY_CSRF_TOKEN,
        ]),
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const detail = scrubWakeDetail((stderr || stdout).trim().slice(0, 400), [
        hub?.csrfToken,
        env.ANTIGRAVITY_CSRF_TOKEN,
      ]);
      resolve({ ok: code === 0, detail: detail || `exit ${code}` });
    });
  });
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
function alreadyAcknowledged(transcriptPath: string | null, jobId: string): boolean {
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

export type WakeTargetResolver = (
  conversationId: string,
  context: { originLs: OriginLs[]; jobs: JobSnapshot[] },
) =>
  | HubTargetResolution
  | LsHubInput
  | null
  | Promise<HubTargetResolution | LsHubInput | null>;

export interface NotifierOptions {
  stateDir?: string;
  appDataDir?: string;
  daemonDir?: string;
  presenceDir?: string;
  idleGraceSec?: number;
  /** Quiet-idle window after mid-flight user chat (default 5s). */
  idleDebounceSec?: number;
  /** Millisecond alias for embedding hosts and tests. */
  idleDebounceMs?: number;
  /** Max age of a non-terminal batch sibling before it stops blocking (default 120s). */
  batchSettleMaxSec?: number;
  /** Minimum gap between wake-ups for one conversation; bursts coalesce. */
  wakeCoalesceSec?: number;
  maxMessageChars?: number;
  /** Send the wake-up; injectable for tests. Receives the owner hub. */
  deliver?: (
    conversationId: string,
    message: string,
    hub?: LsHubInfo | null,
    wakeToken?: string,
  ) => Promise<SendResult>;
  /** Override hub discovery/ownership resolution (unit tests). */
  resolveTarget?: WakeTargetResolver;
  /** Disable post-delivery verification (explicit opt-out only). */
  verifyDelivery?: boolean;
  verifyTimeoutMs?: number;
  verifyPollMs?: number;
  readStepHead?: (
    conversationId: string,
    options: { agyDataDir: string },
  ) => ConversationStepHead;
  isPidAlive?: (pid: number) => boolean;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  now?: () => number;
  /** Read-only settings override used only by tests. */
  interjectedWakeMode?: InterjectedWakeMode;
  interjectedWakeGraceSec?: number;
  /** Test/async override for the LS RPC run-state probe. */
  brainRpcResult?: boolean | null;
  pluginRoot?: string;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
}

export interface WakeVerificationResult {
  verified: boolean;
  reason: string;
  waited_ms: number;
}

export interface NotifierTickResult {
  sent: Array<{
    conversation_id: string;
    job_ids: string[];
    message: string;
    target_hub?: { pid: number | null; http_port: number; ls_version: string | null } | null;
    verification?: string;
  }>;
  skipped: Array<{ job_id: string; reason: string }>;
  /** Plan A auto-return pass summary (present on every tick). */
  auto_return?: AutoReturnTickResult;
}

function listJobDirs(stateDir: string): string[] {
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

function pidAlive(pid: number | null | undefined): boolean {
  if (!Number.isInteger(pid) || (pid ?? 0) <= 0) {
    return false;
  }
  try {
    process.kill(pid as number, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Close out jobs whose executor died while the server was not watching.
 *
 * The worker is detached, so it usually outlives an Antigravity restart. But if
 * it was killed at the same time (or the server died mid-finalize), meta.json
 * would stay `running` forever and the conversation would never be woken.
 * Treating a dead pid as interrupted recovers that case; a job that actually
 * finished already has a terminal status and is untouched.
 */
export function reconcileOrphanedJob(jobDir: string, nowSec: number): boolean {
  const metaPath = path.join(jobDir, "meta.json");
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (!isDict(raw)) return false;
    meta = raw;
  } catch {
    return false;
  }
  if (!RUNNING_STATUSES.has(String(meta.status || "").toLowerCase())) {
    return false;
  }
  const startedAt = Number(meta.created_at ?? 0);
  // Give a freshly spawned worker time to publish its pid and start running.
  // Without a creation stamp there is nothing to reason about; leave it be.
  if (!(startedAt > 0) || nowSec - startedAt < 30) {
    return false;
  }
  if (pidAlive(Number.isInteger(meta.pid) ? Number(meta.pid) : null)) {
    return false;
  }
  // The worker is gone but the server that owned it may have been restarted
  // before `finalize` could write the real outcome. Ask the worker's own log
  // first: reporting a successful job as "interrupted" makes the orchestrator
  // redo finished work, which is both misleading and expensive.
  // Give the last JSONL line a moment to land before deciding; a log that is
  // still being flushed would otherwise look like a mid-turn kill.
  const quietSec = logQuietSec(jobDir, nowSec);
  if (quietSec !== null && quietSec < ORPHAN_LOG_SETTLE_SEC) {
    return false;
  }
  const inferred = inferOutcomeFromLog(jobDir, typeof meta.executor === "string" ? meta.executor : null);
  const next = {
    ...meta,
    status: inferred ? inferred.status : "interrupted",
    exit_code: inferred ? inferred.exitCode : meta.exit_code,
    timeout_reason: inferred ? null : meta.timeout_reason ?? "worker_exited",
    finished_at: meta.finished_at ?? nowSec,
  };
  const tmp = `${metaPath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, metaPath);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // best effort
    }
    return false;
  }
}

function metaMtimeSec(path: string): number | null {
  try {
    return fs.statSync(path).mtimeMs / 1000;
  } catch {
    return null;
  }
}

export interface TerminationHooks {
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  kill?: (target: number, signal: NodeJS.Signals) => void;
  taskkill?: (pid: number) => boolean;
}

function runTaskkill(pid: number): boolean {
  try {
    const result = spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      encoding: "utf8",
      stdio: "ignore",
      timeout: 5000,
      windowsHide: true,
    });
    return !result.error && result.status === 0;
  } catch {
    return false;
  }
}

/** Stop a detached job, verifying liveness before reporting success. */
export function terminateJobProcess(
  pid: number,
  hooks: TerminationHooks = {},
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const platform = hooks.platform ?? process.platform;
  const isAlive = hooks.isAlive ?? pidAlive;
  const kill =
    hooks.kill ??
    ((target: number, signal: NodeJS.Signals): void => {
      process.kill(target, signal);
    });

  if (platform === "win32") {
    const taskkillOk = hooks.taskkill ? hooks.taskkill(pid) : runTaskkill(pid);
    if (taskkillOk && !isAlive(pid)) return true;
    try {
      kill(pid, "SIGKILL");
    } catch {
      // Process already gone or fallback kill failed.
    }
    return !isAlive(pid);
  }

  let signaled = false;
  try {
    kill(-pid, "SIGTERM");
    signaled = true;
  } catch {
    // Fall back to the single pid below.
  }
  if (!signaled) {
    try {
      kill(pid, "SIGTERM");
      signaled = true;
    } catch {
      // Process already gone or signal denied.
    }
  }
  if (!signaled) return !isAlive(pid);
  if (!isAlive(pid)) return true;
  let killed = false;
  try {
    kill(-pid, "SIGKILL");
    killed = true;
  } catch {
    try {
      kill(pid, "SIGKILL");
      killed = true;
    } catch {
      // Process already gone or signal denied.
    }
  }
  // SIGKILL cannot be caught; delivery is success even if a zombie remains
  // visible until its parent reaps it.
  return killed || !isAlive(pid);
}

/**
 * Keep supervising a job whose owning MCP process is gone.
 *
 * The worker is detached and keeps running, but the supervisor loop that
 * refreshes `heartbeat_at` and enforces idle/wall-clock budgets dies with the
 * server. Without this, a restarted app would show a stale heartbeat forever
 * and a hung executor would never be reaped.
 */
export function superviseRunningJob(jobDir: string, nowSec: number): "ok" | "timed_out" | "skipped" {
  const metaPath = path.join(jobDir, "meta.json");
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (!isDict(raw)) return "skipped";
    meta = raw;
  } catch {
    return "skipped";
  }
  if (!RUNNING_STATUSES.has(String(meta.status || "").toLowerCase())) {
    return "skipped";
  }
  const pid = Number(meta.pid);
  if (!pidAlive(Number.isInteger(pid) ? pid : null)) {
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
        fs.writeFileSync(
          `${metaPath}.${process.pid}.tmp`,
          `${JSON.stringify({ ...meta, last_output_at: stamp, heartbeat_at: stamp }, null, 2)}\n`,
          "utf8",
        );
        fs.renameSync(`${metaPath}.${process.pid}.tmp`, metaPath);
      } catch {
        // best effort
      }
    }
    return "ok";
  }

  if (!terminateJobProcess(pid)) {
    // Leave the job running so the next supervision tick can retry; never
    // record a timeout for a worker that was not actually stopped.
    return "skipped";
  }
  const next = {
    ...meta,
    status: "timed_out",
    timeout_reason: reason,
    finished_at: nowSec,
    heartbeat_at: new Date(activityAt * 1000).toISOString(),
  };
  try {
    fs.writeFileSync(`${metaPath}.${process.pid}.tmp`, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(`${metaPath}.${process.pid}.tmp`, metaPath);
  } catch {
    return "skipped";
  }
  return "timed_out";
}

function normalizeTargetResolution(
  value: HubTargetResolution | LsHubInput | null,
): HubTargetResolution {
  if (!value) {
    return {
      hub: null,
      hubs: [],
      target: null,
      reason: "no_live_hub",
      ownerPid: null,
      lockedByLiveHub: false,
      liveHubCount: 0,
      detail: null,
    };
  }
  if (typeof (value as LsHubInput).httpPort === "number") {
    const hub = normalizeHub(value as LsHubInput);
    return {
      hub,
      hubs: [hub],
      target: hub,
      reason: "single_live",
      ownerPid: hub.pid,
      lockedByLiveHub: false,
      liveHubCount: 1,
      detail: null,
    };
  }
  const resolution = value as HubTargetResolution;
  const rawHub = resolution.hub ?? resolution.target ?? resolution.hubs?.[0] ?? null;
  const hub = rawHub ? normalizeHub(rawHub) : null;
  return {
    ...resolution,
    hub,
    hubs: hub ? [hub] : [],
    target: hub,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** Poll the conversation for a step-head advance or the correlation marker. */
export async function verifyWakeDelivery(options: {
  conversationId: string;
  wakeToken: string;
  baseline: ConversationStepHead;
  agyDataDir: string;
  timeoutMs?: number;
  pollMs?: number;
  verifyDelivery?: boolean;
  readStepHead?: NotifierOptions["readStepHead"];
  readMarker?: (token: string) => boolean;
}): Promise<WakeVerificationResult> {
  const started = Date.now();
  if (options.verifyDelivery === false) {
    return { verified: true, reason: "verification_disabled", waited_ms: 0 };
  }
  const readHead = (): ConversationStepHead =>
    options.readStepHead?.(options.conversationId, {
      agyDataDir: options.agyDataDir,
    }) ??
    readConversationStepHead(options.conversationId, {
      agyDataDir: options.agyDataDir,
    });
  const markerSeen = (): boolean =>
    options.readMarker?.(options.wakeToken) ??
    findWakeMarker(options.conversationId, options.wakeToken, {
      agyDataDir: options.agyDataDir,
    });

  const dbState =
    options.baseline.db.state ??
    (options.baseline.db.available ? "available" : "absent");
  // A missing DB is NOT proof of delivery. The explicit `verifyDelivery:false`
  // opt-out above is the only way to skip verification; otherwise a real
  // `[wake:...]` marker or a transcript/step advance is required.

  const timeoutMs = Math.max(0, options.timeoutMs ?? WAKE_VERIFY_TIMEOUT_MS);
  const pollMs = Math.max(1, options.pollMs ?? WAKE_VERIFY_POLL_MS);
  const deadline = started + timeoutMs;
  let lastHead = options.baseline;

  for (;;) {
    const head = readHead();
    lastHead = head;
    if (dbState === "available" && conversationHeadAdvanced(options.baseline, head)) {
      return { verified: true, reason: "step_head_advanced", waited_ms: Date.now() - started };
    }
    if (
      dbState !== "available" &&
      head.transcript.available &&
      conversationHeadAdvanced(options.baseline, head)
    ) {
      return {
        verified: true,
        reason:
          dbState === "unreadable"
            ? "transcript_advanced_after_unreadable_db"
            : "transcript_advanced_after_absent_db",
        waited_ms: Date.now() - started,
      };
    }
    if (markerSeen()) {
      return { verified: true, reason: "marker_observed", waited_ms: Date.now() - started };
    }
    if (Date.now() >= deadline) {
      return {
        verified: false,
        reason:
          dbState === "unreadable"
            ? "db_unreadable_no_advance_or_marker"
            : dbState === "absent"
              ? "db_absent_no_marker_or_transcript_advance"
              : `no_step_advance_or_marker (db steps=${lastHead.db.stepCount})`,
        waited_ms: Date.now() - started,
      };
    }
    await sleepMs(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

/** One scan: notify every finished-but-unannounced job, batched per conversation. */
export async function runNotifierTick(options: NotifierOptions = {}): Promise<NotifierTickResult> {
  const stateDir = options.stateDir ?? resolveStateDir();
  const appDataDir = options.appDataDir ?? path.join(os.homedir(), ".gemini", "antigravity");
  const daemonDir = options.daemonDir ?? path.join(appDataDir, "daemon");
  const presenceDir = options.presenceDir ?? path.join(appDataDir, "presence");
  const idleGraceSec = options.idleGraceSec ?? DEFAULT_IDLE_GRACE_SEC;
  const coalesceSec = options.wakeCoalesceSec ?? DEFAULT_WAKE_COALESCE_SEC;
  const nowSec = options.now ? options.now() : Date.now() / 1000;
  const envDebounceMs = Number(
    (options.env ?? process.env).BRAWN_WAKE_IDLE_DEBOUNCE_MS,
  );
  const explicitDebounceMs =
    typeof options.idleDebounceMs === "number" &&
    Number.isFinite(options.idleDebounceMs) &&
    options.idleDebounceMs >= 0
      ? options.idleDebounceMs
      : null;
  const idleDebounceSec =
    explicitDebounceMs !== null
      ? explicitDebounceMs / 1000
      : options.idleDebounceSec ??
        (Number.isFinite(envDebounceMs) && envDebounceMs >= 0
          ? envDebounceMs / 1000
          : DEFAULT_WAKE_IDLE_DEBOUNCE_SEC);
  const envBatchSettleSec = Number(
    (options.env ?? process.env).BRAWN_BATCH_SETTLE_MAX_SEC,
  );
  const batchSettleMaxSec =
    options.batchSettleMaxSec ??
    (Number.isFinite(envBatchSettleSec) && envBatchSettleSec >= 0
      ? envBatchSettleSec
      : DEFAULT_BATCH_SETTLE_MAX_SEC);
  const result: NotifierTickResult = { sent: [], skipped: [] };
  const readHead = (conversationId: string): ConversationStepHead =>
    options.readStepHead?.(conversationId, { agyDataDir: appDataDir }) ??
    readConversationStepHead(conversationId, { agyDataDir: appDataDir });
  const deliver =
    options.deliver ??
    ((conversationId: string, message: string, hub?: LsHubInfo | null) =>
      sendWake(conversationId, message, { hub }));

  const pendingAudit = (
    dir: string,
    resolution: HubTargetResolution,
    error: string,
    now: number,
    extra: Partial<WakeDeliveryAudit> = {},
  ): WakeDeliveryAudit | null => {
    const current = readJobSnapshot(dir);
    const previousAttempts = current?.wake_delivery?.attempts ?? 0;
    const attempts = previousAttempts + 1;
    const cleanError = scrubWakeDetail(error, [resolution.hub?.csrfToken]);
    const exhausted = attempts >= MAX_WAKE_ATTEMPTS;
    return recordWakeDelivery(dir, {
      at: now,
      target_hub_pid: resolution.hub?.pid ?? null,
      target_http_port: resolution.hub?.httpPort ?? null,
      target_ls_version: resolution.hub?.lsVersion ?? null,
      resolution_reason: resolution.reason,
      verified: false,
      verification: cleanError,
      attempts,
      last_error: cleanError,
      next_retry_at: exhausted ? null : now + wakeRetryDelaySec(attempts),
      exhausted,
      ...extra,
    });
  };

  interface PendingWakeEntry {
    dir: string;
    job: JobSnapshot;
    /** The conversation moved on while this job ran. */
    continuity: boolean;
  }
  const snapshots: Array<{ dir: string; job: JobSnapshot }> = [];
  for (const jobDir of listJobDirs(stateDir)) {
    reconcileOrphanedJob(jobDir, nowSec);
    superviseRunningJob(jobDir, nowSec);
    const job = readJobSnapshot(jobDir);
    if (job) snapshots.push({ dir: jobDir, job });
  }
  const batchSiblings = new Map<string, JobSnapshot[]>();
  for (const { job } of snapshots) {
    if (!job.origin_conversation_id || !job.batch_id) continue;
    const key = `${job.origin_conversation_id}\u0000${job.batch_id}`;
    const list = batchSiblings.get(key) ?? [];
    list.push(job);
    batchSiblings.set(key, list);
  }

  const byConversation = new Map<string, PendingWakeEntry[]>();
  for (const { dir: jobDir, job } of snapshots) {
    if (!TERMINAL_STATUSES.has(job.status)) continue;
    if (job.notified_at !== null) continue;
    if (!job.origin_conversation_id) {
      result.skipped.push({ job_id: job.job_id, reason: "no origin conversation" });
      continue;
    }
    // Intentional cancellations are silent: no wake, no bell, no red light.
    if (SILENT_TERMINAL_STATUSES.has(job.status)) {
      result.skipped.push({ job_id: job.job_id, reason: "canceled task is silent" });
      continue;
    }
    const transcript = conversationTranscriptPath(job.origin_conversation_id, appDataDir);
    if (alreadyAcknowledged(transcript, job.job_id)) {
      markNotified(jobDir, nowSec);
      result.skipped.push({ job_id: job.job_id, reason: "already seen in transcript" });
      continue;
    }
    // Soft drain: while orchestration is explicitly paused for this session,
    // never inject a wake-up. Park the completion in the pending inbox so the
    // cockpit can surface it and a later re-enable resumes auto-return.
    // `.explicit === false` (not `!active`) keeps sessions that merely inherit
    // the global mode on their existing delivery path.
    if (
      readSessionOrchestrationState(
        job.origin_conversation_id,
        stateDir,
        options.env,
      ).explicit === false
    ) {
      const summary = readSummary(jobDir);
      const message = buildNotification(
        [{ ...job, summary }],
        { maxChars: options.maxMessageChars },
      );
      addPendingCompletion(stateDir, {
        id: job.job_id,
        job_id: job.job_id,
        conversation_id: job.origin_conversation_id,
        batch_id: job.batch_id,
        task_title: job.task_title,
        status: job.status,
        summary,
        message,
        created_at:
          Number.isFinite(job.created_at) && (job.created_at ?? 0) > 0
            ? (job.created_at as number)
            : nowSec,
        wake_deferred_at: nowSec,
        wake_deferred_reason: "orchestration_paused",
        confirmed_at: null,
        confirmed_by: null,
        hold_manual: true,
        hold_reason: "orchestration_paused",
        auto_return_at: null,
      });
      markWakeDeferred(jobDir, nowSec, "orchestration_paused");
      markNotified(jobDir, nowSec);
      result.skipped.push({
        job_id: job.job_id,
        reason: "orchestration paused; queued pending",
      });
      continue;
    }
    const batchKey =
      job.batch_id && job.origin_conversation_id
        ? `${job.origin_conversation_id}\u0000${job.batch_id}`
        : "";
    const siblings = batchKey ? batchSiblings.get(batchKey) ?? [] : [];
    const batchHasError = siblings.some(
      (sibling) => sibling.job_id !== job.job_id && isAbnormalTerminalJob(sibling),
    );
    // Normal completions wait for the whole batch to settle so siblings land in
    // one consolidated wake. An error in the batch breaks that barrier: the
    // Brain should see the failure promptly even while siblings still run.
    // A sibling that has been non-terminal longer than the bounded settle
    // window is stale and stops blocking so a stuck queue cannot wedge wakes.
    const blockingSibling = siblings.some((sibling) => {
      if (sibling.job_id === job.job_id) return false;
      if (!RUNNING_STATUSES.has(sibling.status)) return false;
      const created = Number(sibling.created_at) || 0;
      if (created <= 0) return false;
      return nowSec - created < batchSettleMaxSec;
    });
    if (job.status === "completed" && !batchHasError && blockingSibling) {
      result.skipped.push({
        job_id: job.job_id,
        reason: "waiting for batch siblings to settle",
      });
      continue;
    }

    const currentAnchor = readWakeAnchor(job.origin_conversation_id, {
      appDataDir,
      nowSec,
    });
    const baselineReliable =
      job.wake_anchor !== null &&
      job.wake_anchor !== undefined &&
      job.wake_anchor.reliable !== false;
    if (
      baselineReliable &&
      (currentAnchor === null || currentAnchor.reliable === false)
    ) {
      result.skipped.push({
        job_id: job.job_id,
        reason: "wake anchor unavailable; re-checking next tick",
      });
      continue;
    }
    if (
      !conversationIdle(job.origin_conversation_id, transcript, nowSec, {
        stateDir,
        graceSec: idleGraceSec,
      })
    ) {
      result.skipped.push({ job_id: job.job_id, reason: "conversation busy" });
      continue;
    }

    // The user chatted while this job ran. Do not swallow the wake: once the
    // brain is IDLE, wait a short quiet window with no further user turns and
    // then deliver normally with a continuity note.
    const advanced = wakeAnchorAdvanced(job.wake_anchor ?? null, currentAnchor);
    if (advanced && idleDebounceSec > 0) {
      const since = job.wake_idle_since;
      const storedTurns = job.wake_idle_user_turns;
      const storedTs = job.wake_idle_last_user_ts;
      const currentTurns = currentAnchor?.user_turns ?? null;
      const currentTs = currentAnchor?.last_user_ts ?? null;
      const turnsChanged =
        since === null ||
        (currentTurns !== null &&
          (storedTurns === null ||
            storedTurns === undefined ||
            currentTurns > storedTurns));
      const tsChanged =
        since !== null &&
        currentTs !== null &&
        storedTs !== null &&
        storedTs !== undefined &&
        currentTs > storedTs + 0.001;
      if (turnsChanged || tsChanged) {
        if (!markWakeIdleDebounce(jobDir, nowSec, currentAnchor)) {
          result.skipped.push({
            job_id: job.job_id,
            reason: "idle debounce stamp failed; retrying next tick",
          });
          continue;
        }
        result.skipped.push({
          job_id: job.job_id,
          reason: `quiet-idle debounce started (${Math.round(idleDebounceSec)}s)`,
        });
        continue;
      }
      const elapsed = nowSec - (since as number);
      if (elapsed < idleDebounceSec) {
        result.skipped.push({
          job_id: job.job_id,
          reason: `quiet-idle debounce (${Math.ceil(idleDebounceSec - elapsed)}s left)`,
        });
        continue;
      }
    }

    const bucket = byConversation.get(job.origin_conversation_id) ?? [];
    bucket.push({ dir: jobDir, job, continuity: advanced });
    byConversation.set(job.origin_conversation_id, bucket);
  }

  const processGroup = async (
    group: [string, PendingWakeEntry[]],
  ): Promise<{
    sent: NotifierTickResult["sent"];
    skipped: NotifierTickResult["skipped"];
  }> => {
    const [conversationId, initialEntries] = group;
    const sent: NotifierTickResult["sent"] = [];
    const skipped: NotifierTickResult["skipped"] = [];
    let entries = initialEntries;

    // A previous send may have landed after its verification window closed.
    // Re-check its nonce before injecting a duplicate.
    const recovered: string[] = [];
    const stillPending: typeof entries = [];
    for (const entry of entries) {
      const nonce = entry.job.wake_delivery?.last_wake_nonce;
      if (
        nonce &&
        entry.job.wake_delivery?.verified === false &&
        findWakeMarker(conversationId, nonce, { agyDataDir: appDataDir })
      ) {
        markNotified(entry.dir, nowSec);
        const attempts = (entry.job.wake_delivery?.attempts ?? 0) + 1;
        recordWakeDelivery(entry.dir, {
          at: nowSec,
          target_hub_pid: entry.job.wake_delivery?.target_hub_pid ?? null,
          target_http_port: entry.job.wake_delivery?.target_http_port ?? null,
          target_ls_version: entry.job.wake_delivery?.target_ls_version ?? null,
          resolution_reason: entry.job.wake_delivery?.resolution_reason ?? null,
          verified: true,
          verification: "late_marker_confirmed",
          attempts,
          last_error: null,
          next_retry_at: null,
          wake_token: nonce,
          last_wake_nonce: nonce,
        });
        recovered.push(entry.job.job_id);
      } else {
        stillPending.push(entry);
      }
    }
    if (recovered.length > 0) {
      stampWake(stateDir, conversationId, nowSec);
      sent.push({
        conversation_id: conversationId,
        job_ids: recovered,
        message: "",
        verification: "late_marker_confirmed",
      });
    }
    entries = stillPending;
    if (entries.length === 0) {
      return { sent, skipped };
    }

    const previousWake = lastWakeAt(stateDir, conversationId);
    if (previousWake !== null && nowSec - previousWake < coalesceSec) {
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: "recent wake-up; coalescing",
      });
      return { sent, skipped };
    }

    // Permanently failing deliveries settle instead of looping forever.
    const exhaustedEntries = entries.filter(
      (entry) => (entry.job.wake_delivery?.attempts ?? 0) >= MAX_WAKE_ATTEMPTS,
    );
    for (const entry of exhaustedEntries) {
      if (entry.job.wake_delivery?.exhausted !== true) {
        recordWakeDelivery(entry.dir, {
          at: nowSec,
          target_hub_pid: entry.job.wake_delivery?.target_hub_pid ?? null,
          target_http_port: entry.job.wake_delivery?.target_http_port ?? null,
          target_ls_version: entry.job.wake_delivery?.target_ls_version ?? null,
          resolution_reason: entry.job.wake_delivery?.resolution_reason ?? null,
          verified: false,
          verification: entry.job.wake_delivery?.verification ?? "max_wake_attempts",
          attempts: entry.job.wake_delivery?.attempts ?? MAX_WAKE_ATTEMPTS,
          last_error: entry.job.wake_delivery?.last_error ?? "max_wake_attempts",
          next_retry_at: null,
          exhausted: true,
        });
      }
    }
    const exhaustedIds = new Set(exhaustedEntries.map((entry) => entry.job.job_id));
    entries = entries.filter((entry) => !exhaustedIds.has(entry.job.job_id));
    if (exhaustedEntries.length > 0) {
      skipped.push({
        job_id: [...exhaustedIds].join(","),
        reason: `max wake attempts reached (${MAX_WAKE_ATTEMPTS})`,
      });
    }
    if (entries.length === 0) {
      return { sent, skipped };
    }

    // A previous unverified delivery holds the whole conversation back until
    // the bounded backoff expires. One wake per conversation means one shared
    // retry clock.
    const retryAt = Math.max(
      ...entries.map((item) => item.job.wake_delivery?.next_retry_at ?? 0),
    );
    if (retryAt > nowSec) {
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: `delivery retry backoff (${Math.ceil(retryAt - nowSec)}s)`,
      });
      return { sent, skipped };
    }

    const origins = entries
      .map((item) => item.job.origin_ls)
      .filter((origin): origin is OriginLs => origin !== null);
    let resolution: HubTargetResolution;
    try {
      resolution = options.resolveTarget
        ? normalizeTargetResolution(
            await options.resolveTarget(conversationId, {
              originLs: origins,
              jobs: entries.map((item) => item.job),
            }),
          )
        : await resolveTargetHubsForConversation(conversationId, {
            daemonDir,
            presenceDir,
            originLs: origins,
            isPidAlive: options.isPidAlive,
            lockOwnerResolver: options.lockOwnerResolver,
            now: () => nowSec,
          });
    } catch (error) {
      resolution = normalizeTargetResolution(null);
      resolution.detail = error instanceof Error ? error.message : String(error);
    }
    if (!resolution.hub) {
      // No proven owner: queue as pending. Never guess another window's hub —
      // writing through a second LS overwrites the conversation cursor.
      for (const item of entries) {
        pendingAudit(
          item.dir,
          resolution,
          resolution.lockedByLiveHub
            ? "owner_hub_missing"
            : resolution.reason === "ambiguous"
              ? "ambiguous_hub_ownership"
              : resolution.reason === "owner_unknown"
                ? "presence_lock_indeterminate"
                : "no_owner_hub",
          nowSec,
        );
      }
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: `queued pending: ${resolution.reason}${
          resolution.lockedByLiveHub ? " (live presence owner, no route)" : ""
        }`,
      });
      return { sent, skipped };
    }

    const claimed: PendingWakeEntry[] = [];
    for (const entry of entries) {
      const summary = readSummary(entry.dir);
      claimed.push({ ...entry, job: { ...entry.job, summary } });
    }
    if (claimed.length === 0) {
      skipped.push({
        job_id: entries.map((item) => item.job.job_id).join(","),
        reason: "no notifiable jobs",
      });
      return { sent, skipped };
    }

    const wakeToken = createWakeToken();
    const message = buildNotification(
      claimed.map((item) => item.job),
      {
        maxChars: options.maxMessageChars,
        wakeToken,
        continuity: claimed.some((item) => item.continuity),
      },
    );
    // Capture the DB step head BEFORE delivery. `agentapi` exiting 0 only means
    // the prompt was accepted; the step head/marker proves it actually landed.
    const baseline = readHead(conversationId);
    // Mark the wake as in-flight BEFORE delivery: its PreInvocation hook must
    // not be mistaken for a human prompt that could hijack a manual `+` panel.
    const inflightToken = beginWakeInflight(stateDir, conversationId, nowSec);
    let delivered: SendResult;
    try {
      delivered = await deliver(conversationId, message, resolution.hub, wakeToken);
    } catch (error) {
      cancelWakeInflight(stateDir, conversationId, inflightToken);
      const detail = scrubWakeDetail(
        error instanceof Error ? error.message : String(error),
        [resolution.hub.csrfToken],
      );
      for (const item of claimed) {
        pendingAudit(item.dir, resolution, detail, nowSec, {
          wake_token: wakeToken,
          last_wake_nonce: wakeToken,
        });
      }
      skipped.push({
        job_id: claimed.map((item) => item.job.job_id).join(","),
        reason: `delivery failed: ${detail}`,
      });
      return { sent, skipped };
    }
    if (!delivered.ok) {
      // Nothing was injected: drop the marker so a later genuine prompt is
      // never consumed as a wake-up.
      cancelWakeInflight(stateDir, conversationId, inflightToken);
      const detail = scrubWakeDetail(delivered.detail, [resolution.hub.csrfToken]);
      for (const item of claimed) {
        pendingAudit(item.dir, resolution, detail, nowSec, {
          wake_token: wakeToken,
        });
      }
      skipped.push({
        job_id: claimed.map((item) => item.job.job_id).join(","),
        reason: `delivery failed: ${detail}`,
      });
      options.log?.(`[brawn] wake-up failed for ${conversationId}: ${detail}`);
      return { sent, skipped };
    }

    const verification = await verifyWakeDelivery({
      conversationId,
      wakeToken,
      baseline,
      agyDataDir: appDataDir,
      verifyDelivery: options.verifyDelivery,
      timeoutMs: options.verifyTimeoutMs,
      pollMs: options.verifyPollMs,
      readStepHead: options.readStepHead,
    });
    if (!verification.verified) {
      // Exit 0 without an observed step/marker: do not mark notified. Clear the
      // inflight token so a later genuine prompt cannot be mistaken for this
      // wake, and retry after a bounded backoff.
      cancelWakeInflight(stateDir, conversationId, inflightToken);
      for (const item of claimed) {
        pendingAudit(item.dir, resolution, verification.reason, nowSec, {
          wake_token: wakeToken,
          last_wake_nonce: wakeToken,
          verification: verification.reason,
        });
      }
      skipped.push({
        job_id: claimed.map((item) => item.job.job_id).join(","),
        reason: `delivery unverified: ${verification.reason}`,
      });
      options.log?.(
        `[brawn] wake-up unverified for ${conversationId}: ${verification.reason}`,
      );
      return { sent, skipped };
    }

    for (const item of claimed) {
      markNotified(item.dir, nowSec);
      const current = readJobSnapshot(item.dir);
      const attempts = (current?.wake_delivery?.attempts ?? 0) + 1;
      recordWakeDelivery(item.dir, {
        at: nowSec,
        target_hub_pid: resolution.hub.pid,
        target_http_port: resolution.hub.httpPort,
        target_ls_version: resolution.hub.lsVersion,
        resolution_reason: resolution.reason,
        verified: true,
        verification: verification.reason,
        attempts,
        last_error: null,
        next_retry_at: null,
        wake_token: wakeToken,
        last_wake_nonce: wakeToken,
      });
    }
    stampWake(stateDir, conversationId, nowSec);
    sent.push({
      conversation_id: conversationId,
      job_ids: claimed.map((item) => item.job.job_id),
      message,
      target_hub: {
        pid: resolution.hub.pid,
        http_port: resolution.hub.httpPort,
        ls_version: resolution.hub.lsVersion,
      },
      verification: verification.reason,
    });
    return { sent, skipped };
  };

  // Independent conversations (windows) progress concurrently so one 9s
  // verification cannot delay every other wake-up. Bounded to 4 at a time.
  const groups = [...byConversation.entries()];
  const CONCURRENCY = 4;
  for (let index = 0; index < groups.length; index += CONCURRENCY) {
    const chunk = groups.slice(index, index + CONCURRENCY);
    const settled = await Promise.allSettled(chunk.map((group) => processGroup(group)));
    for (let offset = 0; offset < settled.length; offset += 1) {
      const outcome = settled[offset];
      if (outcome.status === "fulfilled") {
        result.sent.push(...outcome.value.sent);
        result.skipped.push(...outcome.value.skipped);
      } else {
        const conversationId = chunk[offset]?.[0] ?? "unknown";
        const detail = scrubWakeDetail(
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
        );
        options.log?.(`[brawn] notifier group failed for ${conversationId}: ${detail}`);
        result.skipped.push({
          job_id: chunk[offset]?.[1].map((item) => item.job.job_id).join(",") ?? "",
          reason: `notifier group error: ${detail}`,
        });
      }
    }
  }

  // Plan A: drive unconfirmed completions toward a quiet-idle auto-return.
  // Runs after the scan so siblings completing in this tick land in the same
  // inbox wave, and concurrently across conversations so one merge/verification
  // can never block another window.
  try {
    result.auto_return = await runAutoReturnTick({
      ...options,
      stateDir,
      appDataDir,
      daemonDir,
      presenceDir,
    });
  } catch (error) {
    options.log?.(
      `[brawn] auto-return pass failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return result;
}

function stopVerdict(
  conversationId: string,
  stateDir: string,
): { fullyIdle: boolean; at: number } | null {
  try {
    const raw = JSON.parse(
      fs.readFileSync(conversationIdlePath(conversationId, stateDir), "utf8"),
    );
    if (!isDict(raw) || typeof raw.at !== "number") return null;
    return { fullyIdle: raw.fully_idle === true, at: raw.at };
  } catch {
    return null;
  }
}

function transcriptActivityMs(transcriptPath: string | null | undefined): number {
  if (!transcriptPath) return 0;
  try {
    return fs.statSync(transcriptPath).mtimeMs;
  } catch {
    return 0;
  }
}

interface QuietVerdict {
  idle: boolean;
  /** Epoch ms of the post-interjection idle proof that anchors the grace. */
  idleAtMs: number;
  reason: string;
}

/**
 * Decide whether the conversation is quiet *after* the user's interjection.
 *
 * A stale `fully_idle` Stop that predates the interjection proves nothing: the
 * brain was idle before the new turn, not after it. We therefore require a
 * post-interjection Stop (or an explicit RPC-idle + non-pending transcript
 * proof), and fail closed to `waiting_idle` otherwise. The returned
 * `idleAtMs` anchors the grace countdown so it can never start before the
 * interjection ended.
 */
async function conversationQuietNow(
  conversationId: string,
  transcriptPath: string | null | undefined,
  nowSec: number,
  stateDir: string,
  options: {
    latestUserTurnMs: number;
    appDataDir: string;
    env?: Record<string, string | undefined>;
    brainRpcResult?: boolean | null;
  },
): Promise<QuietVerdict> {
  const latestUserTurnMs = Number.isFinite(options.latestUserTurnMs)
    ? Math.max(0, options.latestUserTurnMs)
    : 0;
  const hook = readBrainHookState(stateDir, conversationId);
  const hookFresh =
    hook !== null && nowSec - hook.updated_at <= BRAIN_HOOK_FRESH_SEC;
  const stop = stopVerdict(conversationId, stateDir);
  const tail = transcriptPath
    ? readTranscriptTail(transcriptPath, nowSec)
    : null;
  let rpcResult: boolean | null = null;
  if (options.brainRpcResult !== undefined) {
    rpcResult = options.brainRpcResult;
  } else {
    try {
      rpcResult = await queryConversationRunState(conversationId, {
        env: options.env ?? process.env,
        antigravityDir: options.appDataDir,
        stateDir,
      });
    } catch {
      rpcResult = null;
    }
  }
  // RPC says the brain is running: fail closed, even if an older Stop says
  // idle. The reverse (RPC idle) is only accepted with clean transcript proof.
  if (rpcResult === true) {
    return { idle: false, idleAtMs: 0, reason: "ls_rpc_running" };
  }

  const stopMs = stop ? stop.at * 1000 : 0;
  const stopIsPostInterjection =
    stop !== null &&
    nowSec - stop.at <= DEFAULT_STOP_MAX_AGE_SEC &&
    nowSec >= stop.at - 5 &&
    stopMs + 1000 >= latestUserTurnMs;
  if (stopIsPostInterjection) {
    if (!stop.fullyIdle) {
      return { idle: false, idleAtMs: 0, reason: "stop_busy" };
    }
    if (
      hookFresh &&
      hook.status === "running" &&
      hook.updated_at * 1000 > stopMs + 1000
    ) {
      return { idle: false, idleAtMs: 0, reason: "brain_hook_running" };
    }
    if (tail && tail.pending && tail.mtime * 1000 > stopMs + 1000) {
      return { idle: false, idleAtMs: 0, reason: "transcript_pending_after_stop" };
    }
    return {
      idle: true,
      idleAtMs: Math.max(stopMs, latestUserTurnMs),
      reason: "post_interjection_stop_idle",
    };
  }

  if (hookFresh && hook.status === "running") {
    return { idle: false, idleAtMs: 0, reason: "brain_hook_running" };
  }
  // RPC-idle is authoritative when the transcript is no longer waiting on a
  // model/tool result and has advanced past the interjection.
  if (
    rpcResult === false &&
    tail !== null &&
    !tail.pending &&
    tail.mtime * 1000 >= latestUserTurnMs
  ) {
    return {
      idle: true,
      // The observation time is the only trustworthy post-interjection idle
      // timestamp when no Stop hook exists; never anchor to an older mtime.
      idleAtMs: Math.max(nowSec * 1000, latestUserTurnMs),
      reason: "rpc_idle_transcript_settled",
    };
  }
  return {
    idle: false,
    idleAtMs: 0,
    reason: stop
      ? "no_post_interjection_idle_proof"
      : "no_reliable_idle_proof",
  };
}

export interface AutoReturnTickResult {
  reported: Array<{ conversation_id: string; ids: string[]; detail: string }>;
  skipped: Array<{ conversation_id: string; ids: string[]; reason: string }>;
}

/**
 * Plan A: return deferred completions once the main brain has been quiet.
 *
 * One pass per conversation, concurrent across independent conversations. It
 * deliberately reuses `reportPendingCompletions` so owner-aware LS routing,
 * merged summaries, `[wake:...]` verification and CSRF scrubbing stay in one
 * place. Pending entries are only confirmed after verified delivery.
 */
export async function runAutoReturnTick(
  options: NotifierOptions = {},
): Promise<AutoReturnTickResult> {
  const stateDir = options.stateDir ?? resolveStateDir();
  const appDataDir = options.appDataDir ?? path.join(os.homedir(), ".gemini", "antigravity");
  const nowSec = options.now ? options.now() : Date.now() / 1000;
  const nowMs = nowSec * 1000;
  const result: AutoReturnTickResult = { reported: [], skipped: [] };
  let settings;
  try {
    settings = readUnifiedSettings(stateDir, {
      env: options.env ?? process.env,
      pluginRoot: options.pluginRoot,
    });
  } catch {
    settings = readUnifiedSettings(stateDir, { env: {}, pluginRoot: options.pluginRoot });
  }
  const mode: InterjectedWakeMode =
    options.interjectedWakeMode ?? settings.interjected_wake_mode;
  const graceSec =
    options.interjectedWakeGraceSec ?? settings.interjected_wake_grace_sec;
  const graceMs = Math.max(0, Math.min(300, Math.trunc(graceSec))) * 1000;

  const groups = new Map<string, PendingCompletion[]>();
  for (const item of readPendingCompletions(stateDir)) {
    if (item.confirmed_at !== null) continue;
    const conversationId = item.conversation_id;
    if (!conversationId) continue;
    const list = groups.get(conversationId) ?? [];
    list.push(item);
    groups.set(conversationId, list);
  }
  if (groups.size === 0) return result;

  const processGroup = async (
    conversationId: string,
    initialItems: PendingCompletion[],
  ): Promise<void> => {
    let items = initialItems;
    const patchItem = (
      item: PendingCompletion,
      patch: Parameters<typeof patchPendingCompletions>[2],
    ): PendingCompletion => {
      const [updated] = patchPendingCompletions(
        stateDir,
        { conversationId, ids: [item.id] },
        patch,
      );
      return updated ?? { ...item, ...patch };
    };

    // Soft drain: an explicitly paused session must not auto-return anything.
    // Clear any live countdown and keep the item as a manual card so re-enable
    // can hand it back to the normal auto-return flow.
    if (
      readSessionOrchestrationState(conversationId, stateDir, options.env)
        .explicit === false
    ) {
      for (const item of items) {
        if (
          item.hold_manual === true &&
          item.auto_return_at == null &&
          item.auto_return_retry_after == null
        ) {
          continue;
        }
        const updated = patchItem(item, {
          hold_manual: true,
          hold_reason: item.hold_reason ?? "orchestration_paused",
          auto_return_at: null,
          auto_return_retry_after: null,
        });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: items.map((item) => item.id),
        reason: "orchestration paused",
      });
      return;
    }

    if (mode === "manual") {
      const converted: string[] = [];
      for (const item of items) {
        if (item.hold_manual === true && item.auto_return_at == null) continue;
        const held = patchItem(item, {
          hold_manual: true,
          hold_reason:
            item.hold_reason === "topic_switched"
              ? "topic_switched"
              : item.hold_reason === "user_held"
                ? "user_held"
                : "manual_mode",
          auto_return_at: null,
          auto_return_retry_after: null,
        });
        items = items.map((entry) => (entry.id === held.id ? held : entry));
        converted.push(item.id);
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: converted.length > 0 ? converted : items.map((item) => item.id),
        reason: "interjected wake mode is manual",
      });
      return;
    }

    // A newer unrelated batch supersedes auto-return: keep it visible as a
    // manual topic-switch card instead of injecting it into the new topic.
    const jobs = readConversationJobs(stateDir, conversationId);
    const switchedIds: string[] = [];
    for (const item of items) {
      if (item.hold_manual === true) continue;
      if (!conversationTopicSwitched(jobs, item)) {
        continue;
      }
      const held = patchItem(item, {
        hold_manual: true,
        hold_reason: "topic_switched",
        auto_return_at: null,
        auto_return_retry_after: null,
      });
      items = items.map((entry) => (entry.id === held.id ? held : entry));
      switchedIds.push(item.id);
    }
    if (switchedIds.length > 0) {
      result.skipped.push({
        conversation_id: conversationId,
        ids: switchedIds,
        reason: "topic switched; held for manual confirmation",
      });
    }

    let eligible = items.filter((item) => item.hold_manual !== true);
    if (eligible.length === 0) {
      if (switchedIds.length === 0) {
        result.skipped.push({
          conversation_id: conversationId,
          ids: items.map((item) => item.id),
          reason: "held for manual confirmation",
        });
      }
      return;
    }

    const transcriptPath = conversationTranscriptPath(conversationId, appDataDir);
    const anchor = readWakeAnchor(conversationId, { appDataDir, nowSec });
    // The user may keep talking while the completion waits. Any new user turn
    // restarts the quiet window only *after* the brain answers and goes idle.
    const spokeAgain = eligible.filter((item) => {
      if (!anchor || anchor.reliable === false) return false;
      if (
        typeof item.last_user_turn_count === "number" &&
        anchor.user_turns > item.last_user_turn_count
      ) {
        return true;
      }
      return (
        typeof item.last_user_ts === "number" &&
        typeof anchor.last_user_ts === "number" &&
        anchor.last_user_ts > item.last_user_ts + 0.001
      );
    });
    if (spokeAgain.length > 0) {
      for (const item of spokeAgain) {
        const updated = patchItem(item, {
          last_user_turn_count: anchor?.user_turns ?? item.last_user_turn_count ?? null,
          last_user_ts: anchor?.last_user_ts ?? item.last_user_ts ?? null,
          auto_return_at: null,
          auto_return_retry_after: null,
        });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: spokeAgain.map((item) => item.id),
        reason: "user spoke again; waiting for idle",
      });
      return;
    }

    const userTurnTimes = [
      typeof anchor?.last_user_ts === "number" ? anchor.last_user_ts * 1000 : 0,
      ...eligible.map((item) =>
        typeof item.last_user_ts === "number" ? item.last_user_ts * 1000 : 0,
      ),
    ].filter((value) => value > 0);
    // Only a real user timestamp is an interjection watermark. Older items
    // without one fall back to the deferral so they still fail closed rather
    // than trusting an arbitrarily old Stop.
    const latestUserTurnMs =
      userTurnTimes.length > 0
        ? Math.max(...userTurnTimes)
        : Math.max(
            0,
            ...eligible.map((item) =>
              Number.isFinite(item.wake_deferred_at) && item.wake_deferred_at > 0
                ? item.wake_deferred_at * 1000
                : 0,
            ),
          );
    const quiet = await conversationQuietNow(
      conversationId,
      transcriptPath,
      nowSec,
      stateDir,
      {
        latestUserTurnMs,
        appDataDir,
        env: options.env,
        brainRpcResult: options.brainRpcResult,
      },
    );
    if (!quiet.idle) {
      const cleared: string[] = [];
      for (const item of eligible) {
        if (item.auto_return_at == null && item.auto_return_retry_after == null) continue;
        const updated = patchItem(item, { auto_return_at: null });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
        cleared.push(item.id);
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: eligible.map((item) => item.id),
        reason:
          cleared.length > 0
            ? `conversation busy (${quiet.reason}); countdown deferred`
            : `conversation busy (${quiet.reason})`,
      });
      return;
    }

    const retryAfterMs = Math.max(
      0,
      ...eligible.map((item) =>
        typeof item.auto_return_retry_after === "number"
          ? item.auto_return_retry_after
          : 0,
      ),
    );
    if (retryAfterMs > nowMs) {
      for (const item of eligible) {
        const updated = patchItem(item, { auto_return_at: retryAfterMs });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: eligible.map((item) => item.id),
        reason: `delivery retry backoff (${Math.ceil((retryAfterMs - nowMs) / 1000)}s)`,
      });
      return;
    }

    // Anchor the quiet grace to the *post-interjection idle proof*, never to a
    // stale pre-interjection Stop. The latest completion is a separate floor.
    const latestDeferredMs = Math.max(
      0,
      ...items.map((item) => item.wake_deferred_at * 1000),
      ...items.map((item) => item.created_at * 1000),
      latestConversationFinishedMs(jobs),
    );
    const activityMs = Math.max(
      quiet.idleAtMs,
      transcriptActivityMs(transcriptPath),
      latestConversationFinishedMs(jobs),
      ...eligible.map((item) =>
        Number.isFinite(item.wake_deferred_at) && item.wake_deferred_at > 0
          ? item.wake_deferred_at * 1000
          : 0,
      ),
    );
    const targetMs =
      graceMs === 0
        ? nowMs
        : Math.max((activityMs > 0 ? activityMs : latestDeferredMs) + graceMs, latestDeferredMs);
    const effectiveTargetMs = Math.max(targetMs, retryAfterMs);

    if (nowMs < effectiveTargetMs) {
      for (const item of eligible) {
        const updated = patchItem(item, {
          auto_return_at: effectiveTargetMs,
          auto_return_retry_after: null,
          last_user_turn_count: anchor?.user_turns ?? item.last_user_turn_count ?? null,
          last_user_ts: anchor?.last_user_ts ?? item.last_user_ts ?? null,
        });
        items = items.map((entry) => (entry.id === updated.id ? updated : entry));
      }
      result.skipped.push({
        conversation_id: conversationId,
        ids: eligible.map((item) => item.id),
        reason: `auto-return in ${Math.ceil((effectiveTargetMs - nowMs) / 1000)}s`,
      });
      return;
    }

    // Re-read immediately before delivery: a user click on 暂不汇报 must win
    // even if it arrived while this tick was computing the countdown.
    const autoIds = new Set(eligible.map((item) => item.id));
    const deliveredItems = listPendingCompletions(stateDir, conversationId).filter(
      (item) => autoIds.has(item.id) && item.hold_manual !== true,
    );
    if (deliveredItems.length === 0) {
      result.skipped.push({
        conversation_id: conversationId,
        ids: [...autoIds],
        reason: "auto-return items were held or dismissed before delivery",
      });
      return;
    }
    const ids = deliveredItems.map((item) => item.id);
    const delivered = await reportPendingCompletions({
      stateDir,
      conversationId,
      ids,
      nowSec,
      appDataDir,
      daemonDir: options.daemonDir,
      presenceDir: options.presenceDir,
      env: options.env,
      onlyUnheld: true,
      deliver: options.deliver,
      resolveTarget: options.resolveTarget,
      verifyDelivery: options.verifyDelivery,
      verifyTimeoutMs: options.verifyTimeoutMs,
      verifyPollMs: options.verifyPollMs,
      readStepHead: options.readStepHead,
      isPidAlive: options.isPidAlive,
      lockOwnerResolver: options.lockOwnerResolver,
    });
    if (delivered.ok) {
      if (delivered.reported.length > 0) {
        result.reported.push({
          conversation_id: conversationId,
          ids: delivered.reported.map((item) => item.id),
          detail: delivered.detail,
        });
      } else {
        result.skipped.push({
          conversation_id: conversationId,
          ids,
          reason: "delivery completed but every item was held meanwhile",
        });
      }
      return;
    }
    if (delivered.busy === true) {
      result.skipped.push({
        conversation_id: conversationId,
        ids,
        reason: "wake already in flight",
      });
      return;
    }
    // Never confirm on failure. Back off within the bounded wake-attempt cap;
    // at the cap the item becomes a plain manual card instead of looping.
    const stillEligible = listPendingCompletions(stateDir, conversationId).filter(
      (item) => ids.includes(item.id) && item.hold_manual !== true,
    );
    for (const item of stillEligible) {
      const attempts = (item.auto_return_attempts ?? 0) + 1;
      const exhausted = attempts >= MAX_WAKE_ATTEMPTS;
      const retryAfter = nowMs + wakeRetryDelaySec(attempts) * 1000;
      const updated = patchItem(
        item,
        exhausted
          ? {
              hold_manual: true,
              hold_reason: null,
              auto_return_at: null,
              auto_return_retry_after: null,
              auto_return_attempts: attempts,
            }
          : {
              auto_return_at: retryAfter,
              auto_return_retry_after: retryAfter,
              auto_return_attempts: attempts,
            },
      );
      items = items.map((entry) => (entry.id === updated.id ? updated : entry));
    }
    result.skipped.push({
      conversation_id: conversationId,
      ids: stillEligible.length > 0 ? stillEligible.map((item) => item.id) : ids,
      reason: `auto-return delivery failed: ${delivered.detail}`,
    });
  };

  const groupsList = [...groups.entries()];
  const CONCURRENCY = 4;
  for (let index = 0; index < groupsList.length; index += CONCURRENCY) {
    const chunk = groupsList.slice(index, index + CONCURRENCY);
    const settled = await Promise.allSettled(
      chunk.map(([conversationId, items]) => processGroup(conversationId, items)),
    );
    for (let offset = 0; offset < settled.length; offset += 1) {
      const outcome = settled[offset];
      if (outcome.status === "rejected") {
        const conversationId = chunk[offset]?.[0] ?? "unknown";
        result.skipped.push({
          conversation_id: conversationId,
          ids: (chunk[offset]?.[1] ?? []).map((item) => item.id),
          reason: `auto-return error: ${
            outcome.reason instanceof Error
              ? outcome.reason.message
              : String(outcome.reason)
          }`,
        });
      }
    }
  }
  return result;
}

/**
 * Explicitly report deferred completion(s) to the brain and confirm them.
 *
 * Used by the `report_pending` cockpit action (one item or the whole current
 * session). Confirmation only happens after a successful delivery.
 */
export async function reportPendingCompletions(options: {
  stateDir: string;
  conversationId: string | null;
  id?: string | null;
  /** Exact inbox ids to report in one merged wake-up. */
  ids?: readonly string[] | null;
  jobId?: string | null;
  deliver?: (
    conversationId: string,
    message: string,
    hub?: LsHubInfo | null,
  ) => Promise<SendResult>;
  nowSec?: number;
  appDataDir?: string;
  daemonDir?: string;
  presenceDir?: string;
  env?: Record<string, string | undefined>;
  resolveTarget?: WakeTargetResolver;
  isPidAlive?: (pid: number) => boolean;
  lockOwnerResolver?: (lockFile: string) => number | number[] | null;
  verifyDelivery?: boolean;
  verifyTimeoutMs?: number;
  verifyPollMs?: number;
  readStepHead?: NotifierOptions["readStepHead"];
  /** Auto-return path: never deliver/confirm an item the user just held. */
  onlyUnheld?: boolean;
}): Promise<{
  ok: boolean;
  reported: PendingCompletion[];
  detail: string;
  /** True when another wake already owned this conversation's lease. */
  busy?: boolean;
}> {
  const conversationId = options.conversationId;
  if (!conversationId) {
    return { ok: false, reported: [], detail: "no active conversation" };
  }
  const id = options.id ?? options.jobId ?? null;
  const targetIds = new Set(
    (Array.isArray(options.ids) ? options.ids : [])
      .map((value) => String(value ?? "").trim())
      .filter(Boolean),
  );
  let items = listPendingCompletions(options.stateDir, conversationId);
  if (id || targetIds.size > 0) {
    items = items.filter(
      (item) =>
        (id !== null && (item.id === id || item.job_id === id)) ||
        targetIds.has(item.id) ||
        targetIds.has(item.job_id),
    );
  }
  if (options.onlyUnheld === true) {
    items = items.filter((item) => item.hold_manual !== true);
  }
  if (items.length === 0) {
    return { ok: true, reported: [], detail: "no pending completions" };
  }
  // Freeze the exact batch that goes into this delivery. Confirming the whole
  // conversation afterwards would also erase completions that landed while the
  // wake-up was being sent.
  let deliveredIds = items.map((item) => item.id);
  const appDataDir =
    options.appDataDir ?? path.join(os.homedir(), ".gemini", "antigravity");
  const daemonDir = options.daemonDir ?? path.join(appDataDir, "daemon");
  const presenceDir = options.presenceDir ?? path.join(appDataDir, "presence");
  const env = options.env ?? process.env;
  const scrub = (value: string, extra: Array<string | null | undefined> = []): string =>
    scrubWakeDetail(value, [env.ANTIGRAVITY_CSRF_TOKEN, process.env.ANTIGRAVITY_CSRF_TOKEN, ...extra]);
  let resolution: HubTargetResolution;
  try {
    resolution = options.resolveTarget
      ? normalizeTargetResolution(
          await options.resolveTarget(conversationId, { originLs: [], jobs: [] }),
        )
      : await resolveTargetHubsForConversation(conversationId, {
          daemonDir,
          presenceDir,
          originLs: captureOriginLs({
            env,
            conversationId,
            daemonDir,
            agyDataDir: appDataDir,
          }),
          isPidAlive: options.isPidAlive,
          lockOwnerResolver: options.lockOwnerResolver,
          now: () => (options.nowSec ?? Date.now() / 1000),
        });
  } catch (error) {
    return {
      ok: false,
      reported: [],
      detail: scrub(error instanceof Error ? error.message : String(error)),
    };
  }
  if (!resolution.hub) {
    return {
      ok: false,
      reported: [],
      detail: `no owner language server hub (${resolution.reason})`,
    };
  }
  const deliver =
    options.deliver ??
    ((conversation: string, text: string, hub?: LsHubInfo | null) =>
      sendWake(conversation, text, { hub }));
  const nowSec = options.nowSec ?? Date.now() / 1000;
  // Atomically claim this conversation's wake lease BEFORE sending. The
  // loser of a manual-report vs auto-return race aborts without a duplicate.
  // The same marker also tells the target's PreInvocation hook that this is
  // an injected wake, not human activity.
  const claim = claimWakeInflight(options.stateDir, conversationId, nowSec);
  if (!claim.claimed) {
    return {
      ok: false,
      reported: [],
      detail:
        claim.reason === "busy"
          ? "wake already in flight for this conversation"
          : "invalid wake claim",
      busy: claim.reason === "busy",
    };
  }
  const inflightToken = claim.token;
  // Last possible re-read: a 暂不汇报 click that landed while this path was
  // resolving the owner hub must remove that item from the delivery.
  if (options.onlyUnheld === true) {
    const initialIds = new Set(deliveredIds);
    const fresh = listPendingCompletions(options.stateDir, conversationId).filter(
      (item) => initialIds.has(item.id) && item.hold_manual !== true,
    );
    deliveredIds = fresh.map((item) => item.id);
    items = fresh;
    if (deliveredIds.length === 0) {
      cancelWakeInflight(options.stateDir, conversationId, inflightToken);
      return {
        ok: true,
        reported: [],
        detail: "every item was held or dismissed before delivery",
      };
    }
  }
  const wakeToken = createWakeToken();
  // Keep the same `[wake:...]` correlation contract as the background path so
  // a successful send can be verified instead of being blindly confirmed.
  const message = `${items
    .map((item) => item.message)
    .filter(Boolean)
    .join("\n\n")}\n[wake:${wakeToken}]`;
  // Capture the step head immediately BEFORE delivery. `agentapi` exiting 0
  // only means the prompt was accepted; a step/marker proves it landed.
  const baseline =
    options.readStepHead?.(conversationId, { agyDataDir: appDataDir }) ??
    readConversationStepHead(conversationId, { agyDataDir: appDataDir });
  let delivered: SendResult;
  try {
    delivered = await deliver(conversationId, message, resolution.hub);
  } catch (error) {
    cancelWakeInflight(options.stateDir, conversationId, inflightToken);
    return {
      ok: false,
      reported: [],
      detail: scrub(
        error instanceof Error ? error.message : String(error),
        [resolution.hub.csrfToken],
      ),
    };
  }
  if (!delivered.ok) {
    cancelWakeInflight(options.stateDir, conversationId, inflightToken);
    return {
      ok: false,
      reported: [],
      detail: scrub(delivered.detail, [resolution.hub.csrfToken]),
    };
  }
  const verification = await verifyWakeDelivery({
    conversationId,
    wakeToken,
    baseline,
    agyDataDir: appDataDir,
    verifyDelivery: options.verifyDelivery,
    timeoutMs: options.verifyTimeoutMs,
    pollMs: options.verifyPollMs,
    readStepHead: options.readStepHead,
  });
  if (!verification.verified) {
    // Exit 0 without an observed step/marker is NOT a delivery: keep the inbox
    // entries pending so the user (or the auto-return tick) can retry safely.
    cancelWakeInflight(options.stateDir, conversationId, inflightToken);
    return {
      ok: false,
      reported: [],
      detail: scrub(`delivery unverified: ${verification.reason}`, [
        resolution.hub.csrfToken,
      ]),
    };
  }
  // Auto-return must not confirm an item the user held while delivery was in
  // flight. Re-read the inbox and confirm only delivered ids that are still
  // unconfirmed and unheld.
  let confirmIds = deliveredIds;
  if (options.onlyUnheld === true) {
    const fresh = new Map(
      listPendingCompletions(options.stateDir, conversationId).map((item) => [
        item.id,
        item,
      ]),
    );
    confirmIds = deliveredIds.filter((id) => {
      const item = fresh.get(id);
      return item !== undefined && item.hold_manual !== true;
    });
  }
  if (confirmIds.length === 0) {
    return {
      ok: true,
      reported: [],
      detail: "delivered; every item was held or dismissed meanwhile",
    };
  }
  const confirmed = confirmPendingCompletions(options.stateDir, {
    conversationId,
    ids: confirmIds,
    confirmedBy: "reported",
    nowSec,
  });
  return { ok: true, reported: confirmed, detail: "reported" };
}

export interface NotifierHandle {
  stop: () => void;
}

/** Long-lived watcher started by the MCP server; cheap enough to leave running. */
export function startNotifier(options: NotifierOptions & { intervalMs?: number } = {}): NotifierHandle {
  let stopped = false;
  let running = false;
  const intervalMs = options.intervalMs ?? 2000;

  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      await runNotifierTick(options);
    } catch (error) {
      options.log?.(`[brawn] notifier error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void tick();
  }, intervalMs);
  // Never keep the process alive just for the watcher.
  timer.unref?.();
  void tick();
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
