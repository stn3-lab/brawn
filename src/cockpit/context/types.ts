// Shared context-monitor types, constants and internal data structures.
//
// Kept dependency free apart from the monitor contracts so every
// other context module can import these without creating a cycle.

import type { MonitorSettings, UsageWindow } from "../../../shared/contracts/monitor";
import {
  DEFAULT_CONTEXT_CRITICAL_PCT,
  DEFAULT_CONTEXT_WARN_PCT,
  DEFAULT_TTL_WARNING_ENABLED,
  DEFAULT_TTL_WARNING_MINUTES,
  DEFAULT_UNIFIED_SETTINGS,
} from "../../shared/settings";

export type { MonitorSettings, SessionTokenUsage, UsageWindow } from "../../../shared/contracts/monitor";

export const SURFACE = "context_monitor";
export const DEFAULT_WINDOW: UsageWindow = "7d";
export const VALID_WINDOWS: readonly UsageWindow[] = ["5h", "today", "7d", "all"];

export const CONTEXT_WARN_PCT = DEFAULT_CONTEXT_WARN_PCT;
export const CONTEXT_CRITICAL_PCT = DEFAULT_CONTEXT_CRITICAL_PCT;
export const TTL_WARNING_ENABLED = DEFAULT_TTL_WARNING_ENABLED;
export const TTL_WARNING_MINUTES = DEFAULT_TTL_WARNING_MINUTES;

/**
 * `<stateDir>/config.json` is the single source of truth for user settings.
 * The monitor payload re-exports those values (minus `env_overrides`) so the
 * Context & Usage surface and the cockpit never disagree.
 */
export interface MonitorSettingsV2 extends MonitorSettings {}

export const DEFAULT_SETTINGS: MonitorSettingsV2 = {
  session_activation_mode: DEFAULT_UNIFIED_SETTINGS.session_activation_mode,
  default_executor: DEFAULT_UNIFIED_SETTINGS.default_executor,
  disabled_executors: [...DEFAULT_UNIFIED_SETTINGS.disabled_executors],
  language: DEFAULT_UNIFIED_SETTINGS.language,
  sidebar_title_status: DEFAULT_UNIFIED_SETTINGS.sidebar_title_status,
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

