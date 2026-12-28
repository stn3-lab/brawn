// Environment-override resolvers, lean zero-dep normalization/validation
// (keeps `dist/hook-guard.mjs` fast and lightweight), and atomic read/update/reset.

import { migrateLegacyStateDirIfNeeded } from "../constants";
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
  DSH_REASONING_EFFORTS,
  ENV_LOCKED_KEYS,
  EXECUTOR_NAMES,
  GRANULARITIES,
  INTERJECTED_WAKE_MODES,
  LANGUAGES,
  SESSION_ACTIVATION_MODES,
  SETTINGS_LIMITS,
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
  type UnifiedSettings,
} from "./types";

const makeEnumNormalizer = <T extends string>(values: readonly T[]) => {
  const allowed = new Set<string>(values);
  return (value: unknown): T | null => {
    if (typeof value !== "string") return null;
    const normalized = value.trim().toLowerCase();
    return allowed.has(normalized) ? (normalized as T) : null;
  };
};

export const normalizeExecutor = makeEnumNormalizer<ExecutorName>(EXECUTOR_NAMES);
export const normalizeGranularity = makeEnumNormalizer<DelegationGranularity>(GRANULARITIES);
export const normalizeInterjectedWakeMode = makeEnumNormalizer<InterjectedWakeMode>(INTERJECTED_WAKE_MODES);
export const normalizeLanguage = makeEnumNormalizer<Language>(LANGUAGES);
/** Strictly validate a `dsh` effort value; unknown values return null. */
export const normalizeDshReasoningEffort = makeEnumNormalizer<DshReasoningEffort>(DSH_REASONING_EFFORTS);
export const normalizeSessionActivationMode = makeEnumNormalizer<SessionActivationMode>(SESSION_ACTIVATION_MODES);

/** Parse a boolean env/override value; unknown values fall through to default. */
export function normalizeBooleanSetting(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const s = value.trim().toLowerCase();
  return /^(?:1|true|yes|on)$/.test(s) ? true : /^(?:0|false|no|off)$/.test(s) ? false : null;
}

/** Normalize `disabled_executors` into deduplicated canonical `ExecutorName`s. */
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

function parsePersistedConfig(raw: Dict) {
  return {
    session_activation_mode:
      normalizeSessionActivationMode(raw.session_activation_mode) ?? DEFAULT_UNIFIED_SETTINGS.session_activation_mode,
    default_executor: normalizeExecutor(raw.default_executor) ?? DEFAULT_UNIFIED_SETTINGS.default_executor,
    disabled_executors: normalizeDisabledExecutors(raw.disabled_executors, false) ?? [],
    language: normalizeLanguage(raw.language) ?? DEFAULT_UNIFIED_SETTINGS.language,
    sidebar_title_status:
      typeof raw.sidebar_title_status === "boolean"
        ? raw.sidebar_title_status
        : DEFAULT_UNIFIED_SETTINGS.sidebar_title_status,
  };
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

const resolveEnvBool = (envKey: string, fallback: boolean, options: SettingsReadOptions = {}): boolean =>
  normalizeBooleanSetting((options.env ?? process.env)[envKey]) ?? fallback;

/** Resolve the effort a `dsh` job should use (env-only). */
export function resolveDshReasoningEffort(
  role?: string | null,
  env: Record<string, string | undefined> = process.env,
): DshReasoningEffort {
  const base = normalizeDshReasoningEffort(env.BRAWN_DSH_REASONING_EFFORT) ?? DEFAULT_DSH_REASONING_EFFORT;
  if (role === "explorer") {
    const explorer = normalizeDshReasoningEffort(env.BRAWN_DSH_EXPLORER_REASONING_EFFORT) ?? DEFAULT_DSH_REASONING_EFFORT;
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
    const normalized = normalizeExecutor(explicit);
    if (normalized !== null) return normalized;
    throw new Error(`Invalid default executor '${explicit}' from BRAWN_DEFAULT_EXECUTOR. Expected one of ${JSON.stringify(EXECUTOR_NAMES)}.`);
  }
  return stateDir ? parsePersistedConfig(readConfig(stateDir)).default_executor : "dsh";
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
    try { return resolveDefaultExecutor(pluginRoot, stateDir, sanitized); } catch { return "dsh"; }
  }
}

export const resolveStrictDelegate = (_stateDir?: string, options: SettingsReadOptions = {}): boolean =>
  resolveEnvBool("BRAWN_STRICT_DELEGATE", DEFAULT_STRICT_DELEGATE, options);

export function resolvePollGuardEnabled(_stateDir?: string, options: SettingsReadOptions = {}): boolean {
  const disable = normalizeBooleanSetting((options.env ?? process.env).BRAWN_POLL_GUARD_DISABLE);
  return disable !== null ? !disable : resolveEnvBool("BRAWN_POLL_GUARD", DEFAULT_POLL_GUARD_ENABLED, options);
}

export const resolveSidebarTitleStatus = (stateDir: string, options: SettingsReadOptions = {}): boolean =>
  normalizeBooleanSetting((options.env ?? process.env).BRAWN_SIDEBAR_TITLE_STATUS) ??
  parsePersistedConfig(readConfig(stateDir)).sidebar_title_status;

export const resolveAutoOpenPanel = (_stateDir?: string, options: SettingsReadOptions = {}): boolean =>
  resolveEnvBool("BRAWN_AUTO_OPEN_PANEL", DEFAULT_AUTO_OPEN_PANEL, options);

export const resolveSessionActivationMode = (stateDir: string, options: SettingsReadOptions = {}): SessionActivationMode =>
  normalizeSessionActivationMode((options.env ?? process.env).BRAWN_SESSION_ACTIVATION_MODE) ??
  parsePersistedConfig(readConfig(stateDir)).session_activation_mode;

export const resolveUpdateCheckEnabled = (_stateDir?: string, options: SettingsReadOptions = {}): boolean =>
  resolveEnvBool("BRAWN_UPDATE_CHECK", DEFAULT_UPDATE_CHECK_ENABLED, options);

/** Resolve interjected-completion quiet grace window in seconds (clamped 0..300, default 15). */
export function resolveInterjectedWakeGraceSec(env: Record<string, string | undefined> = process.env): number {
  const raw = env.BRAWN_INTERJECTED_WAKE_GRACE_SEC;
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      const [min, max] = SETTINGS_LIMITS.interjected_wake_grace_sec;
      return Math.max(min, Math.min(max, Math.trunc(parsed)));
    }
  }
  return DEFAULT_INTERJECTED_WAKE_GRACE_SEC;
}

const ENV_OVERRIDE_SPECS = [
  ["default_executor", "BRAWN_DEFAULT_EXECUTOR", normalizeExecutor],
  ["sidebar_title_status", "BRAWN_SIDEBAR_TITLE_STATUS", normalizeBooleanSetting],
  ["session_activation_mode", "BRAWN_SESSION_ACTIVATION_MODE", normalizeSessionActivationMode],
] as const;

/** Describe which read-only environment overrides are currently winning. */
export function settingsEnvOverrides(env: Record<string, string | undefined> = process.env): SettingsEnvOverrides {
  const overrides: SettingsEnvOverrides = {};
  for (const [setting, envKey, parse] of ENV_OVERRIDE_SPECS) {
    if (parse(env[envKey]) !== null) (overrides as Record<string, string>)[setting] = envKey;
  }
  return overrides;
}

/** Read the lean unified settings; malformed or legacy fields fall back safely. */
export function readUnifiedSettings(stateDir: string, options: SettingsReadOptions = {}): UnifiedSettings {
  try {
    migrateLegacyStateDirIfNeeded(stateDir);
  } catch {
    // Migration is best-effort; settings reads must always succeed.
  }
  const persisted = parsePersistedConfig(readConfig(stateDir));
  const env = options.env ?? process.env;
  return {
    session_activation_mode: normalizeSessionActivationMode(env.BRAWN_SESSION_ACTIVATION_MODE) ?? persisted.session_activation_mode,
    default_executor: resolveDefaultExecutorSafe(undefined, stateDir, env),
    disabled_executors: persisted.disabled_executors,
    language: persisted.language,
    sidebar_title_status: normalizeBooleanSetting(env.BRAWN_SIDEBAR_TITLE_STATUS) ?? persisted.sidebar_title_status,
    env_overrides: settingsEnvOverrides(env),
  };
}

export const isUnifiedSettingsKey = (key: string): boolean => UNIFIED_KEYS.has(key);

export function pickUnifiedSettingsPatch(patch: unknown): SettingsPatch {
  if (!isDict(patch)) throw new Error("settings must be an object.");
  const picked: SettingsPatch = {};
  for (const key of Object.keys(patch)) {
    if (UNIFIED_KEYS.has(key)) (picked as Record<string, unknown>)[key] = patch[key];
  }
  return picked;
}

const ENUM_PATCH_SPECS = [
  ["session_activation_mode", "session activation mode", SESSION_ACTIVATION_MODES, normalizeSessionActivationMode],
  ["default_executor", "default executor", EXECUTOR_NAMES, normalizeExecutor],
  ["language", "language", LANGUAGES, normalizeLanguage],
] as const;

/** Validate + normalize a partial patch for the lean unified settings schema. */
export function validateSettingsPatch(
  patch: SettingsPatch,
  _current: UnifiedSettings = DEFAULT_UNIFIED_SETTINGS,
): Partial<UnifiedSettings> {
  const updated: Dict = {};
  for (const [key, label, allowed, parse] of ENUM_PATCH_SPECS) {
    if (!(key in patch)) continue;
    const value = parse(patch[key]);
    if (value === null) throw new Error(`Invalid ${label} '${String(patch[key])}'. Expected one of ${JSON.stringify(allowed)}.`);
    updated[key] = value;
  }
  if ("disabled_executors" in patch) {
    if (!Array.isArray(patch.disabled_executors)) throw new Error("disabled_executors must be an array of executor names.");
    const normalized = normalizeDisabledExecutors(patch.disabled_executors, true);
    if (normalized === null) throw new Error(`Invalid disabled_executors entry. Expected values from ${JSON.stringify(EXECUTOR_NAMES)}.`);
    updated.disabled_executors = normalized;
  }
  if ("sidebar_title_status" in patch) {
    if (typeof patch.sidebar_title_status !== "boolean") throw new Error("sidebar_title_status must be a boolean.");
    updated.sidebar_title_status = patch.sidebar_title_status;
  }
  return updated as Partial<UnifiedSettings>;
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
    const disabledSet = new Set<ExecutorName>(validated.disabled_executors ?? current.disabled_executors);
    if ("default_executor" in validated && !("disabled_executors" in validated) && validated.default_executor && disabledSet.has(validated.default_executor)) {
      throw new Error(`Cannot set disabled executor '${validated.default_executor}' as default_executor. Enable it first.`);
    }
    if ("disabled_executors" in validated && !defaultExecutorPinnedByEnv(options.env ?? process.env)) {
      const targetDefault = validated.default_executor ?? current.default_executor;
      if (disabledSet.has(targetDefault)) {
        const availableSet = options.availableExecutors ? new Set<ExecutorName>(options.availableExecutors) : null;
        const replacement =
          (availableSet?.size ? EXECUTOR_NAMES.find((n) => !disabledSet.has(n) && availableSet.has(n)) : undefined) ??
          EXECUTOR_NAMES.find((n) => !disabledSet.has(n));
        if (replacement) validated.default_executor = replacement;
      }
    }
    if (Object.keys(validated).length > 0) writeConfigAtomic(stateDir, { ...readConfig(stateDir), ...validated });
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
export function setDefaultExecutor(stateDir: string, executor: unknown, options: SettingsReadOptions = {}): ExecutorName {
  const normalized = normalizeExecutor(executor);
  if (normalized === null) throw new Error(`Invalid default executor '${String(executor)}'. Expected one of ${JSON.stringify(EXECUTOR_NAMES)}.`);
  updateUnifiedSettings(stateDir, { default_executor: normalized }, { ...options, env: options.env ?? {} });
  return normalizeExecutor(readConfig(stateDir).default_executor) ?? normalized;
}
