// Persistent inbox for deferred completion reports.
//
// When the notifier decides the user has moved on to a new topic, injecting a
// system wake-up would make Antigravity fold both into one turn. Instead the
// summary is stored here and surfaced by the cockpit. Plan A returns it
// automatically after a quiet grace window; the user can hold auto-return, or
// report/dismiss the entry explicitly at any time.

import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

import { DEFAULT_STATE_DIR, pendingCompletionsPath } from "../shared/constants";

export type PendingHoldReason =
  | "user_held"
  | "topic_switched"
  | "manual_mode"
  | null;

export type PendingAutoReturnStatus =
  | "counting_down"
  | "waiting_idle"
  | "manual_held"
  | "manual_mode"
  | "manual_topic_switched";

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
  /** True when auto-return is paused for this item (manual confirmation). */
  hold_manual?: boolean;
  /** Why the item is held; null while auto-return is still eligible. */
  hold_reason?: PendingHoldReason;
  /** Epoch milliseconds when the quiet countdown expires (null = waiting idle). */
  auto_return_at?: number | null;
  /** Epoch milliseconds before which a failed auto delivery must not retry. */
  auto_return_retry_after?: number | null;
  /** Anchor snapshot captured when the completion was deferred. */
  last_user_turn_count?: number | null;
  last_user_ts?: number | null;
  /** Bounded auto-return delivery attempts (never resets on retry). */
  auto_return_attempts?: number;
}

interface PendingInboxFile {
  version: 1;
  items: PendingCompletion[];
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function normalizeItem(raw: unknown): PendingCompletion | null {
  if (!isRecord(raw)) return null;
  const jobId = asString(raw.job_id) || asString(raw.id);
  const conversationId = asString(raw.conversation_id);
  if (!jobId || !conversationId) return null;
  const created = Number(raw.created_at);
  const deferred = Number(raw.wake_deferred_at);
  const autoReturnAt = Number(raw.auto_return_at);
  const autoReturnRetryAfter = Number(raw.auto_return_retry_after);
  const lastUserTurns = Number(raw.last_user_turn_count);
  const lastUserTs = Number(raw.last_user_ts);
  const autoReturnAttempts = Number(raw.auto_return_attempts);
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
    hold_manual:
      raw.hold_manual === true ? true : raw.hold_manual === false ? false : undefined,
    hold_reason:
      raw.hold_reason === "user_held" ||
      raw.hold_reason === "topic_switched" ||
      raw.hold_reason === "manual_mode"
        ? raw.hold_reason
        : null,
    auto_return_at:
      Number.isFinite(autoReturnAt) && autoReturnAt > 0 ? autoReturnAt : null,
    auto_return_retry_after:
      Number.isFinite(autoReturnRetryAfter) && autoReturnRetryAfter > 0
        ? autoReturnRetryAfter
        : null,
    last_user_turn_count:
      Number.isFinite(lastUserTurns) && lastUserTurns >= 0
        ? Math.trunc(lastUserTurns)
        : null,
    last_user_ts:
      Number.isFinite(lastUserTs) && lastUserTs > 0 ? lastUserTs : null,
    auto_return_attempts:
      Number.isFinite(autoReturnAttempts) && autoReturnAttempts > 0
        ? Math.trunc(autoReturnAttempts)
        : 0,
  };
}

/** Status the Side Panel capsule renders for one pending completion. */
export function pendingAutoReturnStatus(
  item: Pick<
    PendingCompletion,
    "hold_manual" | "hold_reason" | "auto_return_at"
  >,
  mode: "auto_after_grace" | "manual" = "auto_after_grace",
): PendingAutoReturnStatus {
  if (mode === "manual") return "manual_mode";
  if (item.hold_manual === true) {
    if (item.hold_reason === "topic_switched") return "manual_topic_switched";
    if (item.hold_reason === "manual_mode") return "manual_mode";
    return "manual_held";
  }
  return item.auto_return_at !== null && item.auto_return_at !== undefined
    ? "counting_down"
    : "waiting_idle";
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
export function writePendingCompletions(
  stateDir: string,
  items: PendingCompletion[],
): void {
  const target = pendingCompletionsPath(stateDir);
  const payload: PendingInboxFile = { version: 1, items };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Cross-process read-modify-write lock
// ---------------------------------------------------------------------------

const PENDING_LOCK_STALE_MS = 10 * 60 * 1000;
const PENDING_LOCK_WAIT_MS = 5_000;
const PENDING_LOCK_RETRY_MS = 20;
const LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

/** Path of the `O_EXCL` lock guarding the inbox read-modify-write cycle. */
export function pendingCompletionsLockPath(stateDir: string = DEFAULT_STATE_DIR): string {
  return `${pendingCompletionsPath(stateDir)}.lock`;
}

function releasePendingLock(lockPath: string): void {
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    // best effort
  }
}

/**
 * Acquire the inbox lock with `O_EXCL` (`wx`), mirroring the notifier's
 * per-job lock. A lock older than the stale window is atomically renamed away
 * before removal so two waiters can never delete each other's fresh lock.
 */
function acquirePendingLock(
  stateDir: string,
  waitMs: number = PENDING_LOCK_WAIT_MS,
): string | null {
  const lockPath = pendingCompletionsLockPath(stateDir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      return lockPath;
    } catch {
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lockPath).mtimeMs > PENDING_LOCK_STALE_MS;
      } catch {
        // The holder released it between our open and stat; retry immediately.
      }
      if (stale) {
        // Serialize stale takeover through a second O_EXCL claim. Without it,
        // two waiters could rename each other's freshly-created lock and both
        // proceed with a read-modify-write.
        const claimPath = `${lockPath}.stale-claim`;
        let claimed = false;
        try {
          fs.writeFileSync(claimPath, `${process.pid}\n`, {
            encoding: "utf8",
            mode: 0o600,
            flag: "wx",
          });
          claimed = true;
        } catch {
          // The claim itself may be left over by a crashed process.
          try {
            if (Date.now() - fs.statSync(claimPath).mtimeMs > PENDING_LOCK_STALE_MS) {
              fs.rmSync(claimPath, { force: true });
            }
          } catch {
            // another waiter owns the claim
          }
        }
        if (claimed) {
          try {
            let stillStale = false;
            try {
              stillStale =
                Date.now() - fs.statSync(lockPath).mtimeMs > PENDING_LOCK_STALE_MS;
            } catch {
              // Already gone: just retry the normal acquire.
            }
            if (stillStale) {
              const tomb = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
              try {
                fs.renameSync(lockPath, tomb);
                fs.rmSync(tomb, { force: true });
              } catch {
                // Another actor changed the lock between the check and rename.
              }
            }
          } finally {
            try {
              fs.rmSync(claimPath, { force: true });
            } catch {
              // best effort
            }
          }
        }
        if (Date.now() >= deadline) {
          return null;
        }
        Atomics.wait(LOCK_SLEEP, 0, 0, PENDING_LOCK_RETRY_MS);
        continue;
      }
      if (Date.now() >= deadline) {
        return null;
      }
      // Synchronous backoff keeps the whole read-modify-write atomic without
      // turning every caller into an async API.
      Atomics.wait(LOCK_SLEEP, 0, 0, PENDING_LOCK_RETRY_MS);
    }
  }
}

function withPendingLock<T>(stateDir: string, fn: () => T): T {
  const lock = acquirePendingLock(stateDir);
  if (lock === null) {
    throw new Error("Timed out waiting for the pending completions lock");
  }
  try {
    return fn();
  } finally {
    releasePendingLock(lock);
  }
}

// ---------------------------------------------------------------------------
// Change notifications (sidebar title lifecycle plumbing)
// ---------------------------------------------------------------------------

export type PendingCompletionsChangeListener = (
  stateDir: string,
  conversationIds: readonly string[],
) => void;

const changeListeners = new Set<PendingCompletionsChangeListener>();

/**
 * Subscribe to pending-inbox lifecycle transitions (added / reported /
 * dismissed / auto-cleared). `sidebar_title` registers here so the 🔔 prefix
 * clears the instant the last pending item is acknowledged, without creating an
 * import cycle (`sidebar_title` already imports this module).
 */
export function onPendingCompletionsChanged(
  listener: PendingCompletionsChangeListener,
): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

function notifyPendingChange(stateDir: string, conversationIds: readonly string[]): void {
  const ids = [...new Set(conversationIds.map((id) => asString(id).trim()).filter(Boolean))];
  if (ids.length === 0) return;
  for (const listener of changeListeners) {
    try {
      listener(stateDir, ids);
    } catch {
      // A cosmetic listener must never break inbox mutation.
    }
  }
}

/** Add a completion once; an existing unconfirmed entry is refreshed in place. */
export function addPendingCompletion(
  stateDir: string,
  item: PendingCompletion,
): PendingCompletion {
  const result = withPendingLock(stateDir, (): { stored: PendingCompletion; changed: boolean } => {
    const items = readPendingCompletions(stateDir);
    const index = items.findIndex(
      (entry) => entry.id === item.id || entry.job_id === item.job_id,
    );
    if (index >= 0) {
      const existing = items[index];
      // Never resurrect an entry the user already acknowledged.
      if (existing.confirmed_at !== null) {
        return { stored: existing, changed: false };
      }
      // A duplicate deferral must not clear a user hold or restart a live
      // countdown. Preserve every state-machine field from the existing entry
      // and only fill gaps from the incoming refresh.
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
        last_user_turn_count:
          existing.last_user_turn_count ?? item.last_user_turn_count ?? null,
        last_user_ts: existing.last_user_ts ?? item.last_user_ts ?? null,
        confirmed_at: null,
        confirmed_by: null,
      };
    } else {
      items.push({ ...item, confirmed_at: null, confirmed_by: null });
    }
    writePendingCompletions(stateDir, items);
    return {
      stored: items.find((entry) => entry.id === item.id || entry.job_id === item.job_id) ?? item,
      changed: true,
    };
  });
  if (result.changed) notifyPendingChange(stateDir, [result.stored.conversation_id]);
  return result.stored;
}

/** Unconfirmed entries for one conversation, newest first. */
export function listPendingCompletions(
  stateDir: string,
  conversationId: string | null | undefined,
): PendingCompletion[] {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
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
      if (!isRecord(raw)) continue;
      if (asString(raw.origin_conversation_id).trim() !== id) continue;
      const created = Number(raw.created_at);
      if (!Number.isFinite(created) || created <= 0) continue;
      const finished = Number(raw.finished_at);
      metas.push({
        job_id: asString(raw.job_id) || name,
        conversation_id: id,
        batch_id: asString(raw.batch_id).trim() || null,
        created_at: created,
        finished_at: Number.isFinite(finished) && finished > 0 ? finished : null,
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

/**
 * True when a *newer unrelated* batch was dispatched in this conversation.
 *
 * Sibling jobs in the same `batch_id` are part of the same delegated wave and
 * must never count as a topic switch. A job only counts when it was created
 * after both this job and the user's interjection watermark (`last_user_ts`,
 * falling back to the deferral only when no user timestamp exists).
 */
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
    options.itemDispatchedAtMs ??
    (self ? self.created_at * 1000 : item.created_at * 1000);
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
    // Same-batch siblings are the same topic, never a switch.
    const otherBatch = job.batch_id ?? "";
    if (itemBatch && otherBatch === itemBatch) continue;
    // Without batch lineage on either side there is no reliable evidence of a
    // new topic; treating a parallel unbatched dispatch as a switch is a
    // false positive.
    if (!itemBatch && !otherBatch) continue;
    return true;
  }
  return false;
}

/** Earliest `created_at` for every known batched job in one conversation. */
function earliestBatchTimes(
  jobs: readonly ConversationJobMeta[],
): Map<string, number> {
  const earliest = new Map<string, number>();
  for (const job of jobs) {
    if (!job.batch_id) continue;
    const previous = earliest.get(job.batch_id);
    if (previous === undefined || job.created_at < previous) {
      earliest.set(job.batch_id, job.created_at);
    }
  }
  return earliest;
}

export interface PendingPruneOptions {
  conversationId?: string | null;
  /** Pre-read job metas; when omitted the state directory is scanned. */
  jobs?: readonly unknown[] | null;
}

/**
 * Remove zombie pending completions superseded by a strictly newer batch.
 *
 * Rule: a pending item is stale when the conversation has a *different*
 * `batch_id` whose earliest `created_at` is strictly later than the item's
 * `wake_deferred_at` (falling back to `created_at` only when the deferral
 * timestamp is missing/non-positive). Using the deferral time is deliberate: a
 * concurrent batch that started before the item was deferred may still belong
 * to the same wave, so it must not prune prematurely. Same-batch siblings
 * finishing never prune each other, so a batch's own deferred completions
 * remain visible until the user reports/dismisses them.
 *
 * Unbatched pending items (`batch_id === null` or blank) are never pruned:
 * they have no batch lineage, so an unrelated later batch says nothing about
 * whether they are still actionable.
 *
 * Safe to call lazily from cockpit/sidebar/title refreshes: it only removes
 * entries that already have a newer batch on disk.
 */
export function pruneStalePendingCompletions(
  stateDir: string,
  conversationIdOrOptions?: string | PendingPruneOptions | null,
  maybeOptions: PendingPruneOptions = {},
): PendingCompletion[] {
  const options: PendingPruneOptions =
    conversationIdOrOptions !== null &&
    typeof conversationIdOrOptions === "object"
      ? conversationIdOrOptions
      : maybeOptions;
  const conversationId =
    typeof conversationIdOrOptions === "string"
      ? conversationIdOrOptions.trim()
      : asString(options.conversationId).trim();
  // An explicitly empty conversation (dispatch without an origin, unbound
  // panel) must never sweep another conversation's inbox. Omitting the second
  // argument entirely is the only global mode.
  if (conversationIdOrOptions !== undefined && !conversationId) return [];
  const items = conversationId
    ? listPendingCompletions(stateDir, conversationId)
    : readPendingCompletions(stateDir).filter((item) => item.confirmed_at === null);
  if (items.length === 0) return [];

  const groups = new Map<string, PendingCompletion[]>();
  for (const item of items) {
    const key = item.conversation_id;
    if (!key) continue;
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }

  const pruned: PendingCompletion[] = [];
  for (const [id, group] of groups) {
    const provided = Array.isArray(options.jobs) ? options.jobs : null;
    const source = provided ?? readConversationJobs(stateDir, id);
    const jobs: ConversationJobMeta[] = [];
    for (const raw of source) {
      if (!isRecord(raw)) continue;
      const batch = asString(raw.batch_id).trim() || null;
      const created = Number(raw.created_at);
      const origin = asString(raw.origin_conversation_id).trim();
      if (!batch || !Number.isFinite(created) || (origin && origin !== id)) continue;
      const finished = Number(raw.finished_at);
      jobs.push({
        job_id: asString(raw.job_id),
        conversation_id: id,
        batch_id: batch,
        created_at: created,
        finished_at: Number.isFinite(finished) && finished > 0 ? finished : null,
      });
    }
    if (jobs.length === 0) continue;
    const batches = earliestBatchTimes(jobs);
    const staleIds: string[] = [];
    for (const item of group) {
      const itemBatch = asString(item.batch_id).trim();
      // Unbatched completions have no lineage: a later unrelated batch cannot
      // prove they were superseded, so they stay until explicitly acted on.
      if (!itemBatch) continue;
      // Never sweep a manually held completion (user_held / manual_mode /
      // topic_switched) or one that is actively counting down: the user must
      // still see and act on it.
      if (item.hold_manual === true || item.auto_return_at != null) {
        continue;
      }
      // `wake_deferred_at` is the authoritative "this item existed" point: a
      // batch that started before it may still be part of the same wave. Only
      // fall back to `created_at` when the deferral stamp is absent/invalid.
      const watermark =
        Number.isFinite(item.wake_deferred_at) && item.wake_deferred_at > 0
          ? item.wake_deferred_at
          : item.created_at;
      if (!Number.isFinite(watermark) || watermark <= 0) continue;
      for (const [batch, earliest] of batches) {
        if (batch === itemBatch) continue;
        if (earliest > watermark) {
          staleIds.push(item.id);
          break;
        }
      }
    }
    if (staleIds.length === 0) continue;
    pruned.push(
      ...confirmPendingCompletions(stateDir, {
        conversationId: id,
        ids: staleIds,
        confirmedBy: "dismissed",
      }),
    );
  }
  return pruned;
}

/**
 * Auto-confirm the pending completion for one job. Used by `inspect_task`
 * and `resume_task`: once the user/brain inspects or resumes that job, the
 * inbox entry is no longer actionable and must not linger as a zombie or keep
 * the sidebar's 🔔 prefix alive.
 */
export function autoConfirmPendingForJob(
  stateDir: string,
  jobId: string | null | undefined,
  confirmedBy: "reported" | "dismissed" = "reported",
): PendingCompletion[] {
  const id = asString(jobId).trim();
  if (!id) return [];
  const present = readPendingCompletions(stateDir).some(
    (item) =>
      item.confirmed_at === null && (item.id === id || item.job_id === id),
  );
  if (!present) return [];
  return confirmPendingCompletions(stateDir, {
    id,
    jobId: id,
    confirmedBy,
  });
}

export interface PendingCompletionSelector {
  id?: string | null;
  ids?: readonly string[] | null;
  jobId?: string | null;
  conversationId?: string | null;
}

/** Apply a metadata patch to unconfirmed inbox entries under a locked RMW. */
export function patchPendingCompletions(
  stateDir: string,
  selector: PendingCompletionSelector,
  patch: Partial<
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
  >,
): PendingCompletion[] {
  const id = typeof selector.id === "string" && selector.id ? selector.id : null;
  const jobId =
    typeof selector.jobId === "string" && selector.jobId ? selector.jobId : null;
  const ids = new Set(
    (Array.isArray(selector.ids) ? selector.ids : [])
      .map((value) => String(value ?? "").trim())
      .filter(Boolean),
  );
  const conversationId =
    typeof selector.conversationId === "string" && selector.conversationId.trim()
      ? selector.conversationId.trim()
      : null;
  if (!id && !jobId && ids.size === 0 && !conversationId) {
    throw new Error(
      "Refusing to patch the pending-completions inbox without a conversation or explicit id/ids",
    );
  }
  const updated = withPendingLock(stateDir, () => {
    const items = readPendingCompletions(stateDir);
    const changed: PendingCompletion[] = [];
    let mutated = false;
    for (const item of items) {
      if (item.confirmed_at !== null) continue;
      if (conversationId && item.conversation_id !== conversationId) continue;
      if (id || jobId || ids.size > 0) {
        const matchesId = id !== null && (item.id === id || item.job_id === id);
        const matchesJob = jobId !== null && item.job_id === jobId;
        const matchesIds = ids.has(item.id) || ids.has(item.job_id);
        if (!matchesId && !matchesJob && !matchesIds) continue;
      }
      Object.assign(item, patch);
      changed.push({ ...item });
      mutated = true;
    }
    if (mutated) writePendingCompletions(stateDir, items);
    return changed;
  });
  if (updated.length > 0) {
    notifyPendingChange(
      stateDir,
      updated.map((item) => item.conversation_id),
    );
  }
  return updated;
}

/**
 * Pause auto-return for the targeted entries.
 *
 * Held entries become regular manual-confirm items: the user can still click
 * Report or Dismiss later. `report_pending` deliberately bypasses this flag.
 */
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

/**
 * Confirm entries, either reported (woken) or dismissed (silently read).
 * Filters by `id`/`ids` when supplied; otherwise every unconfirmed entry in the
 * supplied conversation. Clearing the whole inbox requires an explicit id list:
 * an empty conversation with no ids is rejected so no caller can wipe every
 * conversation's inbox by accident.
 */
export function confirmPendingCompletions(
  stateDir: string,
  options: {
    id?: string | null;
    /** Exact ids (usually job ids) to confirm. */
    ids?: readonly string[] | null;
    jobId?: string | null;
    conversationId?: string | null;
    confirmedBy: "reported" | "dismissed";
    nowSec?: number;
  },
): PendingCompletion[] {
  const id = typeof options.id === "string" && options.id ? options.id : null;
  const jobId = typeof options.jobId === "string" && options.jobId ? options.jobId : null;
  const ids = new Set(
    (Array.isArray(options.ids) ? options.ids : [])
      .map((value) => String(value ?? "").trim())
      .filter(Boolean),
  );
  const conversationId =
    typeof options.conversationId === "string" && options.conversationId.trim()
      ? options.conversationId.trim()
      : null;
  if (!id && !jobId && ids.size === 0 && !conversationId) {
    throw new Error(
      "Refusing to clear the pending-completions inbox without a conversation or explicit id/ids",
    );
  }
  const nowSec = options.nowSec ?? Date.now() / 1000;
  const confirmed = withPendingLock(stateDir, () => {
    const items = readPendingCompletions(stateDir);
    const cleared: PendingCompletion[] = [];
    const remaining: PendingCompletion[] = [];
    for (const item of items) {
      if (item.confirmed_at !== null) continue;
      if (conversationId && item.conversation_id !== conversationId) {
        remaining.push(item);
        continue;
      }
      if (id || jobId || ids.size > 0) {
        const matchesId = id !== null && (item.id === id || item.job_id === id);
        const matchesJob = jobId !== null && item.job_id === jobId;
        const matchesIds = ids.has(item.id) || ids.has(item.job_id);
        if (!matchesId && !matchesJob && !matchesIds) {
          remaining.push(item);
          continue;
        }
      }
      item.confirmed_at = nowSec;
      item.confirmed_by = options.confirmedBy;
      cleared.push({ ...item });
    }
    if (cleared.length > 0) {
      // Acknowledged entries leave the inbox entirely; only unconfirmed work is
      // ever surfaced again by the cockpit.
      writePendingCompletions(stateDir, remaining);
    }
    return cleared;
  });
  if (confirmed.length > 0) {
    notifyPendingChange(
      stateDir,
      confirmed.map((item) => item.conversation_id),
    );
  }
  return confirmed;
}

/** Small wire-safe summary for tool results and dashboards. */
export function pendingCompletionSummary(
  items: PendingCompletion[],
  options: {
    mode?: "auto_after_grace" | "manual";
    graceSec?: number;
  } = {},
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
