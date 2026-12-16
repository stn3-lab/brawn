// Persistent first-run onboarding state.
//
// Stores lightweight timestamps at `<stateDir>/onboarding.json` (atomic write,
// private mode 0600) so existing users who already ran jobs are never nagged,
// while brand-new installs get a concise one-time introduction via `/brawn` and
// the Star Map sidecar card.

import * as fs from "node:fs";
import * as path from "node:path";

import { atomicWriteJson, withFileLock } from "./utils";

export interface OnboardingState {
  completed_at: number | null;
  prompt_introduced_at: number | null;
}

const ONBOARDING_LOCK_WAIT_MS = 250;

const DEFAULT_ONBOARDING_STATE: OnboardingState = {
  completed_at: null,
  prompt_introduced_at: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalEpoch(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.trunc(value)
    : null;
}

function nowEpochSeconds(at?: number): number {
  return typeof at === "number" && Number.isFinite(at) && at > 0
    ? Math.trunc(at)
    : Math.floor(Date.now() / 1000);
}

/** Path to the onboarding state file under `<stateDir>`. */
export function onboardingPath(stateDir: string): string {
  return path.join(stateDir, "onboarding.json");
}

/** Read persisted onboarding timestamps; missing or corrupt files return clean defaults. */
export function readOnboardingState(stateDir: string): OnboardingState {
  try {
    const raw = fs.readFileSync(onboardingPath(stateDir), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { ...DEFAULT_ONBOARDING_STATE };
    return {
      completed_at: optionalEpoch(parsed.completed_at),
      prompt_introduced_at: optionalEpoch(parsed.prompt_introduced_at),
    };
  } catch {
    return { ...DEFAULT_ONBOARDING_STATE };
  }
}

function updateOnboardingState(
  stateDir: string,
  mutate: (current: OnboardingState) => OnboardingState,
): OnboardingState {
  const target = onboardingPath(stateDir);
  try {
    return withFileLock(
      target,
      () => {
        const current = readOnboardingState(stateDir);
        const next = mutate(current);
        atomicWriteJson(target, next);
        return next;
      },
      { maxWaitMs: ONBOARDING_LOCK_WAIT_MS },
    );
  } catch {
    const fallback = mutate(readOnboardingState(stateDir));
    try {
      atomicWriteJson(target, fallback);
    } catch {
      // Fail open: onboarding state must never block a host turn or daemon action.
    }
    return fallback;
  }
}

/** Mark first-run onboarding as completed (idempotent). */
export function markOnboardingCompleted(
  stateDir: string,
  at?: number,
): OnboardingState {
  const stamp = nowEpochSeconds(at);
  return updateOnboardingState(stateDir, (current) => ({
    ...current,
    completed_at: current.completed_at ?? stamp,
  }));
}

/** Stamp that the one-time `/brawn` first-run prompt note has been injected. */
export function markOnboardingPromptIntroduced(
  stateDir: string,
  at?: number,
): OnboardingState {
  const stamp = nowEpochSeconds(at);
  return updateOnboardingState(stateDir, (current) => ({
    ...current,
    prompt_introduced_at: current.prompt_introduced_at ?? stamp,
  }));
}

/** True when `<stateDir>/jobs` already contains at least one historical job directory. */
export function hasAnyHistoricalJobs(stateDir: string): boolean {
  const jobsDir = path.join(stateDir, "jobs");
  try {
    for (const entry of fs.readdirSync(jobsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) return true;
    }
  } catch {
    // Missing or unreadable jobs directory means no recorded history yet.
  }
  return false;
}

/**
 * True only when onboarding has not been completed AND the user has no
 * historical jobs yet (existing users are never nagged).
 */
export function isOnboardingNeeded(
  stateDir: string,
  hasAnyJobs: boolean,
): boolean {
  if (hasAnyJobs) return false;
  return readOnboardingState(stateDir).completed_at === null;
}
