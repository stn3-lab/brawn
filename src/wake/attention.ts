// Persistence for manually dismissed cockpit attention items in `brawn.db`.
//
// Keyed by conversation + folded topology node root id inside `kv_store`
// (`attention_dismissed`) using ACID SQLite WAL transactions.

import { getKv, mutateKv } from "../shared/state_db";
import { asString, isDict } from "../shared/utils";

export interface DismissedAttentionRecord {
  node_id: string;
  job_id: string;
  conversation_id: string | null;
  dismissed_at: number;
}

export interface AttentionDismissedStore {
  version: 1;
  items: Record<string, DismissedAttentionRecord>;
}

const ATTENTION_DISMISSED_KEY = "attention_dismissed";

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function emptyStore(): AttentionDismissedStore {
  return { version: 1, items: {} };
}

function parseAttentionStore(raw: unknown): AttentionDismissedStore {
  if (!isDict(raw)) return emptyStore();
  // Accept both the wrapped format and a direct map.
  const candidates = isDict(raw.items) ? raw.items : raw;
  const items: Record<string, DismissedAttentionRecord> = {};
  for (const [key, value] of Object.entries(candidates)) {
    if (key === "version" || !isDict(value)) continue;
    const nodeId = asString(value.node_id) || key;
    const jobId = asString(value.job_id) || nodeId;
    const dismissedAt = asNumber(value.dismissed_at) ?? asNumber(value.at) ?? 0;
    items[key] = {
      node_id: nodeId,
      job_id: jobId,
      conversation_id: asString(value.conversation_id) || null,
      dismissed_at: dismissedAt,
    };
  }
  return { version: 1, items };
}

/** Read and normalize the dismissal store. Missing/corrupt records are empty. */
export function readAttentionDismissed(stateDir: string): AttentionDismissedStore {
  if (!stateDir) return emptyStore();
  try {
    return parseAttentionStore(getKv(stateDir, ATTENTION_DISMISSED_KEY));
  } catch {
    return emptyStore();
  }
}

function storeKey(conversationId: string | null, nodeId: string): string {
  return `${conversationId || "_"}:${nodeId}`;
}

export interface DismissAttentionInput {
  jobId?: string | null;
  job_id?: string | null;
  nodeId?: string | null;
  node_id?: string | null;
  conversationId?: string | null;
  conversation_id?: string | null;
  dismissedAt?: number | null;
  dismissed_at?: number | null;
}

/**
 * Record a manual dismissal. `job_id` is mandatory because the caller must
 * identify the node; `node_id` defaults to it but can point at the folded root.
 */
export function dismissAttention(
  stateDir: string,
  input: DismissAttentionInput,
): DismissedAttentionRecord {
  const jobId = asString(input.jobId ?? input.job_id);
  if (!jobId) {
    throw new Error("job_id is required for dismiss_attention.");
  }
  const nodeId = asString(input.nodeId ?? input.node_id) || jobId;
  const conversationId =
    asString(input.conversationId ?? input.conversation_id) || null;
  const dismissedAt =
    asNumber(input.dismissedAt ?? input.dismissed_at) ?? Math.floor(Date.now() / 1000);
  const record: DismissedAttentionRecord = {
    node_id: nodeId,
    job_id: jobId,
    conversation_id: conversationId,
    dismissed_at: dismissedAt,
  };
  return mutateKv(stateDir, ATTENTION_DISMISSED_KEY, (current) => {
    const store = parseAttentionStore(current);
    store.items[storeKey(conversationId, nodeId)] = record;
    // A dismissal of the latest attempt should also match the folded node root
    // when the caller did not pass an explicit node_id.
    if (nodeId !== jobId) {
      store.items[storeKey(conversationId, jobId)] = record;
    }
    return { value: store, changed: true, result: record };
  });
}

export interface AttentionLookup {
  conversationId?: string | null;
  conversation_id?: string | null;
  nodeId?: string | null;
  node_id?: string | null;
  /** Every attempt / root id belonging to the folded node. */
  jobIds?: Iterable<string>;
  job_ids?: Iterable<string>;
}

/** Find a matching dismissal for a node or any of its attempts. */
export function findAttentionDismissal(
  stateDir: string,
  lookup: AttentionLookup,
  store: AttentionDismissedStore = readAttentionDismissed(stateDir),
): DismissedAttentionRecord | null {
  const conversationId =
    asString(lookup.conversationId ?? lookup.conversation_id) || null;
  const nodeId = asString(lookup.nodeId ?? lookup.node_id);
  const jobIds = new Set<string>();
  for (const id of lookup.jobIds ?? lookup.job_ids ?? []) {
    const value = asString(id);
    if (value) jobIds.add(value);
  }
  if (nodeId) jobIds.add(nodeId);
  const keys = new Set<string>();
  for (const id of jobIds) {
    if (conversationId) keys.add(storeKey(conversationId, id));
    keys.add(storeKey(null, id));
  }
  for (const key of keys) {
    const record = store.items[key];
    if (record) return record;
  }
  // Fall back to scanning the record fields so a dismissal written without a
  // conversation id (or before a conversation was bound) still matches.
  for (const record of Object.values(store.items)) {
    const sameConversation =
      !conversationId ||
      !record.conversation_id ||
      record.conversation_id === conversationId;
    const jobMatch = jobIds.has(record.job_id);
    const nodeMatch = jobIds.has(record.node_id);
    // Job ids are globally unique (`dsh-HHMMSS-xxxxxx`), so an exact `job_id`
    // match is safe across a conversation-id mismatch; bare node matches stay
    // scoped to compatible conversations.
    if (!sameConversation && !jobMatch) continue;
    if (jobMatch || nodeMatch) return record;
  }
  return null;
}
