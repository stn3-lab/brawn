/**
 * Interactive controller for the full-panel slide-over Settings view.
 */

import { t, setLanguage, storeLanguage, onLanguageChange, type UiLanguage } from "../../i18n";
import {
  formatSanitizedDiagnostics,
  normalizeSettingsPatch,
  type CockpitBuildInfo,
  type CockpitState,
  type CockpitUiSettings,
  type ExecutorName,
} from "../cockpitContract";
import { getUiBuildInfo } from "../buildInfo";
import { copyText } from "../httpClient";
import { SettingsPanel } from "../../components/settings/SettingsPanel";
import { formatBytes } from "../../components/settings/shared";
import { h, mountComponent } from "../../components/vnodeHtml";
import {
  guardSettingsSnapshot,
  SETTINGS_OPTIMISTIC_HOLD_MS,
  SETTINGS_PATCH_TO_FIELD,
  settingsLanguage,
  themeLabel,
  type SettingsViewOptions,
} from "./markup";

const RESET_CONFIRM_TIMEOUT_MS = 5000;

function normalizeUiLanguage(value: unknown): UiLanguage | null {
  return value === "auto" || value === "zh" || value === "en" ? value : null;
}

function isElementNode(
  target: EventTarget | null,
  host: Element,
): target is Element {
  if (!target || typeof target !== "object") return false;
  const ctor =
    host.ownerDocument?.defaultView?.Element ??
    (typeof Element !== "undefined" ? Element : undefined);
  return typeof ctor === "function" && target instanceof ctor;
}

function isHtmlElement(
  target: EventTarget | null,
  host: Element,
): target is HTMLElement {
  if (!target || typeof target !== "object") return false;
  const ctor =
    host.ownerDocument?.defaultView?.HTMLElement ??
    (typeof HTMLElement !== "undefined" ? HTMLElement : undefined);
  return typeof ctor === "function" && target instanceof ctor;
}

/**
 * Resolve the interactive control for a delegated event.
 *
 * `closest()` walks ancestors, so a selector such as `[data-language]` can
 * match a *container* attribute (such as the cockpit root's `data-language`),
 * hijacking every click in the drawer. Every handler must therefore (a) use a
 * control-specific selector and (b) reject any match that lives outside the
 * rendered Settings markup.
 */
function ownControl<T extends HTMLElement = HTMLElement>(
  root: Element,
  target: EventTarget | null,
  selector: string,
): T | null {
  if (!isElementNode(target, root)) return null;
  const match = target.closest<T>(selector);
  if (!match || match === root) return null;
  return root.contains(match) ? match : null;
}

export class SettingsView {
  private readonly host: HTMLElement;
  private readonly options: SettingsViewOptions;
  private state: CockpitState | null = null;
  private open = false;
  private signature = "";
  private mutating = 0;
  /** Last backend rejection, rendered as an inline alert inside the drawer. */
  private errorMessage = "";
  /** In-DOM reset confirmation timer; never relies on blocking dialogs. */
  private resetTimer: ReturnType<typeof setTimeout> | undefined;
  private resetKeyListener: ((event: KeyboardEvent) => void) | null = null;
  /** Monotonic token shared by every mutation (and mirrored per owned field). */
  private mutationSequence = 0;
  private readonly fieldGeneration = new Map<
    keyof CockpitUiSettings,
    number
  >();
  private readonly optimistic = new Map<
    keyof CockpitUiSettings,
    { value: unknown; at: number }
  >();
  private readonly unsubscribeLanguage: () => void;
  private readonly uiBuildInfo: CockpitBuildInfo | null;
  private copyState: "idle" | "copied" | "failed" = "idle";
  private copyTimer: ReturnType<typeof setTimeout> | undefined;
  private openLogsBusy = false;
  private cleanupBusy = false;
  private cleanupMessage = "";
  private updateCheckBusy = false;
  private upgradeBusy = false;
  private upgradedVersion = "";
  private advancedOpen = false;
  private unmountPanel: (() => void) | null = null;

  constructor(host: HTMLElement, options: SettingsViewOptions) {
    this.host = host;
    this.options = options;
    this.uiBuildInfo = options.uiBuildInfo !== undefined ? options.uiBuildInfo : getUiBuildInfo();
    this.host.hidden = true;
    this.host.addEventListener("click", (event) => void this.onClick(event));
    this.unsubscribeLanguage = onLanguageChange(() => {
      if (!this.open) return;
      this.signature = "";
      this.render();
    });
  }

  dispose(): void {
    this.unsubscribeLanguage();
    this.disarmResetConfirmation();
    this.unmountPanel?.();
    this.unmountPanel = null;
    if (this.copyTimer !== undefined) {
      clearTimeout(this.copyTimer);
      this.copyTimer = undefined;
    }
  }

  get isOpen(): boolean {
    return this.open;
  }

  show(state: CockpitState | null): void {
    this.open = true;
    this.host.hidden = false;
    this.update(state);
    this.host.querySelector<HTMLElement>("[data-settings-back]")?.focus({ preventScroll: true });
  }

  hide(): void {
    this.open = false;
    this.host.hidden = true;
    this.disarmResetConfirmation();
  }

  toggle(state: CockpitState | null): void {
    if (this.open) this.hide();
    else this.show(state);
  }

  /** Merge guarded settings into an incoming poll without mutating the input. */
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
      const echoed = JSON.stringify(state.settings[field]) === JSON.stringify(entry.value);
      const expired = this.mutating === 0 && now - entry.at >= SETTINGS_OPTIMISTIC_HOLD_MS;
      if (echoed || expired) this.optimistic.delete(field);
    }
    return guarded === state.settings ? state : { ...state, settings: guarded };
  }

  update(state: CockpitState | null): void {
    this.state = this.guardState(state);
    this.render();
  }

  /** Repaint from the locally authoritative state without consuming the guard. */
  private render(): void {
    if (!this.open) return;
    const signature = JSON.stringify({
      settings: this.state?.settings ?? null,
      hostCapabilities: this.state?.hostCapabilities ?? null,
      executors: this.state?.executors ?? null,
      buildInfo: this.state?.buildInfo ?? null,
      doctor: this.state?.doctor ?? null,
      update: this.state?.update ?? null,
      theme: themeLabel(),
      error: this.errorMessage,
      copyState: this.copyState,
      openLogsBusy: this.openLogsBusy,
      cleanupBusy: this.cleanupBusy,
      cleanupMessage: this.cleanupMessage,
      updateCheckBusy: this.updateCheckBusy,
      upgradeBusy: this.upgradeBusy,
      upgradedVersion: this.upgradedVersion,
    });
    if (signature === this.signature) return;
    this.signature = signature;
    const vnode = h(SettingsPanel, {
      state: this.state,
      errorMessage: this.errorMessage,
      uiBuildInfo: this.uiBuildInfo,
      environment: {
        copyState: this.copyState,
        openLogsBusy: this.openLogsBusy,
        cleanupBusy: this.cleanupBusy,
        cleanupMessage: this.cleanupMessage,
        updateCheckBusy: this.updateCheckBusy,
        upgradeBusy: this.upgradeBusy,
        upgradedVersion: this.upgradedVersion,
      },
      advancedOpen: this.advancedOpen,
      onAdvancedToggle: (open) => {
        this.advancedOpen = open;
      },
    });
    this.unmountPanel = mountComponent(vnode, this.host);
  }

  /** Mark controls as locally authoritative before the host round-trip. */
  private markOptimistic(patch: Record<string, unknown>): void {
    const at = Date.now();
    for (const [key, value] of Object.entries(patch)) {
      const field = SETTINGS_PATCH_TO_FIELD[key];
      if (!field) continue;
      this.optimistic.set(field, { value, at });
    }
    if (this.state) {
      const settings = { ...this.state.settings };
      for (const [key, value] of Object.entries(patch)) {
        const field = SETTINGS_PATCH_TO_FIELD[key];
        if (!field) continue;
        settings[field] = value as never;
      }
      this.state = { ...this.state, settings };
    }
    this.signature = "";
    this.render();
  }

  /**
   * Surface a failed save instead of silently reverting. The adapter throws the
   * backend's structured message, so the drawer can show *why* it was rejected.
   */
  private reportFailure(error: unknown): void {
    const detail =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "";
    this.errorMessage = detail;
    this.options.notify?.(
      detail ? t("settings.rejected", { error: detail }) : t("settings.failed"),
    );
  }

  private async persist(patch: Record<string, unknown>, message?: string): Promise<void> {
    if (!this.options.updateSettings) {
      this.options.notify?.(t("settings.failed"));
      return;
    }
    const fields = Object.keys(patch)
      .map((key) => SETTINGS_PATCH_TO_FIELD[key])
      .filter((field): field is keyof CockpitUiSettings => Boolean(field));
    // Snapshot the pre-mutation values so a failed request can restore every
    // control instead of leaving the optimistic value stuck on screen.
    const previous = new Map<keyof CockpitUiSettings, unknown>();
    for (const field of fields) previous.set(field, this.state?.settings[field]);
    const previousLanguage = settingsLanguage(this.state);
    const languageValue = normalizeUiLanguage(patch.language);
    const token = ++this.mutationSequence;
    for (const field of fields) this.fieldGeneration.set(field, token);
    this.errorMessage = "";
    this.markOptimistic(patch);
    if (languageValue) setLanguage(languageValue);
    this.mutating += 1;
    try {
      const result = await this.options.updateSettings(patch);
      let appliedLanguage: UiLanguage | null = null;
      if (result?.settings) {
        const at = Date.now();
        const settings = this.state ? { ...this.state.settings } : null;
        for (const [key, value] of Object.entries(result.settings)) {
          const field = SETTINGS_PATCH_TO_FIELD[key] ?? (key as keyof CockpitUiSettings);
          // A newer mutation owns this field: drop the stale response instead
          // of letting an out-of-order reply overwrite the latest choice.
          const latest = this.fieldGeneration.get(field);
          if (latest !== undefined && latest > token) continue;
          this.optimistic.set(field, { value, at });
          if (settings && field in settings) {
            (settings as Record<string, unknown>)[field] = value;
          }
          if (field === "language") appliedLanguage = normalizeUiLanguage(value);
        }
        if (settings && this.state) this.state = { ...this.state, settings };
      }
      if (languageValue) {
        const finalLanguage = appliedLanguage ?? languageValue;
        const latest = this.fieldGeneration.get("language");
        if (latest === undefined || latest <= token) {
          setLanguage(finalLanguage);
          storeLanguage(finalLanguage);
        }
      }
      this.errorMessage = "";
      // Resolve the toast *after* a language switch is applied so an English
      // selection never leaves a Chinese "saved" message on screen.
      this.options.notify?.(message ?? t("settings.saved"));
    } catch (error) {
      const settings = this.state ? { ...this.state.settings } : null;
      let rollbackLanguage = false;
      for (const field of fields) {
        const latest = this.fieldGeneration.get(field);
        if (latest !== undefined && latest > token) continue;
        this.optimistic.delete(field);
        if (settings && previous.has(field)) {
          (settings as Record<string, unknown>)[field] = previous.get(field);
        }
        if (field === "language") rollbackLanguage = true;
      }
      if (settings && this.state) this.state = { ...this.state, settings };
      if (rollbackLanguage) setLanguage(previousLanguage);
      this.reportFailure(error);
    } finally {
      this.mutating = Math.max(0, this.mutating - 1);
      this.signature = "";
      this.render();
    }
  }

  /**
   * Restore every non-env-locked default through the backend, then repaint
   * from the authoritative response. Language is re-applied because a reset
   * commonly flips it back to `auto`.
   */
  private async resetToDefaults(): Promise<void> {
    const reset = this.options.resetSettings;
    if (!reset) {
      this.options.notify?.(t("settings.failed"));
      return;
    }
    const previousLanguage = settingsLanguage(this.state);
    this.errorMessage = "";
    this.mutating += 1;
    try {
      const result = await reset();
      const state = result?.state ?? null;
      const authoritative = state?.settings ?? null;
      const patch = normalizeSettingsPatch(result?.settings);
      const hasPatch = Object.keys(patch).length > 0;
      if (authoritative === null && !hasPatch) {
        // Nothing authoritative came back. Keeping stale values while saying
        // "Defaults restored" would be a lie; surface a failure instead.
        this.reportFailure(new Error(t("settings.resetNoResult")));
        return;
      }
      if (this.state) {
        const nextSettings: CockpitUiSettings =
          authoritative !== null
            ? { ...authoritative }
            : { ...this.state.settings, ...patch };
        this.state = state
          ? { ...state, settings: nextSettings }
          : { ...this.state, settings: nextSettings };
        this.optimistic.clear();
        const language = normalizeUiLanguage(nextSettings.language);
        if (language) {
          setLanguage(language);
          storeLanguage(language);
        }
      }
      this.errorMessage = "";
      this.signature = "";
      this.render();
      this.options.notify?.(t("settings.reset.done"));
    } catch (error) {
      if (this.state) {
        this.state = {
          ...this.state,
          settings: { ...this.state.settings, language: previousLanguage },
        };
        setLanguage(previousLanguage);
      }
      this.reportFailure(error);
    } finally {
      this.mutating = Math.max(0, this.mutating - 1);
      this.signature = "";
      this.render();
    }
  }

  private disarmResetConfirmation(button?: Element | null): void {
    if (this.resetTimer !== undefined) {
      clearTimeout(this.resetTimer);
      this.resetTimer = undefined;
    }
    if (this.resetKeyListener) {
      this.host.ownerDocument?.removeEventListener(
        "keydown",
        this.resetKeyListener,
        true,
      );
      this.resetKeyListener = null;
    }
    const target =
      button ??
      this.host.querySelector<HTMLElement>(
        'button[data-reset-defaults][data-confirming="true"]',
      );
    if (target) {
      target.removeAttribute("data-confirming");
      target.textContent = t("settings.reset.button");
    }
  }

  private armResetConfirmation(button: Element): void {
    this.disarmResetConfirmation(button);
    button.setAttribute("data-confirming", "true");
    button.textContent = t("settings.reset.confirm");
    // Unified 5000ms destructive arm-confirm timeout + Escape cancel.
    this.resetTimer = setTimeout(
      () => this.disarmResetConfirmation(),
      RESET_CONFIRM_TIMEOUT_MS,
    );
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        this.disarmResetConfirmation(button);
      }
    };
    this.resetKeyListener = onKeyDown;
    this.host.ownerDocument?.addEventListener("keydown", onKeyDown, true);
    button.addEventListener("blur", () => this.disarmResetConfirmation(button), {
      once: true,
    });
  }

  private async copyDiagnostics(): Promise<void> {
    const buildInfo = this.state?.buildInfo ?? this.uiBuildInfo;
    let report = "";
    if (this.options.fetchDiagnostics) {
      try {
        const fetched = await this.options.fetchDiagnostics();
        if (typeof fetched === "string" && fetched.trim().length > 0) {
          report = fetched;
        }
      } catch {
        // Fall back to the local sanitized environment snapshot.
      }
    }
    if (!report) {
      report = formatSanitizedDiagnostics(
        this.state?.doctor ?? null,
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
    this.copyState = copied ? "copied" : "failed";
    this.options.notify?.(
      copied
        ? t("settings.environment.copied")
        : t("settings.environment.copyFailed"),
    );
    this.signature = "";
    this.render();
    if (this.copyTimer !== undefined) clearTimeout(this.copyTimer);
    this.copyTimer = setTimeout(() => {
      this.copyState = "idle";
      this.copyTimer = undefined;
      this.signature = "";
      this.render();
    }, 2000);
  }

  private async openLogs(): Promise<void> {
    if (this.openLogsBusy) return;
    const opener = this.options.openLogs;
    if (!opener) {
      this.options.notify?.(t("settings.environment.openLogsFailed"));
      return;
    }
    this.openLogsBusy = true;
    this.signature = "";
    this.render();
    try {
      const result = await opener();
      if (result && (result.ok === false || result.opened === false)) {
        this.options.notify?.(t("settings.environment.openLogsFailed"));
      } else {
        this.options.notify?.(t("settings.environment.openLogsOpened"));
      }
    } catch {
      this.options.notify?.(t("settings.environment.openLogsFailed"));
    } finally {
      this.openLogsBusy = false;
      this.signature = "";
      this.render();
    }
  }

  private async runCleanup(): Promise<void> {
    if (this.cleanupBusy) return;
    const cleanup = this.options.cleanupStorage;
    if (!cleanup) {
      this.options.notify?.(t("settings.environment.cleanupFailed"));
      return;
    }
    this.cleanupBusy = true;
    this.cleanupMessage = "";
    this.signature = "";
    this.render();
    try {
      const result = await cleanup();
      if (result?.state) {
        this.state = this.guardState(result.state);
      }
      if (result) {
        const preserved =
          (result.errors?.length ?? 0) + (result.skippedWorktrees?.length ?? 0);
        this.cleanupMessage = t(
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
        this.options.notify?.(this.cleanupMessage);
      } else {
        this.cleanupMessage = t("settings.environment.cleanupFailed");
        this.options.notify?.(this.cleanupMessage);
      }
    } catch {
      this.cleanupMessage = t("settings.environment.cleanupFailed");
      this.options.notify?.(this.cleanupMessage);
    } finally {
      this.cleanupBusy = false;
      this.signature = "";
      this.render();
    }
  }

  private async onClick(event: Event): Promise<void> {
    const target = event.target;
    if (!isHtmlElement(target, this.host)) return;
    // Pressing any other control cancels an armed reset confirmation.
    if (!ownControl(this.host, target, "button[data-reset-defaults]")) {
      const armed = this.host.querySelector<HTMLElement>(
        'button[data-reset-defaults][data-confirming="true"]',
      );
      if (armed) this.disarmResetConfirmation(armed);
    }
    if (ownControl(this.host, target, "button[data-settings-back]")) {
      this.hide();
      this.options.onBack?.();
      return;
    }
    const hostRoot = this.host;
    const language = ownControl(hostRoot, target, "button[data-language]");
    if (language?.dataset.language) {
      const value = language.dataset.language as UiLanguage;
      // The persist path applies the language only after the backend accepts
      // it, stores it on success, and rolls it back on failure.
      await this.persist({ language: value });
      return;
    }
    const executorToggle = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-executor-toggle]",
    );
    if (executorToggle?.dataset.executorToggle && !executorToggle.disabled) {
      const name = executorToggle.dataset.executorToggle as ExecutorName;
      const currentDisabled = new Set<string>(this.state?.settings.disabledExecutors ?? []);
      if (currentDisabled.has(name)) currentDisabled.delete(name);
      else currentDisabled.add(name);
      const nextDisabled = (["dsh", "claude", "codex", "agy"] as const).filter((item) =>
        currentDisabled.has(item),
      );
      this.options.onSettingChange?.({ disabled_executors: nextDisabled });
      await this.persist({ disabled_executors: nextDisabled });
      return;
    }
    const executor = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-executor]",
    );
    if (executor?.dataset.executor && !executor.disabled) {
      if (this.state?.settings.envOverrides?.defaultExecutor) return;
      await this.persist({ default_executor: executor.dataset.executor });
      return;
    }
    const copy = ownControl(hostRoot, target, "button[data-copy-diagnostics]");
    if (copy) {
      await this.copyDiagnostics();
      return;
    }
    const openLogsBtn = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-open-logs]",
    );
    if (openLogsBtn) {
      if (!openLogsBtn.disabled) await this.openLogs();
      return;
    }
    const cleanup = ownControl<HTMLButtonElement>(hostRoot, target, "button[data-cleanup]");
    if (cleanup) {
      if (!cleanup.disabled) await this.runCleanup();
      return;
    }
    const checkUpdateBtn = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-settings-check-update]",
    );
    if (checkUpdateBtn && !checkUpdateBtn.disabled) {
      if (!this.options.checkUpdate || this.updateCheckBusy) return;
      this.updateCheckBusy = true;
      this.signature = "";
      this.render();
      try {
        const update = await this.options.checkUpdate(true);
        if (update && this.state) {
          this.state = { ...this.state, update };
        }
        this.options.notify?.(
          update?.available && update.latestVersion
            ? t("update.settings.available", { version: update.latestVersion })
            : t("update.upToDate"),
        );
      } catch {
        this.options.notify?.(t("settings.failed"));
      } finally {
        this.updateCheckBusy = false;
        this.signature = "";
        this.render();
      }
      return;
    }
    const upgradeBtn = ownControl<HTMLButtonElement>(
      hostRoot,
      target,
      "button[data-settings-upgrade-now]",
    );
    if (upgradeBtn && !upgradeBtn.disabled) {
      if (!this.options.selfUpgrade || this.upgradeBusy) return;
      this.upgradeBusy = true;
      this.signature = "";
      this.render();
      try {
        const result = await this.options.selfUpgrade();
        if (result.ok) {
          this.upgradedVersion =
            result.version || this.state?.update?.latestVersion || "";
        }
      } finally {
        this.upgradeBusy = false;
        this.signature = "";
        this.render();
      }
      return;
    }
    const probe = ownControl(hostRoot, target, "button[data-probe]");
    if (probe) {
      probe.setAttribute("disabled", "");
      probe.textContent = t("settings.probing");
      try {
        const executors = await this.options.probeExecutors?.();
        if (executors && this.state) {
          this.state = { ...this.state, executors };
          this.signature = "";
          this.render();
        }
        this.options.notify?.(t("settings.probed"));
      } catch {
        this.options.notify?.(t("settings.failed"));
      } finally {
        // Always restore the button, even when the probe or a re-render throws.
        const button =
          this.host.querySelector<HTMLElement>("[data-probe]") ?? probe;
        button.removeAttribute("disabled");
        button.textContent = t("common.recheck");
      }
      return;
    }
    const setting = ownControl(hostRoot, target, "button[data-setting]");
    if (setting?.dataset.setting === "sidebar-title") {
      if (
        this.state?.settings.envOverrides?.sidebarTitleStatus ||
        (setting as HTMLButtonElement).disabled
      ) {
        return;
      }
      const enabled = setting.getAttribute("aria-checked") !== "true";
      setting.setAttribute("aria-checked", String(enabled));
      setting.classList.toggle("is-on", enabled);
      this.options.onSettingChange?.({ sidebar_title_status: enabled });
      await this.persist({ sidebar_title_status: enabled });
      return;
    }
    const activationBtn = ownControl(
      hostRoot,
      target,
      "button[data-session-activation-mode]",
    );
    if (activationBtn?.dataset.sessionActivationMode) {
      if (
        this.state?.settings.envOverrides?.sessionActivationMode ||
        (activationBtn as HTMLButtonElement).disabled
      ) {
        return;
      }
      const value =
        activationBtn.dataset.sessionActivationMode === "always_on"
          ? "always_on"
          : "opt_in";
      for (const button of this.host.querySelectorAll<HTMLElement>(
        "button[data-session-activation-mode]",
      )) {
        button.classList.toggle("is-active", button === activationBtn);
        button.setAttribute("aria-checked", String(button === activationBtn));
      }
      await this.persist({ session_activation_mode: value });
      return;
    }
    const reset = ownControl(hostRoot, target, "button[data-reset-defaults]");
    if (reset) {
      // Pure in-DOM two-step confirmation. No `window.confirm`: sandboxed
      // iframes/webviews may throw SecurityError or silently return false,
      // which can block Reset forever.
      if (reset.getAttribute("data-confirming") !== "true") {
        this.armResetConfirmation(reset);
        return;
      }
      this.disarmResetConfirmation(reset);
      await this.resetToDefaults();
      return;
    }
  }
}
