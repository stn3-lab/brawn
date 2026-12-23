// Persistent first-run onboarding state in `<stateDir>/brawn.db` (`kv_store`).
//
// Stores lightweight timestamps so existing users who already ran jobs are
// never nagged, while brand-new installs get a concise one-time introduction
// via `/brawn` and the Star Map sidecar card.

import * as fs from "node:fs";
import * as path from "node:path";

import { countJobs, getKv, mutateKv } from "./state_db";
import { isRecord } from "./utils";

export interface OnboardingState {
  completed_at: number | null;
  prompt_introduced_at: number | null;
}

const ONBOARDING_KEY = "onboarding";

const DEFAULT_ONBOARDING_STATE: OnboardingState = {
  completed_at: null,
  prompt_introduced_at: null,
};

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

function parseOnboardingState(raw: unknown): OnboardingState {
  if (!isRecord(raw)) return { ...DEFAULT_ONBOARDING_STATE };
  return {
    completed_at: optionalEpoch(raw.completed_at),
    prompt_introduced_at: optionalEpoch(raw.prompt_introduced_at),
  };
}

/** Read persisted onboarding timestamps; missing or corrupt records return clean defaults. */
export function readOnboardingState(stateDir: string): OnboardingState {
  if (!stateDir) return { ...DEFAULT_ONBOARDING_STATE };
  try {
    return parseOnboardingState(getKv(stateDir, ONBOARDING_KEY));
  } catch {
    return { ...DEFAULT_ONBOARDING_STATE };
  }
}

function updateOnboardingState(
  stateDir: string,
  mutate: (current: OnboardingState) => OnboardingState,
): OnboardingState {
  if (!stateDir) return { ...DEFAULT_ONBOARDING_STATE };
  try {
    return mutateKv(stateDir, ONBOARDING_KEY, (raw) => {
      const current = parseOnboardingState(raw);
      const next = mutate(current);
      const changed =
        next.completed_at !== current.completed_at ||
        next.prompt_introduced_at !== current.prompt_introduced_at;
      return { value: next, changed, result: next };
    });
  } catch {
    // Fail open without fabricating persisted timestamps: return what is actually on disk.
    return readOnboardingState(stateDir);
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

/** True when `brawn.db` or `<stateDir>/jobs` already records at least one historical job. */
export function hasAnyHistoricalJobs(stateDir: string): boolean {
  try {
    if (countJobs(stateDir) > 0) return true;
  } catch {
    // Fall through to directory check.
  }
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
