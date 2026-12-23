/** @jsxImportSource preact */
/**
 * Preact component for the Star Map Pending Action Capsule.
 *
 * 2-state model:
 * - `auto`: waiting to report automatically -> concise text + Report now + Defer
 * - `manual`: deferred / manual confirmation -> concise text + Report + × (dismiss)
 */

import type { VNode } from "preact";
import { useLayoutEffect, useState } from "preact/hooks";
import type { CockpitPendingCompletion } from "../../cockpit/cockpitContract";
import { t } from "../../i18n";

export type PendingCapsuleAction = "report" | "dismiss" | "hold";

export interface PendingCapsuleActionPayload {
  action: PendingCapsuleAction;
  id?: string;
  all: boolean;
  autoOnly: boolean;
}

export interface PendingCapsuleProps {
  items: readonly CockpitPendingCompletion[];
  expanded?: boolean;
  busy?: ReadonlySet<string>;
  now?: number;
  /** Render a stable countdown placeholder (`…`) for signature comparisons. */
  countdownPlaceholder?: boolean;
  onToggle?: () => void;
  onAction?: (payload: PendingCapsuleActionPayload) => void;
}

type CapsuleMode = "auto" | "manual";

function pendingStatusOf(item: CockpitPendingCompletion): string {
  return item.autoReturnStatus ?? "manual_held";
}

function isAutoItem(item: CockpitPendingCompletion): boolean {
  const status = pendingStatusOf(item);
  return status === "counting_down" || status === "waiting_idle";
}

function countdownSeconds(
  items: readonly CockpitPendingCompletion[],
  now: number,
): number {
  const targets = items
    .filter((item) => pendingStatusOf(item) === "counting_down")
    .map((item) => item.autoReturnAt)
    .filter(
      (value): value is number =>
        typeof value === "number" && Number.isFinite(value),
    );
  if (targets.length === 0) return 0;
  return Math.max(0, Math.ceil((Math.min(...targets) - now) / 1000));
}

function titleOf(item: CockpitPendingCompletion): string {
  return item.title.trim() || t("pending.untitled");
}

function ManualStatusCopy({
  item,
}: {
  item: CockpitPendingCompletion;
}): VNode | null {
  // Only explain an explicitly held/switch item. Legacy payloads (no new
  // fields) keep the original quiet capsule.
  if (item.autoReturnStatus === undefined && item.holdReason === undefined) {
    return null;
  }
  const status = pendingStatusOf(item);
  let text: string;
  if (
    status === "manual_topic_switched" ||
    item.holdReason === "topic_switched"
  ) {
    text = t("pending.topicSwitched");
  } else if (status === "manual_mode" || item.holdReason === "manual_mode") {
    text = t("pending.manualMode");
  } else if (
    status === "manual_paused" ||
    item.holdReason === "orchestration_paused"
  ) {
    text = t("pending.pausedStatus");
  } else {
    text = t("pending.heldStatus");
  }
  return (
    <span class="gi-star-pending-status" data-pending-status={true}>
      {text}
    </span>
  );
}

function PendingActionButtons({
  id,
  mode,
  busy,
  disabled,
  onAction,
}: {
  id: string;
  mode: CapsuleMode;
  busy: ReadonlySet<string>;
  disabled: boolean;
  onAction?: (payload: PendingCapsuleActionPayload) => void;
}): VNode {
  const reportBusy = busy.has(`${id}:report`);
  if (mode === "manual") {
    return (
      <button
        class="gi-btn is-primary gi-star-pending-report"
        type="button"
        data-pending-act="report"
        data-pending-id={id}
        disabled={disabled}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onAction?.({ action: "report", id, all: false, autoOnly: false });
        }}
      >
        {reportBusy ? "…" : t("pending.reportShort")}
      </button>
    );
  }
  const holdBusy = busy.has(`${id}:hold`);
  return (
    <span class="gi-star-pending-actions">
      <button
        class="gi-btn is-primary gi-star-pending-report"
        type="button"
        data-pending-act="report"
        data-pending-id={id}
        disabled={disabled}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onAction?.({ action: "report", id, all: false, autoOnly: false });
        }}
      >
        {reportBusy ? "…" : t("pending.reportNow")}
      </button>
      <button
        class="gi-btn quiet gi-star-pending-hold"
        type="button"
        data-pending-act="hold"
        data-pending-id={id}
        disabled={disabled}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onAction?.({ action: "hold", id, all: false, autoOnly: false });
        }}
      >
        {holdBusy ? "…" : t("pending.hold")}
      </button>
    </span>
  );
}

export function PendingCapsule({
  items,
  expanded: expandedProp = false,
  busy: busyProp,
  now: nowProp,
  countdownPlaceholder = false,
  onToggle,
  onAction,
}: PendingCapsuleProps): VNode | null {
  const hasCountingDown =
    items.length > 0 &&
    nowProp === undefined &&
    !countdownPlaceholder &&
    items.some(
      (item) =>
        pendingStatusOf(item) === "counting_down" &&
        typeof item.autoReturnAt === "number" &&
        Number.isFinite(item.autoReturnAt),
    );
  const [tickNow, setTickNow] = useState<number>(() => Date.now());

  useLayoutEffect(() => {
    if (!hasCountingDown || items.length === 0) return;
    setTickNow(Date.now());
    const timer = globalThis.setInterval(() => {
      setTickNow(Date.now());
    }, 1000);
    return () => {
      globalThis.clearInterval(timer);
    };
  }, [hasCountingDown, items.length === 0]);

  if (items.length === 0) return null;

  const expanded = items.length > 1 && expandedProp === true;
  const busy = busyProp ?? new Set<string>();
  const isBusy = busy.size > 0;
  const now = typeof nowProp === "number" ? nowProp : tickNow;
  const mode: CapsuleMode = items.some(isAutoItem) ? "auto" : "manual";
  const single = items[0] as CockpitPendingCompletion;
  const autoItems = items.filter(isAutoItem);
  const hasManualSiblings = autoItems.length < items.length;
  const hasAutoCountdown = items.some(
    (item) => pendingStatusOf(item) === "counting_down",
  );
  const countdownValue = countdownPlaceholder
    ? "…"
    : countdownSeconds(items, now);
  const summary =
    mode === "auto"
      ? hasAutoCountdown
        ? t("pending.countdown", { n: items.length, s: countdownValue })
        : t("pending.waitingIdle", { n: items.length })
      : items.length === 1
        ? t("pending.item")
        : t("pending.summary", { n: items.length });
  const showCountdownAttr = mode === "auto" && hasAutoCountdown;
  const toggleLabel = expanded ? t("pending.collapse") : t("pending.expand");

  const fire = (
    event: Event,
    payload: PendingCapsuleActionPayload,
  ): void => {
    event.preventDefault();
    event.stopPropagation();
    onAction?.(payload);
  };

  return (
    <div
      class={`gi-star-pending${isBusy ? " is-busy" : ""}${items.length === 1 ? " is-single" : " is-multi"}${mode === "auto" ? " is-auto" : ""}`}
      data-star-pending-card={true}
      data-pending-auto-status={mode}
      role="region"
      aria-label={t("pending.title")}
      aria-busy={isBusy ? "true" : "false"}
    >
      <span
        class="gi-star-pending-live"
        data-pending-live={true}
        aria-live="polite"
      >
        {summary}
      </span>

      {items.length === 1 ? (
        mode === "manual" ? (
          <div class="gi-star-pending-single" data-star-pending-single={true}>
            <div class="gi-star-pending-single-head">
              <span class="gi-star-pending-pulse" aria-hidden="true" />
              <span class="gi-star-pending-title" title={summary}>
                {summary}
              </span>
              <button
                class="gi-star-pending-dismiss"
                type="button"
                data-pending-act="dismiss"
                data-pending-id={single.id}
                aria-label={t("pending.dismissItem")}
                title={t("pending.dismissItem")}
                disabled={isBusy}
                onClick={(event) =>
                  fire(event, {
                    action: "dismiss",
                    id: single.id,
                    all: false,
                    autoOnly: false,
                  })
                }
              >
                {busy.has(`${single.id}:dismiss`) ? "…" : "×"}
              </button>
            </div>
            <div class="gi-star-pending-single-body">
              <span class="gi-star-pending-name" title={titleOf(single)}>
                {titleOf(single)}
              </span>
              <ManualStatusCopy item={single} />
              <PendingActionButtons
                id={single.id}
                mode="manual"
                busy={busy}
                disabled={isBusy}
                onAction={onAction}
              />
            </div>
          </div>
        ) : (
          <div class="gi-star-pending-single" data-star-pending-single={true}>
            <div class="gi-star-pending-single-head">
              <span class="gi-star-pending-pulse" aria-hidden="true" />
              <span
                class="gi-star-pending-title"
                title={summary}
                data-pending-countdown={showCountdownAttr ? true : undefined}
                data-pending-count={
                  showCountdownAttr ? String(items.length) : undefined
                }
              >
                {summary}
              </span>
            </div>
            <div class="gi-star-pending-single-body">
              <span class="gi-star-pending-name" title={titleOf(single)}>
                {titleOf(single)}
              </span>
              <PendingActionButtons
                id={single.id}
                mode="auto"
                busy={busy}
                disabled={isBusy}
                onAction={onAction}
              />
            </div>
          </div>
        )
      ) : mode === "manual" ? (
        <div class="gi-star-pending-bar">
          <button
            class="gi-star-pending-summary"
            type="button"
            data-pending-toggle={true}
            aria-expanded={expanded ? "true" : "false"}
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onToggle?.();
            }}
          >
            <span class="gi-star-pending-pulse" aria-hidden="true" />
            <span class="gi-star-pending-copy">
              <span class="gi-star-pending-title">{summary}</span>
            </span>
            <span class="gi-star-pending-chevron" aria-hidden="true">
              {expanded ? "▴" : "▾"}
            </span>
          </button>
          <span class="gi-star-pending-actions">
            <button
              class="gi-btn is-primary gi-star-pending-report"
              type="button"
              data-pending-act="report"
              data-pending-all="1"
              disabled={isBusy}
              onClick={(event) =>
                fire(event, { action: "report", all: true, autoOnly: false })
              }
            >
              {busy.has("all:report") ? "…" : t("pending.reportAll")}
            </button>
            <button
              class="gi-star-pending-dismiss"
              type="button"
              data-pending-act="dismiss"
              data-pending-all="1"
              aria-label={t("pending.dismissAll")}
              title={t("pending.dismissAll")}
              disabled={isBusy}
              onClick={(event) =>
                fire(event, { action: "dismiss", all: true, autoOnly: false })
              }
            >
              {busy.has("all:dismiss") ? "…" : "×"}
            </button>
          </span>
        </div>
      ) : (
        <div class="gi-star-pending-bar">
          <button
            class="gi-star-pending-summary"
            type="button"
            data-pending-toggle={true}
            aria-expanded={expanded ? "true" : "false"}
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onToggle?.();
            }}
          >
            <span class="gi-star-pending-pulse" aria-hidden="true" />
            <span class="gi-star-pending-copy">
              <span
                class="gi-star-pending-title"
                data-pending-countdown={showCountdownAttr ? true : undefined}
                data-pending-count={
                  showCountdownAttr ? String(items.length) : undefined
                }
              >
                {summary}
              </span>
            </span>
            <span class="gi-star-pending-chevron" aria-hidden="true">
              {expanded ? "▴" : "▾"}
            </span>
          </button>
          <span class="gi-star-pending-actions">
            <button
              class="gi-btn is-primary gi-star-pending-report"
              type="button"
              data-pending-act="report"
              data-pending-all="1"
              disabled={isBusy}
              onClick={(event) =>
                fire(event, { action: "report", all: true, autoOnly: false })
              }
            >
              {busy.has("all:report") ? "…" : t("pending.reportNow")}
            </button>
            <button
              class="gi-btn quiet gi-star-pending-hold"
              type="button"
              data-pending-act="hold"
              data-pending-all="1"
              data-pending-auto-only={hasManualSiblings ? "1" : undefined}
              disabled={isBusy}
              onClick={(event) =>
                fire(event, {
                  action: "hold",
                  all: true,
                  autoOnly: hasManualSiblings,
                })
              }
            >
              {busy.has("all:hold") ? "…" : t("pending.hold")}
            </button>
          </span>
        </div>
      )}

      {expanded ? (
        <>
          <div class="gi-star-pending-list" role="list">
            {items.map((item) => (
              <div key={item.id} class="gi-star-pending-item" role="listitem">
                <span
                  class="gi-star-pending-item-title"
                  title={titleOf(item)}
                >
                  {titleOf(item)}
                </span>
                <span class="gi-star-pending-item-actions">
                  {isAutoItem(item) ? (
                    <PendingActionButtons
                      id={item.id}
                      mode="auto"
                      busy={busy}
                      disabled={isBusy}
                      onAction={onAction}
                    />
                  ) : (
                    <>
                      <button
                        class="gi-btn quiet"
                        type="button"
                        data-pending-act="report"
                        data-pending-id={item.id}
                        disabled={isBusy}
                        onClick={(event) =>
                          fire(event, {
                            action: "report",
                            id: item.id,
                            all: false,
                            autoOnly: false,
                          })
                        }
                      >
                        {busy.has(`${item.id}:report`)
                          ? "…"
                          : t("pending.reportShort")}
                      </button>
                      <ManualStatusCopy item={item} />
                      <button
                        class="gi-star-pending-dismiss"
                        type="button"
                        data-pending-act="dismiss"
                        data-pending-id={item.id}
                        aria-label={t("pending.dismissItem")}
                        title={t("pending.dismissItem")}
                        disabled={isBusy}
                        onClick={(event) =>
                          fire(event, {
                            action: "dismiss",
                            id: item.id,
                            all: false,
                            autoOnly: false,
                          })
                        }
                      >
                        {busy.has(`${item.id}:dismiss`) ? "…" : "×"}
                      </button>
                    </>
                  )}
                </span>
              </div>
            ))}
          </div>
          <div class="gi-star-pending-foot">
            {mode === "manual" ? (
              <>
                <button
                  class="gi-btn quiet"
                  type="button"
                  data-pending-act="report"
                  data-pending-all="1"
                  disabled={isBusy}
                  onClick={(event) =>
                    fire(event, {
                      action: "report",
                      all: true,
                      autoOnly: false,
                    })
                  }
                >
                  {busy.has("all:report") ? "…" : t("pending.reportAll")}
                </button>
                <button
                  class="gi-btn quiet"
                  type="button"
                  data-pending-act="dismiss"
                  data-pending-all="1"
                  disabled={isBusy}
                  onClick={(event) =>
                    fire(event, {
                      action: "dismiss",
                      all: true,
                      autoOnly: false,
                    })
                  }
                >
                  {busy.has("all:dismiss") ? "…" : t("pending.dismissAll")}
                </button>
              </>
            ) : (
              <>
                <button
                  class="gi-btn quiet"
                  type="button"
                  data-pending-act="report"
                  data-pending-all="1"
                  disabled={isBusy}
                  onClick={(event) =>
                    fire(event, {
                      action: "report",
                      all: true,
                      autoOnly: false,
                    })
                  }
                >
                  {busy.has("all:report") ? "…" : t("pending.reportAll")}
                </button>
                <button
                  class="gi-btn quiet"
                  type="button"
                  data-pending-act="hold"
                  data-pending-all="1"
                  data-pending-auto-only={hasManualSiblings ? "1" : undefined}
                  disabled={isBusy}
                  onClick={(event) =>
                    fire(event, {
                      action: "hold",
                      all: true,
                      autoOnly: hasManualSiblings,
                    })
                  }
                >
                  {busy.has("all:hold") ? "…" : t("pending.holdAll")}
                </button>
              </>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
