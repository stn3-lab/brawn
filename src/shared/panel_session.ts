// Cross-process wake delivery markers stored in `<stateDir>/brawn.db` (`kv_store`).
//
// The guard and the notifier run in different processes, so the in-flight
// token and wake-turn activity must survive a process boundary. Everything
// else about side-panel binding is Daemon memory and lives in the Daemon.

import { mutateKv } from "./state_db";
import { isDict } from "./utils";

/**
 * Explicit conversation scope for dashboard, cockpit, and context-monitor reads.
 *
 * - `{ mode: "auto" }`: resolve the active/latest conversation (project-aware).
 * - `{ mode: "unbound" }`: manually opened panel with no bound owner yet; never
 *   silently falls back to a historical conversation.
 * - `{ mode: "session"; conversationId: string }`: pinned to one conversation id.
 */
export type PanelConversationScope =
  | { mode: "auto" }
  | { mode: "unbound" }
  | { mode: "session"; conversationId: string };

/** A pending wake token expires quickly; a real PreInvocation follows within seconds. */
export const WAKE_INFLIGHT_TTL_SEC = 30;
/** Per-conversation FIFO bound so a crash/retry loop cannot grow the queue forever. */
export const WAKE_INFLIGHT_MAX_ENTRIES = 16;
/** Global bound across conversations. */
export const WAKE_INFLIGHT_MAX_TOTAL = 64;

export const WAKE_ACTIVITY_TTL_SEC = 300;
const WAKE_ACTIVITY_MAX_ENTRIES = 64;

const WAKE_ACTIVITY_KEY = "wake_activity";
const WAKE_INFLIGHT_KEY = "wake_inflight";

interface WakeActivityEntry {
  conversation_id: string;
  at: number;
}

export interface WakeInflightToken {
  conversation_id: string;
  token: string;
  /** Recording timestamp (epoch seconds). */
  ts: number;
  /** Absolute expiry timestamp (epoch seconds). */
  expires_at: number;
}

function normalizeNow(nowSec?: number): number {
  return typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
    ? nowSec
    : Date.now() / 1000;
}

function parseWakeActivityEntries(raw: unknown): WakeActivityEntry[] {
  if (!isDict(raw) || !Array.isArray(raw.entries)) return [];
  const entries: WakeActivityEntry[] = [];
  for (const value of raw.entries) {
    if (!isDict(value)) continue;
    const conversationId =
      typeof value.conversation_id === "string" ? value.conversation_id.trim() : "";
    const at = Number(value.at);
    if (!conversationId || !Number.isFinite(at) || at <= 0) continue;
    entries.push({ conversation_id: conversationId, at });
  }
  return entries;
}

function parseWakeInflightEntries(raw: unknown): WakeInflightToken[] {
  if (!isDict(raw) || !Array.isArray(raw.entries)) return [];
  const entries: WakeInflightToken[] = [];
  for (const value of raw.entries) {
    if (!isDict(value)) continue;
    const conversationId =
      typeof value.conversation_id === "string" ? value.conversation_id.trim() : "";
    if (!conversationId) continue;
    const tsRaw = Number(value.ts);
    const ts = Number.isFinite(tsRaw) ? tsRaw : 0;
    const expiresRaw = Number(value.expires_at);
    const expiresAt = Number.isFinite(expiresRaw) ? expiresRaw : ts + WAKE_INFLIGHT_TTL_SEC;
    entries.push({
      conversation_id: conversationId,
      token: typeof value.token === "string" ? value.token : "",
      ts,
      expires_at: Number.isFinite(expiresAt) ? expiresAt : 0,
    });
  }
  return entries;
}

function pruneWakeInflightEntries(
  entries: readonly WakeInflightToken[],
  now: number,
): WakeInflightToken[] {
  return entries.filter((entry) => entry.ts > 0 && entry.expires_at > now);
}

function capWakeInflightEntries(
  entries: readonly WakeInflightToken[],
): WakeInflightToken[] {
  const perConversation = new Map<string, number>();
  const keep = new Set<WakeInflightToken>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry) continue;
    const count = perConversation.get(entry.conversation_id) ?? 0;
    if (count >= WAKE_INFLIGHT_MAX_ENTRIES) continue;
    perConversation.set(entry.conversation_id, count + 1);
    keep.add(entry);
  }
  const capped = entries.filter((entry) => keep.has(entry));
  return capped.length <= WAKE_INFLIGHT_MAX_TOTAL
    ? capped
    : capped.slice(capped.length - WAKE_INFLIGHT_MAX_TOTAL);
}

/** Mark that a completion wake-up is being handled in this conversation. */
export function recordWakeActivity(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): void {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id || !stateDir) return;
  const now = normalizeNow(nowSec);
  try {
    mutateKv(stateDir, WAKE_ACTIVITY_KEY, (current) => {
      const fresh = parseWakeActivityEntries(current)
        .filter((entry) => now - entry.at <= WAKE_ACTIVITY_TTL_SEC)
        .filter((entry) => entry.conversation_id !== id);
      fresh.push({ conversation_id: id, at: now });
      return {
        value: {
          version: 1,
          entries: fresh.slice(Math.max(0, fresh.length - WAKE_ACTIVITY_MAX_ENTRIES)),
        },
        changed: true,
        result: undefined,
      };
    });
  } catch {
    // Best effort: the guard still refuses to move the tracker during wakes.
  }
}

/**
 * Clear a conversation's wake-turn markers.
 *
 * A genuine human prompt in the same conversation supersedes an earlier
 * completion wake. Without this, the 5-minute wake marker would make a normal
 * `open_side_panel` look like a wake turn and suppress the panel binding.
 */
export function clearWakeActivity(
  stateDir: string,
  conversationId: string | null | undefined,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id || !stateDir) return false;
  let cleared = false;
  try {
    cleared = mutateKv(
      stateDir,
      WAKE_ACTIVITY_KEY,
      (current) => {
        const entries = parseWakeActivityEntries(current);
        const remaining = entries.filter((entry) => entry.conversation_id !== id);
        const changed = remaining.length !== entries.length;
        return { value: { version: 1, entries: remaining }, changed, result: changed };
      },
      { createIfMissing: false },
    );
  } catch {
    // Best effort: the guard still treats later prompts as human turns.
  }
  try {
    const clearedInflight = mutateKv(
      stateDir,
      WAKE_INFLIGHT_KEY,
      (current) => {
        const entries = parseWakeInflightEntries(current);
        const remaining = entries.filter((entry) => entry.conversation_id !== id);
        const changed = remaining.length !== entries.length;
        return { value: { version: 2, entries: remaining }, changed, result: changed };
      },
      { createIfMissing: false },
    );
    if (clearedInflight) cleared = true;
  } catch {
    // Best effort.
  }
  return cleared;
}

/**
 * Append a pending wake for `conversationId` and return its token.
 *
 * Call this BEFORE the delivery attempt. Tokens form a bounded FIFO queue per
 * conversation: overlapping wakes are preserved so each later PreInvocation can
 * consume exactly its own token.
 */
export function beginWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): string | null {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id || !stateDir) return null;
  const now = normalizeNow(nowSec);
  try {
    return mutateKv<string>(stateDir, WAKE_INFLIGHT_KEY, (current) => {
      const token = `${process.pid}-${Math.random().toString(36).slice(2, 10)}-${Math.floor(now * 1000)}`;
      const entries = capWakeInflightEntries(
        pruneWakeInflightEntries(parseWakeInflightEntries(current), now),
      );
      entries.push({
        conversation_id: id,
        token,
        ts: now,
        expires_at: now + WAKE_INFLIGHT_TTL_SEC,
      });
      return {
        value: { version: 2, entries: capWakeInflightEntries(entries) },
        changed: true,
        result: token,
      };
    });
  } catch {
    return null;
  }
}

export interface WakeClaim {
  /** True only for the single caller that now owns this conversation's wake. */
  claimed: boolean;
  token: string | null;
  reason: "claimed" | "busy" | "invalid";
}

/**
 * Atomically claim the per-conversation wake lease.
 *
 * Check-and-insert happens inside one `BEGIN IMMEDIATE` transaction so a manual
 * `report_pending` and an auto-return tick can never both inject a wake into
 * the same conversation. The loser aborts without sending anything.
 */
export function claimWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): WakeClaim {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id || !stateDir) return { claimed: false, token: null, reason: "invalid" };
  const now = normalizeNow(nowSec);
  try {
    return mutateKv<WakeClaim>(stateDir, WAKE_INFLIGHT_KEY, (current) => {
      const entries = parseWakeInflightEntries(current);
      const fresh = pruneWakeInflightEntries(entries, now);
      if (fresh.some((entry) => entry.conversation_id === id)) {
        return {
          value: { version: 2, entries: capWakeInflightEntries(fresh) },
          changed: fresh.length !== entries.length,
          result: { claimed: false, token: null, reason: "busy" },
        };
      }
      const token = `${process.pid}-${Math.random().toString(36).slice(2, 10)}-${Math.floor(now * 1000)}`;
      fresh.push({
        conversation_id: id,
        token,
        ts: now,
        expires_at: now + WAKE_INFLIGHT_TTL_SEC,
      });
      return {
        value: { version: 2, entries: capWakeInflightEntries(fresh) },
        changed: true,
        result: { claimed: true, token, reason: "claimed" },
      };
    });
  } catch {
    return { claimed: false, token: null, reason: "invalid" };
  }
}

/**
 * Remove one pending wake token after a failed delivery.
 *
 * A null/empty token is a strict no-op: it must never act as a wildcard delete
 * for other, still-pending wakes.
 */
export function cancelWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  token?: string | null,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  const exact = typeof token === "string" ? token.trim() : "";
  if (!id || !exact || !stateDir) return false;
  try {
    return mutateKv(
      stateDir,
      WAKE_INFLIGHT_KEY,
      (current) => {
        let removed = false;
        const remaining = parseWakeInflightEntries(current).filter((entry) => {
          if (entry.conversation_id !== id || entry.token !== exact) return true;
          removed = true;
          return false;
        });
        return { value: { version: 2, entries: remaining }, changed: removed, result: removed };
      },
      { createIfMissing: false },
    );
  } catch {
    return false;
  }
}

/**
 * Atomically consume exactly ONE fresh pending wake token for `conversationId`.
 *
 * The oldest non-expired token is popped; any later overlapping wake tokens are
 * preserved so back-to-back completions still consume one token each. Expired
 * tokens are pruned on every call. Returns true only when a token was popped.
 */
export function consumeWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id || !stateDir) return false;
  const now = normalizeNow(nowSec);
  try {
    return mutateKv(
      stateDir,
      WAKE_INFLIGHT_KEY,
      (current) => {
        const entries = parseWakeInflightEntries(current);
        const fresh = pruneWakeInflightEntries(entries, now);
        const index = fresh.findIndex((entry) => entry.conversation_id === id);
        const consumed = index >= 0;
        if (consumed) fresh.splice(index, 1);
        return {
          value: { version: 2, entries: fresh },
          changed: entries.length > 0 && (consumed || fresh.length !== entries.length),
          result: consumed,
        };
      },
      { createIfMissing: false },
    );
  } catch {
    return false;
  }
}
