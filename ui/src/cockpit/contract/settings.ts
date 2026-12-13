/**
 * Unified settings, env overrides, brain priority and executor probes.
 *
 * Env-locked overrides surface so the UI can disable a control instead of
 * silently ignoring a click.
 */

import { arr, bool, clamp, clampContextThresholds, firstText, normalizeGranularity, num, pick, rec, str } from "./schemas";
import type { Json } from "./schemas";
import type { CockpitBrain, CockpitBrainHealthSummary, CockpitBrainState, CockpitContext, CockpitEnvOverrides, CockpitExecutorStatus, CockpitLifecycle, CockpitUiSettings } from "./types";

type DshEffort = "inherit" | "low" | "high" | "max";

function normalizeDshEffort(value: unknown): DshEffort | null {
  const text = str(value).toLowerCase();
  return text === "inherit" || text === "low" || text === "high" || text === "max"
    ? text
    : null;
}

export function readEnvOverrides(source: Json, settings: Json): CockpitEnvOverrides {
  const raw = rec(pick(settings, "env_overrides", "envOverrides"));
  const fallback = rec(pick(source, "env_overrides", "envOverrides"));
  const value = Object.keys(raw).length > 0 ? raw : fallback;
  const granularity = firstText(
    pick(value, "delegation_granularity", "delegationGranularity"),
  );
  const executor = firstText(pick(value, "default_executor", "defaultExecutor"));
  const strictDelegate = firstText(
    pick(value, "strict_delegate", "strictDelegate"),
  );
  const pollGuard = firstText(
    pick(value, "poll_guard_enabled", "pollGuardEnabled"),
  );
  const sidebar = firstText(
    pick(value, "sidebar_title_status", "sidebarTitleStatus"),
  );
  const dshEffort = firstText(
    pick(value, "dsh_reasoning_effort", "dshReasoningEffort"),
  );
  const dshExplorerEffort = firstText(
    pick(value, "dsh_explorer_reasoning_effort", "dshExplorerReasoningEffort"),
  );
  const autoOpenPanel = firstText(
    pick(value, "auto_open_panel", "autoOpenPanel"),
  );
  const sessionActivationMode = firstText(
    pick(value, "session_activation_mode", "sessionActivationMode"),
  );
  return {
    ...(granularity ? { delegationGranularity: granularity } : {}),
    ...(executor ? { defaultExecutor: executor } : {}),
    ...(strictDelegate ? { strictDelegate } : {}),
    ...(pollGuard ? { pollGuardEnabled: pollGuard } : {}),
    ...(sidebar ? { sidebarTitleStatus: sidebar } : {}),
    ...(dshEffort ? { dshReasoningEffort: dshEffort } : {}),
    ...(dshExplorerEffort
      ? { dshExplorerReasoningEffort: dshExplorerEffort }
      : {}),
    ...(autoOpenPanel ? { autoOpenPanel } : {}),
    ...(sessionActivationMode ? { sessionActivationMode } : {}),
  };
}

export function normalizeSettings(source: Json, context: CockpitContext): CockpitUiSettings {
  const raw = rec(pick(source, "settings"));
  const warnRaw = num(pick(raw, "context_warn_pct", "contextWarnPct")) ?? context.warnPct;
  const warnPct = clamp(warnRaw > 0 && warnRaw <= 1 ? warnRaw * 100 : warnRaw, 30, 90);
  const criticalRaw = num(pick(raw, "context_critical_pct", "contextCriticalPct")) ?? context.criticalPct;
  const thresholds = clampContextThresholds(
    warnPct,
    criticalRaw > 0 && criticalRaw <= 1 ? criticalRaw * 100 : criticalRaw,
  );
  const ttlMinutesRaw = num(pick(raw, "ttl_warning_minutes", "ttlWarningMinutes")) ?? 5;
  const languageRaw = str(pick(raw, "language")).toLowerCase();
  const themeRaw = str(pick(raw, "theme")).toLowerCase();
  return {
    delegationGranularity: normalizeGranularity(
      pick(raw, "delegation_granularity", "delegationGranularity") ??
        pick(source, "delegation_granularity", "delegationGranularity", "granularity"),
    ),
    defaultExecutor:
      firstText(pick(raw, "default_executor", "defaultExecutor"), pick(source, "default_executor", "defaultExecutor"), "dsh").toLowerCase(),
    strictDelegate: raw.strict_delegate === undefined ? true : bool(pick(raw, "strict_delegate", "strictDelegate"), true),
    pollGuardEnabled: raw.poll_guard_enabled === undefined ? true : bool(pick(raw, "poll_guard_enabled", "pollGuardEnabled"), true),
    contextWarnPct: Math.round(thresholds.warn),
    contextCriticalPct: Math.round(thresholds.critical),
    ttlWarningEnabled: raw.ttl_warning_enabled === undefined ? true : bool(pick(raw, "ttl_warning_enabled", "ttlWarningEnabled")),
    ttlWarningMinutes: Math.round(clamp(ttlMinutesRaw, 1, 30)),
    language: languageRaw === "zh" || languageRaw === "en" ? languageRaw : "auto",
    theme: themeRaw === "light" || themeRaw === "dark" ? themeRaw : "auto",
    developerToolsEnabled:
      raw.developer_tools_enabled === undefined
        ? bool(pick(source, "developer_tools_enabled", "developerToolsEnabled"))
        : bool(pick(raw, "developer_tools_enabled", "developerToolsEnabled")),
    sidebarTitleStatus:
      raw.sidebar_title_status === undefined
        ? bool(
            pick(
              source,
              "sidebar_title_status",
              "sidebarTitleStatus",
            ),
            true,
          )
        : bool(
            pick(raw, "sidebar_title_status", "sidebarTitleStatus"),
            true,
          ),
    interjectedWakeMode:
      str(pick(raw, "interjected_wake_mode", "interjectedWakeMode")).toLowerCase() === "manual"
        ? "manual"
        : "auto_after_grace",
    interjectedWakeGraceSec: Math.round(
      clamp(
        num(pick(raw, "interjected_wake_grace_sec", "interjectedWakeGraceSec")) ?? 15,
        0,
        300,
      ),
    ),
    dshReasoningEffort:
      normalizeDshEffort(
        pick(raw, "dsh_reasoning_effort", "dshReasoningEffort"),
      ) ?? "inherit",
    dshExplorerReasoningEffort:
      normalizeDshEffort(
        pick(
          raw,
          "dsh_explorer_reasoning_effort",
          "dshExplorerReasoningEffort",
        ),
      ) ?? "inherit",
    autoOpenPanel:
      raw.auto_open_panel === undefined
        ? bool(pick(source, "auto_open_panel", "autoOpenPanel"), true)
        : bool(pick(raw, "auto_open_panel", "autoOpenPanel"), true),
    sessionActivationMode:
      str(
        pick(
          raw,
          "session_activation_mode",
          "sessionActivationMode",
        ) ??
          pick(source, "session_activation_mode", "sessionActivationMode"),
      ).toLowerCase() === "always_on"
        ? "always_on"
        : "opt_in",
    envOverrides: readEnvOverrides(source, raw),
  };
}

/**
 * Normalize an arbitrary settings response (snake_case or camelCase) into the
 * cockpit's `CockpitUiSettings` shape. Unknown/raw keys are dropped so a bridge
 * or reset response can never pollute the strongly-typed UI settings object.
 */
export function normalizeSettingsPatch(value: unknown): Partial<CockpitUiSettings> {
  const raw = rec(value);
  const out: Partial<CockpitUiSettings> = {};
  const granularity = str(pick(raw, "delegation_granularity", "delegationGranularity"));
  if (granularity === "coarse" || granularity === "balanced" || granularity === "fine") {
    out.delegationGranularity = granularity;
  }
  const executor = firstText(pick(raw, "default_executor", "defaultExecutor"));
  if (executor) out.defaultExecutor = executor.toLowerCase();
  const strict = pick(raw, "strict_delegate", "strictDelegate");
  if (typeof strict === "boolean") out.strictDelegate = strict;
  const pollGuard = pick(raw, "poll_guard_enabled", "pollGuardEnabled");
  if (typeof pollGuard === "boolean") out.pollGuardEnabled = pollGuard;
  const warn = num(pick(raw, "context_warn_pct", "contextWarnPct"));
  if (warn !== null) out.contextWarnPct = Math.round(warn);
  const critical = num(pick(raw, "context_critical_pct", "contextCriticalPct"));
  if (critical !== null) out.contextCriticalPct = Math.round(critical);
  const ttlEnabled = pick(raw, "ttl_warning_enabled", "ttlWarningEnabled");
  if (typeof ttlEnabled === "boolean") out.ttlWarningEnabled = ttlEnabled;
  const ttlMinutes = num(pick(raw, "ttl_warning_minutes", "ttlWarningMinutes"));
  if (ttlMinutes !== null) out.ttlWarningMinutes = Math.round(ttlMinutes);
  const language = str(pick(raw, "language"));
  if (language === "auto" || language === "zh" || language === "en") out.language = language;
  const developer = pick(raw, "developer_tools_enabled", "developerToolsEnabled");
  if (typeof developer === "boolean") out.developerToolsEnabled = developer;
  const sidebar = pick(raw, "sidebar_title_status", "sidebarTitleStatus");
  if (typeof sidebar === "boolean") out.sidebarTitleStatus = sidebar;
  const interjectedMode = str(
    pick(raw, "interjected_wake_mode", "interjectedWakeMode"),
  ).toLowerCase();
  if (interjectedMode === "manual" || interjectedMode === "auto_after_grace") {
    out.interjectedWakeMode = interjectedMode;
  }
  const interjectedGrace = num(
    pick(raw, "interjected_wake_grace_sec", "interjectedWakeGraceSec"),
  );
  if (interjectedGrace !== null) {
    out.interjectedWakeGraceSec = Math.round(clamp(interjectedGrace, 0, 300));
  }
  const theme = str(pick(raw, "theme"));
  if (theme === "auto" || theme === "light" || theme === "dark") out.theme = theme;
  const dshEffort = normalizeDshEffort(
    pick(raw, "dsh_reasoning_effort", "dshReasoningEffort"),
  );
  if (dshEffort) out.dshReasoningEffort = dshEffort;
  const dshExplorerEffort = normalizeDshEffort(
    pick(raw, "dsh_explorer_reasoning_effort", "dshExplorerReasoningEffort"),
  );
  if (dshExplorerEffort) out.dshExplorerReasoningEffort = dshExplorerEffort;
  const autoOpenPanel = pick(raw, "auto_open_panel", "autoOpenPanel");
  if (typeof autoOpenPanel === "boolean") out.autoOpenPanel = autoOpenPanel;
  const sessionActivationMode = str(
    pick(raw, "session_activation_mode", "sessionActivationMode"),
  ).toLowerCase();
  if (sessionActivationMode === "opt_in" || sessionActivationMode === "always_on") {
    out.sessionActivationMode = sessionActivationMode;
  }
  return out;
}

export const BRAIN_STATES = new Set<CockpitBrainState>(["idle", "working", "warning", "error"]);

/**
 * Read the top-level brain signal. When a host omits it, derive the signal from
 * the same inputs the backend uses so the orb never sticks on a stale
 * hardcoded palette.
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
  const raw = rec(pick(source, "brain", "brain_state", "brainState"));
  const rawState = str(pick(raw, "state")).toLowerCase();
  const explicit = BRAIN_STATES.has(rawState as CockpitBrainState) ? (rawState as CockpitBrainState) : null;
  const brainActive = raw.brain_active !== undefined
    ? bool(pick(raw, "brain_active", "brainActive"))
    : fallback.lifecycle === "running";
  const activeSubagents = Math.max(
    0,
    num(pick(raw, "active_subagents", "activeSubagents")) ?? fallback.activeSubagents,
  );
  // Main-brain active and delegated work are deliberately separate. Active
  // subagents must NEVER make the orb claim "主脑 · 工作中"; they surface as the
  // distinct idle-with-delegated-work state instead.
  const subagentActive = !brainActive && activeSubagents > 0;
  const derived: CockpitBrainState =
    brainActive
      ? "working"
      : fallback.usedPct >= fallback.warnPct
        ? "warning"
        : "idle";
  const state: CockpitBrainState =
    explicit === "error" || explicit === "warning"
      ? explicit
      : brainActive
        ? "working"
        : explicit === "idle"
          ? "idle"
          : derived;
  const cacheTtlAlert =
    pick(raw, "cache_ttl_alert", "cacheTtlAlert") === undefined
      ? fallback.ttlRisk
      : bool(pick(raw, "cache_ttl_alert", "cacheTtlAlert"));
  const healthRaw = rec(pick(raw, "health_summary", "healthSummary"));
  const health_summary: CockpitBrainHealthSummary = {
    context_used_pct:
      num(pick(healthRaw, "context_used_pct", "contextUsedPct")) ?? fallback.usedPct,
    context_warn_pct:
      num(pick(healthRaw, "context_warn_pct", "contextWarnPct")) ?? fallback.warnPct,
    context_critical_pct:
      num(pick(healthRaw, "context_critical_pct", "contextCriticalPct")) ?? fallback.warnPct,
    cache_ttl_alert: cacheTtlAlert,
    cache_ttl_warning_enabled:
      pick(healthRaw, "cache_ttl_warning_enabled", "cacheTtlWarningEnabled") === undefined
        ? true
        : bool(pick(healthRaw, "cache_ttl_warning_enabled", "cacheTtlWarningEnabled")),
    active_subagents:
      num(pick(healthRaw, "active_subagents", "activeSubagents")) ?? activeSubagents,
    attention_open_count:
      num(pick(healthRaw, "attention_open_count", "attentionOpenCount")) ?? fallback.attentionOpenCount,
    pending_completions_count:
      num(pick(healthRaw, "pending_completions_count", "pendingCompletionsCount")) ?? fallback.pendingCount,
  };
  return {
    state,
    brain_active: brainActive,
    brainActive,
    subagent_active: subagentActive,
    subagentActive,
    active_subagents: activeSubagents,
    activeSubagents,
    source: firstText(pick(raw, "source"), brainActive ? "brain_active" : subagentActive ? "subagents" : "idle"),
    reason: firstText(pick(raw, "reason")) || null,
    cache_ttl_alert: cacheTtlAlert,
    health_summary,
  };
}

export function normalizeExecutorStatuses(value: unknown, defaultExecutor: string): CockpitExecutorStatus[] {
  const fallback = defaultExecutor || "dsh";
  return arr(value)
    .map((entry): CockpitExecutorStatus | null => {
      const executor = rec(entry);
      const name = firstText(pick(executor, "name", "executor", "id")).toLowerCase();
      if (!name) return null;
      return {
        name,
        available: bool(pick(executor, "available", "ok", "found")),
        path: firstText(pick(executor, "path", "bin", "binary")),
        version: firstText(pick(executor, "version", "ver")),
        isDefault:
          bool(pick(executor, "is_default", "isDefault", "default")) ||
          (name === fallback && !arr(value).some((candidate) => bool(pick(rec(candidate), "is_default", "isDefault", "default")))),
      };
    })
    .filter((executor): executor is CockpitExecutorStatus => executor !== null);
}
