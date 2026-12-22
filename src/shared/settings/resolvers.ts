// Environment-override resolvers, normalization, patch validation, and atomic
// read/update/reset operations for unified settings.

import { readConfig, reportWarning, withConfigLock, writeConfigAtomic } from "./io";
import {
  DEFAULT_AUTO_OPEN_PANEL,
  DEFAULT_DELEGATION_GRANULARITY,
  DEFAULT_DSH_REASONING_EFFORT,
  DEFAULT_INTERJECTED_WAKE_GRACE_SEC,
  DEFAULT_POLL_GUARD_ENABLED,
  DEFAULT_STRICT_DELEGATE,
  DEFAULT_UNIFIED_SETTINGS,
  DEFAULT_UPDATE_CHECK_ENABLED,
  DSH_REASONING_EFFORT_SET,
  ENV_LOCKED_KEYS,
  EXECUTOR_NAMES,
  EXECUTOR_SET,
  GRANULARITY_SET,
  INTERJECTED_WAKE_MODE_SET,
  LANGUAGES,
  LANGUAGE_SET,
  SESSION_ACTIVATION_MODES,
  SESSION_ACTIVATION_MODE_SET,
  SETTINGS_LIMITS,
  SIDEBAR_TITLE_STYLE_SET,
  UNIFIED_KEYS,
  isDict,
  type DelegationGranularity,
  type Dict,
  type DshReasoningEffort,
  type ExecutorName,
  type InterjectedWakeMode,
  type Language,
  type SessionActivationMode,
  type SettingsEnvOverrides,
  type SettingsPatch,
  type SettingsReadOptions,
  type SettingsWriteOptions,
  type SidebarTitleStyle,
  type UnifiedSettings,
} from "./types";

function clampInt(value: number, minimum: number, maximum: number): number {
  return Math.max(minimum, Math.min(maximum, Math.trunc(value)));
}

function makeEnumNormalizer<T extends string>(allowed: ReadonlySet<string>): (value: unknown) => T | null {
  return (value: unknown): T | null => {
    if (typeof value !== "string") return null;
    const normalized = value.trim().toLowerCase();
    return allowed.has(normalized) ? (normalized as T) : null;
  };
}

export const normalizeExecutor = makeEnumNormalizer<ExecutorName>(EXECUTOR_SET);
export const normalizeGranularity = makeEnumNormalizer<DelegationGranularity>(GRANULARITY_SET);
export const normalizeInterjectedWakeMode = makeEnumNormalizer<InterjectedWakeMode>(INTERJECTED_WAKE_MODE_SET);
export const normalizeLanguage = makeEnumNormalizer<Language>(LANGUAGE_SET);
export const normalizeSidebarTitleStyle = makeEnumNormalizer<SidebarTitleStyle>(SIDEBAR_TITLE_STYLE_SET);
/** Strictly validate a `dsh` effort value; unknown values return null. */
export const normalizeDshReasoningEffort = makeEnumNormalizer<DshReasoningEffort>(DSH_REASONING_EFFORT_SET);
export const normalizeSessionActivationMode = makeEnumNormalizer<SessionActivationMode>(SESSION_ACTIVATION_MODE_SET);

const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);
const FALSY_ENV = new Set(["0", "false", "no", "off"]);

/** Parse a boolean env/override value; unknown values fall through to default. */
export function normalizeBooleanSetting(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return TRUTHY_ENV.has(normalized) ? true : FALSY_ENV.has(normalized) ? false : null;
}

/**
 * Normalize `disabled_executors` into deduplicated canonical `ExecutorName`s.
 * When `strict` is true, non-array inputs or unknown names return `null`.
 */
export function normalizeDisabledExecutors(value: unknown, strict = false): ExecutorName[] | null {
  if (!Array.isArray(value)) return strict ? null : [];
  const seen = new Set<ExecutorName>();
  for (const item of value) {
    const normalized = normalizeExecutor(item);
    if (normalized === null) {
      if (strict) return null;
      continue;
    }
    seen.add(normalized);
  }
  return EXECUTOR_NAMES.filter((name) => seen.has(name));
}

/** Resolve the persisted disabled executor list (deduplicated, canonical order). */
export function resolveDisabledExecutors(stateDir: string): ExecutorName[] {
  return normalizeDisabledExecutors(readConfig(stateDir).disabled_executors, false) ?? [];
}

/** True when every supported executor in `EXECUTOR_NAMES` is disabled. */
export function areAllExecutorsDisabled(stateDir: string): boolean {
  const disabled = resolveDisabledExecutors(stateDir);
  return EXECUTOR_NAMES.every((name) => disabled.includes(name));
}

function resolveEnvBool(envKey: string, fallback: boolean, options: SettingsReadOptions = {}): boolean {
  const value = normalizeBooleanSetting((options.env ?? process.env)[envKey]);
  return value !== null ? value : fallback;
}

/**
 * Resolve the effort a `dsh` job should use (env-only).
 * Also tolerates the legacy `(settings, role, env)` argument order.
 */
export function resolveDshReasoningEffort(
  roleOrSettings?: string | null | { dsh_reasoning_effort?: unknown; dsh_explorer_reasoning_effort?: unknown },
  envOrRole?: Record<string, string | undefined> | string | null,
  envFallback?: Record<string, string | undefined>,
): DshReasoningEffort {
  const isLegacy = typeof roleOrSettings === "object" && roleOrSettings !== null;
  const role = isLegacy ? (typeof envOrRole === "string" ? envOrRole : null) : roleOrSettings;
  const env = isLegacy
    ? (envFallback ?? process.env)
    : typeof envOrRole === "object" && envOrRole !== null
      ? envOrRole
      : process.env;
  const base = normalizeDshReasoningEffort(env.BRAWN_DSH_REASONING_EFFORT) ?? DEFAULT_DSH_REASONING_EFFORT;
  if (role === "explorer") {
    const explorer =
      normalizeDshReasoningEffort(env.BRAWN_DSH_EXPLORER_REASONING_EFFORT) ?? DEFAULT_DSH_REASONING_EFFORT;
    return explorer !== "inherit" ? explorer : base;
  }
  return base;
}

/** Resolve delegation granularity (env-only): `BRAWN_GRANULARITY` -> `balanced`. */
export function resolveGranularity(_stateDir?: string, options: SettingsReadOptions = {}): DelegationGranularity {
  return normalizeGranularity((options.env ?? process.env).BRAWN_GRANULARITY) ?? DEFAULT_DELEGATION_GRANULARITY;
}

/** Resolve default executor: `BRAWN_DEFAULT_EXECUTOR` (strict) -> persisted config -> `dsh`. */
export function resolveDefaultExecutor(
  _pluginRoot?: string,
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): ExecutorName {
  const explicit = typeof env.BRAWN_DEFAULT_EXECUTOR === "string" ? env.BRAWN_DEFAULT_EXECUTOR.trim().toLowerCase() : "";
  if (explicit) {
    if (EXECUTOR_SET.has(explicit)) return explicit as ExecutorName;
    throw new Error(
      `Invalid default executor '${explicit}' from BRAWN_DEFAULT_EXECUTOR. ` +
        `Expected one of ${JSON.stringify(EXECUTOR_NAMES)}.`,
    );
  }
  const stateValue = stateDir ? normalizeExecutor(readConfig(stateDir).default_executor) : null;
  return stateValue ?? "dsh";
}

/** True when `BRAWN_DEFAULT_EXECUTOR` explicitly pins the default executor. */
export function defaultExecutorPinnedByEnv(env: Record<string, string | undefined> = process.env): boolean {
  return typeof env.BRAWN_DEFAULT_EXECUTOR === "string" && env.BRAWN_DEFAULT_EXECUTOR.trim() !== "";
}

/** Best-effort variant for read-only surfaces: warns once on malformed env override. */
export function resolveDefaultExecutorSafe(
  pluginRoot?: string,
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): ExecutorName {
  try {
    return resolveDefaultExecutor(pluginRoot, stateDir, env);
  } catch (error) {
    reportWarning(
      `env:BRAWN_DEFAULT_EXECUTOR:${String(env.BRAWN_DEFAULT_EXECUTOR ?? "")}`,
      `${(error as Error)?.message ?? String(error)} Falling back to the persisted/default executor.`,
    );
    const { BRAWN_DEFAULT_EXECUTOR: _, ...sanitized } = env;
    try {
      return resolveDefaultExecutor(pluginRoot, stateDir, sanitized);
    } catch {
      return "dsh";
    }
  }
}

/** Resolve the strict-delegation hook guard (env-only): `BRAWN_STRICT_DELEGATE` -> `true`. */
export function resolveStrictDelegate(_stateDir?: string, options: SettingsReadOptions = {}): boolean {
  return resolveEnvBool("BRAWN_STRICT_DELEGATE", DEFAULT_STRICT_DELEGATE, options);
}

/** Resolve the poll/raw-log guard (env-only): `!BRAWN_POLL_GUARD_DISABLE` -> `BRAWN_POLL_GUARD` -> `true`. */
export function resolvePollGuardEnabled(_stateDir?: string, options: SettingsReadOptions = {}): boolean {
  const env = options.env ?? process.env;
  const disable = normalizeBooleanSetting(env.BRAWN_POLL_GUARD_DISABLE);
  if (disable !== null) return !disable;
  return resolveEnvBool("BRAWN_POLL_GUARD", DEFAULT_POLL_GUARD_ENABLED, options);
}

/** Resolve sidebar status-prefix toggle: `BRAWN_SIDEBAR_TITLE_STATUS` -> config -> `true`. */
export function resolveSidebarTitleStatus(stateDir: string, options: SettingsReadOptions = {}): boolean {
  const envValue = normalizeBooleanSetting((options.env ?? process.env).BRAWN_SIDEBAR_TITLE_STATUS);
  if (envValue !== null) return envValue;
  const stateValue = readConfig(stateDir).sidebar_title_status;
  return typeof stateValue === "boolean" ? stateValue : DEFAULT_UNIFIED_SETTINGS.sidebar_title_status;
}

/** Sidebar titles always render the single emoji style (`⚡`/`🔴`/`🔔`). */
export function resolveSidebarTitleStyle(_stateDir?: string, _options: SettingsReadOptions = {}): SidebarTitleStyle {
  return "emoji";
}

/** Resolve automatic cockpit-panel toggle (env-only): `BRAWN_AUTO_OPEN_PANEL` -> `true`. */
export function resolveAutoOpenPanel(_stateDir?: string, options: SettingsReadOptions = {}): boolean {
  return resolveEnvBool("BRAWN_AUTO_OPEN_PANEL", DEFAULT_AUTO_OPEN_PANEL, options);
}

/** Resolve session activation policy: `BRAWN_SESSION_ACTIVATION_MODE` -> config -> `opt_in`. */
export function resolveSessionActivationMode(
  stateDir: string,
  options: SettingsReadOptions = {},
): SessionActivationMode {
  const envValue = normalizeSessionActivationMode((options.env ?? process.env).BRAWN_SESSION_ACTIVATION_MODE);
  if (envValue !== null) return envValue;
  return (
    normalizeSessionActivationMode(readConfig(stateDir).session_activation_mode) ??
    DEFAULT_UNIFIED_SETTINGS.session_activation_mode
  );
}

/** Resolve automatic GitHub update-check toggle (env-only): `BRAWN_UPDATE_CHECK` -> `true`. */
export function resolveUpdateCheckEnabled(_stateDir?: string, options: SettingsReadOptions = {}): boolean {
  return resolveEnvBool("BRAWN_UPDATE_CHECK", DEFAULT_UPDATE_CHECK_ENABLED, options);
}

/** Resolve interjected-completion quiet grace window in seconds (clamped 0..300, default 15). */
export function resolveInterjectedWakeGraceSec(env: Record<string, string | undefined> = process.env): number {
  const raw = env.BRAWN_INTERJECTED_WAKE_GRACE_SEC;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return clampInt(
        parsed,
        SETTINGS_LIMITS.interjected_wake_grace_sec[0],
        SETTINGS_LIMITS.interjected_wake_grace_sec[1],
      );
    }
  }
  return DEFAULT_INTERJECTED_WAKE_GRACE_SEC;
}

const ENV_OVERRIDE_SPECS: ReadonlyArray<{
  setting: keyof SettingsEnvOverrides;
  envKey: string;
  parse: (value: unknown) => unknown;
}> = [
  { setting: "default_executor", envKey: "BRAWN_DEFAULT_EXECUTOR", parse: normalizeExecutor },
  { setting: "sidebar_title_status", envKey: "BRAWN_SIDEBAR_TITLE_STATUS", parse: normalizeBooleanSetting },
  { setting: "session_activation_mode", envKey: "BRAWN_SESSION_ACTIVATION_MODE", parse: normalizeSessionActivationMode },
];

/** Describe which read-only environment overrides are currently winning. */
export function settingsEnvOverrides(env: Record<string, string | undefined> = process.env): SettingsEnvOverrides {
  const overrides: SettingsEnvOverrides = {};
  for (const spec of ENV_OVERRIDE_SPECS) {
    if (spec.parse(env[spec.envKey]) !== null) {
      (overrides as Record<string, string>)[spec.setting] = spec.envKey;
    }
  }
  return overrides;
}

/** Read the lean unified settings; malformed or legacy fields fall back safely. */
export function readUnifiedSettings(stateDir: string, options: SettingsReadOptions = {}): UnifiedSettings {
  const config = readConfig(stateDir);
  const env = options.env ?? process.env;
  return {
    session_activation_mode: resolveSessionActivationMode(stateDir, options),
    default_executor: resolveDefaultExecutorSafe(options.pluginRoot, stateDir, env),
    disabled_executors: normalizeDisabledExecutors(config.disabled_executors, false) ?? [],
    language: normalizeLanguage(config.language) ?? DEFAULT_UNIFIED_SETTINGS.language,
    sidebar_title_status: resolveSidebarTitleStatus(stateDir, options),
    env_overrides: settingsEnvOverrides(env),
  };
}

export function isUnifiedSettingsKey(key: string): boolean {
  return UNIFIED_KEYS.has(key);
}

export function pickUnifiedSettingsPatch(patch: unknown): SettingsPatch {
  if (!isDict(patch)) throw new Error("settings must be an object.");
  const picked: SettingsPatch = {};
  for (const key of Object.keys(patch)) {
    if (UNIFIED_KEYS.has(key)) (picked as Record<string, unknown>)[key] = patch[key];
  }
  return picked;
}

const ENUM_PATCH_VALIDATORS: ReadonlyArray<{
  key: "session_activation_mode" | "default_executor" | "language";
  label: string;
  allowed: readonly string[];
  parse: (value: unknown) => string | null;
}> = [
  {
    key: "session_activation_mode",
    label: "session activation mode",
    allowed: SESSION_ACTIVATION_MODES,
    parse: normalizeSessionActivationMode,
  },
  { key: "default_executor", label: "default executor", allowed: EXECUTOR_NAMES, parse: normalizeExecutor },
  { key: "language", label: "language", allowed: LANGUAGES, parse: normalizeLanguage },
];

/** Validate + normalize a partial patch for the lean unified settings schema. */
export function validateSettingsPatch(
  patch: SettingsPatch,
  _current: UnifiedSettings = DEFAULT_UNIFIED_SETTINGS,
): Partial<UnifiedSettings> {
  const updated: Partial<UnifiedSettings> = {};
  for (const spec of ENUM_PATCH_VALIDATORS) {
    if (!(spec.key in patch)) continue;
    const raw = patch[spec.key];
    const value = spec.parse(raw);
    if (value === null) {
      throw new Error(`Invalid ${spec.label} '${String(raw)}'. Expected one of ${JSON.stringify(spec.allowed)}.`);
    }
    (updated as Record<string, unknown>)[spec.key] = value;
  }
  if ("disabled_executors" in patch) {
    if (!Array.isArray(patch.disabled_executors)) {
      throw new Error("disabled_executors must be an array of executor names.");
    }
    const normalized = normalizeDisabledExecutors(patch.disabled_executors, true);
    if (normalized === null) {
      throw new Error(`Invalid disabled_executors entry. Expected values from ${JSON.stringify(EXECUTOR_NAMES)}.`);
    }
    updated.disabled_executors = normalized;
  }
  if ("sidebar_title_status" in patch) {
    if (typeof patch.sidebar_title_status !== "boolean") {
      throw new Error("sidebar_title_status must be a boolean.");
    }
    updated.sidebar_title_status = patch.sidebar_title_status;
  }
  return updated;
}

/** Merge a validated partial patch into `<stateDir>/config.json` atomically. */
export function updateUnifiedSettings(
  stateDir: string,
  patch: SettingsPatch,
  options: SettingsWriteOptions = {},
): UnifiedSettings {
  return withConfigLock(stateDir, () => {
    const current = readUnifiedSettings(stateDir, options);
    const validated = validateSettingsPatch(patch, current);
    const env = options.env ?? process.env;
    const disabledSet = new Set<ExecutorName>(validated.disabled_executors ?? current.disabled_executors);
    if (
      "default_executor" in validated &&
      !("disabled_executors" in validated) &&
      validated.default_executor !== undefined &&
      disabledSet.has(validated.default_executor)
    ) {
      throw new Error(
        `Cannot set disabled executor '${validated.default_executor}' as default_executor. Enable it first.`,
      );
    }
    if ("disabled_executors" in validated && !defaultExecutorPinnedByEnv(env)) {
      const targetDefault = validated.default_executor ?? current.default_executor;
      if (disabledSet.has(targetDefault)) {
        const availableSet = options.availableExecutors ? new Set<ExecutorName>(options.availableExecutors) : null;
        const replacement =
          (availableSet && availableSet.size > 0
            ? EXECUTOR_NAMES.find((name) => !disabledSet.has(name) && availableSet.has(name))
            : undefined) ?? EXECUTOR_NAMES.find((name) => !disabledSet.has(name));
        if (replacement) validated.default_executor = replacement;
      }
    }
    if (Object.keys(validated).length > 0) {
      writeConfigAtomic(stateDir, { ...readConfig(stateDir), ...validated });
    }
    return readUnifiedSettings(stateDir, options);
  });
}

/** Reset every non-env-locked unified setting to its built-in default. */
export function resetUnifiedSettings(stateDir: string, options: SettingsReadOptions = {}): UnifiedSettings {
  return withConfigLock(stateDir, () => {
    const next: Dict = { ...readConfig(stateDir) };
    const overrides = settingsEnvOverrides(options.env ?? process.env);
    for (const key of UNIFIED_KEYS) {
      const overrideKey = ENV_LOCKED_KEYS[key];
      if (overrideKey && overrides[overrideKey]) continue;
      const defaultVal = (DEFAULT_UNIFIED_SETTINGS as unknown as Dict)[key];
      next[key] = Array.isArray(defaultVal) ? [...defaultVal] : defaultVal;
    }
    writeConfigAtomic(stateDir, next);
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
    throw new Error(`Invalid default executor '${String(executor)}'. Expected one of ${JSON.stringify(EXECUTOR_NAMES)}.`);
  }
  updateUnifiedSettings(stateDir, { default_executor: normalized }, { ...options, env: options.env ?? {} });
  return normalizeExecutor(readConfig(stateDir).default_executor) ?? normalized;
}
