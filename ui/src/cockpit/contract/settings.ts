/**
 * Unified settings, env overrides, brain priority, host capabilities and executor probes.
 */

import { camelObj, num, obj, str, type Dict } from "./lifecycle";
import type {
  CockpitBrain, CockpitBrainState, CockpitContext, CockpitEnvOverrides, CockpitExecutorStatus,
  CockpitHostCapabilities, CockpitLifecycle, CockpitUiSettings, ExecutorName,
} from "./types";

const CANONICAL_EXECUTORS: readonly ExecutorName[] = ["dsh", "claude", "codex", "agy"];
const isMode = (v: unknown): v is "opt_in" | "always_on" => v === "opt_in" || v === "always_on";
const isLang = (v: unknown): v is "auto" | "zh" | "en" => v === "auto" || v === "zh" || v === "en";
const isBrainState = (v: unknown): v is CockpitBrainState =>
  v === "idle" || v === "working" || v === "warning" || v === "error";

const AGY_HOST_CAPABILITIES: CockpitHostCapabilities = {
  supportsSidecar: true,
  supportsNativeWake: true,
  supportsContextTelemetry: true,
  supportsSidebarTitle: true,
  supportsHookInjection: true,
};

const CODEX_HOST_CAPABILITIES: CockpitHostCapabilities = {
  supportsSidecar: false,
  supportsNativeWake: false,
  supportsContextTelemetry: true,
  supportsSidebarTitle: false,
  supportsHookInjection: false,
};

const GENERIC_HOST_CAPABILITIES: CockpitHostCapabilities = {
  supportsSidecar: false,
  supportsNativeWake: false,
  supportsContextTelemetry: false,
  supportsSidebarTitle: false,
  supportsHookInjection: false,
};

export function normalizeHostId(hostId?: string | null): string {
  const key = (hostId ?? "").trim().toLowerCase();
  if (!key) return "";
  if (key === "agy" || key === "antigravity") return "agy";
  if (key === "codex" || key === "openai") return "codex";
  return key;
}

export function resolveHostId(
  source?:
    | string
    | { hostId?: string; hostAdapter?: string; brain?: { provider?: string } }
    | null,
): string {
  if (typeof source === "string") {
    return normalizeHostId(source) || "agy";
  }
  const explicit = normalizeHostId(
    source?.hostId || source?.hostAdapter || source?.brain?.provider,
  );
  return explicit || "agy";
}

export const resolveHostCapabilities = (
  caps?: Partial<CockpitHostCapabilities> | null,
  hostId?: string | null,
): CockpitHostCapabilities => {
  const normalized = normalizeHostId(hostId);
  const defaults =
    !normalized || normalized === "agy"
      ? AGY_HOST_CAPABILITIES
      : normalized === "codex"
        ? CODEX_HOST_CAPABILITIES
        : GENERIC_HOST_CAPABILITIES;
  return {
    supportsSidecar: caps?.supportsSidecar ?? defaults.supportsSidecar,
    supportsNativeWake: caps?.supportsNativeWake ?? defaults.supportsNativeWake,
    supportsContextTelemetry:
      caps?.supportsContextTelemetry ?? defaults.supportsContextTelemetry,
    supportsSidebarTitle:
      caps?.supportsSidebarTitle ?? defaults.supportsSidebarTitle,
    supportsHookInjection:
      caps?.supportsHookInjection ?? defaults.supportsHookInjection,
  };
};

export function normalizeHostCapabilities(
  value: unknown,
  hostId?: string | null,
): CockpitHostCapabilities | undefined {
  const raw = camelObj<CockpitHostCapabilities>(value);
  return Object.keys(raw).length === 0
    ? undefined
    : resolveHostCapabilities(raw, hostId);
}

export function reloadRequiredKey(
  hostId?: string | null,
  supportsSidecar = true,
): string {
  if (normalizeHostId(hostId) === "codex") return "update.reloadRequiredCodex";
  return supportsSidecar ? "update.reloadRequired" : "update.reloadRequiredBrowser";
}

export function upgradeSuccessToastKey(
  hostId?: string | null,
  supportsSidecar = true,
): string {
  if (normalizeHostId(hostId) === "codex") return "update.upgradeSuccessToastCodex";
  return supportsSidecar
    ? "update.upgradeSuccessToast"
    : "update.upgradeSuccessToastBrowser";
}

export function sessionPausedToastKey(hostId?: string | null): string {
  const normalized = normalizeHostId(hostId);
  if (normalized === "codex") return "session.mode.pausedToastCodex";
  if (!normalized || normalized === "agy") return "session.mode.pausedToast";
  return "session.mode.pausedToastGeneric";
}

export function sessionActiveHintKey(hostId?: string | null): string {
  const normalized = normalizeHostId(hostId);
  if (normalized === "codex") return "session.mode.activeHintCodex";
  if (!normalized || normalized === "agy") return "session.mode.activeHint";
  return "session.mode.activeHintGeneric";
}

export function appearanceAutoKey(hostId?: string | null): string {
  const normalized = normalizeHostId(hostId);
  if (normalized === "codex") return "settings.appearance.autoCodex";
  if (!normalized || normalized === "agy") return "settings.appearance.auto";
  return "settings.appearance.autoGeneric";
}

export function normalizeDisabledExecutors(value: unknown): ExecutorName[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set(value.map((item) => str(item).toLowerCase()));
  return CANONICAL_EXECUTORS.filter((name) => seen.has(name));
}

function readEnvOverrides(source: Dict, settings: Dict): CockpitEnvOverrides {
  const raw = camelObj<CockpitEnvOverrides>(settings.env_overrides ?? settings.envOverrides);
  const v = Object.keys(raw).length > 0 ? raw : camelObj<CockpitEnvOverrides>(source.env_overrides ?? source.envOverrides);
  const out: CockpitEnvOverrides = {};
  if (str(v.defaultExecutor)) out.defaultExecutor = str(v.defaultExecutor);
  if (str(v.sidebarTitleStatus)) out.sidebarTitleStatus = str(v.sidebarTitleStatus);
  if (str(v.sessionActivationMode)) out.sessionActivationMode = str(v.sessionActivationMode);
  return out;
}

export function normalizeSettings(source: Dict, _context?: CockpitContext): CockpitUiSettings {
  const raw = obj(source.settings);
  const s = camelObj<CockpitUiSettings>({ ...source, ...raw });
  return {
    sessionActivationMode: isMode(s.sessionActivationMode) ? s.sessionActivationMode : "opt_in",
    defaultExecutor: (str(s.defaultExecutor) || "dsh").toLowerCase(),
    disabledExecutors: normalizeDisabledExecutors(s.disabledExecutors) ?? [],
    language: isLang(s.language) ? s.language : "auto",
    sidebarTitleStatus: typeof s.sidebarTitleStatus === "boolean" ? s.sidebarTitleStatus : true,
    envOverrides: readEnvOverrides(source, raw),
  };
}

/** Normalize a settings patch into the lean 5-key `CockpitUiSettings` shape. */
export function normalizeSettingsPatch(value: unknown): Partial<CockpitUiSettings> {
  const s = camelObj<CockpitUiSettings>(value);
  const out: Partial<CockpitUiSettings> = {};
  if (isMode(s.sessionActivationMode)) out.sessionActivationMode = s.sessionActivationMode;
  if (str(s.defaultExecutor)) out.defaultExecutor = str(s.defaultExecutor).toLowerCase();
  const disabled = normalizeDisabledExecutors(s.disabledExecutors);
  if (disabled !== null) out.disabledExecutors = disabled;
  if (isLang(s.language)) out.language = s.language;
  if (typeof s.sidebarTitleStatus === "boolean") out.sidebarTitleStatus = s.sidebarTitleStatus;
  return out;
}

/**
 * Read top-level brain signal. Main-brain active and delegated subagents stay
 * strictly separate so active subagents never report "Main Brain working".
 */
export function normalizeBrain(
  source: Dict,
  fallback: {
    lifecycle: CockpitLifecycle; activeSubagents: number; usedPct: number; warnPct: number;
    criticalPct?: number; ttlRisk: boolean; pendingCount: number; attentionOpenCount: number;
  },
): CockpitBrain {
  const raw = obj(source.brain ?? source.brain_state);
  const explicit = isBrainState(raw.state) ? raw.state : null;
  const rawActive = raw.brain_active ?? raw.brainActive;
  const brainActive = typeof rawActive === "boolean" ? rawActive : fallback.lifecycle === "running";
  const activeSubagents = Math.max(0, num(raw.active_subagents ?? raw.activeSubagents) ?? fallback.activeSubagents);
  const subagentActive = !brainActive && activeSubagents > 0;
  const derived: CockpitBrainState = brainActive ? "working" : fallback.usedPct >= fallback.warnPct ? "warning" : "idle";
  const state: CockpitBrainState =
    explicit === "error" || explicit === "warning" ? explicit : brainActive ? "working" : explicit === "idle" ? "idle" : derived;
  const cacheTtlAlert = typeof raw.cache_ttl_alert === "boolean" ? raw.cache_ttl_alert : fallback.ttlRisk;
  const provider =
    str(raw.provider ?? source.host_id ?? source.hostId ?? source.host_adapter ?? source.hostAdapter) || undefined;
  const h = obj(raw.health_summary);
  return {
    state, brain_active: brainActive, brainActive, subagent_active: subagentActive, subagentActive,
    active_subagents: activeSubagents, activeSubagents,
    source: str(raw.source) || (brainActive ? "brain_active" : subagentActive ? "subagents" : "idle"),
    reason: str(raw.reason) || null,
    ...(provider ? { provider } : {}),
    cache_ttl_alert: cacheTtlAlert,
    health_summary: {
      context_used_pct: num(h.context_used_pct) ?? fallback.usedPct,
      context_warn_pct: num(h.context_warn_pct) ?? fallback.warnPct,
      context_critical_pct: num(h.context_critical_pct) ?? fallback.criticalPct ?? fallback.warnPct,
      cache_ttl_alert: cacheTtlAlert,
      cache_ttl_warning_enabled: typeof h.cache_ttl_warning_enabled === "boolean" ? h.cache_ttl_warning_enabled : true,
      active_subagents: num(h.active_subagents) ?? activeSubagents,
      attention_open_count: num(h.attention_open_count) ?? fallback.attentionOpenCount,
      pending_completions_count: num(h.pending_completions_count) ?? fallback.pendingCount,
    },
  };
}

export function normalizeExecutorStatuses(value: unknown, defaultExecutor: string): CockpitExecutorStatus[] {
  if (!Array.isArray(value)) return [];
  const fallback = defaultExecutor || "dsh";
  const items = value.map((entry) => camelObj<CockpitExecutorStatus & { executor?: string; id?: string }>(entry));
  const hasDefault = items.some((e) => e.isDefault === true);
  return items
    .filter((e) => str(e.name ?? e.executor ?? e.id))
    .map((e) => {
      const name = str(e.name ?? e.executor ?? e.id).toLowerCase();
      return {
        name, available: e.available === true, path: str(e.path), version: str(e.version),
        isDefault: e.isDefault === true || (!hasDefault && name === fallback),
        ...(e.readiness === "ready" || e.readiness === "needs_setup" ? { readiness: e.readiness } : {}),
        ...(e.readinessReason === null || e.readinessReason === "desktop_account_only" || e.readinessReason === "missing_api_key" || e.readinessReason === "auth_expired"
          ? { readinessReason: e.readinessReason } : {}),
        ...(typeof e.nativeOpenSupported === "boolean" ? { nativeOpenSupported: e.nativeOpenSupported } : {}),
      };
    });
}
