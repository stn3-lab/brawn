// Environment-override resolvers, normalization, patch validation, and atomic
// read/update/reset operations for unified settings.

import {
  readConfig,
  reportWarning,
  withConfigLock,
  writeConfigAtomic,
} from "./io";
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
  GRANULARITIES,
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

export function normalizeExecutor(value: unknown): ExecutorName | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return EXECUTOR_SET.has(normalized) ? (normalized as ExecutorName) : null;
}

/**
 * Normalize a `disabled_executors` list into deduplicated valid `ExecutorName`s
 * preserving canonical `EXECUTOR_NAMES` order. When `strict` is true, non-array
 * inputs or any unknown executor name return `null`.
 */
export function normalizeDisabledExecutors(
  value: unknown,
  strict = false,
): ExecutorName[] | null {
  if (!Array.isArray(value)) {
    return strict ? null : [];
  }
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

export function normalizeSidebarTitleStyle(
  value: unknown,
): SidebarTitleStyle | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim().toLowerCase();
  return SIDEBAR_TITLE_STYLE_SET.has(normalized)
    ? (normalized as SidebarTitleStyle)
    : null;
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
 * Resolve the effort a `dsh` job should use (env-only).
 *
 * Reads `BRAWN_DSH_REASONING_EFFORT` (and `BRAWN_DSH_EXPLORER_REASONING_EFFORT`
 * for `explorer` jobs), falling back to `"inherit"`. Also tolerates the legacy
 * `(settings, role, env)` argument order so older callers never break.
 */
export function resolveDshReasoningEffort(
  roleOrSettings?:
    | string
    | null
    | {
        dsh_reasoning_effort?: unknown;
        dsh_explorer_reasoning_effort?: unknown;
      },
  envOrRole?: Record<string, string | undefined> | string | null,
  envFallback?: Record<string, string | undefined>,
): DshReasoningEffort {
  let role: string | null | undefined;
  let env: Record<string, string | undefined>;
  if (typeof roleOrSettings === "object" && roleOrSettings !== null) {
    role = typeof envOrRole === "string" ? envOrRole : null;
    env = envFallback ?? process.env;
  } else {
    role = roleOrSettings;
    env =
      typeof envOrRole === "object" && envOrRole !== null
        ? envOrRole
        : process.env;
  }
  const base =
    normalizeDshReasoningEffort(env.BRAWN_DSH_REASONING_EFFORT) ??
    DEFAULT_DSH_REASONING_EFFORT;
  if (role === "explorer") {
    const explorer =
      normalizeDshReasoningEffort(env.BRAWN_DSH_EXPLORER_REASONING_EFFORT) ??
      DEFAULT_DSH_REASONING_EFFORT;
    return explorer !== "inherit" ? explorer : base;
  }
  return base;
}

const TRUTHY_ENV = new Set(["1", "true", "yes", "on"]);
const FALSY_ENV = new Set(["0", "false", "no", "off"]);

/** Parse a boolean env/override value; unknown values fall through to default. */
export function normalizeBooleanSetting(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (TRUTHY_ENV.has(normalized)) return true;
  if (FALSY_ENV.has(normalized)) return false;
  return null;
}

/**
 * Resolve delegation granularity (env-only):
 *
 *   1. explicit env override (`BRAWN_GRANULARITY`)
 *   2. built-in `balanced`
 */
export function resolveGranularity(
  _stateDir?: string,
  options: SettingsReadOptions = {},
): DelegationGranularity {
  const env = options.env ?? process.env;
  return (
    normalizeGranularity(env.BRAWN_GRANULARITY) ??
    DEFAULT_DELEGATION_GRANULARITY
  );
}

/**
 * Resolve the default executor in strict precedence order:
 *
 *   1. explicit env override (`BRAWN_DEFAULT_EXECUTOR`)
 *   2. the user's persisted `<stateDir>/config.json`
 *   3. built-in `dsh`
 *
 * An explicitly malformed environment override is a hard error for dispatch (a
 * silent typo would otherwise run the wrong CLI). Read-only surfaces call
 * `resolveDefaultExecutorSafe` instead so a typo can never crash a dashboard
 * poll. Malformed persisted config falls through safely in both variants.
 */
export function resolveDefaultExecutor(
  _pluginRoot?: string,
  stateDir?: string,
  env: Record<string, string | undefined> = process.env,
): ExecutorName {
  const explicit = typeof env.BRAWN_DEFAULT_EXECUTOR === "string"
    ? env.BRAWN_DEFAULT_EXECUTOR.trim().toLowerCase()
    : "";
  if (explicit) {
    if (EXECUTOR_SET.has(explicit)) {
      return explicit as ExecutorName;
    }
    throw new Error(
      `Invalid default executor '${explicit}' from BRAWN_DEFAULT_EXECUTOR. ` +
        `Expected one of ${JSON.stringify(EXECUTOR_NAMES)}.`,
    );
  }
  if (stateDir) {
    const stateValue = normalizeExecutor(readConfig(stateDir).default_executor);
    if (stateValue) {
      return stateValue;
    }
  }
  return "dsh";
}

/**
 * True when the user explicitly pinned a default executor through the
 * environment. Auto-fallback to another installed CLI is disabled in that case
 * so `BRAWN_DEFAULT_EXECUTOR` always means exactly what it says.
 */
export function defaultExecutorPinnedByEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    typeof env.BRAWN_DEFAULT_EXECUTOR === "string" &&
    env.BRAWN_DEFAULT_EXECUTOR.trim() !== ""
  );
}

/**
 * Best-effort variant used by every read-only surface (cockpit, dashboard,
 * monitor, settings). A malformed env override is reported to stderr once and
 * ignored so the persisted/default choice still wins.
 */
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
    const sanitized: Record<string, string | undefined> = { ...env };
    delete sanitized.BRAWN_DEFAULT_EXECUTOR;
    try {
      return resolveDefaultExecutor(pluginRoot, stateDir, sanitized);
    } catch {
      return "dsh";
    }
  }
}

/**
 * Resolve the strict-delegation hook guard (env-only):
 *
 *   1. explicit non-empty `BRAWN_STRICT_DELEGATE`
 *   2. built-in `true`
 */
export function resolveStrictDelegate(
  _stateDir?: string,
  options: SettingsReadOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const envValue = normalizeBooleanSetting(env.BRAWN_STRICT_DELEGATE);
  return envValue !== null ? envValue : DEFAULT_STRICT_DELEGATE;
}

/**
 * Resolve the poll/raw-log guard (env-only). `BRAWN_POLL_GUARD_DISABLE` is
 * inverted (truthy disables, falsy enables); `BRAWN_POLL_GUARD` is direct.
 */
export function resolvePollGuardEnabled(
  _stateDir?: string,
  options: SettingsReadOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const disable = normalizeBooleanSetting(env.BRAWN_POLL_GUARD_DISABLE);
  if (disable !== null) return !disable;
  const direct = normalizeBooleanSetting(env.BRAWN_POLL_GUARD);
  if (direct !== null) return direct;
  return DEFAULT_POLL_GUARD_ENABLED;
}

/**
 * Resolve the sidebar status-prefix toggle:
 *
 *   1. explicit `BRAWN_SIDEBAR_TITLE_STATUS` override
 *   2. the user's persisted `<stateDir>/config.json`
 *   3. built-in `true`
 */
export function resolveSidebarTitleStatus(
  stateDir: string,
  options: SettingsReadOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const envValue = normalizeBooleanSetting(env.BRAWN_SIDEBAR_TITLE_STATUS);
  if (envValue !== null) return envValue;
  const stateValue = readConfig(stateDir).sidebar_title_status;
  return typeof stateValue === "boolean"
    ? stateValue
    : DEFAULT_UNIFIED_SETTINGS.sidebar_title_status;
}

/** Sidebar titles always render the single emoji style (`⚡`/`🔴`/`🔔`). */
export function resolveSidebarTitleStyle(
  _stateDir?: string,
  _options: SettingsReadOptions = {},
): SidebarTitleStyle {
  return "emoji";
}

/**
 * Resolve the automatic cockpit-panel toggle (env-only):
 *
 *   1. explicit `BRAWN_AUTO_OPEN_PANEL` override
 *   2. built-in `true`
 */
export function resolveAutoOpenPanel(
  _stateDir?: string,
  options: SettingsReadOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const envValue = normalizeBooleanSetting(env.BRAWN_AUTO_OPEN_PANEL);
  return envValue !== null ? envValue : DEFAULT_AUTO_OPEN_PANEL;
}

/**
 * Resolve the session activation policy:
 *
 *   1. explicit `BRAWN_SESSION_ACTIVATION_MODE` override
 *   2. the user's persisted `<stateDir>/config.json`
 *   3. built-in `opt_in` (standby until enabled per session)
 */
export function resolveSessionActivationMode(
  stateDir: string,
  options: SettingsReadOptions = {},
): SessionActivationMode {
  const env = options.env ?? process.env;
  const envValue = normalizeSessionActivationMode(
    env.BRAWN_SESSION_ACTIVATION_MODE,
  );
  if (envValue !== null) return envValue;
  const stateValue = normalizeSessionActivationMode(
    readConfig(stateDir).session_activation_mode,
  );
  return stateValue ?? DEFAULT_UNIFIED_SETTINGS.session_activation_mode;
}

/**
 * Resolve the automatic GitHub update-check toggle (env-only):
 *
 *   1. explicit `BRAWN_UPDATE_CHECK` override
 *   2. built-in `true`
 */
export function resolveUpdateCheckEnabled(
  _stateDir?: string,
  options: SettingsReadOptions = {},
): boolean {
  const env = options.env ?? process.env;
  const envValue = normalizeBooleanSetting(env.BRAWN_UPDATE_CHECK);
  return envValue !== null ? envValue : DEFAULT_UPDATE_CHECK_ENABLED;
}

/**
 * Resolve the interjected-completion quiet grace window in seconds (env-only):
 *
 *   1. explicit `BRAWN_INTERJECTED_WAKE_GRACE_SEC` (clamped 0..300)
 *   2. built-in `15`
 */
export function resolveInterjectedWakeGraceSec(
  env: Record<string, string | undefined> = process.env,
): number {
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

/**
 * Describe which read-only environment overrides are currently winning for
 * user-facing settings. Detection mirrors the resolvers above so the UI never
 * disables a control for a malformed/empty env value that the resolver ignores.
 */
export function settingsEnvOverrides(
  env: Record<string, string | undefined> = process.env,
): SettingsEnvOverrides {
  const overrides: SettingsEnvOverrides = {};
  if (normalizeExecutor(env.BRAWN_DEFAULT_EXECUTOR) !== null) {
    overrides.default_executor = "BRAWN_DEFAULT_EXECUTOR";
  }
  if (normalizeBooleanSetting(env.BRAWN_SIDEBAR_TITLE_STATUS) !== null) {
    overrides.sidebar_title_status = "BRAWN_SIDEBAR_TITLE_STATUS";
  }
  if (
    normalizeSessionActivationMode(env.BRAWN_SESSION_ACTIVATION_MODE) !==
    null
  ) {
    overrides.session_activation_mode = "BRAWN_SESSION_ACTIVATION_MODE";
  }
  return overrides;
}

/** Read the lean unified settings; malformed or legacy fields fall back safely. */
export function readUnifiedSettings(
  stateDir: string,
  options: SettingsReadOptions = {},
): UnifiedSettings {
  const config = readConfig(stateDir);
  const env = options.env ?? process.env;

  return {
    session_activation_mode: resolveSessionActivationMode(stateDir, options),
    // A malformed BRAWN_DEFAULT_EXECUTOR must never break a dashboard or
    // cockpit poll: report it once, then use the persisted/default executor.
    default_executor: resolveDefaultExecutorSafe(
      options.pluginRoot,
      stateDir,
      env,
    ),
    disabled_executors:
      normalizeDisabledExecutors(config.disabled_executors, false) ?? [],
    language:
      normalizeLanguage(config.language) ?? DEFAULT_UNIFIED_SETTINGS.language,
    sidebar_title_status: resolveSidebarTitleStatus(stateDir, options),
    env_overrides: settingsEnvOverrides(env),
  };
}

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

function requireBoolean(value: unknown, key: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${key} must be a boolean.`);
  }
  return value;
}

/**
 * Validate + normalize a partial patch for the lean unified settings schema.
 * Wrong types on known keys raise descriptive errors (turned into 400 by the
 * HTTP/MCP layer); unknown/legacy keys from older clients are cleanly ignored.
 */
export function validateSettingsPatch(
  patch: SettingsPatch,
  _current: UnifiedSettings = DEFAULT_UNIFIED_SETTINGS,
): Partial<UnifiedSettings> {
  const updated: Partial<UnifiedSettings> = {};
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
  if ("disabled_executors" in patch) {
    if (!Array.isArray(patch.disabled_executors)) {
      throw new Error("disabled_executors must be an array of executor names.");
    }
    const normalized = normalizeDisabledExecutors(patch.disabled_executors, true);
    if (normalized === null) {
      throw new Error(
        `Invalid disabled_executors entry. Expected values from ${JSON.stringify(EXECUTOR_NAMES)}.`,
      );
    }
    updated.disabled_executors = normalized;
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
  if ("sidebar_title_status" in patch) {
    updated.sidebar_title_status = requireBoolean(
      patch.sidebar_title_status,
      "sidebar_title_status",
    );
  }
  return updated;
}

/**
 * Merge a validated partial patch into `<stateDir>/config.json` atomically.
 * Unknown/legacy keys already present in the file are preserved verbatim.
 */
export function updateUnifiedSettings(
  stateDir: string,
  patch: SettingsPatch,
  options: SettingsWriteOptions = {},
): UnifiedSettings {
  // Hold an inter-process lock for the entire read → validate → write cycle so
  // two panels cannot clobber each other's unrelated config keys.
  return withConfigLock(stateDir, () => {
    const current = readUnifiedSettings(stateDir, options);
    const validated = validateSettingsPatch(patch, current);
    const env = options.env ?? process.env;
    const nextDisabled = validated.disabled_executors ?? current.disabled_executors;
    const disabledSet = new Set<ExecutorName>(nextDisabled);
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
    if (
      "disabled_executors" in validated &&
      !defaultExecutorPinnedByEnv(env)
    ) {
      const targetDefault = validated.default_executor ?? current.default_executor;
      if (disabledSet.has(targetDefault)) {
        const availableSet = options.availableExecutors
          ? new Set<ExecutorName>(options.availableExecutors)
          : null;
        const replacement =
          (availableSet && availableSet.size > 0
            ? EXECUTOR_NAMES.find(
                (name) => !disabledSet.has(name) && availableSet.has(name),
              )
            : undefined) ??
          EXECUTOR_NAMES.find((name) => !disabledSet.has(name));
        if (replacement) {
          validated.default_executor = replacement;
        }
      }
    }
    if (Object.keys(validated).length > 0) {
      const existing = readConfig(stateDir);
      writeConfigAtomic(stateDir, { ...existing, ...validated });
    }
    return readUnifiedSettings(stateDir, options);
  });
}

/**
 * Reset every non-env-locked unified setting to its built-in default.
 *
 * Unrelated/legacy keys (`cockpit_api`, user annotations, …) and the persisted
 * values of env-locked controls are preserved verbatim. The returned settings
 * are the effective post-reset read (env overrides still apply).
 */
export function resetUnifiedSettings(
  stateDir: string,
  options: SettingsReadOptions = {},
): UnifiedSettings {
  return withConfigLock(stateDir, () => {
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

/**
 * @deprecated Granularity is now env-only (`BRAWN_GRANULARITY`, default
 * `balanced`). Validates the input for backward compatibility without writing
 * ghost keys to `config.json`.
 */
export function setDelegationGranularity(
  _stateDir: string,
  granularity: unknown,
  _options: SettingsReadOptions = {},
): DelegationGranularity {
  const normalized = normalizeGranularity(granularity);
  if (normalized === null) {
    throw new Error(
      `Invalid granularity '${String(granularity)}'. ` +
        `Expected one of ${JSON.stringify(GRANULARITIES)}.`,
    );
  }
  return normalized;
}
