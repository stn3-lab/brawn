// Wake delivery state persistence: correlation tokens, audit trail, retry
// backoff, quiet-idle debounce, and deferred/notified state markers.

import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

import type { WakeAnchor } from "../adapters/agy/wake_anchor";
import { atomicWriteJson, isDict } from "../shared/utils";

type Dict = Record<string, any>;

export interface WakeDeliveryAudit {
  at: number;
  target_hub: { pid: number | null; http_port: number | null; ls_version: string | null } | null;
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
/** Progressive verification polling intervals (ms) before steady-state polling. */
export const WAKE_VERIFY_POLL_SCHEDULE_MS = [50, 100, WAKE_VERIFY_POLL_MS] as const;
export const WAKE_RETRY_BASE_SEC = 35;
export const WAKE_RETRY_MAX_SEC = 300;
export const MAX_WAKE_ATTEMPTS = 8;

export const DEFAULT_IDLE_GRACE_SEC = 8;
export const DEFAULT_STOP_MAX_AGE_SEC = 600;
export const DEFAULT_STOP_BUSY_MAX_AGE_SEC = 120;
export const DEFAULT_WAKE_COALESCE_SEC = 45;
export const DEFAULT_WAKE_IDLE_DEBOUNCE_SEC = 5;
export const DEFAULT_BATCH_SETTLE_MAX_SEC = 900;

/** Atomically read-modify-write `<jobDir>/meta.json`, returning `null` on I/O or parse failure. */
function updateJobMeta<T>(
  jobDir: string,
  mutate: (meta: Dict) => { patch?: Dict; result: T },
): T | null {
  const metaPath = path.join(jobDir, "meta.json");
  let meta: Dict;
  try {
    const raw = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    if (!isDict(raw)) return null;
    meta = raw;
  } catch {
    return null;
  }
  const { patch, result } = mutate(meta);
  if (patch) {
    try {
      atomicWriteJson(metaPath, { ...meta, ...patch });
    } catch {
      return null;
    }
  }
  return result;
}

/** Short, unique wake correlation token embedded in the injected message. */
export function createWakeToken(): string {
  return `brw-${randomBytes(4).toString("hex")}`;
}

/** Persist the concise delivery audit; never marks the job notified. */
export function recordWakeDelivery(
  jobDir: string,
  audit: Partial<WakeDeliveryAudit> & { attempts?: number } = {},
): WakeDeliveryAudit | null {
  return updateJobMeta(jobDir, (meta) => {
    const previous: Dict = isDict(meta.wake_delivery) ? meta.wake_delivery : {};
    const attempts = Math.max(
      1,
      Number(audit.attempts ?? previous.attempts ?? 0) + (audit.attempts === undefined ? 1 : 0),
    );
    const next: WakeDeliveryAudit = {
      at: audit.at ?? Date.now() / 1000,
      target_hub: audit.target_hub ?? null,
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
      ...(audit.exhausted === true || previous.exhausted === true ? { exhausted: true } : {}),
    };
    return { patch: { wake_delivery: next }, result: next };
  });
}

/** Bounded exponential backoff for an unverified/pending wake. */
export function wakeRetryDelaySec(attempts: number): number {
  const exponent = Math.max(0, Math.min(5, Math.trunc(attempts) - 1));
  return Math.min(WAKE_RETRY_MAX_SEC, WAKE_RETRY_BASE_SEC * 2 ** exponent);
}

/** Stamp `notified_at` so a job is announced exactly once, even across restarts. */
export function markNotified(jobDir: string, nowSec: number): boolean {
  return (
    updateJobMeta(jobDir, (meta) =>
      typeof meta.notified_at === "number"
        ? { result: true }
        : { patch: { notified_at: nowSec }, result: true },
    ) === true
  );
}

/** Record why a job's wake was deferred without changing its terminal outcome. */
export function markWakeDeferred(jobDir: string, nowSec: number, reason: string): boolean {
  return (
    updateJobMeta(jobDir, () => ({
      patch: { wake_deferred_at: nowSec, wake_deferred_reason: reason },
      result: true,
    })) === true
  );
}

/** Record the first post-idle observation of a job whose conversation moved on. */
export function markWakeIdleDebounce(
  jobDir: string,
  nowSec: number,
  anchor: WakeAnchor | null,
): boolean {
  return (
    updateJobMeta(jobDir, () => ({
      patch: {
        wake_idle_since: nowSec,
        wake_idle_user_turns: anchor?.user_turns ?? null,
        wake_idle_last_user_ts: anchor?.last_user_ts ?? null,
      },
      result: true,
    })) === true
  );
}
