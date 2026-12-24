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
import type { JobManager } from "../jobs/manager";
import {
  findAttentionDismissal,
  readAttentionDismissed,
  type AttentionDismissedStore,
} from "../wake/attention";
import { readPendingCompletions } from "../wake/pending_completions";
import { readConversationState } from "../shared/conversation_state";
import { asString } from "../shared/utils";

type Dict = Record<string, any>;

export interface ConversationTitleCounts {
  running: number;
  failed: number;
  pending: number;
  failedJobIds: string[];
}

function emptyCounts(): ConversationTitleCounts {
  return { running: 0, failed: 0, pending: 0, failedJobIds: [] };
}

function readAckedFailedIds(
  conversationId: string,
  stateDir: string | null | undefined,
  cache: Map<string, Set<string>>,
): Set<string> {
  const existing = cache.get(conversationId);
  if (existing) return existing;
  const set = new Set<string>();
  if (stateDir) {
    try {
      const state = readConversationState(conversationId, stateDir);
      const raw = state.sidebar_acked_failed_ids;
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const id = asString(item);
          if (id) set.add(id);
        }
      }
    } catch {
      // ignore malformed conversation state
    }
  }
  cache.set(conversationId, set);
  return set;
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

  let dismissedStore: AttentionDismissedStore | null = null;
  if (options.stateDir) {
    try {
      dismissedStore = readAttentionDismissed(options.stateDir);
    } catch {
      dismissedStore = null;
    }
  }

  const ackedCache = new Map<string, Set<string>>();
  const failedIdsByConv = new Map<string, Set<string>>();
  const counts = new Map<string, ConversationTitleCounts>();
  for (const meta of allTasks) {
    const conversationId = asString(
      meta.origin_conversation_id ?? meta.conversation_id,
    );
    if (!conversationId) continue;
    const status = statusText(meta.status);
    const bucket = counts.get(conversationId) ?? emptyCounts();
    if (ACTIVE_TASK_STATUSES.has(status)) {
      bucket.running += 1;
    } else if (
      ABNORMAL_FAILURE_STATUSES.has(status) &&
      !isTaskResolved(meta, allTasks, resumedParents)
    ) {
      const jobId = asString(meta.job_id);
      const dismissedInAttention =
        Boolean(options.stateDir && dismissedStore && jobId) &&
        findAttentionDismissal(
          options.stateDir!,
          { conversationId, jobIds: [jobId] },
          dismissedStore!,
        ) !== null;
      const ackedInSidebar =
        Boolean(options.stateDir && jobId) &&
        readAckedFailedIds(conversationId, options.stateDir, ackedCache).has(jobId);
      if (!dismissedInAttention && !ackedInSidebar) {
        bucket.failed += 1;
        if (jobId) {
          let idSet = failedIdsByConv.get(conversationId);
          if (!idSet) {
            idSet = new Set<string>();
            failedIdsByConv.set(conversationId, idSet);
          }
          idSet.add(jobId);
        }
      }
    }
    counts.set(conversationId, bucket);
  }
  for (const [conversationId, idSet] of failedIdsByConv) {
    const bucket = counts.get(conversationId);
    if (bucket) {
      bucket.failedJobIds = [...idSet].sort();
    }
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

const lazyReconciled = new WeakMap<HostAdapter, Set<string>>();

/**
 * Reconcile a stale Brawn-owned badge once, but only when persisted state
 * proves Brawn applied it. User-typed emoji are never assumed to be ours.
 */
export function maybeLazyReconcileConversationTitle(
  manager: JobManager,
  adapter: HostAdapter,
  rawConversationId: string,
): void {
  const conversationId = asString(rawConversationId);
  const stateDir = manager.stateDir;
  if (!conversationId || !stateDir) return;
  let checked = lazyReconciled.get(adapter);
  if (!checked) {
    checked = new Set<string>();
    lazyReconciled.set(adapter, checked);
  }
  if (checked.has(conversationId)) return;
  let prefix = "";
  try {
    const raw = readConversationState(conversationId, stateDir).sidebar_last_prefix;
    prefix = typeof raw === "string" ? raw : "";
  } catch {
    prefix = "";
  }
  if (!prefix) return;
  checked.add(conversationId);
  void syncConversationTitles(manager, adapter, {
    conversationIds: [conversationId],
    gapMs: 0,
  }).catch(() => undefined);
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
        failedJobIds: bucket.failedJobIds,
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
