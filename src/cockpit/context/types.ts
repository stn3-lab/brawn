// Shared context-monitor types, constants and internal data structures.
//
// Kept dependency free apart from the monitor contracts so every
// other context module can import these without creating a cycle.

import type { MonitorSettings, UsageWindow } from "../../../shared/contracts/monitor";
import { DEFAULT_UNIFIED_SETTINGS } from "../../shared/settings";

export type { MonitorSettings, SessionTokenUsage, UsageWindow } from "../../../shared/contracts/monitor";

export const SURFACE = "context_monitor";
export const DEFAULT_WINDOW: UsageWindow = "7d";
export const VALID_WINDOWS: readonly UsageWindow[] = ["5h", "today", "7d", "all"];

/**
 * `<stateDir>/config.json` is the single source of truth for user settings.
 * The monitor payload re-exports those values (minus `env_overrides`) so the
 * Context & Usage surface and the cockpit never disagree.
 */
export interface MonitorSettingsV2 extends MonitorSettings {}

export const DEFAULT_SETTINGS: MonitorSettingsV2 = {
  delegation_granularity: DEFAULT_UNIFIED_SETTINGS.delegation_granularity,
  default_executor: DEFAULT_UNIFIED_SETTINGS.default_executor,
  disabled_executors: [...DEFAULT_UNIFIED_SETTINGS.disabled_executors],
  strict_delegate: DEFAULT_UNIFIED_SETTINGS.strict_delegate,
  poll_guard_enabled: DEFAULT_UNIFIED_SETTINGS.poll_guard_enabled,
  context_warn_pct: DEFAULT_UNIFIED_SETTINGS.context_warn_pct,
  context_critical_pct: DEFAULT_UNIFIED_SETTINGS.context_critical_pct,
  ttl_warning_enabled: DEFAULT_UNIFIED_SETTINGS.ttl_warning_enabled,
  ttl_warning_minutes: DEFAULT_UNIFIED_SETTINGS.ttl_warning_minutes,
  language: DEFAULT_UNIFIED_SETTINGS.language,
  developer_tools_enabled: DEFAULT_UNIFIED_SETTINGS.developer_tools_enabled,
  sidebar_title_status: DEFAULT_UNIFIED_SETTINGS.sidebar_title_status,
  sidebar_title_style: DEFAULT_UNIFIED_SETTINGS.sidebar_title_style,
  interjected_wake_mode: DEFAULT_UNIFIED_SETTINGS.interjected_wake_mode,
  interjected_wake_grace_sec: DEFAULT_UNIFIED_SETTINGS.interjected_wake_grace_sec,
  retention_max_jobs: DEFAULT_UNIFIED_SETTINGS.retention_max_jobs,
  retention_max_days: DEFAULT_UNIFIED_SETTINGS.retention_max_days,
  dsh_reasoning_effort: DEFAULT_UNIFIED_SETTINGS.dsh_reasoning_effort,
  dsh_explorer_reasoning_effort:
    DEFAULT_UNIFIED_SETTINGS.dsh_explorer_reasoning_effort,
  auto_open_panel: DEFAULT_UNIFIED_SETTINGS.auto_open_panel,
  session_activation_mode: DEFAULT_UNIFIED_SETTINGS.session_activation_mode,
  update_check_enabled: DEFAULT_UNIFIED_SETTINGS.update_check_enabled,
};

export type Dict = Record<string, any>;

/** File signature used for mtime/size based incremental cache invalidation. */
export interface Signature {
  mtimeNs: bigint;
  size: number;
}

/** No context-window override: the model's real window is authoritative. */
export const INTERNAL_WINDOW_OVERRIDE = 0;

export const KNOWN_STEP_TYPES = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "CHECKPOINT",
  "SYSTEM_MESSAGE",
  "GENERIC",
  "ERROR_MESSAGE",
]);
export const MODEL_TURN_TYPES = new Set(["PLANNER_RESPONSE"]);
export const USAGE_TYPES = new Set(["PLANNER_RESPONSE", "CHECKPOINT"]);
export const DEFAULT_STATIC_OVERHEAD = 12_000;
/**
 * Antigravity's built-in context ring uses a 512k window
 * (`53.5K of 512K = 10%`). The monitor must use the same window, or the same
 * usage reads 5% in our panel and the two surfaces disagree by 2x.
 */
export const DEFAULT_CONTEXT_WINDOW = 512_000;
export const CLAUDE_CONTEXT_WINDOW = 200_000;
export const AUTOCOMPACT_RATIO = 0.05;
export const MAX_TURNS = 120;
export const MAX_CONVERSATIONS = 60;
export const MAX_FILES = 400;
/** Antigravity conversation directories are UUIDs; skip unrelated scratch dirs. */
export const UUID_CONVERSATION_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/gu;
export const FILE_URI_RE =
  /file:\/\/(\/?[A-Za-z](?::|%3[aA])[\\/][^"'\s\]\},]+|\/[^"'\\\s\]\},]+)/g;
export const TITLE_RE = /title:\s*"((?:\\.|[^"\\])*)"/;

