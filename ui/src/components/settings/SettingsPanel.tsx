/** @jsxImportSource preact */
/**
 * Root Preact component for the full-panel slide-over Settings drawer.
 *
 * Adapts host-specific controls using `state.hostCapabilities` (defaulting to
 * full Antigravity support when absent so existing fixtures stay unchanged).
 */

import type { VNode } from "preact";
import { t } from "../../i18n";
import {
  formatBuildLine,
  getUiBuildInfo,
  isBuildMismatch,
} from "../../cockpit/buildInfo";
import { resolveHostCapabilities } from "../../cockpit/contract/settings";
import type {
  CockpitBuildInfo,
  CockpitState,
  CockpitUiSettings,
} from "../../cockpit/contract/types";
import {
  AutoOpenPanelSection,
  InterjectedSection,
  SidebarTitleSection,
} from "./AutomationSections";
import { ContextSection, TtlSection } from "./ContextSections";
import {
  DeveloperSection,
  EnvironmentSection,
  LanguageSection,
  UpdateSection,
} from "./InterfaceSections";
import {
  AgentsSection,
  GuardsSection,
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
  delegationGranularity: "balanced",
  defaultExecutor: "dsh",
  disabledExecutors: [],
  strictDelegate: true,
  pollGuardEnabled: true,
  contextWarnPct: 60,
  contextCriticalPct: 80,
  ttlWarningEnabled: true,
  ttlWarningMinutes: 5,
  language: "auto",
  theme: "auto",
  developerToolsEnabled: false,
  sidebarTitleStatus: true,
  sidebarTitleStyle: "emoji",
  interjectedWakeMode: "auto_after_grace",
  interjectedWakeGraceSec: 15,
  dshReasoningEffort: "inherit",
  dshExplorerReasoningEffort: "inherit",
  autoOpenPanel: true,
  updateCheckEnabled: true,
  envOverrides: {},
};

function BuildFooter({
  backendBuildInfo,
  uiBuildInfo,
  supportsSidecar,
}: {
  backendBuildInfo: CockpitBuildInfo | null;
  uiBuildInfo: CockpitBuildInfo | null;
  supportsSidecar: boolean;
}): VNode | null {
  const display = backendBuildInfo ?? uiBuildInfo;
  if (!display) return null;
  const line = formatBuildLine(display);
  if (!line) return null;
  const mismatch = isBuildMismatch(backendBuildInfo, uiBuildInfo);
  return (
    <footer class="gr-settings-footer" data-settings-build-footer={true}>
      <span class="gr-settings-build-line">{line}</span>
      {mismatch ? (
        <span class="gr-settings-build-mismatch" data-build-mismatch={true}>
          {t(
            supportsSidecar
              ? "settings.buildMismatch"
              : "settings.buildMismatchBrowser",
          )}
        </span>
      ) : null}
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
          <span>{t("settings.subtitle")}</span>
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
            <GuardsSection key="guards" settings={settings} />,
          ]}
        />
        <SettingsGroup
          groupKey="automation"
          title={t("settings.group.automation")}
          items={[
            <AutoOpenPanelSection
              key="panel"
              settings={settings}
              supportsSidecar={hostCaps.supportsSidecar}
            />,
            <InterjectedSection key="interjected" settings={settings} />,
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
            {t("settings.advanced.title")}
          </summary>
          <div class="gi-settings-advanced-body">
            <SettingsGroup
              groupKey="context"
              title={t("settings.group.context")}
              items={[
                <ContextSection key="context" settings={settings} />,
                <TtlSection key="ttl" settings={settings} />,
              ]}
            />
            <SettingsGroup
              groupKey="interface"
              title={t("settings.group.interface")}
              items={[
                <LanguageSection key="language" settings={settings} />,
                <DeveloperSection key="developer" settings={settings} />,
                <UpdateSection
                  key="update"
                  state={safeState}
                  card={environment}
                  supportsSidecar={hostCaps.supportsSidecar}
                />,
                <EnvironmentSection
                  key="environment"
                  state={safeState}
                  card={environment}
                />,
              ]}
            />
          </div>
        </details>
      </div>
      <BuildFooter
        backendBuildInfo={state?.buildInfo ?? null}
        uiBuildInfo={uiBuildInfo}
        supportsSidecar={hostCaps.supportsSidecar}
      />
    </div>
  );
}
