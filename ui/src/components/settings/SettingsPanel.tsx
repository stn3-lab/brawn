/** @jsxImportSource preact */
/**
 * Root Preact component for the full-panel slide-over Settings drawer.
 *
 * Shows 4 lean, zero-jargon controls on the main screen plus a single
 * Maintenance & Diagnostics collapsible and a clean footer with version + Reset.
 */

import type { VNode } from "preact";
import { t } from "../../i18n";
import { getUiBuildInfo, isBuildMismatch } from "../../cockpit/buildInfo";
import { resolveHostCapabilities } from "../../cockpit/contract/settings";
import type {
  CockpitBuildInfo,
  CockpitState,
  CockpitUiSettings,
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
  onAdvancedToggle?: (open: boolean) => void;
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
}: {
  backendBuildInfo: CockpitBuildInfo | null;
  uiBuildInfo: CockpitBuildInfo | null;
  supportsSidecar: boolean;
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
      >
        {t("settings.reset.button")}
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
  onAdvancedToggle,
}: SettingsPanelProps): VNode {
  const settings = state?.settings ?? FALLBACK_SETTINGS;
  const safeState: CockpitState =
    state ??
    ({
      settings,
      executors: [],
    } as unknown as CockpitState);
  const hostCaps = resolveHostCapabilities(state?.hostCapabilities);

  return (
    <div
      class="gi-settings-panel"
      data-settings-view={true}
      role="dialog"
      aria-modal="true"
      aria-label={t("settings.title")}
    >
      <header class="gi-settings-top">
        <button
          class="gi-settings-back"
          type="button"
          data-settings-back={true}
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
            <SessionActivationSection key="activation" settings={settings} />,
            <AgentsSection key="agents" state={safeState} />,
          ]}
        />
        <SettingsGroup
          groupKey="interface"
          title={t("settings.group.interface")}
          items={[
            <LanguageSection key="language" settings={settings} />,
            hostCaps.supportsSidebarTitle ? (
              <SidebarTitleSection key="sidebar" settings={settings} />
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
              supportsSidecar={hostCaps.supportsSidecar}
            />
          </div>
        </details>
      </div>
      <DrawerFooter
        backendBuildInfo={state?.buildInfo ?? null}
        uiBuildInfo={uiBuildInfo}
        supportsSidecar={hostCaps.supportsSidecar}
      />
    </div>
  );
}
