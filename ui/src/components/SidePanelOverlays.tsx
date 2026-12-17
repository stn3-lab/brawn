/** @jsxImportSource preact */
/**
 * Preact overlay and chrome components for SidePanel:
 * - Critical update banner & Marketplace migration card (`SidePanelUpdateBanners`)
 * - Inline normal-update panel (`SidePanelUpdatePanel`)
 * - Boot/tool error banner with Retry action (`SidePanelErrorBanner`)
 * - Top-bar-left orchestration switch & reconnect button (`SidePanelTopbarLeft`)
 */

import type { VNode } from "preact";
import type { CockpitUpdate } from "../cockpit/cockpitContract";
import type { EventStreamStatus } from "../cockpit/httpClient";
import { t } from "../i18n";

export type MigrationStep = "idle" | "confirm" | "busy" | "ready";

export interface MigrationResult {
  deepLink: string;
  cliCommand: string;
}

export interface SidePanelUpdateBannersProps {
  update: CockpitUpdate | null;
  isCritical: boolean;
  showMigration: boolean;
  upgradedVersion: string;
  upgradeBusy: boolean;
  migrationStep: MigrationStep;
  migrationResult: MigrationResult | null;
  onUpgrade?: () => void;
  onCopyCommand?: () => void;
  onMigrationDismiss?: () => void;
  onMigrationStart?: () => void;
  onMigrationConfirm?: () => void;
  onMigrationCancel?: () => void;
  onMigrationCopyCli?: () => void;
}

export function SidePanelUpdateBanners({
  update,
  isCritical,
  showMigration,
  upgradedVersion,
  upgradeBusy,
  migrationStep,
  migrationResult,
  onUpgrade,
  onCopyCommand,
  onMigrationDismiss,
  onMigrationStart,
  onMigrationConfirm,
  onMigrationCancel,
  onMigrationCopyCli,
}: SidePanelUpdateBannersProps): VNode | null {
  const showCritical = isCritical && Boolean(update?.latestVersion);
  if (!showCritical && !showMigration) return null;

  const criticalVersion = update?.latestVersion ?? "";
  const summary = update?.summary || t("update.defaultSummary");
  const migrationBusy = migrationStep === "busy";

  return (
    <>
      {showCritical && update ? (
        <section
          class="side-update-critical"
          data-update-critical-banner={true}
          role="alert"
        >
          <div class="side-update-critical-head">
            <strong class="side-update-critical-title">
              {t("update.criticalTitle", { version: criticalVersion })}
            </strong>
          </div>
          <p class="side-update-summary">{summary}</p>
          {upgradedVersion ? (
            <div class="side-update-reload" data-update-reload={true}>
              {t("update.reloadRequired", { version: upgradedVersion })}
            </div>
          ) : (
            <div class="side-update-actions">
              {update.canSelfUpgrade ? (
                <button
                  class="gi-btn side-update-primary"
                  type="button"
                  data-update-upgrade={true}
                  disabled={upgradeBusy}
                  onClick={() => onUpgrade?.()}
                >
                  {upgradeBusy ? t("update.upgrading") : t("update.upgradeNow")}
                </button>
              ) : null}
              <button
                class="gi-btn quiet"
                type="button"
                data-update-copy={true}
                onClick={() => onCopyCommand?.()}
              >
                {t("update.copyCommand")}
              </button>
            </div>
          )}
        </section>
      ) : null}
      {showMigration ? (
        <section class="side-migration-card" data-marketplace-migration={true}>
          <div class="side-migration-head">
            <strong class="side-migration-title">
              {t("update.migration.title")}
            </strong>
            <button
              class="side-update-panel-close"
              type="button"
              data-migration-dismiss={true}
              aria-label={t("update.migration.dismiss")}
              title={t("update.migration.dismiss")}
              onClick={() => onMigrationDismiss?.()}
            >
              ×
            </button>
          </div>
          {migrationStep === "ready" && migrationResult ? (
            <>
              <p class="side-update-summary">
                {t("update.migration.readyTitle")}
              </p>
              <div class="side-update-actions">
                <a
                  class="gi-btn side-update-primary"
                  data-migration-deeplink={true}
                  href={migrationResult.deepLink}
                >
                  {t("update.migration.openLink")}
                </a>
                <button
                  class="gi-btn quiet"
                  type="button"
                  data-migration-copy-cli={true}
                  onClick={() => onMigrationCopyCli?.()}
                >
                  {t("update.migration.copyCli")}
                </button>
              </div>
              <code class="side-update-cmd mono" data-migration-cli={true}>
                {migrationResult.cliCommand}
              </code>
            </>
          ) : migrationStep === "confirm" || migrationBusy ? (
            <>
              <p class="side-update-summary">
                {t("update.migration.confirmHint")}
              </p>
              <div class="side-update-actions">
                <button
                  class="gi-btn side-update-primary"
                  type="button"
                  data-migration-confirm={true}
                  disabled={migrationBusy}
                  onClick={() => onMigrationConfirm?.()}
                >
                  {migrationBusy
                    ? t("update.migration.working")
                    : t("update.migration.confirm")}
                </button>
                <button
                  class="gi-btn quiet"
                  type="button"
                  data-migration-cancel={true}
                  disabled={migrationBusy}
                  onClick={() => onMigrationCancel?.()}
                >
                  {t("common.cancel")}
                </button>
              </div>
            </>
          ) : (
            <>
              <p class="side-update-summary">{t("update.migration.body")}</p>
              <div class="side-update-actions">
                <button
                  class="gi-btn quiet"
                  type="button"
                  data-migration-start={true}
                  onClick={() => onMigrationStart?.()}
                >
                  {t("update.migration.start")}
                </button>
              </div>
            </>
          )}
        </section>
      ) : null}
    </>
  );
}

export interface SidePanelUpdatePanelProps {
  update: CockpitUpdate;
  upgradedVersion: string;
  upgradeBusy: boolean;
  onClose?: () => void;
  onUpgrade?: () => void;
  onCopyCommand?: () => void;
  onDismiss?: () => void;
}

export function SidePanelUpdatePanel({
  update,
  upgradedVersion,
  upgradeBusy,
  onClose,
  onUpgrade,
  onCopyCommand,
  onDismiss,
}: SidePanelUpdatePanelProps): VNode {
  const version = update.latestVersion || upgradedVersion;
  const summary = update.summary || t("update.defaultSummary");

  return (
    <>
      <div class="side-update-panel-head">
        <strong class="side-update-panel-title">
          {t("update.title", { version })}
        </strong>
        <button
          class="side-update-panel-close"
          type="button"
          data-update-panel-close={true}
          aria-label={t("common.close")}
          onClick={() => onClose?.()}
        >
          ×
        </button>
      </div>
      <p class="side-update-summary">{summary}</p>
      {upgradedVersion ? (
        <div class="side-update-reload" data-update-reload={true}>
          {t("update.reloadRequired", { version: upgradedVersion })}
        </div>
      ) : (
        <div class="side-update-actions">
          {update.canSelfUpgrade ? (
            <button
              class="gi-btn side-update-primary"
              type="button"
              data-update-upgrade={true}
              disabled={upgradeBusy}
              onClick={() => onUpgrade?.()}
            >
              {upgradeBusy ? t("update.upgrading") : t("update.upgradeNow")}
            </button>
          ) : null}
          <button
            class="gi-btn quiet"
            type="button"
            data-update-copy={true}
            onClick={() => onCopyCommand?.()}
          >
            {t("update.copyCommand")}
          </button>
          <button
            class="gi-btn quiet"
            type="button"
            data-update-dismiss={true}
            onClick={() => onDismiss?.()}
          >
            {t("update.skipVersion")}
          </button>
        </div>
      )}
    </>
  );
}

export interface SidePanelErrorBannerProps {
  toolError: string;
  onRetry?: () => void;
}

export function SidePanelErrorBanner({
  toolError,
  onRetry,
}: SidePanelErrorBannerProps): VNode | null {
  if (!toolError) return null;
  return (
    <div class="canvas-banner danger" role="alert">
      {toolError}
      {onRetry ? (
        <>
          {" "}
          <button
            class="canvas-retry"
            type="button"
            data-side-retry={true}
            onClick={(event) => {
              event.preventDefault();
              onRetry();
            }}
          >
            {t("common.retry")}
          </button>
        </>
      ) : null}
    </div>
  );
}

export interface SidePanelSessionModeToggleProps {
  visible: boolean;
  enabled: boolean;
  busy: boolean;
  onToggle?: () => void;
}

export function SidePanelSessionModeToggle({
  visible,
  enabled,
  busy,
  onToggle,
}: SidePanelSessionModeToggleProps): VNode {
  const label = enabled ? t("session.mode.active") : t("session.mode.standby");
  const tip = enabled
    ? t("session.mode.activeHint")
    : t("session.mode.standbyHint");

  return (
    <button
      class={`side-mode-toggle${enabled ? " is-active" : " is-standby"}`}
      type="button"
      role="switch"
      aria-checked={enabled ? "true" : "false"}
      data-session-mode={enabled ? "active" : "standby"}
      hidden={!visible}
      disabled={busy}
      title={visible ? tip : undefined}
      aria-label={visible ? tip : undefined}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggle?.();
      }}
    >
      <span class="side-mode-track" aria-hidden="true">
        <span class="side-mode-thumb" />
      </span>
      <span class="side-mode-label">{label}</span>
    </button>
  );
}

export interface SidePanelReconnectButtonProps {
  status: EventStreamStatus;
  onReconnect?: () => void;
}

export function SidePanelReconnectButton({
  status,
  onReconnect,
}: SidePanelReconnectButtonProps): VNode {
  const isReconnecting = status === "reconnecting";
  const isDisconnected = status === "disconnected";
  const degraded = isReconnecting || isDisconnected;
  const tip = isReconnecting
    ? t("connection.reconnecting")
    : t("connection.disconnected");

  return (
    <button
      class={`side-conn-btn${isReconnecting ? " is-reconnecting" : ""}${isDisconnected ? " is-disconnected" : ""}`}
      type="button"
      data-side-reconnect={true}
      data-conn-status={degraded ? status : undefined}
      hidden={!degraded}
      title={degraded ? tip : undefined}
      aria-label={degraded ? `${tip} · ${t("connection.refreshNow")}` : undefined}
      onClick={() => onReconnect?.()}
    >
      {degraded ? (
        <>
          <span class="side-conn-dot" aria-hidden="true" />
          <span>{t("connection.refreshNow")}</span>
        </>
      ) : null}
    </button>
  );
}

export interface SidePanelTopbarLeftProps {
  modeVisible: boolean;
  modeEnabled: boolean;
  modeBusy: boolean;
  onToggleMode?: () => void;
  connectionStatus: EventStreamStatus;
  onReconnect?: () => void;
}

export function SidePanelTopbarLeft({
  modeVisible,
  modeEnabled,
  modeBusy,
  onToggleMode,
  connectionStatus,
  onReconnect,
}: SidePanelTopbarLeftProps): VNode {
  return (
    <>
      <SidePanelSessionModeToggle
        visible={modeVisible}
        enabled={modeEnabled}
        busy={modeBusy}
        onToggle={onToggleMode}
      />
      <SidePanelReconnectButton
        status={connectionStatus}
        onReconnect={onReconnect}
      />
    </>
  );
}
