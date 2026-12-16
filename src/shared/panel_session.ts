// Cross-process wake delivery markers.
//
// The guard and the notifier run in different processes, so the in-flight
// token and wake-turn activity must survive a process boundary. Everything
// else about side-panel binding is Daemon memory and lives in the Daemon.

import * as fs from "node:fs";
import * as path from "node:path";

import { renameWithRetry, withFileLock } from "./utils";

type Dict = Record<string, any>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

/* ------------------------------------------------------------------ *
 * Wake-in-flight marker
 *
 * A completion wake-up injected by `sendWake` eventually fires a
 * `PreInvocation` hook in the TARGET conversation. That hook looks exactly like
 * a human typing a prompt, so before the fix it moved the panel tracker and
 * hijacked a manually opened (`+`) panel that belonged to another session.
 *
 * The notifier therefore records a short-lived token *before* delivery. The
 * PreInvocation hook consumes that token atomically and skips the tracker write
 * for this wake-up only. A failed delivery removes the token so the guard state
 * never leaks into a later genuine prompt.
 * ------------------------------------------------------------------ */

/** A pending wake token expires quickly; a real PreInvocation follows within seconds. */
export const WAKE_INFLIGHT_TTL_SEC = 30;
/** Per-conversation FIFO bound so a crash/retry loop cannot grow the file forever. */
export const WAKE_INFLIGHT_MAX_ENTRIES = 16;
/** Global bound across conversations. */
export const WAKE_INFLIGHT_MAX_TOTAL = 64;

/* ------------------------------------------------------------------ *
 * Recent wake-turn marker
 *
 * PreInvocation consumes the pre-delivery wake token, so by the time the model
 * calls `open_side_panel` inside that wake turn there is no in-flight token
 * left. A short-lived per-conversation marker closes that gap: an open that
 * happens during a wake turn must never create an interactive anchor and must
 * never move the side panel away from the user's human session.
 * ------------------------------------------------------------------ */

export const WAKE_ACTIVITY_TTL_SEC = 300;
const WAKE_ACTIVITY_MAX_ENTRIES = 64;

export function wakeActivityPath(stateDir: string): string {
  return path.join(stateDir, "wake_activity.json");
}

interface WakeActivityEntry {
  conversation_id: string;
  at: number;
}

function readWakeActivityEntries(stateDir: string): WakeActivityEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(wakeActivityPath(stateDir), "utf8"));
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
  } catch {
    return [];
  }
}

function writeWakeActivityEntries(
  stateDir: string,
  entries: readonly WakeActivityEntry[],
): void {
  const target = wakeActivityPath(stateDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({ version: 1, entries })}\n`,
      { mode: 0o600 },
    );
    renameWithRetry(tmp, target);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
  }
}

/** Mark that a completion wake-up is being handled in this conversation. */
export function recordWakeActivity(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): void {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  try {
    withFileLock(wakeActivityPath(stateDir), () => {
      const fresh = readWakeActivityEntries(stateDir)
        .filter((entry) => now - entry.at <= WAKE_ACTIVITY_TTL_SEC)
        .filter((entry) => entry.conversation_id !== id);
      fresh.push({ conversation_id: id, at: now });
      writeWakeActivityEntries(
        stateDir,
        fresh.slice(Math.max(0, fresh.length - WAKE_ACTIVITY_MAX_ENTRIES)),
      );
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
  if (!id) return false;
  let cleared = false;
  try {
    withFileLock(wakeActivityPath(stateDir), () => {
      const entries = readWakeActivityEntries(stateDir);
      const remaining = entries.filter((entry) => entry.conversation_id !== id);
      if (remaining.length !== entries.length) {
        // writeWakeActivityEntries uses a unique temp file + atomic rename.
        writeWakeActivityEntries(stateDir, remaining);
        cleared = true;
      }
    });
  } catch {
    // Best effort: the guard still treats later prompts as human turns.
  }
  try {
    // Any still-pending wake token for this chat is stale once a human prompt
    // runs; clear it so it cannot consume the human PreInvocation.
    withFileLock(wakeInflightPath(stateDir), () => {
      const entries = readWakeInflightEntries(stateDir);
      const remaining = entries.filter((entry) => entry.conversation_id !== id);
      if (remaining.length !== entries.length) {
        writeWakeInflightEntries(stateDir, remaining);
        cleared = true;
      }
    });
  } catch {
    // Best effort.
  }
  return cleared;
}

/** True while this conversation is handling a completion wake-up. */
export function hasRecentWakeActivity(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return false;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  return readWakeActivityEntries(stateDir).some(
    (entry) => entry.conversation_id === id && now - entry.at <= WAKE_ACTIVITY_TTL_SEC,
  );
}

export interface WakeInflightToken {
  conversation_id: string;
  token: string;
  /** Recording timestamp (epoch seconds). */
  ts: number;
  /** Absolute expiry timestamp (epoch seconds). */
  expires_at: number;
}

export function wakeInflightPath(stateDir: string): string {
  return path.join(stateDir, "wake_inflight.json");
}

function readWakeInflightEntries(stateDir: string): WakeInflightToken[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(wakeInflightPath(stateDir), "utf8"));
  } catch {
    return [];
  }
  if (!isDict(raw)) return [];
  const list = Array.isArray(raw.entries) ? raw.entries : [];
  const entries: WakeInflightToken[] = [];
  for (const value of list) {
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
      ts: Number.isFinite(ts) ? ts : 0,
      expires_at: Number.isFinite(expiresAt) ? expiresAt : 0,
    });
  }
  return entries;
}

function writeWakeInflightEntries(
  stateDir: string,
  entries: readonly WakeInflightToken[],
): void {
  const target = wakeInflightPath(stateDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  try {
    fs.writeFileSync(
      tmp,
      `${JSON.stringify({
        version: 2,
        entries: entries.map((entry) => ({
          conversation_id: entry.conversation_id,
          token: entry.token,
          ts: entry.ts,
          expires_at: entry.expires_at,
        })),
      })}\n`,
      { mode: 0o600 },
    );
    renameWithRetry(tmp, target);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // best effort
    }
  }
}

/** Drop expired tokens, preserving FIFO order within each conversation. */
function pruneWakeInflightEntries(
  entries: readonly WakeInflightToken[],
  now: number,
): WakeInflightToken[] {
  return entries.filter(
    (entry) => entry.ts > 0 && entry.expires_at > now,
  );
}

/**
 * Bound the queue without breaking FIFO semantics: keep the newest
 * `WAKE_INFLIGHT_MAX_ENTRIES` per conversation and at most
 * `WAKE_INFLIGHT_MAX_TOTAL` overall (oldest entries are dropped first).
 */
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

/**
 * Append a pending wake for `conversationId` and return its token.
 *
 * Call this BEFORE the delivery attempt. Tokens form a bounded FIFO queue per
 * conversation: overlapping wakes are preserved so each later PreInvocation can
 * consume exactly its own token. Returns `null` when the marker cannot be
 * written; the delivery must still proceed (the hook then simply behaves as
 * before).
 */
export function beginWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): string | null {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return null;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  const token = `${process.pid}-${Math.random().toString(36).slice(2, 10)}-${Math.floor(now * 1000)}`;
  try {
    withFileLock(wakeInflightPath(stateDir), () => {
      const entries = capWakeInflightEntries(
        pruneWakeInflightEntries(readWakeInflightEntries(stateDir), now),
      );
      // Append (do NOT clobber earlier pending wakes for this conversation).
      entries.push({
        conversation_id: id,
        token,
        ts: now,
        expires_at: now + WAKE_INFLIGHT_TTL_SEC,
      });
      writeWakeInflightEntries(stateDir, capWakeInflightEntries(entries));
    });
    return token;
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
 * Check-and-insert happens under the same file lock, so a manual
 * `report_pending` and an auto-return tick can never both inject a wake into
 * the same conversation. The loser aborts without sending anything.
 */
export function claimWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): WakeClaim {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return { claimed: false, token: null, reason: "invalid" };
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  const token = `${process.pid}-${Math.random().toString(36).slice(2, 10)}-${Math.floor(now * 1000)}`;
  try {
    return withFileLock(wakeInflightPath(stateDir), () => {
      const fresh = pruneWakeInflightEntries(readWakeInflightEntries(stateDir), now);
      if (fresh.some((entry) => entry.conversation_id === id)) {
        // Persist the pruned view so expired tokens do not accumulate.
        writeWakeInflightEntries(stateDir, capWakeInflightEntries(fresh));
        return { claimed: false, token: null, reason: "busy" as const };
      }
      fresh.push({
        conversation_id: id,
        token,
        ts: now,
        expires_at: now + WAKE_INFLIGHT_TTL_SEC,
      });
      writeWakeInflightEntries(stateDir, capWakeInflightEntries(fresh));
      return { claimed: true, token, reason: "claimed" as const };
    });
  } catch {
    return { claimed: false, token: null, reason: "invalid" };
  }
}

/**
 * Remove one pending wake token after a failed delivery.
 *
 * A null/empty token is a strict no-op: it must never act as a wildcard delete
 * for other, still-pending wakes. When a token is supplied, only that exact
 * token is removed.
 */
export function cancelWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  token?: string | null,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  const exact = typeof token === "string" ? token.trim() : "";
  if (!id || !exact) return false;
  try {
    let removed = false;
    withFileLock(wakeInflightPath(stateDir), () => {
      const entries = readWakeInflightEntries(stateDir);
      const remaining = entries.filter((entry) => {
        if (entry.conversation_id !== id || entry.token !== exact) return true;
        removed = true;
        return false;
      });
      if (removed) writeWakeInflightEntries(stateDir, remaining);
    });
    return removed;
  } catch {
    return false;
  }
}

/** True when this conversation already has an unexpired in-flight wake. */
export function hasWakeInflight(
  stateDir: string,
  conversationId: string | null | undefined,
  nowSec?: number,
): boolean {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) return false;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  return pruneWakeInflightEntries(readWakeInflightEntries(stateDir), now).some(
    (entry) => entry.conversation_id === id,
  );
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
  if (!id) return false;
  const now =
    typeof nowSec === "number" && Number.isFinite(nowSec) && nowSec > 0
      ? nowSec
      : Date.now() / 1000;
  try {
    let consumed = false;
    withFileLock(wakeInflightPath(stateDir), () => {
      const entries = readWakeInflightEntries(stateDir);
      const fresh = pruneWakeInflightEntries(entries, now);
      const index = fresh.findIndex((entry) => entry.conversation_id === id);
      if (index >= 0) {
        consumed = true;
        fresh.splice(index, 1);
      }
      // Rewrite whenever the file existed so expired tokens are physically
      // pruned; a missing file stays missing.
      if (entries.length > 0) writeWakeInflightEntries(stateDir, fresh);
    });
    return consumed;
  } catch {
    return false;
  }
}
