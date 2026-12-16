// Conversation-level sidebar badge derivation and throttled reconciliation.
//
// The red light only reflects *unresolved* failures; historical failures that
// were resumed/superseded/dismissed must not keep an alarm alive. A pending
// completion notification takes the calmer bell slot when nothing is running
// and no live failure remains.

import type { HostAdapter } from "../adapters/types";
import { isTaskResolved, resumedParentIdsOf } from "../jobs/resolution";
import {
  ACTIVE_TASK_STATUSES,
  ABNORMAL_FAILURE_STATUSES,
  statusText,
} from "../jobs/status";
import type { JobManager } from "../jobs/jobs";
import {
  findAttentionDismissal,
  readAttentionDismissed,
  type AttentionDismissedStore,
} from "../wake/attention";
import { readPendingCompletions } from "../wake/pending_completions";

type Dict = Record<string, any>;

export interface ConversationTitleCounts {
  running: number;
  failed: number;
  pending: number;
}

const RUNNING_STATUSES = ACTIVE_TASK_STATUSES;
const FAILED_STATUSES = ABNORMAL_FAILURE_STATUSES;

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function toEpochSec(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric)) {
      return numeric > 0 ? numeric : null;
    }
    const parsedMs = Date.parse(trimmed);
    return Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs / 1000 : null;
  }
  return null;
}

function emptyCounts(): ConversationTitleCounts {
  return { running: 0, failed: 0, pending: 0 };
}

/**
 * Count running tasks, unresolved failures, and pending completions per
 * conversation. Pass `allTasks` when deriving a single conversation so the
 * historical parent-with-child fallback can see sibling jobs.
 */
export function conversationTitleStates(
  metas: readonly Dict[],
  options: {
    stateDir?: string | null;
    pending?: readonly { conversation_id?: string | null; confirmed_at?: number | null }[];
  } = {},
): Map<string, ConversationTitleCounts> {
  const allTasks = [...metas];
  const resumedParents = resumedParentIdsOf(allTasks);
  const maxCompletedCreatedAtByConv = new Map<string, number>();
  for (const meta of allTasks) {
    if (statusText(meta.status) !== "completed") continue;
    const conversationId = asString(
      meta.origin_conversation_id ?? meta.conversation_id,
    );
    if (!conversationId) continue;
    const createdAt = toEpochSec(meta.created_at);
    if (createdAt === null) continue;
    const prev = maxCompletedCreatedAtByConv.get(conversationId);
    if (prev === undefined || createdAt > prev) {
      maxCompletedCreatedAtByConv.set(conversationId, createdAt);
    }
  }

  let dismissedStore: AttentionDismissedStore | null = null;
  if (options.stateDir) {
    try {
      dismissedStore = readAttentionDismissed(options.stateDir);
    } catch {
      dismissedStore = null;
    }
  }

  const counts = new Map<string, ConversationTitleCounts>();
  for (const meta of allTasks) {
    const conversationId = asString(
      meta.origin_conversation_id ?? meta.conversation_id,
    );
    if (!conversationId) continue;
    const status = statusText(meta.status);
    const bucket = counts.get(conversationId) ?? emptyCounts();
    if (RUNNING_STATUSES.has(status)) {
      bucket.running += 1;
    } else if (
      FAILED_STATUSES.has(status) &&
      !isTaskResolved(meta, allTasks, resumedParents)
    ) {
      const failedAt = toEpochSec(meta.finished_at) ?? toEpochSec(meta.created_at);
      const maxCompletedCreatedAt =
        maxCompletedCreatedAtByConv.get(conversationId) ?? null;
      const supersededByLaterCompletion =
        failedAt !== null &&
        maxCompletedCreatedAt !== null &&
        maxCompletedCreatedAt > failedAt;
      const jobId = asString(meta.job_id);
      const dismissedInAttention =
        Boolean(options.stateDir && dismissedStore && jobId) &&
        findAttentionDismissal(
          options.stateDir!,
          { conversationId, jobIds: [jobId] },
          dismissedStore!,
        ) !== null;
      if (!supersededByLaterCompletion && !dismissedInAttention) {
        bucket.failed += 1;
      }
    }
    counts.set(conversationId, bucket);
  }

  let pendingItems = options.pending;
  if (pendingItems === undefined && options.stateDir) {
    try {
      pendingItems = readPendingCompletions(options.stateDir);
    } catch {
      pendingItems = [];
    }
  }
  for (const item of pendingItems ?? []) {
    if (item.confirmed_at !== null && item.confirmed_at !== undefined) continue;
    const conversationId = asString(item.conversation_id);
    if (!conversationId) continue;
    const bucket = counts.get(conversationId) ?? emptyCounts();
    bucket.pending += 1;
    counts.set(conversationId, bucket);
  }
  return counts;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export interface SyncSidebarTitlesOptions {
  /** Base delay between conversations so startup never floods the LS. */
  gapMs?: number;
  /** Restrict the sync to these conversations (plus decorated ones). */
  conversationIds?: readonly string[];
  /** Apply pending decorations immediately (mutation routes use this). */
  flush?: boolean;
}

/**
 * Push the current badge state for one or more conversations.
 *
 * Calls are sequential with a small gap so a startup scan over many historical
 * conversations is throttled instead of hammering `agentapi`/LS.
 */
export async function syncConversationTitles(
  manager: JobManager,
  adapter: HostAdapter,
  options: SyncSidebarTitlesOptions = {},
): Promise<Map<string, ConversationTitleCounts>> {
  let enabled = true;
  try {
    const settings = manager.getSettings();
    enabled = settings.sidebar_title_status !== false;
  } catch {
    enabled = true;
  }
  let metas: Dict[] = [];
  try {
    metas = manager.loadAllMetas();
  } catch {
    metas = [];
  }
  const states = conversationTitleStates(metas, { stateDir: manager.stateDir });
  const scoped = options.conversationIds !== undefined;
  const targets = new Set<string>(options.conversationIds ?? []);
  if (!scoped) {
    // Full reconciliation only: sweep history plus any prefix the adapter
    // still knows about. Mutation-path callers target exactly one conversation
    // so a single resolve/cancel never re-decorates the whole session history.
    for (const conversationId of states.keys()) {
      targets.add(conversationId);
    }
    for (const conversationId of adapter.listDecoratedConversations?.() ?? []) {
      if (asString(conversationId)) targets.add(conversationId);
    }
  }
  const ids = [...targets].filter(Boolean);
  if (!enabled) {
    await adapter.clearSidebarTitles?.(ids);
    return states;
  }
  const gapMs = Math.max(0, Math.trunc(options.gapMs ?? 25));
  for (const conversationId of ids) {
    const bucket = states.get(conversationId) ?? emptyCounts();
    try {
      await adapter.updateSidebarTitle(conversationId, {
        runningCount: bucket.running,
        failedCount: bucket.failed,
        pendingCount: bucket.pending,
        needsAttention: bucket.failed > 0,
      });
    } catch {
      // Sidebar decoration is cosmetic; never let one failure block the rest.
    }
    await sleep(gapMs);
  }
  if (options.flush === true) {
    await adapter.flushSidebarTitles?.();
  }
  return states;
}
