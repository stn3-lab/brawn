/**
 * Pending Action Capsule rendered directly inside the Star Map stage,
 * together with its 1-second countdown ticker.
 */

import { t } from "../../i18n";
import type { CockpitPendingCompletion } from "../cockpitContract";
import { esc } from "./markup";

type CapsuleMode = "counting_down" | "waiting_idle" | "mixed" | "manual";

function pendingStatusOf(item: CockpitPendingCompletion): string {
  return item.autoReturnStatus ?? "manual_held";
}

export function pendingIsAuto(item: CockpitPendingCompletion): boolean {
  const status = pendingStatusOf(item);
  return status === "counting_down" || status === "waiting_idle";
}

function capsuleMode(items: readonly CockpitPendingCompletion[]): CapsuleMode {
  const autoCount = items.filter(pendingIsAuto).length;
  if (autoCount === 0) return "manual";
  if (autoCount === items.length) {
    return items.some((item) => pendingStatusOf(item) === "counting_down")
      ? "counting_down"
      : "waiting_idle";
  }
  // Mixed groups keep the active auto-return countdown visible (and Hold
  // reachable for the auto siblings) instead of collapsing to manual.
  return "mixed";
}

function pendingCountdownSeconds(
  items: readonly CockpitPendingCompletion[],
  now: number,
): number {
  const targets = items
    .filter((item) => pendingStatusOf(item) === "counting_down")
    .map((item) => item.autoReturnAt)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  if (targets.length === 0) return 0;
  return Math.max(0, Math.ceil((Math.min(...targets) - now) / 1000));
}

export function pendingJobIds(items: readonly CockpitPendingCompletion[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.id) ids.add(item.id);
    if (item.jobId) ids.add(item.jobId);
  }
  return ids;
}

/**
 * Owns the 1-second countdown timer and updates only countdown text nodes.
 *
 * Exported for timer/DOM regression tests: it never replaces the capsule, so
 * Report/Hold focus and hover stay stable, and it always clears its interval
 * when the inbox empties or the Star Map is disposed.
 */
export class PendingCountdownTicker {
  private timer: number | undefined;

  constructor(
    private readonly container: () => ParentNode | null,
    private readonly items: () => readonly CockpitPendingCompletion[],
    private readonly now: () => number = () => Date.now(),
  ) {}

  sync(active: boolean): void {
    if (active && this.timer === undefined) {
      this.timer = globalThis.setInterval(
        () => this.tickPendingCountdown(),
        1000,
      ) as unknown as number;
    } else if (!active) {
      this.stop();
    }
  }

  tickPendingCountdown(): void {
    const items = this.items();
    if (items.length === 0) {
      this.stop();
      return;
    }
    const root = this.container();
    if (!root) {
      this.stop();
      return;
    }
    const seconds = pendingCountdownSeconds(items, this.now());
    for (const node of root.querySelectorAll<HTMLElement>(
      "[data-pending-countdown]",
    )) {
      const count = Number(node.dataset.pendingCount ?? items.length) || items.length;
      const manual = Number(node.dataset.pendingManualCount ?? 0) || 0;
      node.textContent =
        manual > 0
          ? t("pending.mixedCountdown", { n: count, s: seconds, m: manual })
          : t("pending.countdown", { n: count, s: seconds });
    }
  }

  stop(): void {
    if (this.timer === undefined) return;
    globalThis.clearInterval(this.timer);
    this.timer = undefined;
  }
}

function manualStatusCopy(item: CockpitPendingCompletion): string {
  // Only explain an explicitly held/switch item. Legacy payloads (no new
  // fields) keep the original quiet capsule.
  if (item.autoReturnStatus === undefined && item.holdReason === undefined) return "";
  const status = pendingStatusOf(item);
  if (status === "manual_topic_switched" || item.holdReason === "topic_switched") {
    return `<span class="gi-star-pending-status" data-pending-status>${esc(t("pending.topicSwitched"))}</span>`;
  }
  if (status === "manual_mode" || item.holdReason === "manual_mode") {
    return `<span class="gi-star-pending-status" data-pending-status>${esc(t("pending.manualMode"))}</span>`;
  }
  if (status === "manual_paused" || item.holdReason === "orchestration_paused") {
    return `<span class="gi-star-pending-status" data-pending-status>${esc(t("pending.pausedStatus"))}</span>`;
  }
  return `<span class="gi-star-pending-status" data-pending-status>${esc(t("pending.heldStatus"))}</span>`;
}

function pendingActionButtons(
  id: string,
  mode: CapsuleMode,
  busy: ReadonlySet<string>,
  disabled: string,
): string {
  const reportBusy = busy.has(`${id}:report`);
  if (mode === "manual") {
    return `<button class="gi-btn is-primary gi-star-pending-report" type="button" data-pending-act="report" data-pending-id="${esc(id)}"${disabled}>${reportBusy ? "…" : esc(t("pending.reportManual"))}</button>`;
  }
  const holdBusy = busy.has(`${id}:hold`);
  return `<span class="gi-star-pending-actions">
    <button class="gi-btn is-primary gi-star-pending-report" type="button" data-pending-act="report" data-pending-id="${esc(id)}"${disabled}>${reportBusy ? "…" : esc(t("pending.reportNow"))}</button>
    <button class="gi-btn quiet gi-star-pending-hold" type="button" data-pending-act="hold" data-pending-id="${esc(id)}"${disabled}>${holdBusy ? "…" : esc(t("pending.hold"))}</button>
  </span>`;
}

/**
 * Pending Action Capsule rendered directly inside the Star Map stage.
 *
 * Pure and exported so the stored-XSS regression can assert every task title is
 * escaped before it reaches `innerHTML`. The capsule is a normal-flow HUD strip
 * (never absolutely over the canvas), so at 360px it can never cover the Brain
 * or any subagent orb.
 *
 * Plan A: `counting_down`/`waiting_idle` render Report + Hold with a live timer
 * marker; manual states keep the original Report/Dismiss confirmation capsule.
 */
export function pendingCapsuleMarkup(
  items: readonly CockpitPendingCompletion[],
  options: {
    expanded?: boolean;
    busy?: ReadonlySet<string>;
    now?: number;
    /** Render a stable countdown placeholder for signature comparisons. */
    countdownPlaceholder?: boolean;
  } = {},
): string {
  if (items.length === 0) return "";
  const expanded = items.length > 1 && options.expanded === true;
  const busy = options.busy ?? new Set<string>();
  const disabled = busy.size > 0 ? " disabled" : "";
  const now = typeof options.now === "number" ? options.now : Date.now();
  const mode = capsuleMode(items);
  const titleOf = (item: CockpitPendingCompletion): string =>
    item.title.trim() || t("pending.untitled");
  const single = items[0] as CockpitPendingCompletion;
  const autoItems = items.filter(pendingIsAuto);
  const manualCount = items.length - autoItems.length;
  const hasAutoCountdown = items.some(
    (item) => pendingStatusOf(item) === "counting_down",
  );
  const countdownValue = options.countdownPlaceholder
    ? "…"
    : pendingCountdownSeconds(items, now);
  const summary =
    mode === "counting_down"
      ? t("pending.countdown", { n: autoItems.length, s: countdownValue })
      : mode === "waiting_idle"
        ? t("pending.waitingIdle", { n: autoItems.length })
        : mode === "mixed"
          ? hasAutoCountdown
            ? t("pending.mixedCountdown", {
                n: autoItems.length,
                s: countdownValue,
                m: manualCount,
              })
            : t("pending.mixedWaitingIdle", {
                n: autoItems.length,
                m: manualCount,
              })
          : items.length === 1
            ? t("pending.item")
            : t("pending.summary", { n: items.length });
  const pulse = `<span class="gi-star-pending-pulse" aria-hidden="true">🔔</span>`;
  const countdownAttr =
    mode === "counting_down" || (mode === "mixed" && hasAutoCountdown)
      ? ` data-pending-countdown data-pending-count="${autoItems.length}"${
          mode === "mixed" && manualCount > 0
            ? ` data-pending-manual-count="${manualCount}"`
            : ""
        }`
      : "";
  const holdAutoOnly = mode === "mixed" ? ` data-pending-auto-only="1"` : "";

  let body: string;
  if (items.length === 1) {
    if (mode === "manual") {
      body = `<div class="gi-star-pending-single" data-star-pending-single>
        <div class="gi-star-pending-single-head">
          ${pulse}
          <span class="gi-star-pending-title" title="${esc(summary)}">${esc(summary)}</span>
          <button class="gi-star-pending-dismiss" type="button" data-pending-act="dismiss" data-pending-id="${esc(single.id)}" aria-label="${esc(t("pending.dismissItem"))}" title="${esc(t("pending.dismissItem"))}"${disabled}>${busy.has(`${single.id}:dismiss`) ? "…" : "×"}</button>
        </div>
        <div class="gi-star-pending-single-body">
          <span class="gi-star-pending-name" title="${esc(titleOf(single))}">${esc(titleOf(single))}</span>
          ${manualStatusCopy(single)}
          ${pendingActionButtons(single.id, mode, busy, disabled)}
        </div>
      </div>`;
    } else {
      body = `<div class="gi-star-pending-single" data-star-pending-single>
        <div class="gi-star-pending-single-head">
          ${pulse}
          <span class="gi-star-pending-title" title="${esc(summary)}"${countdownAttr}>${esc(summary)}</span>
        </div>
        <div class="gi-star-pending-single-body">
          <span class="gi-star-pending-name" title="${esc(titleOf(single))}">${esc(titleOf(single))}</span>
          ${pendingActionButtons(single.id, mode, busy, disabled)}
        </div>
      </div>`;
    }
  } else if (mode === "manual") {
    const copy =
      `<span class="gi-star-pending-copy">` +
      `<span class="gi-star-pending-title">${esc(summary)}</span>` +
      `</span>`;
    body = `<div class="gi-star-pending-bar">` +
      `<button class="gi-star-pending-summary" type="button" data-pending-toggle aria-expanded="${expanded}" aria-label="${esc(expanded ? t("pending.collapse") : t("pending.expand"))}" title="${esc(expanded ? t("pending.collapse") : t("pending.expand"))}">${pulse}${copy}<span class="gi-star-pending-chevron" aria-hidden="true">${expanded ? "▴" : "▾"}</span></button>` +
      `<span class="gi-star-pending-actions">` +
      `<button class="gi-btn is-primary gi-star-pending-report" type="button" data-pending-act="report" data-pending-all="1"${disabled}>${busy.has("all:report") ? "…" : esc(t("pending.reportAll"))}</button>` +
      `</span>` +
      `</div>`;
  } else {
    const copy =
      `<span class="gi-star-pending-copy">` +
      `<span class="gi-star-pending-title"${countdownAttr}>${esc(summary)}</span>` +
      `</span>`;
    body = `<div class="gi-star-pending-bar">` +
      `<button class="gi-star-pending-summary" type="button" data-pending-toggle aria-expanded="${expanded}" aria-label="${esc(expanded ? t("pending.collapse") : t("pending.expand"))}" title="${esc(expanded ? t("pending.collapse") : t("pending.expand"))}">${pulse}${copy}<span class="gi-star-pending-chevron" aria-hidden="true">${expanded ? "▴" : "▾"}</span></button>` +
      `<span class="gi-star-pending-actions">` +
      `<button class="gi-btn is-primary gi-star-pending-report" type="button" data-pending-act="report" data-pending-all="1"${disabled}>${busy.has("all:report") ? "…" : esc(t("pending.reportNow"))}</button>` +
      `<button class="gi-btn quiet gi-star-pending-hold" type="button" data-pending-act="hold" data-pending-all="1"${holdAutoOnly}${disabled}>${busy.has("all:hold") ? "…" : esc(t("pending.hold"))}</button>` +
      `</span>` +
      `</div>`;
  }

  let list = "";
  if (expanded) {
    const rows = items
      .map((item) => {
        const actions =
          pendingIsAuto(item)
            ? pendingActionButtons(item.id, mode === "manual" ? "manual" : "counting_down", busy, disabled)
            : `<button class="gi-btn quiet" type="button" data-pending-act="report" data-pending-id="${esc(item.id)}"${disabled}>${esc(busy.has(`${item.id}:report`) ? "…" : t("pending.reportShort"))}</button>
               ${manualStatusCopy(item)}
               <button class="gi-star-pending-dismiss" type="button" data-pending-act="dismiss" data-pending-id="${esc(item.id)}" aria-label="${esc(t("pending.dismissItem"))}" title="${esc(t("pending.dismissItem"))}"${disabled}>${busy.has(`${item.id}:dismiss`) ? "…" : "×"}</button>`;
        return `<div class="gi-star-pending-item" role="listitem">
            <span class="gi-star-pending-item-title" title="${esc(titleOf(item))}">${esc(titleOf(item))}</span>
            <span class="gi-star-pending-item-actions">${actions}</span>
          </div>`;
      })
      .join("");
    const foot =
      mode === "manual"
        ? `<button class="gi-btn quiet" type="button" data-pending-act="report" data-pending-all="1"${disabled}>${esc(busy.has("all:report") ? "…" : t("pending.reportAll"))}</button>
           <button class="gi-btn quiet" type="button" data-pending-act="dismiss" data-pending-all="1"${disabled}>${esc(busy.has("all:dismiss") ? "…" : t("pending.dismissAll"))}</button>`
        : `<button class="gi-btn quiet" type="button" data-pending-act="report" data-pending-all="1"${disabled}>${esc(busy.has("all:report") ? "…" : t("pending.reportAll"))}</button>
           <button class="gi-btn quiet" type="button" data-pending-act="hold" data-pending-all="1"${holdAutoOnly}${disabled}>${esc(busy.has("all:hold") ? "…" : t("pending.holdAll"))}</button>`;
    list = `<div class="gi-star-pending-list" role="list">${rows}</div>
      <div class="gi-star-pending-foot">${foot}</div>`;
  }

  const modeClass = mode === "manual" ? "" : ` is-${mode}`;
  return `<div class="gi-star-pending${busy.size > 0 ? " is-busy" : ""}${items.length === 1 ? " is-single" : " is-multi"}${modeClass}" data-star-pending-card data-pending-auto-status="${mode}" role="region" aria-label="${esc(t("pending.title"))}" aria-busy="${busy.size > 0}">
    <span class="gi-star-pending-live" data-pending-live aria-live="polite">${esc(summary)}</span>
    ${body}
    ${list}
  </div>`;
}
