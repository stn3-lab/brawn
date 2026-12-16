/**
 * Unified settings, env overrides, brain priority and executor probes.
 */

import { CANONICAL_EXECUTORS, arr, bool, getBool, getNum, hasKeys, mapList, oneOf, oneOfNull, pick, rec, text } from "./schemas";
import type { Json } from "./schemas";
import type {
  CockpitBrain, CockpitBrainState, CockpitContext, CockpitEnvOverrides, CockpitExecutorStatus,
  CockpitHostCapabilities, CockpitLifecycle, CockpitUiSettings, ExecutorName, ExecutorReadiness, ExecutorReadinessReason,
} from "./types";

const ACTIVATION_MODES = ["opt_in", "always_on"] as const;
const LANGUAGES = ["auto", "zh", "en"] as const;
const BRAIN_STATES: readonly CockpitBrainState[] = ["idle", "working", "warning", "error"];
const READINESS_VALUES: readonly ExecutorReadiness[] = ["ready", "needs_setup"];
const READINESS_REASONS: readonly ExecutorReadinessReason[] = ["desktop_account_only", "missing_api_key"];

export function normalizeHostCapabilities(value: unknown): CockpitHostCapabilities | undefined {
  const raw = rec(value);
  if (!hasKeys(raw)) return undefined;
  return {
    supportsSidecar: getBool(raw, "supports_sidecar", true),
    supportsNativeWake: getBool(raw, "supports_native_wake", true),
    supportsContextTelemetry: getBool(raw, "supports_context_telemetry", true),
    supportsSidebarTitle: getBool(raw, "supports_sidebar_title", true),
    supportsHookInjection: getBool(raw, "supports_hook_injection", true),
  };
}

export const resolveHostCapabilities = (caps?: Partial<CockpitHostCapabilities> | null): CockpitHostCapabilities => ({
  supportsSidecar: caps?.supportsSidecar ?? true,
  supportsNativeWake: caps?.supportsNativeWake ?? true,
  supportsContextTelemetry: caps?.supportsContextTelemetry ?? true,
  supportsSidebarTitle: caps?.supportsSidebarTitle ?? true,
  supportsHookInjection: caps?.supportsHookInjection ?? true,
});

export function normalizeDisabledExecutors(value: unknown): ExecutorName[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<ExecutorName>();
  for (const item of value) {
    const exec = oneOfNull(item, CANONICAL_EXECUTORS);
    if (exec) seen.add(exec);
  }
  return CANONICAL_EXECUTORS.filter((name) => seen.has(name));
}

function readEnvOverrides(source: Json, settings: Json): CockpitEnvOverrides {
  const raw = rec(pick(settings, "env_overrides"));
  const v = hasKeys(raw) ? raw : rec(pick(source, "env_overrides"));
  const defaultExecutor = text(v, "default_executor");
  const sidebarTitleStatus = text(v, "sidebar_title_status");
  const sessionActivationMode = text(v, "session_activation_mode");
  return {
    ...(defaultExecutor ? { defaultExecutor } : {}),
    ...(sidebarTitleStatus ? { sidebarTitleStatus } : {}),
    ...(sessionActivationMode ? { sessionActivationMode } : {}),
  };
}

export function normalizeSettings(source: Json, _context?: CockpitContext): CockpitUiSettings {
  const raw = rec(source.settings);
  return {
    sessionActivationMode: oneOf(pick(raw, "session_activation_mode") ?? pick(source, "session_activation_mode"), ACTIVATION_MODES, "opt_in"),
    defaultExecutor: (text(raw, "default_executor") || text(source, "default_executor") || "dsh").toLowerCase(),
    disabledExecutors: normalizeDisabledExecutors(pick(raw, "disabled_executors") ?? pick(source, "disabled_executors")) ?? [],
    language: oneOf(raw.language, LANGUAGES, "auto"),
    sidebarTitleStatus: bool(pick(raw, "sidebar_title_status") ?? pick(source, "sidebar_title_status"), true),
    envOverrides: readEnvOverrides(source, raw),
  };
}

/** Normalize a settings patch into the lean 5-key `CockpitUiSettings` shape. */
export function normalizeSettingsPatch(value: unknown): Partial<CockpitUiSettings> {
  const raw = rec(value);
  const out: Partial<CockpitUiSettings> = {};
  const mode = oneOfNull(pick(raw, "session_activation_mode"), ACTIVATION_MODES);
  if (mode) out.sessionActivationMode = mode;
  const executor = text(raw, "default_executor");
  if (executor) out.defaultExecutor = executor.toLowerCase();
  const disabled = normalizeDisabledExecutors(pick(raw, "disabled_executors"));
  if (disabled !== null) out.disabledExecutors = disabled;
  const language = oneOfNull(raw.language, LANGUAGES);
  if (language) out.language = language;
  const sidebar = pick(raw, "sidebar_title_status");
  if (typeof sidebar === "boolean") out.sidebarTitleStatus = sidebar;
  return out;
}

/**
 * Read top-level brain signal. Main-brain active and delegated subagents stay
 * strictly separate so active subagents never report "Main Brain working".
 */
export function normalizeBrain(
  source: Json,
  fallback: {
    lifecycle: CockpitLifecycle;
    activeSubagents: number;
    usedPct: number;
    warnPct: number;
    ttlRisk: boolean;
    pendingCount: number;
    attentionOpenCount: number;
  },
): CockpitBrain {
  const raw = rec(pick(source, "brain", "brain_state"));
  const explicit = oneOfNull(raw.state, BRAIN_STATES);
  const rawActive = pick(raw, "brain_active");
  const brainActive = rawActive !== undefined ? bool(rawActive) : fallback.lifecycle === "running";
  const activeSubagents = Math.max(0, getNum(raw, "active_subagents") ?? fallback.activeSubagents);
  const subagentActive = !brainActive && activeSubagents > 0;
  const derived: CockpitBrainState = brainActive ? "working" : fallback.usedPct >= fallback.warnPct ? "warning" : "idle";
  const state: CockpitBrainState =
    explicit === "error" || explicit === "warning" ? explicit : brainActive ? "working" : explicit === "idle" ? "idle" : derived;
  const cacheTtlAlert = getBool(raw, "cache_ttl_alert", fallback.ttlRisk);
  const h = rec(pick(raw, "health_summary"));
  return {
    state,
    brain_active: brainActive, brainActive,
    subagent_active: subagentActive, subagentActive,
    active_subagents: activeSubagents, activeSubagents,
    source: text(raw, "source") || (brainActive ? "brain_active" : subagentActive ? "subagents" : "idle"),
    reason: text(raw, "reason") || null,
    cache_ttl_alert: cacheTtlAlert,
    health_summary: {
      context_used_pct: getNum(h, "context_used_pct") ?? fallback.usedPct,
      context_warn_pct: getNum(h, "context_warn_pct") ?? fallback.warnPct,
      context_critical_pct: getNum(h, "context_critical_pct") ?? fallback.warnPct,
      cache_ttl_alert: cacheTtlAlert,
      cache_ttl_warning_enabled: getBool(h, "cache_ttl_warning_enabled", true),
      active_subagents: getNum(h, "active_subagents") ?? activeSubagents,
      attention_open_count: getNum(h, "attention_open_count") ?? fallback.attentionOpenCount,
      pending_completions_count: getNum(h, "pending_completions_count") ?? fallback.pendingCount,
    },
  };
}

export function normalizeExecutorStatuses(value: unknown, defaultExecutor: string): CockpitExecutorStatus[] {
  const fallback = defaultExecutor || "dsh";
  const list = arr(value);
  const hasExplicitDefault = list.some((entry) => bool(pick(rec(entry), "is_default", "default")));
  return mapList(list, (entry): CockpitExecutorStatus | null => {
    const exec = rec(entry);
    const name = text(exec, "name", "executor", "id").toLowerCase();
    if (!name) return null;
    const readiness = oneOfNull(exec.readiness, READINESS_VALUES) ?? undefined;
    const rawReason = exec.readiness_reason !== undefined ? exec.readiness_reason : exec.readinessReason;
    const readinessReason: ExecutorReadinessReason | null | undefined =
      rawReason === null ? null : (oneOfNull(rawReason, READINESS_REASONS) ?? undefined);
    const rawNativeOpen = pick(exec, "native_open_supported");
    return {
      name,
      available: bool(pick(exec, "available", "ok", "found")),
      path: text(exec, "path", "bin", "binary"),
      version: text(exec, "version", "ver"),
      isDefault: bool(pick(exec, "is_default", "default")) || (!hasExplicitDefault && name === fallback),
      ...(readiness !== undefined ? { readiness } : {}),
      ...(readinessReason !== undefined ? { readinessReason } : {}),
      ...(typeof rawNativeOpen === "boolean" ? { nativeOpenSupported: rawNativeOpen } : {}),
    };
  });
}
