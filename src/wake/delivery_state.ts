// Wake delivery state persistence: correlation tokens, audit trail, retry
// backoff, quiet-idle debounce, and deferred/notified state markers.

import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

import { conversationIdlePath } from "../shared/constants";
import type { WakeAnchor } from "./wake_anchor";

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

export const DEFAULT_IDLE_GRACE_SEC = 8;
// A Stop-hook verdict older than this is treated as stale (app crash, sleep),
// so the transcript-mtime fallback takes over again.
export const DEFAULT_STOP_MAX_AGE_SEC = 600;
// A negative verdict ("still running") only holds for a short window: if AGY
// never sends another Stop hook we must not block the wake-up indefinitely.
export const DEFAULT_STOP_BUSY_MAX_AGE_SEC = 120;
// Staggered completions must not each pay for a full context replay. If this
// conversation was woken very recently, hold the remaining jobs for the next
// tick so they land in one message instead of three.
export const DEFAULT_WAKE_COALESCE_SEC = 45;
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

export function stampWake(stateDir: string, conversationId: string, nowSec: number): void {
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

export function stopVerdict(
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

export function transcriptActivityMs(transcriptPath: string | null | undefined): number {
  if (!transcriptPath) return 0;
  try {
    return fs.statSync(transcriptPath).mtimeMs;
  } catch {
    return 0;
  }
}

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
