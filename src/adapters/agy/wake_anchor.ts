// Conversation "wake anchor" sampling.
//
// A dispatched job records how many user messages existed when it started. The
// notifier compares that anchor with the conversation's current anchor right
// before injecting a wake-up: if the user sent a new message in the meantime
// they have moved on to a new topic, so delivery waits for the brain to return
// to IDLE and then a short quiet window instead of interrupting the new turn.
//
// Reading is deliberately defensive and cached by `(size, mtime)` because the
// notifier ticks every couple of seconds and transcripts can be large.

import * as fs from "node:fs";
import * as path from "node:path";

import { parseIsoTimestamp } from "../../shared/utils";
import { resolveAntigravityDataDir } from "./platform_discovery";

export interface WakeAnchor {
  user_turns: number;
  /**
   * Latest *parsed* USER_INPUT timestamp, or null when the transcript has user
   * turns but none of them carry a usable timestamp. Never filled with the
   * read-time clock: a fake timestamp makes a later read look "advanced".
   */
  last_user_ts: number | null;
  step_count: number;
  captured_at: number;
  /** False when the transcript could not be read reliably. */
  reliable?: boolean;
}

interface AnchorCacheEntry {
  size: number;
  mtimeMs: number;
  anchor: WakeAnchor;
}

const CACHE_LIMIT = 128;
const CACHE = new Map<string, AnchorCacheEntry>();

/** Forget cached anchors (tests or a transcript rewrite). */
export function clearWakeAnchorCache(): void {
  CACHE.clear();
}

/** Default Antigravity data root (`~/.gemini/antigravity`). */
export function antigravityDataDir(): string {
  return resolveAntigravityDataDir();
}

/** Transcript path for one Antigravity conversation. */
export function wakeTranscriptPath(
  conversationId: string,
  appDataDir: string = resolveAntigravityDataDir(),
): string {
  return path.join(
    appDataDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stepTimestamp(raw: Record<string, unknown>): number | null {
  for (const key of ["created_at", "createdAt", "timestamp", "time"]) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      // Normalize millisecond stamps to epoch seconds.
      return value > 10_000_000_000 ? value / 1000 : value;
    }
    if (typeof value === "string" && value.trim()) {
      const parsed = parseIsoTimestamp(value);
      if (parsed !== null) {
        return parsed;
      }
    }
  }
  return null;
}

function stepType(raw: Record<string, unknown>): string {
  const value = raw.type ?? raw.step_type ?? raw.stepType;
  return typeof value === "string" ? value.trim().toUpperCase() : "";
}

function countAnchor(
  lines: string[],
): { user_turns: number; last_user_ts: number | null; step_count: number } {
  let userTurns = 0;
  let lastUserTs: number | null = null;
  let stepCount = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const raw = asRecord(parsed);
    if (!raw) continue;
    stepCount += 1;
    if (stepType(raw) !== "USER_INPUT") continue;
    userTurns += 1;
    const stamp = stepTimestamp(raw);
    if (stamp !== null && (lastUserTs === null || stamp > lastUserTs)) {
      lastUserTs = stamp;
    }
  }
  // Deliberately leave a missing timestamp as null. The previous fallback to
  // `nowSec` fabricated a "newer" timestamp on every read, which made the
  // notifier believe the user had moved on even when the transcript had not.
  return { user_turns: userTurns, last_user_ts: lastUserTs, step_count: stepCount };
}

/**
 * Read the current wake anchor for a conversation.
 *
 * A missing or unreadable transcript yields `null`: callers must keep the
 * existing notification behaviour instead of persisting a fabricated zero
 * anchor that would later look like the user had moved on.
 */
export function readWakeAnchor(
  conversationId: string | null | undefined,
  options: {
    appDataDir?: string;
    transcriptPath?: string | null;
    nowSec?: number;
    cache?: boolean;
  } = {},
): WakeAnchor | null {
  const id = typeof conversationId === "string" ? conversationId.trim() : "";
  if (!id) {
    return null;
  }
  const nowSec = options.nowSec ?? Date.now() / 1000;
  const target =
    options.transcriptPath ??
    wakeTranscriptPath(id, options.appDataDir ?? resolveAntigravityDataDir());
  let size = 0;
  let mtimeMs = 0;
  try {
    const stat = fs.statSync(target);
    size = stat.size;
    mtimeMs = stat.mtimeMs;
  } catch {
    return null;
  }
  const cacheEnabled = options.cache !== false;
  if (cacheEnabled) {
    const cached = CACHE.get(target);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
      return { ...cached.anchor, captured_at: nowSec };
    }
  }
  let lines: string[];
  try {
    lines = fs.readFileSync(target, "utf8").split(/\r?\n/);
  } catch {
    return null;
  }
  const counts = countAnchor(lines);
  const anchor: WakeAnchor = { ...counts, captured_at: nowSec, reliable: true };
  if (cacheEnabled) {
    if (CACHE.size >= CACHE_LIMIT) {
      const oldest = CACHE.keys().next();
      if (!oldest.done) CACHE.delete(oldest.value);
    }
    CACHE.set(target, { size, mtimeMs, anchor });
  }
  return { ...anchor };
}

/**
 * True when the user has sent a new message since `baseline` was captured.
 *
 * Missing/garbled anchors are treated as "not advanced" so jobs without a
 * usable baseline keep their wake-up behaviour instead of silently losing
 * notifications.
 */
export function wakeAnchorAdvanced(
  baseline: WakeAnchor | null | undefined,
  current: WakeAnchor | null | undefined,
): boolean {
  if (!baseline || !current) {
    return false;
  }
  // An unreliable anchor must never suppress a real wake-up.
  if (baseline.reliable === false || current.reliable === false) {
    return false;
  }
  const baselineTurns = Number(baseline.user_turns) || 0;
  const currentTurns = Number(current.user_turns) || 0;
  // User-turn count is the primary signal. Timestamps are only compared when
  // both sides actually parsed one; a null timestamp is not evidence of a new
  // turn (and must not be replaced by the read-time clock).
  if (currentTurns > baselineTurns) {
    return true;
  }
  const baselineTs =
    typeof baseline.last_user_ts === "number" && Number.isFinite(baseline.last_user_ts)
      ? baseline.last_user_ts
      : null;
  const currentTs =
    typeof current.last_user_ts === "number" && Number.isFinite(current.last_user_ts)
      ? current.last_user_ts
      : null;
  if (baselineTs !== null && currentTs !== null && currentTs > baselineTs + 0.001) {
    // The same number of user turns but a newer timestamp still means the user
    // edited/continued the conversation after dispatch.
    return true;
  }
  return false;
}
