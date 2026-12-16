/**
 * Pending Action Capsule helpers, live Preact mount entry, pure-HTML
 * compatibility wrapper, and 1-second countdown ticker.
 */

import {
  PendingCapsule,
  type PendingCapsuleProps,
} from "../../components/starmap/PendingCapsule";
import { h, mountComponent, renderToHtml } from "../../components/vnodeHtml";
import { t } from "../../i18n";
import type { CockpitPendingCompletion } from "../cockpitContract";

function pendingStatusOf(item: CockpitPendingCompletion): string {
  return item.autoReturnStatus ?? "manual_held";
}

export function pendingIsAuto(item: CockpitPendingCompletion): boolean {
  const status = pendingStatusOf(item);
  return status === "counting_down" || status === "waiting_idle";
}

function pendingCountdownSeconds(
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

export function pendingJobIds(
  items: readonly CockpitPendingCompletion[],
): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.id) ids.add(item.id);
    if (item.jobId) ids.add(item.jobId);
  }
  return ids;
}

/**
 * Structural identity for the Pending Action Capsule that ignores live
 * countdown seconds so background polls do not clobber pointer/focus state.
 */
export function pendingCapsuleSignature(
  items: readonly CockpitPendingCompletion[],
  expanded: boolean,
  busy: ReadonlySet<string>,
): string {
  return JSON.stringify([
    t("pending.title"),
    expanded,
    [...busy].sort(),
    items.map((item) => [
      item.id,
      item.title,
      item.autoReturnStatus ?? null,
      item.holdReason ?? null,
    ]),
  ]);
}

/**
 * Owns the 1-second countdown timer and updates only countdown text nodes.
 *
 * Exported for timer/DOM regression tests: it never replaces the capsule, so
 * Report/Defer focus and hover stay stable, and it always clears its interval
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
      const count =
        Number(node.dataset.pendingCount ?? items.length) || items.length;
      node.textContent = t("pending.countdown", { n: count, s: seconds });
    }
  }

  stop(): void {
    if (this.timer === undefined) return;
    globalThis.clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** Live-mount `PendingCapsule` into its Star Map host container. */
export function mountPendingCapsule(
  container: HTMLElement,
  props: PendingCapsuleProps,
): () => void {
  return mountComponent(h(PendingCapsule, props), container);
}

/**
 * Pure-HTML compatibility wrapper delegating directly to `PendingCapsule`.
 *
 * Keeps embedders and existing unit tests backed by the single Preact component
 * source of truth without requiring a DOM environment.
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
  return renderToHtml(
    h(PendingCapsule, {
      items,
      expanded: options.expanded,
      busy: options.busy,
      now: options.now,
      countdownPlaceholder: options.countdownPlaceholder,
    }),
  );
}
