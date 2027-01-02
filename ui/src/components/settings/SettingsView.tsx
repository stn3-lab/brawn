/** @jsxImportSource preact */
/**
 * Pure Preact full-panel slide-over Settings view.
 *
 * Manages optimistic settings mutations, out-of-order save protection, rollback
 * on rejection, two-step in-DOM reset confirmation, diagnostics/logs/cleanup,
 * executor re-probing, and live language reactivity directly via Preact hooks.
 */

import type { VNode } from "preact";
import { useCallback, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
  onLanguageChange,
  setLanguage,
  storeLanguage,
  t,
  type UiLanguage,
} from "../../i18n";
import {
  formatSanitizedDiagnostics,
  normalizeSettingsPatch,
  type CockpitState,
  type CockpitUiSettings,
  type ExecutorName,
} from "../../cockpit/cockpitContract";
import { getUiBuildInfo } from "../../cockpit/buildInfo";
import { copyText } from "../../cockpit/httpClient";
import {
  guardSettingsSnapshot,
  SETTINGS_OPTIMISTIC_HOLD_MS,
  SETTINGS_PATCH_TO_FIELD,
  settingsLanguage,
  type SettingsViewOptions,
} from "../../cockpit/settings/markup";
import { SettingsPanel } from "./SettingsPanel";
import { formatBytes } from "./shared";

export {
  appearanceAutoLabel,
  guardSettingsSnapshot,
  SETTINGS_GROUP_KEYS,
  SETTINGS_OPTIMISTIC_HOLD_MS,
  SETTINGS_PATCH_TO_FIELD,
  SETTINGS_SECTION_KEYS,
  settingsLanguage,
  themeLabel,
  type OptimisticSettings,
  type SettingsGroupKey,
  type SettingsViewHost,
  type SettingsViewOptions,
} from "../../cockpit/settings/markup";
export type { EnvironmentCardState } from "./shared";

const RESET_CONFIRM_TIMEOUT_MS = 5000;

function normalizeUiLanguage(value: unknown): UiLanguage | null {
  return value === "auto" || value === "zh" || value === "en" ? value : null;
}

/**
 * Shared optimistic-settings guard so parent poll updates (`CockpitView`) never
 * clobber in-flight or recently-saved controls before the backend echoes them.
 */
export class SettingsGuard {
  mutating = 0;
  mutationSequence = 0;
  readonly fieldGeneration = new Map<keyof CockpitUiSettings, number>();
  readonly optimistic = new Map<
    keyof CockpitUiSettings,
    { value: unknown; at: number }
  >();

  /** Merge guarded settings into an incoming poll and prune echoed/expired entries. */
  guardState(state: CockpitState | null): CockpitState | null {
    if (!state) return state;
    const now = Date.now();
    const guarded = guardSettingsSnapshot(
      state.settings,
      this.optimistic,
      now,
      SETTINGS_OPTIMISTIC_HOLD_MS,
      this.mutating > 0,
    );
    for (const [field, entry] of this.optimistic) {
      const echoed =
        JSON.stringify(state.settings[field]) === JSON.stringify(entry.value);
      const expired =
        this.mutating === 0 && now - entry.at >= SETTINGS_OPTIMISTIC_HOLD_MS;
      if (echoed || expired) this.optimistic.delete(field);
    }
    return guarded === state.settings ? state : { ...state, settings: guarded };
  }

  /** Overlay active optimistic entries without pruning (for local repaints). */
  applyOnly(state: CockpitState | null): CockpitState | null {
    if (!state || this.optimistic.size === 0) return state;
    const guarded = guardSettingsSnapshot(
      state.settings,
      this.optimistic,
      Date.now(),
      SETTINGS_OPTIMISTIC_HOLD_MS,
      this.mutating > 0,
    );
    return guarded === state.settings ? state : { ...state, settings: guarded };
  }
}

export interface SettingsViewProps extends SettingsViewOptions {
  state: CockpitState | null;
  open?: boolean;
  guard?: SettingsGuard;
  onOptimisticUpdate?: () => void;
}

export function SettingsView({
  state,
  open = true,
  guard: externalGuard,
  onOptimisticUpdate,
  uiBuildInfo: uiBuildInfoProp,
  updateSettings,
  resetSettings,
  probeExecutors,
  openExecutorLogin,
  cleanupStorage,
  fetchDiagnostics,
  openLogs,
  checkUpdate,
  selfUpgrade,
  notify,
  onBack,
  onSettingChange,
}: SettingsViewProps): VNode | null {
  const internalGuardRef = useRef<SettingsGuard | null>(null);
  if (!externalGuard && !internalGuardRef.current) {
    internalGuardRef.current = new SettingsGuard();
  }
  const guard = externalGuard ?? internalGuardRef.current!;

  const uiBuildInfo =
    uiBuildInfoProp !== undefined ? uiBuildInfoProp : getUiBuildInfo();

  const panelRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const lastPropStateRef = useRef<CockpitState | null>(null);
  const localOverrideRef = useRef<CockpitState | null>(null);
  const prevOpenRef = useRef(false);

  const [, setRev] = useState(0);
  const [errorMessage, setErrorMessage] = useState("");
  const [resetConfirming, setResetConfirming] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [openLogsBusy, setOpenLogsBusy] = useState(false);
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupMessage, setCleanupMessage] = useState("");
  const [updateCheckBusy, setUpdateCheckBusy] = useState(false);
  const [upgradeBusy, setUpgradeBusy] = useState(false);
  const [upgradedVersion, setUpgradedVersion] = useState("");
  const [probing, setProbing] = useState(false);
  const [loginBusyExecutor, setLoginBusyExecutor] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const bump = useCallback(() => {
    if (mountedRef.current) setRev((n) => n + 1);
  }, []);

  // Reconcile incoming poll snapshots synchronously so first render is accurate.
  if (state !== lastPropStateRef.current) {
    lastPropStateRef.current = state;
    if (!externalGuard) {
      guard.guardState(state);
    }
    localOverrideRef.current = null;
  }

  const baseState = localOverrideRef.current ?? state;
  const displayState = guard.applyOnly(baseState);
  const displayStateRef = useRef<CockpitState | null>(displayState);
  displayStateRef.current = displayState;

  const restoreReturnFocus = useCallback(() => {
    const prev = returnFocusRef.current;
    returnFocusRef.current = null;
    if (prev && prev.isConnected) {
      prev.focus({ preventScroll: true });
    }
  }, []);

  useLayoutEffect(() => {
    mountedRef.current = true;
    const unsubscribe = onLanguageChange(() => {
      if (mountedRef.current) setRev((n) => n + 1);
    });
    return () => {
      mountedRef.current = false;
      unsubscribe();
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = undefined;
      }
      restoreReturnFocus();
    };
  }, [restoreReturnFocus]);

  // Capture opener focus & move focus to Back when opening; restore focus & disarm reset on close.
  useLayoutEffect(() => {
    if (open && !prevOpenRef.current) {
      const doc =
        panelRef.current?.ownerDocument ??
        (typeof document !== "undefined" ? document : null);
      const htmlElCtor =
        doc?.defaultView?.HTMLElement ??
        (typeof HTMLElement !== "undefined" ? HTMLElement : undefined);
      const active = doc?.activeElement ?? null;
      if (
        active &&
        typeof htmlElCtor === "function" &&
        active instanceof htmlElCtor &&
        !panelRef.current?.contains(active)
      ) {
        returnFocusRef.current = active;
      } else {
        returnFocusRef.current = null;
      }
      panelRef.current
        ?.querySelector<HTMLElement>("[data-settings-back]")
        ?.focus({ preventScroll: true });
    } else if (!open && prevOpenRef.current) {
      setResetConfirming(false);
      restoreReturnFocus();
    }
    prevOpenRef.current = open;
  }, [open, restoreReturnFocus]);

  // Unified 5000ms destructive arm-confirm timeout + Escape cancel.
  useLayoutEffect(() => {
    if (!open || !resetConfirming) return;
    const timer = setTimeout(() => {
      if (mountedRef.current) setResetConfirming(false);
    }, RESET_CONFIRM_TIMEOUT_MS);
    const doc =
      panelRef.current?.ownerDocument ??
      (typeof document !== "undefined" ? document : null);
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        if (mountedRef.current) setResetConfirming(false);
      }
    };
    doc?.addEventListener("keydown", onKeyDown, true);
    return () => {
      clearTimeout(timer);
      doc?.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, resetConfirming]);

  const reportFailure = useCallback(
    (error: unknown) => {
      const detail =
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : "";
      if (mountedRef.current) setErrorMessage(detail);
      notify?.(
        detail
          ? t("settings.rejected", { error: detail })
          : t("settings.failed"),
      );
    },
    [notify],
  );

  const persist = useCallback(
    async (patch: Record<string, unknown>, message?: string) => {
      if (!updateSettings) {
        notify?.(t("settings.failed"));
        return;
      }
      const fields = Object.keys(patch)
        .map((key) => SETTINGS_PATCH_TO_FIELD[key])
        .filter((field): field is keyof CockpitUiSettings => Boolean(field));
      const current = displayStateRef.current;
      const previous = new Map<keyof CockpitUiSettings, unknown>();
      for (const field of fields) previous.set(field, current?.settings[field]);
      const previousLanguage = settingsLanguage(current);
      const languageValue = normalizeUiLanguage(patch.language);
      const token = ++guard.mutationSequence;
      for (const field of fields) guard.fieldGeneration.set(field, token);
      if (mountedRef.current) setErrorMessage("");

      const at = Date.now();
      for (const [key, value] of Object.entries(patch)) {
        const field = SETTINGS_PATCH_TO_FIELD[key];
        if (field) guard.optimistic.set(field, { value, at });
      }
      if (languageValue) setLanguage(languageValue);
      bump();
      onOptimisticUpdate?.();

      guard.mutating += 1;
      try {
        const result = await updateSettings(patch);
        let appliedLanguage: UiLanguage | null = null;
        if (result?.settings) {
          const savedAt = Date.now();
          const overrideSettings = localOverrideRef.current
            ? { ...localOverrideRef.current.settings }
            : null;
          for (const [key, value] of Object.entries(result.settings)) {
            const field =
              SETTINGS_PATCH_TO_FIELD[key] ??
              (key as keyof CockpitUiSettings);
            const latest = guard.fieldGeneration.get(field);
            if (latest !== undefined && latest > token) continue;
            guard.optimistic.set(field, { value, at: savedAt });
            if (overrideSettings && field in overrideSettings) {
              (overrideSettings as Record<string, unknown>)[field] = value;
            }
            if (field === "language") {
              appliedLanguage = normalizeUiLanguage(value);
            }
          }
          if (overrideSettings && localOverrideRef.current) {
            localOverrideRef.current = {
              ...localOverrideRef.current,
              settings: overrideSettings,
            };
          }
        }
        if (languageValue) {
          const finalLanguage = appliedLanguage ?? languageValue;
          const latest = guard.fieldGeneration.get("language");
          if (latest === undefined || latest <= token) {
            setLanguage(finalLanguage);
            storeLanguage(finalLanguage);
          }
        }
        if (mountedRef.current) setErrorMessage("");
        notify?.(message ?? t("settings.saved"));
      } catch (error) {
        let rollbackLanguage = false;
        const overrideSettings = localOverrideRef.current
          ? { ...localOverrideRef.current.settings }
          : null;
        for (const field of fields) {
          const latest = guard.fieldGeneration.get(field);
          if (latest !== undefined && latest > token) continue;
          guard.optimistic.delete(field);
          if (overrideSettings && previous.has(field)) {
            (overrideSettings as Record<string, unknown>)[field] =
              previous.get(field);
          }
          if (field === "language") rollbackLanguage = true;
        }
        if (overrideSettings && localOverrideRef.current) {
          localOverrideRef.current = {
            ...localOverrideRef.current,
            settings: overrideSettings,
          };
        }
        if (rollbackLanguage) setLanguage(previousLanguage);
        reportFailure(error);
      } finally {
        guard.mutating = Math.max(0, guard.mutating - 1);
        bump();
        onOptimisticUpdate?.();
      }
    },
    [updateSettings, notify, guard, bump, onOptimisticUpdate, reportFailure],
  );

  const resetToDefaults = useCallback(async () => {
    if (!resetSettings) {
      notify?.(t("settings.failed"));
      return;
    }
    const current = displayStateRef.current;
    const previousLanguage = settingsLanguage(current);
    if (mountedRef.current) setErrorMessage("");
    guard.mutating += 1;
    try {
      const result = await resetSettings();
      const nextState = result?.state ?? null;
      const authoritative = nextState?.settings ?? null;
      const patch = normalizeSettingsPatch(result?.settings);
      const hasPatch = Object.keys(patch).length > 0;
      if (authoritative === null && !hasPatch) {
        reportFailure(new Error(t("settings.resetNoResult")));
        return;
      }
      const base = displayStateRef.current;
      if (base) {
        const nextSettings: CockpitUiSettings =
          authoritative !== null
            ? { ...authoritative }
            : { ...base.settings, ...patch };
        localOverrideRef.current = nextState
          ? { ...nextState, settings: nextSettings }
          : { ...base, settings: nextSettings };
        guard.optimistic.clear();
        const language = normalizeUiLanguage(nextSettings.language);
        if (language) {
          setLanguage(language);
          storeLanguage(language);
        }
      }
      if (mountedRef.current) setErrorMessage("");
      bump();
      onOptimisticUpdate?.();
      notify?.(t("settings.reset.done"));
    } catch (error) {
      const base = displayStateRef.current;
      if (base) {
        localOverrideRef.current = {
          ...base,
          settings: { ...base.settings, language: previousLanguage },
        };
        setLanguage(previousLanguage);
      }
      reportFailure(error);
    } finally {
      guard.mutating = Math.max(0, guard.mutating - 1);
      bump();
      onOptimisticUpdate?.();
    }
  }, [resetSettings, notify, guard, bump, onOptimisticUpdate, reportFailure]);

  const handleCopyDiagnostics = useCallback(async () => {
    const current = displayStateRef.current;
    const buildInfo = current?.buildInfo ?? uiBuildInfo;
    let report = "";
    if (fetchDiagnostics) {
      try {
        const fetched = await fetchDiagnostics();
        if (typeof fetched === "string" && fetched.trim().length > 0) {
          report = fetched;
        }
      } catch {
        // Fall back to local sanitized environment snapshot.
      }
    }
    if (!report) {
      report = formatSanitizedDiagnostics(
        current?.doctor ?? null,
        buildInfo
          ? {
              version: buildInfo.version,
              git_sha: buildInfo.gitSha,
              built_at: buildInfo.builtAt,
              build_id: buildInfo.buildId,
            }
          : null,
      );
    }
    const copied = await copyText(report);
    if (mountedRef.current) setCopyState(copied ? "copied" : "failed");
    notify?.(
      copied
        ? t("settings.environment.copied")
        : t("settings.environment.copyFailed"),
    );
    if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = undefined;
      if (mountedRef.current) setCopyState("idle");
    }, 2000);
  }, [uiBuildInfo, fetchDiagnostics, notify]);

  const handleOpenLogs = useCallback(async () => {
    if (openLogsBusy) return;
    if (!openLogs) {
      notify?.(t("settings.environment.openLogsFailed"));
      return;
    }
    setOpenLogsBusy(true);
    try {
      const result = await openLogs();
      if (result && (result.ok === false || result.opened === false)) {
        notify?.(t("settings.environment.openLogsFailed"));
      } else {
        notify?.(t("settings.environment.openLogsOpened"));
      }
    } catch {
      notify?.(t("settings.environment.openLogsFailed"));
    } finally {
      if (mountedRef.current) setOpenLogsBusy(false);
    }
  }, [openLogsBusy, openLogs, notify]);

  const handleCleanup = useCallback(async () => {
    if (cleanupBusy) return;
    if (!cleanupStorage) {
      notify?.(t("settings.environment.cleanupFailed"));
      return;
    }
    setCleanupBusy(true);
    setCleanupMessage("");
    try {
      const result = await cleanupStorage();
      if (result?.state) {
        localOverrideRef.current = guard.guardState(result.state);
      }
      if (result) {
        const preserved =
          (result.errors?.length ?? 0) + (result.skippedWorktrees?.length ?? 0);
        const msg = t(
          result.partial || preserved > 0
            ? "settings.environment.cleanupPartial"
            : "settings.environment.cleanupDone",
          {
            jobs: result.removedJobs,
            worktrees: result.removedWorktrees,
            size: formatBytes(result.reclaimedBytes),
            count: preserved,
          },
        );
        if (mountedRef.current) setCleanupMessage(msg);
        notify?.(msg);
      } else {
        const msg = t("settings.environment.cleanupFailed");
        if (mountedRef.current) setCleanupMessage(msg);
        notify?.(msg);
      }
    } catch {
      const msg = t("settings.environment.cleanupFailed");
      if (mountedRef.current) setCleanupMessage(msg);
      notify?.(msg);
    } finally {
      if (mountedRef.current) {
        setCleanupBusy(false);
        bump();
      }
    }
  }, [cleanupBusy, cleanupStorage, guard, notify, bump]);

  const handleCheckUpdate = useCallback(async () => {
    if (!checkUpdate || updateCheckBusy) return;
    setUpdateCheckBusy(true);
    try {
      const update = await checkUpdate(true);
      const current = displayStateRef.current;
      if (update && current) {
        localOverrideRef.current = { ...current, update };
      }
      notify?.(
        update?.available && update.latestVersion
          ? t("update.settings.available", { version: update.latestVersion })
          : t("update.upToDate"),
      );
    } catch {
      notify?.(t("settings.failed"));
    } finally {
      if (mountedRef.current) {
        setUpdateCheckBusy(false);
        bump();
      }
    }
  }, [checkUpdate, updateCheckBusy, notify, bump]);

  const handleSelfUpgrade = useCallback(async () => {
    if (!selfUpgrade || upgradeBusy) return;
    setUpgradeBusy(true);
    try {
      const result = await selfUpgrade();
      if (result.ok && mountedRef.current) {
        setUpgradedVersion(
          result.version || displayStateRef.current?.update?.latestVersion || "",
        );
      }
    } finally {
      if (mountedRef.current) setUpgradeBusy(false);
    }
  }, [selfUpgrade, upgradeBusy]);

  const handleProbeExecutors = useCallback(async () => {
    if (probing) return;
    setProbing(true);
    try {
      const executors = await probeExecutors?.();
      const current = displayStateRef.current;
      if (executors && current) {
        localOverrideRef.current = { ...current, executors };
      }
      notify?.(t("settings.probed"));
    } catch {
      notify?.(t("settings.failed"));
    } finally {
      if (mountedRef.current) {
        setProbing(false);
        bump();
      }
    }
  }, [probing, probeExecutors, notify, bump]);

  const handleExecutorLogin = useCallback(
    async (name: ExecutorName) => {
      if (loginBusyExecutor) return;
      const label =
        name === "dsh"
          ? "DSH"
          : name === "claude"
            ? "Claude Code"
            : name === "codex"
              ? "Codex"
              : name === "agy"
                ? "Antigravity CLI"
                : name;
      if (!openExecutorLogin) {
        notify?.(t("toast.executorLoginFailed", { error: label }));
        return;
      }
      setLoginBusyExecutor(name);
      try {
        const result = await openExecutorLogin(name);
        if (!result.launched) {
          if (result.command) {
            try {
              await copyText(result.command);
            } catch {
              // Clipboard may be unavailable; the toast still shows the command.
            }
          }
          notify?.(t("toast.executorLoginFallback", { command: result.command }));
        } else {
          notify?.(t("toast.executorLoginOpened", { executor: label }));
        }
      } catch (error) {
        notify?.(
          t("toast.executorLoginFailed", {
            error: error instanceof Error && error.message ? error.message : label,
          }),
        );
      } finally {
        if (mountedRef.current) setLoginBusyExecutor("");
      }
    },
    [loginBusyExecutor, openExecutorLogin, notify],
  );

  const handleToggleExecutor = useCallback(
    (name: ExecutorName) => {
      const currentDisabled = new Set<string>(
        displayStateRef.current?.settings.disabledExecutors ?? [],
      );
      if (currentDisabled.has(name)) currentDisabled.delete(name);
      else currentDisabled.add(name);
      const nextDisabled = (["dsh", "claude", "codex", "agy"] as const).filter(
        (item) => currentDisabled.has(item),
      );
      onSettingChange?.({ disabled_executors: nextDisabled });
      void persist({ disabled_executors: nextDisabled });
    },
    [onSettingChange, persist],
  );

  const handleSelectDefaultExecutor = useCallback(
    (name: ExecutorName) => {
      if (displayStateRef.current?.settings.envOverrides?.defaultExecutor) {
        return;
      }
      void persist({ default_executor: name });
    },
    [persist],
  );

  const handleToggleSidebarTitle = useCallback(
    (enabled: boolean) => {
      if (displayStateRef.current?.settings.envOverrides?.sidebarTitleStatus) {
        return;
      }
      onSettingChange?.({ sidebar_title_status: enabled });
      void persist({ sidebar_title_status: enabled });
    },
    [onSettingChange, persist],
  );

  const handleSelectActivationMode = useCallback(
    (mode: "opt_in" | "always_on") => {
      if (
        displayStateRef.current?.settings.envOverrides?.sessionActivationMode
      ) {
        return;
      }
      void persist({ session_activation_mode: mode });
    },
    [persist],
  );

  const handleResetClick = useCallback(() => {
    if (!resetConfirming) {
      setResetConfirming(true);
      return;
    }
    setResetConfirming(false);
    void resetToDefaults();
  }, [resetConfirming, resetToDefaults]);

  const handlePanelClick = useCallback(
    (event: MouseEvent) => {
      if (!resetConfirming) return;
      const target = event.target as Element | null;
      if (target && typeof target.closest === "function") {
        if (target.closest("button[data-reset-defaults]")) return;
      }
      setResetConfirming(false);
    },
    [resetConfirming],
  );

  if (!open) return null;

  return (
    <SettingsPanel
      panelRef={panelRef}
      state={displayState}
      errorMessage={errorMessage}
      uiBuildInfo={uiBuildInfo}
      environment={{
        copyState,
        openLogsBusy,
        cleanupBusy,
        cleanupMessage,
        updateCheckBusy,
        upgradeBusy,
        upgradedVersion,
      }}
      advancedOpen={advancedOpen}
      probing={probing}
      resetConfirming={resetConfirming}
      onAdvancedToggle={setAdvancedOpen}
      onPanelClick={handlePanelClick}
      onBack={() => {
        setResetConfirming(false);
        onBack?.();
      }}
      onSelectActivationMode={handleSelectActivationMode}
      onSelectDefaultExecutor={handleSelectDefaultExecutor}
      onToggleExecutor={handleToggleExecutor}
      onProbeExecutors={() => void handleProbeExecutors()}
      onExecutorLogin={(name) => void handleExecutorLogin(name)}
      loginBusyExecutor={loginBusyExecutor}
      onSelectLanguage={(language) => void persist({ language })}
      onToggleSidebarTitle={handleToggleSidebarTitle}
      onCleanup={() => void handleCleanup()}
      onCopyDiagnostics={() => void handleCopyDiagnostics()}
      onOpenLogs={() => void handleOpenLogs()}
      onCheckUpdate={() => void handleCheckUpdate()}
      onSelfUpgrade={() => void handleSelfUpgrade()}
      onResetClick={handleResetClick}
      onResetDisarm={() => setResetConfirming(false)}
    />
  );
}
