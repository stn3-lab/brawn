// Unified settings types, enums, defaults, and bounds.

import type {
  ExecutorName,
  SidebarTitleStyle,
} from "../../../shared/contracts/cockpit";

export type Dict = Record<string, unknown>;

export const EXECUTOR_NAMES = [
  "dsh",
  "claude",
  "codex",
  "agy",
] as const satisfies readonly ExecutorName[];
export type { ExecutorName };

export const GRANULARITIES = ["coarse", "balanced", "fine"] as const;
export type DelegationGranularity = (typeof GRANULARITIES)[number];

export const LANGUAGES = ["auto", "zh", "en"] as const;
export type Language = (typeof LANGUAGES)[number];

/** @deprecated Sidebar titles now use the single emoji prefix set (`⚡`/`🔴`/`🔔`). */
export const SIDEBAR_TITLE_STYLES = [
  "emoji",
  "symbols",
] as const satisfies readonly SidebarTitleStyle[];
export type { SidebarTitleStyle };

/** Interjected completion return policy (`auto_after_grace` by default). */
export const INTERJECTED_WAKE_MODES = ["auto_after_grace", "manual"] as const;
export type InterjectedWakeMode = (typeof INTERJECTED_WAKE_MODES)[number];

/**
 * `dsh` reasoning effort. `inherit` means "do not emit an override", so the
 * profile/model's own default stays in force.
 */
export const DSH_REASONING_EFFORTS = ["inherit", "low", "high", "max"] as const;
export type DshReasoningEffort = (typeof DSH_REASONING_EFFORTS)[number];

/**
 * Whether Brawn orchestration starts paused per session (`opt_in`, default)
 * or active for every conversation (`always_on`).
 */
export const SESSION_ACTIVATION_MODES = ["opt_in", "always_on"] as const;
export type SessionActivationMode = (typeof SESSION_ACTIVATION_MODES)[number];

/** Clean hardcoded defaults for env-only backend knobs (no longer persisted/UI-exposed). */
export const DEFAULT_DELEGATION_GRANULARITY: DelegationGranularity = "balanced";
export const DEFAULT_STRICT_DELEGATE = true;
export const DEFAULT_POLL_GUARD_ENABLED = true;
export const DEFAULT_AUTO_OPEN_PANEL = true;
export const DEFAULT_UPDATE_CHECK_ENABLED = true;
export const DEFAULT_DSH_REASONING_EFFORT: DshReasoningEffort = "inherit";
export const DEFAULT_CONTEXT_WARN_PCT = 60;
export const DEFAULT_CONTEXT_CRITICAL_PCT = 80;
export const DEFAULT_TTL_WARNING_ENABLED = true;
export const DEFAULT_TTL_WARNING_MINUTES = 5;
export const DEFAULT_INTERJECTED_WAKE_MODE: InterjectedWakeMode = "auto_after_grace";
export const DEFAULT_INTERJECTED_WAKE_GRACE_SEC = 15;

/**
 * Names the environment variable that currently wins for a user-facing control.
 * The UI disables that control (and explains why) instead of accepting a click
 * that the next read would immediately revert.
 */
export interface SettingsEnvOverrides {
  default_executor?: "BRAWN_DEFAULT_EXECUTOR";
  sidebar_title_status?: "BRAWN_SIDEBAR_TITLE_STATUS";
  session_activation_mode?: "BRAWN_SESSION_ACTIVATION_MODE";
}

export interface UnifiedSettings {
  /** Session activation policy: `opt_in` (default standby) or `always_on`. */
  session_activation_mode: SessionActivationMode;
  default_executor: ExecutorName;
  /** Local agents disabled by the user (hard-enforced end-to-end). */
  disabled_executors: ExecutorName[];
  language: Language;
  /** Prefix managed conversation titles with live job status (default on). */
  sidebar_title_status: boolean;
  env_overrides: SettingsEnvOverrides;
  /**
   * @deprecated Env-only (`resolveAutoOpenPanel`); never emitted on settings
   * objects. Kept optional only so untouched Wave-1 routes typecheck cleanly.
   */
  auto_open_panel?: boolean;
}

export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  session_activation_mode: "opt_in",
  default_executor: "dsh",
  disabled_executors: [],
  language: "auto",
  sidebar_title_status: true,
  env_overrides: {},
};

export const SETTINGS_LIMITS = {
  interjected_wake_grace_sec: [0, 300] as const,
};

export interface SettingsReadOptions {
  env?: Record<string, string | undefined>;
  /** @deprecated Ignored; settings now resolve exclusively from `<stateDir>/config.json`, env, and defaults. */
  pluginRoot?: string;
}

export interface SettingsWriteOptions extends SettingsReadOptions {
  /** Currently installed/available executors for default_executor auto-failover. */
  availableExecutors?: ReadonlySet<ExecutorName> | readonly ExecutorName[];
}

export interface SettingsPatch {
  session_activation_mode?: unknown;
  default_executor?: unknown;
  disabled_executors?: unknown;
  language?: unknown;
  sidebar_title_status?: unknown;
  /** Unknown/legacy keys from older clients are cleanly ignored. */
  [key: string]: unknown;
}

export const EXECUTOR_SET = new Set<string>(EXECUTOR_NAMES);
export const GRANULARITY_SET = new Set<string>(GRANULARITIES);
export const LANGUAGE_SET = new Set<string>(LANGUAGES);
export const SIDEBAR_TITLE_STYLE_SET = new Set<string>(SIDEBAR_TITLE_STYLES);
export const INTERJECTED_WAKE_MODE_SET = new Set<string>(INTERJECTED_WAKE_MODES);
export const DSH_REASONING_EFFORT_SET = new Set<string>(DSH_REASONING_EFFORTS);
export const SESSION_ACTIVATION_MODE_SET = new Set<string>(SESSION_ACTIVATION_MODES);

export const UNIFIED_KEYS = new Set([
  "session_activation_mode",
  "default_executor",
  "disabled_executors",
  "language",
  "sidebar_title_status",
]);

export const ENV_LOCKED_KEYS: Record<string, keyof SettingsEnvOverrides> = {
  default_executor: "default_executor",
  sidebar_title_status: "sidebar_title_status",
  session_activation_mode: "session_activation_mode",
};

export function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
