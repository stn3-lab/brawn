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

/** Prefix style for sidebar conversation titles (`emoji` or pure Unicode `symbols`). */
export const SIDEBAR_TITLE_STYLES = [
  "emoji",
  "symbols",
] as const satisfies readonly SidebarTitleStyle[];
export type { SidebarTitleStyle };

/**
 * How a normal completion is surfaced after the user sent an interjection
 * (a newer message) while the job was running.
 *
 * `auto_after_grace` keeps the completion in the inbox but returns it to the
 * brain automatically once the conversation has been continuously idle for
 * `interjected_wake_grace_sec` seconds. `manual` preserves the old strict
 * click-to-report behaviour.
 */
export const INTERJECTED_WAKE_MODES = ["auto_after_grace", "manual"] as const;
export type InterjectedWakeMode = (typeof INTERJECTED_WAKE_MODES)[number];

/**
 * `dsh` reasoning effort. `inherit` means "do not emit an override", so the
 * profile/model's own default stays in force (zero silent quality change).
 */
export const DSH_REASONING_EFFORTS = ["inherit", "low", "high", "max"] as const;
export type DshReasoningEffort = (typeof DSH_REASONING_EFFORTS)[number];

/**
 * Whether Brawn orchestration starts paused per session (`opt_in`, default)
 * or active for every conversation (`always_on`).
 */
export const SESSION_ACTIVATION_MODES = ["opt_in", "always_on"] as const;
export type SessionActivationMode = (typeof SESSION_ACTIVATION_MODES)[number];

/**
 * Names the environment variable that currently wins for a control. The UI
 * disables that control (and explains why) instead of accepting a click that
 * the next read would immediately revert.
 */
export interface SettingsEnvOverrides {
  delegation_granularity?: "BRAWN_GRANULARITY";
  default_executor?: "BRAWN_DEFAULT_EXECUTOR";
  strict_delegate?: "BRAWN_STRICT_DELEGATE";
  poll_guard_enabled?: "BRAWN_POLL_GUARD_DISABLE";
  sidebar_title_status?: "BRAWN_SIDEBAR_TITLE_STATUS";
  sidebar_title_style?: "BRAWN_SIDEBAR_TITLE_STYLE";
  dsh_reasoning_effort?: "BRAWN_DSH_REASONING_EFFORT";
  dsh_explorer_reasoning_effort?: "BRAWN_DSH_EXPLORER_REASONING_EFFORT";
  auto_open_panel?: "BRAWN_AUTO_OPEN_PANEL";
  session_activation_mode?: "BRAWN_SESSION_ACTIVATION_MODE";
  update_check_enabled?: "BRAWN_UPDATE_CHECK";
}

export interface UnifiedSettings {
  delegation_granularity: DelegationGranularity;
  default_executor: ExecutorName;
  /** Local agents disabled by the user (hard-enforced end-to-end). */
  disabled_executors: ExecutorName[];
  /** Hook guard: deny direct AGY code edits while delegating (default true). */
  strict_delegate: boolean;
  /** Hook guard: block raw-log reads and poll loops (default true). */
  poll_guard_enabled: boolean;
  context_warn_pct: number;
  context_critical_pct: number;
  ttl_warning_enabled: boolean;
  ttl_warning_minutes: number;
  language: Language;
  developer_tools_enabled: boolean;
  /** Prefix managed conversation titles with live job status (default on). */
  sidebar_title_status: boolean;
  /** Prefix style for sidebar status indicators (`emoji` or `symbols`). */
  sidebar_title_style: SidebarTitleStyle;
  /** Interjected completion policy (Plan A by default). */
  interjected_wake_mode: InterjectedWakeMode;
  /** Quiet grace window in seconds before an interjected completion returns. */
  interjected_wake_grace_sec: number;
  /** Terminal jobs kept on disk (newest-first) before retention prunes. */
  retention_max_jobs: number;
  /** Terminal jobs older than this many days are pruned. */
  retention_max_days: number;
  /** `dsh` reasoning effort for all roles; `inherit` keeps the model default. */
  dsh_reasoning_effort: DshReasoningEffort;
  /** `dsh` explorer effort; `inherit` falls back to `dsh_reasoning_effort`. */
  dsh_explorer_reasoning_effort: DshReasoningEffort;
  /**
   * Surface the cockpit automatically once per conversation: a one-click
   * sidecar pill on the first task dispatch in Antigravity Sidecar mode, or a
   * single local browser tab in standalone mode.
   */
  auto_open_panel: boolean;
  /** Session activation policy: `opt_in` (default standby) or `always_on`. */
  session_activation_mode: SessionActivationMode;
  /** Automatic GitHub release update checks for manual installs (default true). */
  update_check_enabled: boolean;
  env_overrides: SettingsEnvOverrides;
}

export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  delegation_granularity: "balanced",
  default_executor: "dsh",
  disabled_executors: [],
  strict_delegate: true,
  poll_guard_enabled: true,
  context_warn_pct: 60,
  context_critical_pct: 80,
  ttl_warning_enabled: true,
  ttl_warning_minutes: 5,
  language: "auto",
  developer_tools_enabled: false,
  sidebar_title_status: true,
  sidebar_title_style: "emoji",
  interjected_wake_mode: "auto_after_grace",
  interjected_wake_grace_sec: 15,
  retention_max_jobs: 120,
  retention_max_days: 14,
  dsh_reasoning_effort: "inherit",
  dsh_explorer_reasoning_effort: "inherit",
  auto_open_panel: true,
  session_activation_mode: "opt_in",
  update_check_enabled: true,
  env_overrides: {},
};

export const SETTINGS_LIMITS = {
  context_warn_pct: [30, 90] as const,
  context_critical_pct: [40, 98] as const,
  ttl_warning_minutes: [1, 30] as const,
  interjected_wake_grace_sec: [0, 300] as const,
  retention_max_jobs: [1, 10_000] as const,
  retention_max_days: [1, 3_650] as const,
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
  delegation_granularity?: unknown;
  default_executor?: unknown;
  disabled_executors?: unknown;
  strict_delegate?: unknown;
  poll_guard_enabled?: unknown;
  context_warn_pct?: unknown;
  context_critical_pct?: unknown;
  ttl_warning_enabled?: unknown;
  ttl_warning_minutes?: unknown;
  language?: unknown;
  developer_tools_enabled?: unknown;
  sidebar_title_status?: unknown;
  sidebar_title_style?: unknown;
  interjected_wake_mode?: unknown;
  interjected_wake_grace_sec?: unknown;
  retention_max_jobs?: unknown;
  retention_max_days?: unknown;
  dsh_reasoning_effort?: unknown;
  dsh_explorer_reasoning_effort?: unknown;
  auto_open_panel?: unknown;
  session_activation_mode?: unknown;
  update_check_enabled?: unknown;
}

export const EXECUTOR_SET = new Set<string>(EXECUTOR_NAMES);
export const GRANULARITY_SET = new Set<string>(GRANULARITIES);
export const LANGUAGE_SET = new Set<string>(LANGUAGES);
export const SIDEBAR_TITLE_STYLE_SET = new Set<string>(SIDEBAR_TITLE_STYLES);
export const INTERJECTED_WAKE_MODE_SET = new Set<string>(INTERJECTED_WAKE_MODES);
export const DSH_REASONING_EFFORT_SET = new Set<string>(DSH_REASONING_EFFORTS);
export const SESSION_ACTIVATION_MODE_SET = new Set<string>(SESSION_ACTIVATION_MODES);

export const UNIFIED_KEYS = new Set([
  "delegation_granularity",
  "default_executor",
  "disabled_executors",
  "strict_delegate",
  "poll_guard_enabled",
  "context_warn_pct",
  "context_critical_pct",
  "ttl_warning_enabled",
  "ttl_warning_minutes",
  "language",
  "developer_tools_enabled",
  "sidebar_title_status",
  "sidebar_title_style",
  "interjected_wake_mode",
  "interjected_wake_grace_sec",
  "retention_max_jobs",
  "retention_max_days",
  "dsh_reasoning_effort",
  "dsh_explorer_reasoning_effort",
  "auto_open_panel",
  "session_activation_mode",
  "update_check_enabled",
]);

export const ENV_LOCKED_KEYS: Record<string, keyof SettingsEnvOverrides> = {
  delegation_granularity: "delegation_granularity",
  default_executor: "default_executor",
  strict_delegate: "strict_delegate",
  poll_guard_enabled: "poll_guard_enabled",
  sidebar_title_status: "sidebar_title_status",
  sidebar_title_style: "sidebar_title_style",
  dsh_reasoning_effort: "dsh_reasoning_effort",
  dsh_explorer_reasoning_effort: "dsh_explorer_reasoning_effort",
  auto_open_panel: "auto_open_panel",
  session_activation_mode: "session_activation_mode",
  update_check_enabled: "update_check_enabled",
};

export function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
