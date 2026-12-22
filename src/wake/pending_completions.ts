// Persistent inbox for deferred completion reports.
//
// When the notifier decides the user has moved on to a new topic, summaries are
// stored here and surfaced by the cockpit. Plan A returns them automatically
// after a quiet grace window; the user can hold auto-return or report/dismiss
// entries explicitly at any time.

import * as fs from "node:fs";
import * as path from "node:path";

import { DEFAULT_STATE_DIR, pendingCompletionsPath } from "../shared/constants";
import { atomicWriteJson, isDict as isRecord, withFileLock } from "../shared/utils";

export type PendingHoldReason =
  | "user_held"
  | "topic_switched"
  | "manual_mode"
  | "orchestration_paused"
  | null;

export type PendingAutoReturnStatus =
  | "counting_down"
  | "waiting_idle"
  | "manual_held"
  | "manual_mode"
  | "manual_topic_switched"
  | "manual_paused";

export interface PendingCompletion {
  /** Stable inbox id (the job id, so one job can never be queued twice). */
  id: string;
  job_id: string;
  conversation_id: string;
  batch_id: string | null;
  task_title: string | null;
  status: string;
  summary: string | null;
  message: string;
  created_at: number;
  wake_deferred_at: number;
  wake_deferred_reason: string;
  confirmed_at: number | null;
  confirmed_by: "reported" | "dismissed" | null;
  hold_manual?: boolean;
  hold_reason?: PendingHoldReason;
  auto_return_at?: number | null;
  auto_return_retry_after?: number | null;
  last_user_turn_count?: number | null;
  last_user_ts?: number | null;
  auto_return_attempts?: number;
}

const VALID_HOLD_REASONS = new Set<string>([
  "user_held",
  "topic_switched",
  "manual_mode",
  "orchestration_paused",
]);
const PENDING_LOCK_WAIT_MS = 5_000;

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function posNumOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeItem(raw: unknown): PendingCompletion | null {
  if (!isRecord(raw)) return null;
  const jobId = asString(raw.job_id) || asString(raw.id);
  const conversationId = asString(raw.conversation_id);
  if (!jobId || !conversationId) return null;
  const created = Number(raw.created_at);
  const deferred = Number(raw.wake_deferred_at);
  const lastUserTurns = Number(raw.last_user_turn_count);
  const attempts = Number(raw.auto_return_attempts);
  return {
    id: asString(raw.id) || jobId,
    job_id: jobId,
    conversation_id: conversationId,
    batch_id: typeof raw.batch_id === "string" ? raw.batch_id : null,
    task_title: typeof raw.task_title === "string" ? raw.task_title : null,
    status: asString(raw.status, "completed"),
    summary: typeof raw.summary === "string" ? raw.summary : null,
    message: asString(raw.message),
    created_at: Number.isFinite(created) ? created : Number.isFinite(deferred) ? deferred : 0,
    wake_deferred_at: Number.isFinite(deferred) ? deferred : 0,
    wake_deferred_reason: asString(raw.wake_deferred_reason, "user_moved_on"),
    confirmed_at:
      typeof raw.confirmed_at === "number" && Number.isFinite(raw.confirmed_at)
        ? raw.confirmed_at
        : null,
    confirmed_by:
      raw.confirmed_by === "reported" || raw.confirmed_by === "dismissed"
        ? raw.confirmed_by
        : null,
    hold_manual: typeof raw.hold_manual === "boolean" ? raw.hold_manual : undefined,
    hold_reason:
      typeof raw.hold_reason === "string" && VALID_HOLD_REASONS.has(raw.hold_reason)
        ? (raw.hold_reason as PendingHoldReason)
        : null,
    auto_return_at: posNumOrNull(raw.auto_return_at),
    auto_return_retry_after: posNumOrNull(raw.auto_return_retry_after),
    last_user_turn_count:
      Number.isFinite(lastUserTurns) && lastUserTurns >= 0 ? Math.trunc(lastUserTurns) : null,
    last_user_ts: posNumOrNull(raw.last_user_ts),
    auto_return_attempts: Number.isFinite(attempts) && attempts > 0 ? Math.trunc(attempts) : 0,
  };
}

/** Status the Side Panel capsule renders for one pending completion. */
export function pendingAutoReturnStatus(
  item: Pick<PendingCompletion, "hold_manual" | "hold_reason" | "auto_return_at">,
  mode: "auto_after_grace" | "manual" = "auto_after_grace",
): PendingAutoReturnStatus {
  if (mode === "manual") return "manual_mode";
  if (item.hold_manual === true) {
    if (item.hold_reason === "topic_switched") return "manual_topic_switched";
    if (item.hold_reason === "manual_mode") return "manual_mode";
    if (item.hold_reason === "orchestration_paused") return "manual_paused";
    return "manual_held";
  }
  return item.auto_return_at != null ? "counting_down" : "waiting_idle";
}

/** Read all inbox entries. Missing/corrupt files degrade to an empty inbox. */
export function readPendingCompletions(stateDir: string = DEFAULT_STATE_DIR): PendingCompletion[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(pendingCompletionsPath(stateDir), "utf8"));
  } catch {
    return [];
  }
  const items = isRecord(raw) && Array.isArray(raw.items) ? raw.items : Array.isArray(raw) ? raw : [];
  const result: PendingCompletion[] = [];
  for (const item of items) {
    const normalized = normalizeItem(item);
    if (normalized) result.push(normalized);
  }
  return result;
}

/** Atomically replace the inbox (temp file + rename, mode 0600). */
export function writePendingCompletions(stateDir: string, items: PendingCompletion[]): void {
  atomicWriteJson(pendingCompletionsPath(stateDir), { version: 1, items });
}

/** Path of the `O_EXCL` lock guarding the inbox read-modify-write cycle. */
export function pendingCompletionsLockPath(stateDir: string = DEFAULT_STATE_DIR): string {
  return `${pendingCompletionsPath(stateDir)}.lock`;
}

function withPendingLock<T>(stateDir: string, fn: () => T): T {
  return withFileLock(pendingCompletionsPath(stateDir), fn, { maxWaitMs: PENDING_LOCK_WAIT_MS });
}

/** Add a completion once; an existing unconfirmed entry is refreshed in place. */
export function addPendingCompletion(
  stateDir: string,
  item: PendingCompletion,
): PendingCompletion {
  return withPendingLock(stateDir, () => {
    const items = readPendingCompletions(stateDir);
    const index = items.findIndex((entry) => entry.id === item.id || entry.job_id === item.job_id);
    if (index >= 0) {
      const existing = items[index];
      // Never resurrect an entry the user already acknowledged.
      if (existing.confirmed_at !== null) return existing;
      const existingHeld = existing.hold_manual === true;
      items[index] = {
        ...item,
        hold_manual: existingHeld || item.hold_manual === true,
        hold_reason: existingHeld
          ? existing.hold_reason ?? null
          : item.hold_reason ?? existing.hold_reason ?? null,
        auto_return_at: existing.auto_return_at ?? item.auto_return_at ?? null,
        auto_return_retry_after:
          existing.auto_return_retry_after ?? item.auto_return_retry_after ?? null,
        auto_return_attempts: Math.max(
          existing.auto_return_attempts ?? 0,
          item.auto_return_attempts ?? 0,
        ),
        last_user_turn_count: existing.last_user_turn_count ?? item.last_user_turn_count ?? null,
        last_user_ts: existing.last_user_ts ?? item.last_user_ts ?? null,
        confirmed_at: null,
        confirmed_by: null,
      };
    } else {
      items.push({ ...item, confirmed_at: null, confirmed_by: null });
    }
    writePendingCompletions(stateDir, items);
    return items.find((entry) => entry.id === item.id || entry.job_id === item.job_id) ?? item;
  });
}

/** Unconfirmed entries for one conversation, newest first. */
export function listPendingCompletions(
  stateDir: string,
  conversationId: string | null | undefined,
): PendingCompletion[] {
  const id = asString(conversationId).trim();
  if (!id) return [];
  return readPendingCompletions(stateDir)
    .filter((item) => item.confirmed_at === null && item.conversation_id === id)
    .sort((left, right) => right.created_at - left.created_at);
}

export interface ConversationJobMeta {
  job_id: string;
  conversation_id: string;
  /** Null for an unbatched dispatch (no batch lineage). */
  batch_id: string | null;
  created_at: number;
  finished_at: number | null;
}

/** Read every job dispatched from one conversation (batched or not). */
export function readConversationJobs(
  stateDir: string,
  conversationId: string,
): ConversationJobMeta[] {
  const id = asString(conversationId).trim();
  if (!id) return [];
  const jobsDir = path.join(stateDir, "jobs");
  let names: string[];
  try {
    names = fs.readdirSync(jobsDir);
  } catch {
    return [];
  }
  const metas: ConversationJobMeta[] = [];
  for (const name of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(jobsDir, name, "meta.json"), "utf8"));
      if (!isRecord(raw) || asString(raw.origin_conversation_id).trim() !== id) continue;
      const created = posNumOrNull(raw.created_at);
      if (created === null) continue;
      metas.push({
        job_id: asString(raw.job_id) || name,
        conversation_id: id,
        batch_id: asString(raw.batch_id).trim() || null,
        created_at: created,
        finished_at: posNumOrNull(raw.finished_at),
      });
    } catch {
      // Half-written job dirs are retried on the next refresh.
    }
  }
  return metas;
}

/** Latest terminal timestamp (epoch ms) across a conversation's jobs. */
export function latestConversationFinishedMs(
  jobs: readonly Pick<ConversationJobMeta, "finished_at">[],
): number {
  let latest = 0;
  for (const job of jobs) {
    if (typeof job.finished_at === "number" && Number.isFinite(job.finished_at)) {
      latest = Math.max(latest, job.finished_at * 1000);
    }
  }
  return latest;
}

/** True when a *newer unrelated* batch was dispatched in this conversation. */
export function conversationTopicSwitched(
  jobs: readonly ConversationJobMeta[],
  item: Pick<
    PendingCompletion,
    "job_id" | "batch_id" | "created_at" | "wake_deferred_at" | "last_user_ts"
  >,
  options: { sinceMs?: number | null; itemDispatchedAtMs?: number | null } = {},
): boolean {
  const self = jobs.find((job) => job.job_id === item.job_id) ?? null;
  const baseMs =
    options.itemDispatchedAtMs ?? (self ? self.created_at * 1000 : item.created_at * 1000);
  const explicitSince =
    typeof options.sinceMs === "number" && Number.isFinite(options.sinceMs)
      ? options.sinceMs
      : null;
  const interjectionMs =
    typeof item.last_user_ts === "number" && item.last_user_ts > 0
      ? item.last_user_ts * 1000
      : null;
  const deferralMs =
    Number.isFinite(item.wake_deferred_at) && item.wake_deferred_at > 0
      ? item.wake_deferred_at * 1000
      : 0;
  const cutoff = Math.max(baseMs, explicitSince ?? interjectionMs ?? deferralMs);
  const itemBatch = asString(item.batch_id).trim();
  for (const job of jobs) {
    if (job.job_id === item.job_id) continue;
    const createdMs = job.created_at * 1000;
    if (!(createdMs > baseMs) || createdMs < cutoff) continue;
    const otherBatch = job.batch_id ?? "";
    if (itemBatch && otherBatch === itemBatch) continue;
    if (!itemBatch && !otherBatch) continue;
    return true;
  }
  return false;
}

export interface PendingPruneOptions {
  conversationId?: string | null;
  /** Pre-read job metas; when omitted the state directory is scanned. */
  jobs?: readonly unknown[] | null;
}

/**
 * Remove zombie pending completions superseded by a strictly newer batch
 * whose earliest `created_at` is strictly later than the item's deferral
 * watermark. Unbatched, manually held, or counting-down items are never pruned.
 */
export function pruneStalePendingCompletions(
  stateDir: string,
  conversationIdOrOptions?: string | PendingPruneOptions | null,
  maybeOptions: PendingPruneOptions = {},
): PendingCompletion[] {
  const options: PendingPruneOptions =
    conversationIdOrOptions !== null && typeof conversationIdOrOptions === "object"
      ? conversationIdOrOptions
      : maybeOptions;
  const conversationId =
    typeof conversationIdOrOptions === "string"
      ? conversationIdOrOptions.trim()
      : asString(options.conversationId).trim();
  if (conversationIdOrOptions !== undefined && !conversationId) return [];
  const items = conversationId
    ? listPendingCompletions(stateDir, conversationId)
    : readPendingCompletions(stateDir).filter((item) => item.confirmed_at === null);
  if (items.length === 0) return [];

  const groups = new Map<string, PendingCompletion[]>();
  for (const item of items) {
    if (!item.conversation_id) continue;
    const list = groups.get(item.conversation_id) ?? [];
    list.push(item);
    groups.set(item.conversation_id, list);
  }

  const pruned: PendingCompletion[] = [];
  for (const [id, group] of groups) {
    const source = Array.isArray(options.jobs) ? options.jobs : readConversationJobs(stateDir, id);
    const batches = new Map<string, number>();
    for (const raw of source) {
      if (!isRecord(raw)) continue;
      const batch = asString(raw.batch_id).trim();
      const created = Number(raw.created_at);
      const origin = asString(raw.origin_conversation_id).trim();
      if (!batch || !Number.isFinite(created) || (origin && origin !== id)) continue;
      const prev = batches.get(batch);
      if (prev === undefined || created < prev) batches.set(batch, created);
    }
    if (batches.size === 0) continue;

    const staleIds: string[] = [];
    for (const item of group) {
      const itemBatch = asString(item.batch_id).trim();
      if (!itemBatch || item.hold_manual === true || item.auto_return_at != null) continue;
      const watermark =
        Number.isFinite(item.wake_deferred_at) && item.wake_deferred_at > 0
          ? item.wake_deferred_at
          : item.created_at;
      if (!Number.isFinite(watermark) || watermark <= 0) continue;
      for (const [batch, earliest] of batches) {
        if (batch !== itemBatch && earliest > watermark) {
          staleIds.push(item.id);
          break;
        }
      }
    }
    if (staleIds.length > 0) {
      pruned.push(
        ...confirmPendingCompletions(stateDir, {
          conversationId: id,
          ids: staleIds,
          confirmedBy: "dismissed",
        }),
      );
    }
  }
  return pruned;
}

/** Auto-confirm the pending completion for one job (`inspect_task` / `resume_task`). */
export function autoConfirmPendingForJob(
  stateDir: string,
  jobId: string | null | undefined,
  confirmedBy: "reported" | "dismissed" = "reported",
): PendingCompletion[] {
  const id = asString(jobId).trim();
  if (!id) return [];
  const present = readPendingCompletions(stateDir).some(
    (item) => item.confirmed_at === null && (item.id === id || item.job_id === id),
  );
  return present ? confirmPendingCompletions(stateDir, { id, jobId: id, confirmedBy }) : [];
}

export interface PendingCompletionSelector {
  id?: string | null;
  ids?: readonly string[] | null;
  jobId?: string | null;
  conversationId?: string | null;
}

type PendingPatch = Partial<
  Pick<
    PendingCompletion,
    | "hold_manual"
    | "hold_reason"
    | "auto_return_at"
    | "auto_return_retry_after"
    | "last_user_turn_count"
    | "last_user_ts"
    | "auto_return_attempts"
  >
>;

interface NormalizedSelector {
  id: string | null;
  jobId: string | null;
  ids: Set<string>;
  hasExplicitIds: boolean;
  conversationId: string | null;
}

function normalizeSelector(
  selector: PendingCompletionSelector,
  action: "patch" | "clear",
): NormalizedSelector {
  const id = typeof selector.id === "string" && selector.id ? selector.id : null;
  const jobId = typeof selector.jobId === "string" && selector.jobId ? selector.jobId : null;
  const hasExplicitIds = Array.isArray(selector.ids);
  const ids = new Set(
    (hasExplicitIds ? selector.ids! : [])
      .map((value) => String(value ?? "").trim())
      .filter(Boolean),
  );
  const conversationId =
    typeof selector.conversationId === "string" && selector.conversationId.trim()
      ? selector.conversationId.trim()
      : null;
  if (!id && !jobId && ids.size === 0 && !conversationId) {
    throw new Error(
      `Refusing to ${action} the pending-completions inbox without a conversation or explicit id/ids`,
    );
  }
  return { id, jobId, ids, hasExplicitIds, conversationId };
}

function matchesSelector(item: PendingCompletion, sel: NormalizedSelector): boolean {
  if (sel.conversationId && item.conversation_id !== sel.conversationId) return false;
  if (!sel.id && !sel.jobId && !sel.hasExplicitIds) return true;
  return (
    (sel.id !== null && (item.id === sel.id || item.job_id === sel.id)) ||
    (sel.jobId !== null && item.job_id === sel.jobId) ||
    sel.ids.has(item.id) ||
    sel.ids.has(item.job_id)
  );
}

/** Shared locked RMW for patching or confirming unconfirmed inbox entries. */
function mutatePendingCompletions(
  stateDir: string,
  selector: PendingCompletionSelector,
  action: "patch" | "clear",
  onMatch: (item: PendingCompletion) => boolean,
): PendingCompletion[] {
  const sel = normalizeSelector(selector, action);
  return withPendingLock(stateDir, () => {
    const items = readPendingCompletions(stateDir);
    const affected: PendingCompletion[] = [];
    const remaining: PendingCompletion[] = [];
    for (const item of items) {
      if (item.confirmed_at !== null) {
        if (action === "patch") remaining.push(item);
        continue;
      }
      if (!matchesSelector(item, sel)) {
        remaining.push(item);
        continue;
      }
      const keep = onMatch(item);
      affected.push({ ...item });
      if (keep) remaining.push(item);
    }
    if (affected.length > 0) writePendingCompletions(stateDir, remaining);
    return affected;
  });
}

/** Apply a metadata patch to unconfirmed inbox entries under a locked RMW. */
export function patchPendingCompletions(
  stateDir: string,
  selector: PendingCompletionSelector,
  patch: PendingPatch,
): PendingCompletion[] {
  return mutatePendingCompletions(stateDir, selector, "patch", (item) => {
    Object.assign(item, patch);
    return true;
  });
}

/** Pause auto-return for the targeted entries (manual confirm still available). */
export function holdPendingCompletions(
  stateDir: string,
  selector: PendingCompletionSelector,
): PendingCompletion[] {
  return patchPendingCompletions(stateDir, selector, {
    hold_manual: true,
    hold_reason: "user_held",
    auto_return_at: null,
    auto_return_retry_after: null,
  });
}

/** Confirm entries as reported (woken) or dismissed (silently read) and remove them. */
export function confirmPendingCompletions(
  stateDir: string,
  options: PendingCompletionSelector & {
    confirmedBy: "reported" | "dismissed";
    nowSec?: number;
  },
): PendingCompletion[] {
  const nowSec = options.nowSec ?? Date.now() / 1000;
  return mutatePendingCompletions(stateDir, options, "clear", (item) => {
    item.confirmed_at = nowSec;
    item.confirmed_by = options.confirmedBy;
    return false;
  });
}

/** Small wire-safe summary for tool results and dashboards. */
export function pendingCompletionSummary(
  items: PendingCompletion[],
  options: { mode?: "auto_after_grace" | "manual"; graceSec?: number } = {},
): Array<Record<string, any>> {
  const mode = options.mode ?? "auto_after_grace";
  const graceSec =
    typeof options.graceSec === "number" && Number.isFinite(options.graceSec)
      ? Math.max(0, Math.min(300, Math.trunc(options.graceSec)))
      : 15;
  return items.map((item) => ({
    id: item.id,
    job_id: item.job_id,
    conversation_id: item.conversation_id,
    batch_id: item.batch_id,
    task_title: item.task_title,
    status: item.status,
    summary: item.summary ? item.summary.slice(0, 280) : null,
    created_at: item.created_at,
    wake_deferred_at: item.wake_deferred_at,
    wake_deferred_reason: item.wake_deferred_reason,
    hold_manual: item.hold_manual === true,
    hold_reason: item.hold_reason ?? null,
    auto_return_at: item.auto_return_at ?? null,
    auto_return_status: pendingAutoReturnStatus(item, mode),
    auto_return_attempts: item.auto_return_attempts ?? 0,
    auto_return_retry_after: item.auto_return_retry_after ?? null,
    grace_sec: graceSec,
  }));
}
