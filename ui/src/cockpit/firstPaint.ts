// First-paint policy for the side panel.
//
// The backend snapshot is the single source of truth for settings. The
// `brawn:cockpit:v1` localStorage snapshot is only a visual cache, so its
// settings block must never win over a fresh poll or a stored language choice.
// Keeping this logic in a tiny pure module makes the rule testable without
// booting the whole panel.

import { readStoredLanguage, setLanguage } from "../i18n";
import type { CockpitState } from "./cockpitContract";
import { emptyState } from "./cockpitView";

/**
 * Sanitize a cached cockpit snapshot for first paint.
 *
 * Session/context visuals survive, but the cached settings block is replaced by
 * a clean default block. Fresh backend settings (and the stored language
 * preference) therefore always win; a stale cache can never resurrect a stale
 * language, developer-tools gate, or hook-guard toggle.
 */
export function sanitizeCachedCockpit(value: unknown): CockpitState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const parsed = value as CockpitState;
  return {
    ...parsed,
    settings: emptyState().settings,
  };
}

/**
 * Apply the locally stored language before the first render so the panel opens
 * in the user's language instead of flashing the default locale while the host
 * snapshot is in flight. The live backend snapshot re-applies itself later.
 */
export function applyStoredLanguageOnBoot(): void {
  setLanguage(readStoredLanguage());
}
