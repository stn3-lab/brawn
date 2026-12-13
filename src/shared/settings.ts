// Unified persisted settings for the GeminIron backend.
//
// User choices live in `<stateDir>/config.json` so the MCP server, context
// monitor, cockpit bridge, hook guard, and notifier all observe one source of
// truth. Unknown keys (`cockpit_api`, user annotations, …) are preserved and
// every write is atomic (sibling temp file + rename).
//
// Environment variables remain *read overrides*: `GEMINIRON_GRANULARITY`,
// `GEMINIRON_DEFAULT_EXECUTOR`, `GEMINIRON_STRICT_DELEGATE`, … win for a
// process, while `config.json` keeps the user's persisted choice for the next
// run.

import * as fs from "node:fs";
import * as path from "node:path";

import type { ExecutorName } from "../../shared/contracts/cockpit";
import { PLUGIN_ROOT } from "./constants";
import { atomicWriteJson, safeRealpath, withFileLock } from "./utils";

type Dict = Record<string, unknown>;

export const EXECUTOR_NAMES = ["dsh", "claude", "codex"] as const satisfies readonly ExecutorName[];
export type { ExecutorName };

export const GRANULARITIES = ["coarse", "balanced", "fine"] as const;
export type DelegationGranularity = (typeof GRANULARITIES)[number];

export const LANGUAGES = ["auto", "zh", "en"] as const;
export type Language = (typeof LANGUAGES)[number];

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
 * Whether GeminIron orchestration starts paused per session (`opt_in`, default)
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
  delegation_granularity?: "GEMINIRON_GRANULARITY";
  default_executor?: "GEMINIRON_DEFAULT_EXECUTOR";
  strict_delegate?: "GEMINIRON_STRICT_DELEGATE";
  poll_guard_enabled?: "GEMINIRON_POLL_GUARD_DISABLE";
  sidebar_title_status?: "GEMINIRON_SIDEBAR_TITLE_STATUS";
  dsh_reasoning_effort?: "GEMINIRON_DSH_REASONING_EFFORT";
  dsh_explorer_reasoning_effort?: "GEMINIRON_DSH_EXPLORER_REASONING_EFFORT";
  auto_open_panel?: "GEMINIRON_AUTO_OPEN_PANEL";
  session_activation_mode?: "GEMINIRON_SESSION_ACTIVATION_MODE";
}

export interface UnifiedSettings {
  delegation_granularity: DelegationGranularity;
  default_executor: ExecutorName;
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
  env_overrides: SettingsEnvOverrides;
}

export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  delegation_granularity: "balanced",
  default_executor: "dsh",
  strict_delegate: true,
  poll_guard_enabled: true,
  context_warn_pct: 60,
  context_critical_pct: 80,
  ttl_warning_enabled: true,
  ttl_warning_minutes: 5,
  language: "auto",
  developer_tools_enabled: false,
  sidebar_title_status: true,
  interjected_wake_mode: "auto_after_grace",
  interjected_wake_grace_sec: 15,
  retention_max_jobs: 120,
  retention_max_days: 14,
  dsh_reasoning_effort: "inherit",
  dsh_explorer_reasoning_effort: "inherit",
  auto_open_panel: true,
  session_activation_mode: "opt_in",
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
  /** Plugin-level `config.json` fallback for the two original keys. */
  pluginRoot?: string;
}

const EXECUTOR_SET = new Set<string>(EXECUTOR_NAMES);
const GRANULARITY_SET = new Set<string>(GRANULARITIES);
const LANGUAGE_SET = new Set<string>(LANGUAGES);
const INTERJECTED_WAKE_MODE_SET = new Set<string>(INTERJECTED_WAKE_MODES);
const DSH_REASONING_EFFORT_SET = new Set<string>(DSH_REASONING_EFFORTS);
const SESSION_ACTIVATION_MODE_SET = new Set<string>(SESSION_ACTIVATION_MODES);

/** Corrupt-file and malformed-env warnings are emitted once per signature. */
const REPORTED_WARNINGS = new Set<string>();

function reportWarning(signature: string, message: string): void {
  if (REPORTED_WARNINGS.has(signature)) return;
  // Bound the dedupe set so a long-lived process cannot grow it forever.
  if (REPORTED_WARNINGS.size > 128) REPORTED_WARNINGS.clear();
  REPORTED_WARNINGS.add(signature);
  try {
    console.error(`[geminiron] ${message}`);
  } catch {
    // Diagnostics must never throw (tests replace console.error).
  }
}

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, Math.trunc(value)));
}

function readJsonObject(target: string): Dict {
  let raw: string;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch (error) {
    // A missing config file is the normal first-run state, not corruption.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      reportWarning(
        `read:${target}:${(error as Error)?.message ?? ""}`,
        `could not read ${target}: ${(error as Error)?.message ?? String(error)}; using safe defaults`,
      );
    }
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    if (!isDict(parsed)) {
      reportWarning(
        `shape:${target}:${raw.length}`,
        `${target} must contain a JSON object; using safe defaults`,
      );
      return {};
    }
    return parsed;
  } catch (error) {
    let stamp = "";
    try {
      const stat = fs.statSync(target);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      stamp = String(raw.length);
    }
    reportWarning(
      `parse:${target}:${stamp}`,
      `${target} is not valid JSON (${(error as Error)?.message ?? String(error)}); using safe defaults`,
    );
    return {};
  }
}

export function configPath(stateDir: string): string {
  return path.join(stateDir, "config.json");
}

/** Read the persisted state config without mutating or normalizing it. */
export function readConfig(stateDir: string): Dict {
  return readJsonObject(configPath(stateDir));
}

export function normalizeExecutor(value: unknown): ExecutorName | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return EXECUTOR_SET.has(normalized) ? (normalized as ExecutorName) : null;
}

export function normalizeGranularity(value: unknown): DelegationGranularity | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return GRANULARITY_SET.has(normalized)
    ? (normalized as DelegationGranularity)
    : null;
}

export function normalizeInterjectedWakeMode(
  value: unknown,
): InterjectedWakeMode | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return INTERJECTED_WAKE_MODE_SET.has(normalized)
    ? (normalized as InterjectedWakeMode)
    : null;
}

export function normalizeLanguage(value: unknown): Language | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return LANGUAGE_SET.has(normalized) ? (normalized as Language) : null;
}

/** Strictly validate a `dsh` effort value; unknown values return null. */
export function normalizeDshReasoningEffort(
  value: unknown,
): DshReasoningEffort | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return DSH_REASONING_EFFORT_SET.has(normalized)
    ? (normalized as DshReasoningEffort)
    : null;
}

export function normalizeSessionActivationMode(
  value: unknown,
): SessionActivationMode | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return SESSION_ACTIVATION_MODE_SET.has(normalized)
    ? (normalized as SessionActivationMode)
    : null;
}

/**
 * Resolve the effort a `dsh` job should use.
 *
 * Precedence is already applied by `readUnifiedSettings` (env > persisted >
 * default). An explorer-specific non-`inherit` value wins for `explorer` and
 * otherwise falls back to the general effort; `inherit` always means "emit no
 * override".
 */
export function resolveDshReasoningEffort(
  settings: Pick<
    UnifiedSettings,
    "dsh_reasoning_effort" | "dsh_explorer_reasoning_effort"
  >,
  role: string | null | undefined,
): DshReasoningEffort {
  const base =
    normalizeDshReasoningEffort(settings.dsh_reasoning_effort) ?? "inherit";
  if (role === "explorer") {
    const explorer =
      normalizeDshReasoningEffort(settings.dsh_explorer_reasoning_effort) ??
      "inherit";
    return explorer !== "inherit" ? explorer : base;
  }
  return base;
}

const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);
const FALSY_ENV = new Set(["0", "false", "no", "off"]);

/** Parse a boolean env/override value; unknown values fall through to config. */
export function normalizeBooleanSetting(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (TRUTHY_ENV.has(normalized)) return true;
  if (FALSY_ENV.has(normalized)) return false;
  return null;
}

function readPluginConfig(pluginRoot: string | undefined): Dict {
  if (!pluginRoot) {
    return {};
  }
  try {
    return readJsonObject(safeRealpath(path.join(pluginRoot, "config.json")));
  } catch {
    return {};
  }
}

/**
 * Resolve delegation granularity in strict precedence order:
 *
 *   1. explicit env override (`GEMINIRON_GRANULARITY`)
 *   2. the user's persisted `<stateDir>/config.json`
 *   3. the plugin-level `<pluginRoot>/config.json` default
 *   4. built-in `balanced`
 *
 * Persisted state must beat the shipped plugin default, otherwise every click
 * on the cockpit control silently reverts on the next poll.
 */
export function resolveGranularity(
  stateDir: string,
  options: SettingsReadOptions = {},
): DelegationGranularity {
  const env = options.env ?? process.env;
  const envValue = normalizeGranularity(env.GEMINIRON_GRANULARITY);
  if (envValue) {
    return envValue;
  }
  const stateValue = normalizeGranularity(
    readConfig(stateDir).delegation_granularity,
  );
  if (stateValue) {
    return stateValue;
  }
  const pluginValue = normalizeGranularity(
    readPluginConfig(options.pluginRoot ?? PLUGIN_ROOT).delegation_granularity,
  );
  if (pluginValue) {
    return pluginValue;
  }
  return DEFAULT_UNIFIED_SETTINGS.delegation_granularity;
}

/**
 * Resolve the default executor in strict precedence order:
 *
 *   1. explicit env override (`GEMINIRON_DEFAULT_EXECUTOR`)
 *   2. the user's persisted `<stateDir>/config.json`
 *   3. the plugin-level `<pluginRoot>/config.json` default
 *   4. built-in `dsh`
 *
 * An explicitly malformed environment override is a hard error for dispatch (a
 * silent typo would otherwise run the wrong CLI). Read-only surfaces call
 * `resolveDefaultExecutorSafe` instead so a typo can never crash a dashboard
 * poll. Malformed persisted config falls through safely in both variants.
 */
export function resolveDefaultExecutor(
  pluginRoot: string = PLUGIN_ROOT,
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): ExecutorName {
  const explicit = typeof env.GEMINIRON_DEFAULT_EXECUTOR === "string"
    ? env.GEMINIRON_DEFAULT_EXECUTOR.trim().toLowerCase()
    : "";
  if (explicit) {
    if (EXECUTOR_SET.has(explicit)) {
      return explicit as ExecutorName;
    }
    throw new Error(
      `Invalid default executor '${explicit}' from GEMINIRON_DEFAULT_EXECUTOR. ` +
        `Expected one of ${JSON.stringify(EXECUTOR_NAMES)}.`,
    );
  }
  if (stateDir) {
    const stateValue = normalizeExecutor(readConfig(stateDir).default_executor);
    if (stateValue) {
      return stateValue;
    }
  }
  const pluginValue = normalizeExecutor(readPluginConfig(pluginRoot).default_executor);
  if (pluginValue) {
    return pluginValue;
  }
  return "dsh";
}

/**
 * True when the user explicitly pinned a default executor through the
 * environment. Auto-fallback to another installed CLI is disabled in that case
 * so `GEMINIRON_DEFAULT_EXECUTOR` always means exactly what it says.
 */
export function defaultExecutorPinnedByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    typeof env.GEMINIRON_DEFAULT_EXECUTOR === "string" &&
    env.GEMINIRON_DEFAULT_EXECUTOR.trim() !== ""
  );
}

/**
 * Best-effort variant used by every read-only surface (cockpit, dashboard,
 * monitor, settings). A malformed env override is reported to stderr once and
 * ignored so the persisted/plugin/default choice still wins.
 */
export function resolveDefaultExecutorSafe(
  pluginRoot: string = PLUGIN_ROOT,
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): ExecutorName {
  try {
    return resolveDefaultExecutor(pluginRoot, stateDir, env);
  } catch (error) {
    reportWarning(
      `env:GEMINIRON_DEFAULT_EXECUTOR:${String(env.GEMINIRON_DEFAULT_EXECUTOR ?? "")}`,
      `${(error as Error)?.message ?? String(error)} Falling back to the persisted/default executor.`,
    );
    const sanitized: Record<string, string | undefined> = { ...env };
    delete sanitized.GEMINIRON_DEFAULT_EXECUTOR;
    try {
      return resolveDefaultExecutor(pluginRoot, stateDir, sanitized);
    } catch {
      return "dsh";
    }
  }
}

/**
 * Resolve the strict-delegation hook guard:
 *
 *   1. explicit non-empty `GEMINIRON_STRICT_DELEGATE`
 *   2. the user's persisted `<stateDir>/config.json`
 *   3. built-in `true`
 */
export function resolveStrictDelegate(
  stateDir: string,
  options: SettingsReadOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const envValue = normalizeBooleanSetting(env.GEMINIRON_STRICT_DELEGATE);
  if (envValue !== null) return envValue;
  const stateValue = readConfig(stateDir).strict_delegate;
  return typeof stateValue === "boolean"
    ? stateValue
    : DEFAULT_UNIFIED_SETTINGS.strict_delegate;
}

/**
 * Resolve the poll/raw-log guard. `GEMINIRON_POLL_GUARD_DISABLE` is inverted:
 * a truthy value disables the guard, a falsy value explicitly enables it.
 */
export function resolvePollGuardEnabled(
  stateDir: string,
  options: SettingsReadOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const disable = normalizeBooleanSetting(env.GEMINIRON_POLL_GUARD_DISABLE);
  if (disable !== null) return !disable;
  const stateValue = readConfig(stateDir).poll_guard_enabled;
  return typeof stateValue === "boolean"
    ? stateValue
    : DEFAULT_UNIFIED_SETTINGS.poll_guard_enabled;
}

/**
 * Resolve the sidebar status-prefix toggle:
 *
 *   1. explicit `GEMINIRON_SIDEBAR_TITLE_STATUS` override
 *   2. the user's persisted `<stateDir>/config.json`
 *   3. built-in `true`
 */
export function resolveSidebarTitleStatus(
  stateDir: string,
  options: SettingsReadOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const envValue = normalizeBooleanSetting(env.GEMINIRON_SIDEBAR_TITLE_STATUS);
  if (envValue !== null) return envValue;
  const stateValue = readConfig(stateDir).sidebar_title_status;
  return typeof stateValue === "boolean"
    ? stateValue
    : DEFAULT_UNIFIED_SETTINGS.sidebar_title_status;
}

/**
 * Resolve the automatic cockpit-panel toggle:
 *
 *   1. explicit `GEMINIRON_AUTO_OPEN_PANEL` override
 *   2. the user's persisted `<stateDir>/config.json`
 *   3. built-in `true`
 */
export function resolveAutoOpenPanel(
  stateDir: string,
  options: SettingsReadOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const envValue = normalizeBooleanSetting(env.GEMINIRON_AUTO_OPEN_PANEL);
  if (envValue !== null) return envValue;
  const stateValue = readConfig(stateDir).auto_open_panel;
  return typeof stateValue === "boolean"
    ? stateValue
    : DEFAULT_UNIFIED_SETTINGS.auto_open_panel;
}

/**
 * Resolve the session activation policy:
 *
 *   1. explicit `GEMINIRON_SESSION_ACTIVATION_MODE` override
 *   2. the user's persisted `<stateDir>/config.json`
 *   3. built-in `opt_in` (standby until enabled per session)
 */
export function resolveSessionActivationMode(
  stateDir: string,
  options: SettingsReadOptions = {},
): SessionActivationMode {
  const env = options.env ?? process.env;
  const envValue = normalizeSessionActivationMode(
    env.GEMINIRON_SESSION_ACTIVATION_MODE,
  );
  if (envValue !== null) return envValue;
  const stateValue = normalizeSessionActivationMode(
    readConfig(stateDir).session_activation_mode,
  );
  return stateValue ?? DEFAULT_UNIFIED_SETTINGS.session_activation_mode;
}

/**
 * Describe which read-only environment overrides are currently winning.
 * Detection mirrors the resolvers above so the UI never disables a control
 * for a malformed/empty env value that the resolver ignores.
 */
export function settingsEnvOverrides(
  env: Record<string, string | undefined> = process.env,
): SettingsEnvOverrides {
  const overrides: SettingsEnvOverrides = {};
  if (normalizeGranularity(env.GEMINIRON_GRANULARITY)) {
    overrides.delegation_granularity = "GEMINIRON_GRANULARITY";
  }
  if (normalizeExecutor(env.GEMINIRON_DEFAULT_EXECUTOR) !== null) {
    overrides.default_executor = "GEMINIRON_DEFAULT_EXECUTOR";
  }
  if (normalizeBooleanSetting(env.GEMINIRON_STRICT_DELEGATE) !== null) {
    overrides.strict_delegate = "GEMINIRON_STRICT_DELEGATE";
  }
  if (normalizeBooleanSetting(env.GEMINIRON_POLL_GUARD_DISABLE) !== null) {
    overrides.poll_guard_enabled = "GEMINIRON_POLL_GUARD_DISABLE";
  }
  if (normalizeBooleanSetting(env.GEMINIRON_SIDEBAR_TITLE_STATUS) !== null) {
    overrides.sidebar_title_status = "GEMINIRON_SIDEBAR_TITLE_STATUS";
  }
  if (normalizeDshReasoningEffort(env.GEMINIRON_DSH_REASONING_EFFORT) !== null) {
    overrides.dsh_reasoning_effort = "GEMINIRON_DSH_REASONING_EFFORT";
  }
  if (
    normalizeDshReasoningEffort(env.GEMINIRON_DSH_EXPLORER_REASONING_EFFORT) !==
    null
  ) {
    overrides.dsh_explorer_reasoning_effort =
      "GEMINIRON_DSH_EXPLORER_REASONING_EFFORT";
  }
  if (normalizeBooleanSetting(env.GEMINIRON_AUTO_OPEN_PANEL) !== null) {
    overrides.auto_open_panel = "GEMINIRON_AUTO_OPEN_PANEL";
  }
  if (
    normalizeSessionActivationMode(env.GEMINIRON_SESSION_ACTIVATION_MODE) !==
    null
  ) {
    overrides.session_activation_mode = "GEMINIRON_SESSION_ACTIVATION_MODE";
  }
  return overrides;
}

function readThresholds(config: Dict): { warn: number; critical: number } {
  const warnRaw = config.context_warn_pct;
  const warn =
    typeof warnRaw === "number" && Number.isFinite(warnRaw)
      ? clampInt(warnRaw, ...SETTINGS_LIMITS.context_warn_pct)
      : DEFAULT_UNIFIED_SETTINGS.context_warn_pct;
  const criticalRaw = config.context_critical_pct;
  const minimum = Math.max(
    warn + 5,
    SETTINGS_LIMITS.context_critical_pct[0],
  );
  const maximum = SETTINGS_LIMITS.context_critical_pct[1];
  const candidate =
    typeof criticalRaw === "number" && Number.isFinite(criticalRaw)
      ? Math.trunc(criticalRaw)
      : DEFAULT_UNIFIED_SETTINGS.context_critical_pct;
  // Persisted files written by older builds (or by hand) may contain an
  // incoherent or out-of-range pair. Clamp the *final* values so both stay
  // strictly inside their documented bounds and `critical >= warn + 5`.
  const critical = Math.min(maximum, Math.max(minimum, candidate));
  return {
    warn: Math.min(
      SETTINGS_LIMITS.context_warn_pct[1],
      Math.max(SETTINGS_LIMITS.context_warn_pct[0], warn),
    ),
    critical,
  };
}

/** Read and clamp the unified settings; malformed fields fall back to defaults. */
export function readUnifiedSettings(
  stateDir: string,
  options: SettingsReadOptions = {},
): UnifiedSettings {
  const config = readConfig(stateDir);
  const env = options.env ?? process.env;
  const { warn, critical } = readThresholds(config);

  const ttlMinutesRaw = config.ttl_warning_minutes;
  const ttlMinutes =
    typeof ttlMinutesRaw === "number" && Number.isFinite(ttlMinutesRaw)
      ? clampInt(
          ttlMinutesRaw,
          SETTINGS_LIMITS.ttl_warning_minutes[0],
          SETTINGS_LIMITS.ttl_warning_minutes[1],
        )
      : DEFAULT_UNIFIED_SETTINGS.ttl_warning_minutes;

  const interjectedGraceRaw = config.interjected_wake_grace_sec;
  const interjectedGrace =
    typeof interjectedGraceRaw === "number" && Number.isFinite(interjectedGraceRaw)
      ? clampInt(
          interjectedGraceRaw,
          SETTINGS_LIMITS.interjected_wake_grace_sec[0],
          SETTINGS_LIMITS.interjected_wake_grace_sec[1],
        )
      : DEFAULT_UNIFIED_SETTINGS.interjected_wake_grace_sec;

  const retentionJobsRaw = config.retention_max_jobs;
  const retentionMaxJobs =
    typeof retentionJobsRaw === "number" && Number.isFinite(retentionJobsRaw)
      ? clampInt(
          retentionJobsRaw,
          SETTINGS_LIMITS.retention_max_jobs[0],
          SETTINGS_LIMITS.retention_max_jobs[1],
        )
      : DEFAULT_UNIFIED_SETTINGS.retention_max_jobs;
  const retentionDaysRaw = config.retention_max_days;
  const retentionMaxDays =
    typeof retentionDaysRaw === "number" && Number.isFinite(retentionDaysRaw)
      ? clampInt(
          retentionDaysRaw,
          SETTINGS_LIMITS.retention_max_days[0],
          SETTINGS_LIMITS.retention_max_days[1],
        )
      : DEFAULT_UNIFIED_SETTINGS.retention_max_days;

  return {
    delegation_granularity: resolveGranularity(stateDir, options),
    // A malformed GEMINIRON_DEFAULT_EXECUTOR must never break a dashboard or
    // cockpit poll: report it once, then use the persisted/default executor.
    default_executor: resolveDefaultExecutorSafe(
      options.pluginRoot ?? PLUGIN_ROOT,
      stateDir,
      options.env ?? process.env,
    ),
    strict_delegate: resolveStrictDelegate(stateDir, options),
    poll_guard_enabled: resolvePollGuardEnabled(stateDir, options),
    context_warn_pct: warn,
    context_critical_pct: critical,
    ttl_warning_enabled:
      typeof config.ttl_warning_enabled === "boolean"
        ? config.ttl_warning_enabled
        : DEFAULT_UNIFIED_SETTINGS.ttl_warning_enabled,
    ttl_warning_minutes: ttlMinutes,
    language:
      normalizeLanguage(config.language) ?? DEFAULT_UNIFIED_SETTINGS.language,
    developer_tools_enabled:
      typeof config.developer_tools_enabled === "boolean"
        ? config.developer_tools_enabled
        : DEFAULT_UNIFIED_SETTINGS.developer_tools_enabled,
    sidebar_title_status: resolveSidebarTitleStatus(stateDir, options),
    interjected_wake_mode:
      normalizeInterjectedWakeMode(config.interjected_wake_mode) ??
      DEFAULT_UNIFIED_SETTINGS.interjected_wake_mode,
    interjected_wake_grace_sec: interjectedGrace,
    retention_max_jobs: retentionMaxJobs,
    retention_max_days: retentionMaxDays,
    dsh_reasoning_effort:
      normalizeDshReasoningEffort(env.GEMINIRON_DSH_REASONING_EFFORT) ??
      normalizeDshReasoningEffort(config.dsh_reasoning_effort) ??
      DEFAULT_UNIFIED_SETTINGS.dsh_reasoning_effort,
    dsh_explorer_reasoning_effort:
      normalizeDshReasoningEffort(env.GEMINIRON_DSH_EXPLORER_REASONING_EFFORT) ??
      normalizeDshReasoningEffort(config.dsh_explorer_reasoning_effort) ??
      DEFAULT_UNIFIED_SETTINGS.dsh_explorer_reasoning_effort,
    auto_open_panel: resolveAutoOpenPanel(stateDir, options),
    session_activation_mode: resolveSessionActivationMode(stateDir, options),
    env_overrides: settingsEnvOverrides(options.env ?? process.env),
  };
}

export interface SettingsPatch {
  delegation_granularity?: unknown;
  default_executor?: unknown;
  strict_delegate?: unknown;
  poll_guard_enabled?: unknown;
  context_warn_pct?: unknown;
  context_critical_pct?: unknown;
  ttl_warning_enabled?: unknown;
  ttl_warning_minutes?: unknown;
  language?: unknown;
  developer_tools_enabled?: unknown;
  sidebar_title_status?: unknown;
  interjected_wake_mode?: unknown;
  interjected_wake_grace_sec?: unknown;
  retention_max_jobs?: unknown;
  retention_max_days?: unknown;
  dsh_reasoning_effort?: unknown;
  dsh_explorer_reasoning_effort?: unknown;
  auto_open_panel?: unknown;
  session_activation_mode?: unknown;
}

const UNIFIED_KEYS = new Set([
  "delegation_granularity",
  "default_executor",
  "strict_delegate",
  "poll_guard_enabled",
  "context_warn_pct",
  "context_critical_pct",
  "ttl_warning_enabled",
  "ttl_warning_minutes",
  "language",
  "developer_tools_enabled",
  "sidebar_title_status",
  "interjected_wake_mode",
  "interjected_wake_grace_sec",
  "retention_max_jobs",
  "retention_max_days",
  "dsh_reasoning_effort",
  "dsh_explorer_reasoning_effort",
  "auto_open_panel",
  "session_activation_mode",
]);

const ENV_LOCKED_KEYS: Record<string, keyof SettingsEnvOverrides> = {
  delegation_granularity: "delegation_granularity",
  default_executor: "default_executor",
  strict_delegate: "strict_delegate",
  poll_guard_enabled: "poll_guard_enabled",
  sidebar_title_status: "sidebar_title_status",
  dsh_reasoning_effort: "dsh_reasoning_effort",
  dsh_explorer_reasoning_effort: "dsh_explorer_reasoning_effort",
  auto_open_panel: "auto_open_panel",
  session_activation_mode: "session_activation_mode",
};

export function isUnifiedSettingsKey(key: string): boolean {
  return UNIFIED_KEYS.has(key);
}

export function pickUnifiedSettingsPatch(patch: unknown): SettingsPatch {
  if (!isDict(patch)) {
    throw new Error("settings must be an object.");
  }
  const picked: SettingsPatch = {};
  for (const key of Object.keys(patch)) {
    if (UNIFIED_KEYS.has(key)) {
      (picked as Record<string, unknown>)[key] = patch[key];
    }
  }
  return picked;
}

function requireNumber(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${key} must be a finite number.`);
  }
  return value;
}

function requireBoolean(value: unknown, key: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${key} must be a boolean.`);
  }
  return value;
}

function requireIntegerInRange(value: unknown, key: string, minimum: number, maximum: number): number {
  const number = requireNumber(value, key);
  if (!Number.isInteger(number)) {
    throw new Error(`${key} must be an integer.`);
  }
  if (number < minimum || number > maximum) {
    throw new Error(`${key} must be between ${minimum} and ${maximum}.`);
  }
  return number;
}

/**
 * Validate + normalize a partial patch. Wrong types and out-of-range values
 * raise descriptive errors (the MCP/HTTP layer turns them into a 400); the only
 * automatic adjustment is keeping `context_warn_pct < context_critical_pct`
 * with the documented five-point gap.
 */
export function validateSettingsPatch(
  patch: SettingsPatch,
  current: UnifiedSettings = DEFAULT_UNIFIED_SETTINGS,
): Partial<UnifiedSettings> {
  const updated: Partial<UnifiedSettings> = {};
  if ("delegation_granularity" in patch) {
    const value = normalizeGranularity(patch.delegation_granularity);
    if (value === null) {
      throw new Error(
        `Invalid granularity '${String(patch.delegation_granularity)}'. ` +
          `Expected one of ${JSON.stringify(GRANULARITIES)}.`,
      );
    }
    updated.delegation_granularity = value;
  }
  if ("default_executor" in patch) {
    const value = normalizeExecutor(patch.default_executor);
    if (value === null) {
      throw new Error(
        `Invalid default executor '${String(patch.default_executor)}'. ` +
          `Expected one of ${JSON.stringify(EXECUTOR_NAMES)}.`,
      );
    }
    updated.default_executor = value;
  }
  if ("strict_delegate" in patch) {
    updated.strict_delegate = requireBoolean(patch.strict_delegate, "strict_delegate");
  }
  if ("poll_guard_enabled" in patch) {
    updated.poll_guard_enabled = requireBoolean(
      patch.poll_guard_enabled,
      "poll_guard_enabled",
    );
  }
  let warn = current.context_warn_pct;
  let critical = current.context_critical_pct;
  const touchesWarn = "context_warn_pct" in patch;
  const touchesCritical = "context_critical_pct" in patch;
  if (touchesWarn) {
    warn = requireIntegerInRange(
      patch.context_warn_pct,
      "context_warn_pct",
      SETTINGS_LIMITS.context_warn_pct[0],
      SETTINGS_LIMITS.context_warn_pct[1],
    );
  }
  if (touchesCritical) {
    critical = requireIntegerInRange(
      patch.context_critical_pct,
      "context_critical_pct",
      SETTINGS_LIMITS.context_critical_pct[0],
      SETTINGS_LIMITS.context_critical_pct[1],
    );
  }
  if (touchesWarn || touchesCritical) {
    // Persist both values whenever either changes so warn >= critical can
    // never be left on disk. Raising the warning line lifts the critical line
    // with it (the UI clamps identically before sending).
    const coherentCritical = Math.min(
      SETTINGS_LIMITS.context_critical_pct[1],
      Math.max(critical, warn + 5),
    );
    updated.context_warn_pct = warn;
    updated.context_critical_pct = coherentCritical;
  }
  if ("ttl_warning_enabled" in patch) {
    updated.ttl_warning_enabled = requireBoolean(
      patch.ttl_warning_enabled,
      "ttl_warning_enabled",
    );
  }
  if ("ttl_warning_minutes" in patch) {
    updated.ttl_warning_minutes = requireIntegerInRange(
      patch.ttl_warning_minutes,
      "ttl_warning_minutes",
      SETTINGS_LIMITS.ttl_warning_minutes[0],
      SETTINGS_LIMITS.ttl_warning_minutes[1],
    );
  }
  if ("language" in patch) {
    const value = normalizeLanguage(patch.language);
    if (value === null) {
      throw new Error(
        `Invalid language '${String(patch.language)}'. Expected one of ${JSON.stringify(
          LANGUAGES,
        )}.`,
      );
    }
    updated.language = value;
  }
  if ("developer_tools_enabled" in patch) {
    updated.developer_tools_enabled = requireBoolean(
      patch.developer_tools_enabled,
      "developer_tools_enabled",
    );
  }
  if ("sidebar_title_status" in patch) {
    updated.sidebar_title_status = requireBoolean(
      patch.sidebar_title_status,
      "sidebar_title_status",
    );
  }
  if ("interjected_wake_mode" in patch) {
    const value = normalizeInterjectedWakeMode(patch.interjected_wake_mode);
    if (value === null) {
      throw new Error(
        `Invalid interjected wake mode '${String(patch.interjected_wake_mode)}'. ` +
          `Expected one of ${JSON.stringify(INTERJECTED_WAKE_MODES)}.`,
      );
    }
    updated.interjected_wake_mode = value;
  }
  if ("interjected_wake_grace_sec" in patch) {
    updated.interjected_wake_grace_sec = requireIntegerInRange(
      patch.interjected_wake_grace_sec,
      "interjected_wake_grace_sec",
      SETTINGS_LIMITS.interjected_wake_grace_sec[0],
      SETTINGS_LIMITS.interjected_wake_grace_sec[1],
    );
  }
  if ("retention_max_jobs" in patch) {
    updated.retention_max_jobs = requireIntegerInRange(
      patch.retention_max_jobs,
      "retention_max_jobs",
      SETTINGS_LIMITS.retention_max_jobs[0],
      SETTINGS_LIMITS.retention_max_jobs[1],
    );
  }
  if ("retention_max_days" in patch) {
    updated.retention_max_days = requireIntegerInRange(
      patch.retention_max_days,
      "retention_max_days",
      SETTINGS_LIMITS.retention_max_days[0],
      SETTINGS_LIMITS.retention_max_days[1],
    );
  }
  if ("dsh_reasoning_effort" in patch) {
    const value = normalizeDshReasoningEffort(patch.dsh_reasoning_effort);
    if (value === null) {
      throw new Error(
        `Invalid dsh reasoning effort '${String(patch.dsh_reasoning_effort)}'. ` +
          `Expected one of ${JSON.stringify(DSH_REASONING_EFFORTS)}.`,
      );
    }
    updated.dsh_reasoning_effort = value;
  }
  if ("dsh_explorer_reasoning_effort" in patch) {
    const value = normalizeDshReasoningEffort(
      patch.dsh_explorer_reasoning_effort,
    );
    if (value === null) {
      throw new Error(
        `Invalid dsh explorer reasoning effort '${String(
          patch.dsh_explorer_reasoning_effort,
        )}'. Expected one of ${JSON.stringify(DSH_REASONING_EFFORTS)}.`,
      );
    }
    updated.dsh_explorer_reasoning_effort = value;
  }
  if ("auto_open_panel" in patch) {
    updated.auto_open_panel = requireBoolean(
      patch.auto_open_panel,
      "auto_open_panel",
    );
  }
  if ("session_activation_mode" in patch) {
    const value = normalizeSessionActivationMode(patch.session_activation_mode);
    if (value === null) {
      throw new Error(
        `Invalid session activation mode '${String(
          patch.session_activation_mode,
        )}'. Expected one of ${JSON.stringify(SESSION_ACTIVATION_MODES)}.`,
      );
    }
    updated.session_activation_mode = value;
  }
  return updated;
}

/**
 * Merge a validated partial patch into `<stateDir>/config.json` atomically.
 * Unknown keys already present in the file are preserved verbatim.
 */
export function updateUnifiedSettings(
  stateDir: string,
  patch: SettingsPatch,
  options: SettingsReadOptions = {},
): UnifiedSettings {
  // Hold an inter-process lock for the entire read → validate → write cycle so
  // two panels cannot clobber each other's unrelated config keys.
  return withFileLock(configPath(stateDir), () => {
    const current = readUnifiedSettings(stateDir, options);
    const validated = validateSettingsPatch(patch, current);
    if (Object.keys(validated).length > 0) {
      const existing = readConfig(stateDir);
      fs.mkdirSync(stateDir, { recursive: true });
      atomicWriteJson(configPath(stateDir), { ...existing, ...validated });
    }
    return readUnifiedSettings(stateDir, options);
  });
}

/**
 * Reset every non-env-locked unified setting to its built-in default.
 *
 * Unrelated keys (`cockpit_api`, user annotations, …) and the persisted values
 * of env-locked controls are preserved verbatim. The returned settings are
 * the effective post-reset read (env overrides still apply).
 */
export function resetUnifiedSettings(
  stateDir: string,
  options: SettingsReadOptions = {},
): UnifiedSettings {
  return withFileLock(configPath(stateDir), () => {
    const existing = readConfig(stateDir);
    const overrides = settingsEnvOverrides(options.env ?? process.env);
    const next: Dict = { ...existing };
    for (const key of UNIFIED_KEYS) {
      const overrideKey = ENV_LOCKED_KEYS[key];
      if (overrideKey && overrides[overrideKey]) {
        // Env-locked: keep whatever the user persisted; the process still
        // observes the env value and the UI shows the lock.
        continue;
      }
      next[key] = (DEFAULT_UNIFIED_SETTINGS as unknown as Dict)[key];
    }
    fs.mkdirSync(stateDir, { recursive: true });
    atomicWriteJson(configPath(stateDir), next);
    return readUnifiedSettings(stateDir, options);
  });
}

/** Dedicated writer used by the cockpit's executor selector. */
export function setDefaultExecutor(
  stateDir: string,
  executor: unknown,
  options: SettingsReadOptions = {},
): ExecutorName {
  const normalized = normalizeExecutor(executor);
  if (normalized === null) {
    throw new Error(
      `Invalid default executor '${String(executor)}'. ` +
        `Expected one of ${JSON.stringify(EXECUTOR_NAMES)}.`,
    );
  }
  updateUnifiedSettings(
    stateDir,
    { default_executor: normalized },
    { ...options, env: options.env ?? {} },
  );
  return normalizeExecutor(readConfig(stateDir).default_executor) ?? normalized;
}

export function setDelegationGranularity(
  stateDir: string,
  granularity: unknown,
  options: SettingsReadOptions = {},
): DelegationGranularity {
  const normalized = normalizeGranularity(granularity);
  if (normalized === null) {
    throw new Error(
      `Invalid granularity '${String(granularity)}'. ` +
        `Expected one of ${JSON.stringify(GRANULARITIES)}.`,
    );
  }
  updateUnifiedSettings(
    stateDir,
    { delegation_granularity: normalized },
    { ...options, env: options.env ?? {} },
  );
  return (
    normalizeGranularity(readConfig(stateDir).delegation_granularity) ?? normalized
  );
}
