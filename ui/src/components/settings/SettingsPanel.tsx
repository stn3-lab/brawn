/** @jsxImportSource preact */
/**
 * Root Preact component for the full-panel slide-over Settings drawer.
 *
 * Shows 4 lean, zero-jargon controls on the main screen plus a single
 * Maintenance & Diagnostics collapsible and a clean footer with version + Reset.
 */

import type { RefObject, VNode } from "preact";
import { t, type UiLanguage } from "../../i18n";
import { getUiBuildInfo, isBuildMismatch } from "../../cockpit/buildInfo";
import {
  resolveHostCapabilities,
  resolveHostId,
} from "../../cockpit/contract/settings";
import type {
  CockpitBuildInfo,
  CockpitState,
  CockpitUiSettings,
  ExecutorName,
} from "../../cockpit/contract/types";
import {
  LanguageSection,
  MaintenanceSection,
  SidebarTitleSection,
} from "./InterfaceSections";
import {
  AgentsSection,
  SessionActivationSection,
} from "./OrchestrationSections";
import { SettingsGroup, type EnvironmentCardState } from "./shared";

export interface SettingsPanelProps {
  state: CockpitState | null;
  errorMessage?: string;
  uiBuildInfo?: CockpitBuildInfo | null;
  environment?: EnvironmentCardState;
  advancedOpen?: boolean;
  probing?: boolean;
  resetConfirming?: boolean;
  panelRef?: RefObject<HTMLDivElement | null>;
  onAdvancedToggle?: (open: boolean) => void;
  onPanelClick?: (event: MouseEvent) => void;
  onBack?: () => void;
  onSelectActivationMode?: (mode: "opt_in" | "always_on") => void;
  onSelectDefaultExecutor?: (name: ExecutorName) => void;
  onToggleExecutor?: (name: ExecutorName) => void;
  onProbeExecutors?: () => void;
  onExecutorLogin?: (name: ExecutorName) => void;
  loginBusyExecutor?: string;
  onSelectLanguage?: (language: UiLanguage) => void;
  onToggleSidebarTitle?: (enabled: boolean) => void;
  onCleanup?: () => void;
  onCopyDiagnostics?: () => void;
  onOpenLogs?: () => void;
  onCheckUpdate?: () => void;
  onSelfUpgrade?: () => void;
  onResetClick?: () => void;
  onResetDisarm?: () => void;
}

const FALLBACK_SETTINGS: CockpitUiSettings = {
  sessionActivationMode: "opt_in",
  defaultExecutor: "dsh",
  disabledExecutors: [],
  language: "auto",
  sidebarTitleStatus: true,
  envOverrides: {},
};

function cleanVersionLine(info: CockpitBuildInfo | null): string {
  if (!info) return "";
  return info.version ? `Brawn v${info.version}` : "Brawn";
}

function DrawerFooter({
  backendBuildInfo,
  uiBuildInfo,
  supportsSidecar,
  resetConfirming = false,
  onResetClick,
  onResetDisarm,
}: {
  backendBuildInfo: CockpitBuildInfo | null;
  uiBuildInfo: CockpitBuildInfo | null;
  supportsSidecar: boolean;
  resetConfirming?: boolean;
  onResetClick?: () => void;
  onResetDisarm?: () => void;
}): VNode {
  const display = backendBuildInfo ?? uiBuildInfo;
  const line = cleanVersionLine(display);
  const mismatch = isBuildMismatch(backendBuildInfo, uiBuildInfo);
  return (
    <footer
      class="gr-settings-footer"
      data-settings-build-footer={display ? true : undefined}
    >
      <div class="gr-settings-footer-meta">
        {line ? <span class="gr-settings-build-line">{line}</span> : null}
        {mismatch ? (
          <span class="gr-settings-build-mismatch" data-build-mismatch={true}>
            {t(
              supportsSidecar
                ? "settings.buildMismatch"
                : "settings.buildMismatchBrowser",
            )}
          </span>
        ) : null}
      </div>
      <button
        class="gi-btn gi-settings-danger"
        type="button"
        data-reset-defaults={true}
        data-confirming={resetConfirming ? "true" : undefined}
        onClick={() => onResetClick?.()}
        onBlur={() => {
          if (resetConfirming) onResetDisarm?.();
        }}
      >
        {resetConfirming
          ? t("settings.reset.confirm")
          : t("settings.reset.button")}
      </button>
    </footer>
  );
}

export function SettingsPanel({
  state,
  errorMessage = "",
  uiBuildInfo = getUiBuildInfo(),
  environment = {},
  advancedOpen = false,
  probing = false,
  resetConfirming = false,
  panelRef,
  onAdvancedToggle,
  onPanelClick,
  onBack,
  onSelectActivationMode,
  onSelectDefaultExecutor,
  onToggleExecutor,
  onProbeExecutors,
  onExecutorLogin,
  loginBusyExecutor,
  onSelectLanguage,
  onToggleSidebarTitle,
  onCleanup,
  onCopyDiagnostics,
  onOpenLogs,
  onCheckUpdate,
  onSelfUpgrade,
  onResetClick,
  onResetDisarm,
}: SettingsPanelProps): VNode {
  const settings = state?.settings ?? FALLBACK_SETTINGS;
  const safeState: CockpitState =
    state ??
    ({
      settings,
      executors: [],
    } as unknown as CockpitState);
  const hostId = resolveHostId(state);
  const hostCaps = resolveHostCapabilities(state?.hostCapabilities, hostId);

  return (
    <div
      ref={panelRef}
      class="gi-settings-panel"
      data-settings-view={true}
      role="dialog"
      aria-modal="true"
      aria-label={t("settings.title")}
      onClick={onPanelClick}
    >
      <header class="gi-settings-top">
        <button
          class="gi-settings-back"
          type="button"
          data-settings-back={true}
          onClick={() => onBack?.()}
        >
          {t("view.back")}
        </button>
        <div class="gi-settings-title">
          <strong>{t("settings.title")}</strong>
        </div>
      </header>
      {errorMessage ? (
        <div
          class="gi-settings-error"
          role="alert"
          data-settings-error={true}
        >
          {errorMessage}
        </div>
      ) : null}
      <div class="gi-settings-body">
        <SettingsGroup
          groupKey="orchestration"
          title={t("settings.group.orchestration")}
          items={[
            <SessionActivationSection
              key="activation"
              settings={settings}
              hostId={hostId}
              supportsHookInjection={hostCaps.supportsHookInjection}
              onSelectActivationMode={onSelectActivationMode}
            />,
            <AgentsSection
              key="agents"
              state={safeState}
              probing={probing}
              onSelectDefaultExecutor={onSelectDefaultExecutor}
              onToggleExecutor={onToggleExecutor}
              onProbeExecutors={onProbeExecutors}
              onExecutorLogin={onExecutorLogin}
              loginBusyExecutor={loginBusyExecutor}
            />,
          ]}
        />
        <SettingsGroup
          groupKey="interface"
          title={t("settings.group.interface")}
          items={[
            <LanguageSection
              key="language"
              settings={settings}
              onSelectLanguage={onSelectLanguage}
            />,
            hostCaps.supportsSidebarTitle ? (
              <SidebarTitleSection
                key="sidebar"
                settings={settings}
                onToggleSidebarTitle={onToggleSidebarTitle}
              />
            ) : null,
          ]}
        />
        <details
          class="gi-settings-advanced"
          data-settings-advanced={true}
          open={advancedOpen}
          onToggle={(event) => {
            const el = event.currentTarget as HTMLDetailsElement;
            onAdvancedToggle?.(
              typeof el.open === "boolean" ? el.open : el.hasAttribute("open"),
            );
          }}
        >
          <summary class="gi-settings-advanced-summary">
            {t("settings.maintenance.title")}
          </summary>
          <div class="gi-settings-advanced-body">
            <MaintenanceSection
              state={safeState}
              card={environment}
              uiBuildInfo={uiBuildInfo}
              hostId={hostId}
              supportsSidecar={hostCaps.supportsSidecar}
              supportsNativeWake={hostCaps.supportsNativeWake}
              onCleanup={onCleanup}
              onCopyDiagnostics={onCopyDiagnostics}
              onOpenLogs={onOpenLogs}
              onCheckUpdate={onCheckUpdate}
              onSelfUpgrade={onSelfUpgrade}
            />
          </div>
        </details>
      </div>
      <DrawerFooter
        backendBuildInfo={state?.buildInfo ?? null}
        uiBuildInfo={uiBuildInfo}
        supportsSidecar={hostCaps.supportsSidecar}
        resetConfirming={resetConfirming}
        onResetClick={onResetClick}
        onResetDisarm={onResetDisarm}
      />
    </div>
  );
}
