/** @jsxImportSource preact */
/**
 * Preact overlay and chrome components for SidePanel:
 * - Critical update banner & Marketplace migration card (`SidePanelUpdateBanners`)
 * - Inline normal-update panel (`SidePanelUpdatePanel`)
 * - Boot/tool error banner with Retry action (`SidePanelErrorBanner`)
 * - Footer centered session mode capsule (`SidePanelSessionModeToggle`) & reconnect button (`SidePanelReconnectButton`)
 */

import type { VNode } from "preact";
import {
  reloadRequiredKey,
  sessionActiveHintKey,
  type CockpitUpdate,
} from "../cockpit/cockpitContract";
import type { EventStreamStatus } from "../cockpit/httpClient";
import { t } from "../i18n";

export type MigrationStep = "idle" | "confirm" | "busy" | "ready";

export interface MigrationResult {
  deepLink: string;
  cliCommand: string;
}

export interface SidePanelUpdateBannersProps {
  update: CockpitUpdate | null;
  hostId?: string;
  supportsSidecar?: boolean;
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
  hostId = "agy",
  supportsSidecar = true,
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
              {t(reloadRequiredKey(hostId, supportsSidecar), {
                version: upgradedVersion,
              })}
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
  hostId?: string;
  supportsSidecar?: boolean;
  upgradedVersion: string;
  upgradeBusy: boolean;
  onClose?: () => void;
  onUpgrade?: () => void;
  onCopyCommand?: () => void;
  onDismiss?: () => void;
}

export function SidePanelUpdatePanel({
  update,
  hostId = "agy",
  supportsSidecar = true,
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
          {t(reloadRequiredKey(hostId, supportsSidecar), {
            version: upgradedVersion,
          })}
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
  hostId?: string;
  /** True while waiting for Brain Orb boot to finish before lighting up the Active capsule. */
  revealPending?: boolean;
  /** True once a post-boot choreographed reveal triggers its in-place ignition transition. */
  revealing?: boolean;
  /** Suppress Standby hover glow right after pausing via the capsule until pointer/focus leaves. */
  suppressStandbyHover?: boolean;
  onClearStandbyHoverSuppress?: () => void;
  onToggle?: () => void;
}

export function SidePanelSessionModeToggle({
  visible,
  enabled,
  busy,
  hostId = "agy",
  revealPending = false,
  revealing = false,
  suppressStandbyHover = false,
  onClearStandbyHoverSuppress,
  onToggle,
}: SidePanelSessionModeToggleProps): VNode {
  const isVisualActive = enabled && !revealPending;
  const isDisabled = busy || revealPending;
  const hoverSuppressed = !isVisualActive && suppressStandbyHover;
  const label = isVisualActive
    ? t("session.mode.active")
    : t("session.mode.standby");
  const tip = isVisualActive
    ? t(sessionActiveHintKey(hostId))
    : t("session.mode.standbyHint");
  const revealState = !visible
    ? "hidden"
    : revealPending
      ? "pending"
      : isVisualActive && revealing
        ? "revealing"
        : "visible";

  return (
    <span
      class="side-mode-capsule-wrap"
      hidden={!visible}
      onMouseLeave={() => {
        if (hoverSuppressed) onClearStandbyHoverSuppress?.();
      }}
      onPointerLeave={() => {
        if (hoverSuppressed) onClearStandbyHoverSuppress?.();
      }}
    >
      <button
        class={`side-mode-capsule${isVisualActive ? " is-active" : " is-standby"}${isVisualActive && revealing ? " is-revealing" : ""}`}
        type="button"
        role="switch"
        aria-checked={enabled ? "true" : "false"}
        data-session-mode={enabled ? "active" : "standby"}
        data-reveal-state={revealState}
        data-hover-suppressed={hoverSuppressed ? "true" : undefined}
        hidden={!visible}
        disabled={isDisabled}
        title={visible ? tip : undefined}
        aria-label={visible ? tip : undefined}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (isDisabled) return;
          onToggle?.();
        }}
        onBlur={() => {
          if (isDisabled) return;
          if (hoverSuppressed) onClearStandbyHoverSuppress?.();
        }}
      >
        <span class="side-mode-indicator" aria-hidden="true">
          {isVisualActive ? (
            <>
              <span class="side-mode-dot" />
              <svg
                class="side-mode-pause-icon"
                viewBox="0 0 12 12"
                width="10"
                height="10"
                fill="currentColor"
                aria-hidden="true"
                focusable="false"
              >
                <rect x="2.5" y="2" width="2.4" height="8" rx="0.8" />
                <rect x="7.1" y="2" width="2.4" height="8" rx="0.8" />
              </svg>
            </>
          ) : (
            <svg
              class="side-mode-power-icon"
              viewBox="0 0 24 24"
              width="11"
              height="11"
              fill="none"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M12 3v8" />
              <path d="M6.34 6.64a8 8 0 1 0 11.32 0" />
            </svg>
          )}
        </span>
        <span class="side-mode-label">{label}</span>
      </button>
    </span>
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


