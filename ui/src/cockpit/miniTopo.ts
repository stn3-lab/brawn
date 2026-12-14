/**
 * Two-tier constellation Star Map.
 *
 * Primary Stage: Brain Orb + full-size active subagent orbs + medium unresolved
 * attention orbs. Settled Zone: every settled task (succeeded, cancelled,
 * retry/downstream superseded or dismissed) renders as a luminous micro-gem in
 * tidy wrapped rows. Clicking anywhere in the settled zone opens the Git Graph.
 *
 * Interaction is 150ms hover-intent with a pure read-only preview. Clicking a
 * node opens the inline Git Graph; the popover never pins or mutates state.
 */

import { escapeHtml as _escape } from "../format";
import { copyText } from "./httpClient";
import { mountOrbs, renderOrb, updateOrb } from "../orbs";
import type { OrbState, OrbVendor } from "../orbs";
import { brainOrbPalette, modelBadgeSvg, modelDisplayName, type OrbModel } from "../orbFamily";
import { contextBucketLabel, t } from "../i18n";
import { failureBannerMarkup } from "./failureDiagnostics";
import {
  computeStarMapLayout,
  starConnectedComponent,
  starDependencyEdges,
  starBrainTetherStart,
  starMapPartition,
  starTetherPath,
  starTierFor,
  STAR_BRIDGE_SIZE,
  type StarMapLayout,
  type StarTier,
} from "./topoLayout";
import type {
  CockpitAdapter,
  CockpitContext,
  CockpitNode,
  CockpitPendingCompletion,
  CockpitState,
} from "./cockpitContract";

export const HOVER_INTENT_MS = 150;
export const COMPLETION_HALO_MS = 2000;
/** Same proportional warning band as `context_monitor` / `cockpit_bridge`. */
export const TTL_WARNING_RATIO = 0.35;
export const TTL_WARNING_MAX_SEC = 90;
const TTL_HEAVY_CONTEXT_TOKENS = 100_000;
const BRAIN_POWER_ICON_SVG =
  '<svg viewBox="0 0 24 24" focusable="false"><path d="M12 3v9M6.34 6.64a8 8 0 1 0 11.32 0"/></svg>';

export interface MiniTopoOptions {
  adapter?: CockpitAdapter;
  /** Opens the inline Git Graph; an id reveals that task row. */
  onOpenFull?: (nodeId?: string) => void;
  compact?: boolean;
  showFooter?: boolean;
  autoFocusHotspot?: boolean;
  onNotify?: (message: string) => void;
  /** Optional inbox snapshot for hosts that don't pass a full CockpitState. */
  pendingCompletions?: readonly CockpitPendingCompletion[];
  /** Report one or more pending completions (0-token action). */
  onReportPending?: (ids: readonly string[]) => Promise<void> | void;
  /** Dismiss one or more pending completions (0-token action). */
  onDismissPending?: (ids: readonly string[]) => Promise<void> | void;
  /** Pause auto-return so the entries become manual-confirm cards. */
  onHoldPending?: (ids: readonly string[]) => Promise<void> | void;
  /** Open the Settings slide-over (e.g. from the first-run onboarding card). */
  onOpenSettings?: () => void;
}

function esc(value: string): string {
  return _escape(value);
}

/** `mm:ss` (or `h:mm:ss` past an hour) for a live per-agent timer. */
export function formatElapsed(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Compact summary title for labels; the full title stays in the popover. */
export function shortNodeTitle(raw: string, cjkLimit = 7, asciiLimit = 12): string {
  const title = raw.split(" · ").slice(-1)[0]?.trim() || raw.trim();
  if (!title) return t("common.unknown");
  const hasCjk = /[\u3400-\u9fff]/.test(title);
  const limit = hasCjk ? cjkLimit : asciiLimit;
  const chars = Array.from(title);
  if (chars.length <= limit) return title;
  return `${chars.slice(0, Math.max(1, limit - 1)).join("").trimEnd()}…`;
}

/**
 * Pending Action Capsule rendered directly inside the Star Map stage.
 *
 * Pure and exported so the stored-XSS regression can assert every task title is
 * escaped before it reaches `innerHTML`. The capsule is a normal-flow HUD strip
 * (never absolutely over the canvas), so at 360px it can never cover the Brain
 * or any subagent orb.
 */
type CapsuleMode = "counting_down" | "waiting_idle" | "mixed" | "manual";

function pendingStatusOf(item: CockpitPendingCompletion): string {
  return item.autoReturnStatus ?? "manual_held";
}

function pendingIsAuto(item: CockpitPendingCompletion): boolean {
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

const LIVE_STATUS = /running|active|executing|working|in_progress|in-progress|started|dispatching|verifying/;

export function isLiveNode(node: { status: string; tone: string }): boolean {
  return node.tone === "run" || node.tone === "verify" || LIVE_STATUS.test(node.status);
}

export function compactTokenText(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens >= 10_000_000 ? 0 : 1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(tokens));
}

function cacheText(hit: number | null): string {
  return hit === null ? "--" : `${Math.round(hit)}%`;
}

export function statusLabel(node: CockpitNode): string {
  const attention = node.attention;
  if (attention.active) return attention.code === "stalled" ? t("status.attention") : t("status.attention");
  if (attention.resolved) {
    if (attention.resolvedBy === "resumed") return t("status.resumed");
    if (attention.resolvedBy === "superseded") return t("status.superseded");
    if (attention.resolvedBy === "dismissed") return t("status.archived");
    if (attention.resolvedBy === "retry") return t("status.retry");
    if (attention.resolvedBy === "downstream") return t("status.downstream");
    return t("status.resolved");
  }
  if (node.review?.status === "approved") {
    return node.review.crossReviewed ? t("status.crossApproved") : t("status.approved");
  }
  if (node.review?.status === "rejected") {
    return node.review.crossReviewed ? t("status.crossRejected") : t("status.changesRequested");
  }
  if (node.review?.status === "pending") return t("status.pendingReview");
  if (node.tone === "run") return t("status.running");
  if (node.tone === "verify") return t("status.verifying");
  if (node.tone === "queued") return t("status.queued");
  if (node.tone === "pass") return t("status.succeeded");
  if (node.tone === "fail") return t("status.failed");
  if (node.tone === "warn") return t("status.attention");
  const raw = node.status.toLowerCase();
  if (/cancel/.test(raw)) return t("status.cancelled");
  if (/fail|error/.test(raw)) return t("status.failed");
  if (/done|complete|success/.test(raw)) return t("status.succeeded");
  return node.status || t("common.unknown");
}

export function gemColor(provider: string): string {
  switch (provider) {
    case "anthropic":
      return "var(--gi-terracotta, #d97757)";
    case "openai":
      return "var(--gi-emerald, #10b981)";
    case "deepseek":
      return "var(--gi-sky, #38bdf8)";
    case "google":
      return "var(--gi-accent, #60a5fa)";
    default:
      return "var(--gi-ink-faint, #94a3b8)";
  }
}

export interface StarModelBadge {
  hidden: boolean;
  svg: string;
  title: string;
}

/**
 * Bottom-right model badge content. An unknown provider renders nothing at all
 * rather than borrowing the harness vendor's logo.
 */
export function starModelBadge(provider: OrbModel | "", model: string): StarModelBadge {
  if (!provider) return { hidden: true, svg: "", title: "" };
  const name = modelDisplayName(provider);
  return {
    hidden: false,
    svg: modelBadgeSvg(provider),
    title: model ? `${name} · ${model}` : name,
  };
}

/** Apply a badge view to the bottom-right model slot, clearing it when hidden. */
export function applyStarModelBadge(
  badge: Pick<HTMLElement, "hidden" | "innerHTML" | "title">,
  provider: OrbModel | "",
  model: string,
): void {
  const view = starModelBadge(provider, model);
  badge.hidden = view.hidden;
  badge.innerHTML = view.svg;
  badge.title = view.title;
}

function toneFor(state: string): string {
  if (state === "fail") return "fail";
  if (state === "warn") return "warn";
  if (state === "pass") return "pass";
  if (state === "queued") return "queued";
  if (state === "verify") return "verify";
  return "run";
}

interface NodeRefs {
  button: HTMLButtonElement;
  canvas: HTMLCanvasElement;
  badge: HTMLElement;
  title: HTMLElement;
  timer: HTMLElement;
  signature: string;
}

function syntheticBrain(): CockpitNode {
  return {
    id: "brain",
    title: t("graph.brainTitle"),
    subtitle: "AGY",
    vendor: "agy",
    provider: "google",
    model: "gemini",
    orbState: "queued",
    tone: "queued",
    pill: t("status.queued"),
    col: 0,
    row: 0,
    jobId: "",
    status: "idle",
    diffStat: "",
    elapsedSec: 0,
    tokens: 0,
    cacheHit: null,
    attemptCount: 1,
    attempts: [],
    activity: "",
    note: "",
    review: null,
    files: [],
    logTail: [],
    summary: "",
    effectiveCwd: "",
    projectRoot: "",
    attention: {
      active: false,
      code: "",
      sourceJobId: "",
      resolved: false,
      resolvedBy: "",
      resolvedByJobId: "",
      resolvedAt: null,
    },
    dependsOn: [],
    createdAt: null,
    startedAt: null,
    endedAt: null,
    batchId: "",
    finishedAt: null,
    failure_code: null,
    failure_duration_sec: null,
    failure_touched_files: false,
    failure_detail: null,
  };
}

function pendingJobIds(items: readonly CockpitPendingCompletion[]): Set<string> {
  const ids = new Set<string>();
  for (const item of items) {
    if (item.id) ids.add(item.id);
    if (item.jobId) ids.add(item.jobId);
  }
  return ids;
}

export class MiniTopology {
  private readonly root: HTMLElement;
  private readonly adapter: CockpitAdapter | undefined;
  private readonly onOpenFull: ((nodeId?: string) => void) | undefined;
  private readonly compact: boolean;
  private readonly onReportPending:
    | ((ids: readonly string[]) => Promise<void> | void)
    | undefined;
  private readonly onDismissPending:
    | ((ids: readonly string[]) => Promise<void> | void)
    | undefined;
  private readonly onHoldPending:
    | ((ids: readonly string[]) => Promise<void> | void)
    | undefined;
  private readonly onOpenSettings: (() => void) | undefined;
  private readonly onNotify: ((message: string) => void) | undefined;
  private readonly pendingCompletionsOption:
    | readonly CockpitPendingCompletion[]
    | undefined;

  private readonly canvasEl: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly primaryEl: HTMLElement;
  private readonly settledEl: HTMLElement;
  private readonly gemsEl: HTMLElement;
  private readonly settledLabel: HTMLElement;
  private readonly settledHint: HTMLElement;
  private readonly onboardingEl: HTMLElement;
  private readonly pendingEl: HTMLElement;
  private readonly brainButton: HTMLButtonElement;
  private readonly brainCanvas: HTMLCanvasElement;
  private readonly brainArc: SVGCircleElement;
  private readonly brainBadge: HTMLElement;
  private readonly brainTtl: HTMLElement;
  private readonly brainArmRing: SVGCircleElement;
  private readonly popover: HTMLElement;

  private state: CockpitState | null = null;
  private layout: StarMapLayout | null = null;
  private brainPauseArmed = false;
  private brainPauseArmedAt = 0;
  private brainPauseArmTimer: ReturnType<typeof setTimeout> | undefined;
  private brainPauseRewindTimer: ReturnType<typeof setTimeout> | undefined;
  private orchestrationBusy = false;
  private readonly nodeRefs = new Map<string, NodeRefs>();
  private readonly gemRefs = new Map<string, HTMLButtonElement>();
  private pendingJobIds = new Set<string>();
  private pendingSignature = "";
  private pendingOpen = false;
  private readonly pendingBusy = new Set<string>();
  private readonly pendingCountdown: PendingCountdownTicker;
  private onboardingSignature = "";
  private onboardingDismissedLocal = false;
  private legacyBannerDismissedLocal = false;
  private onboardingRecheckBusy = false;
  private readonly tiers = new Map<string, StarTier>();
  /** Tier override for settled ancestors promoted to in-stage bridge micro-orbs. */
  private readonly stageTiers = new Map<string, StarTier>();
  private readonly justSettled = new Set<string>();
  private hoverId: string | null = null;
  private hoverHighlightId: string | null = null;
  private hoverRelated = new Set<string>();
  private hoverTimer: number | undefined;
  private closeTimer: number | undefined;
  private haloTimers = new Map<string, number>();
  private timerInterval: number | undefined;
  private timerAnchor = 0;
  private frame = 0;
  private layoutFrame = 0;
  private disposed = false;
  /** Last width used for BOTH the layout and the SVG viewBox (one system). */
  private measuredWidth = 0;
  private lastLayoutWidth = 0;
  private readonly resizeObserver: ResizeObserver | null = null;

  private readonly onWindowResize = (): void => {
    this.observeWidth();
  };

  private readonly onKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && this.brainPauseArmed) {
      event.preventDefault();
      this.disarmBrainPause({ rewind: true });
      return;
    }
    if (event.key === "Escape" && this.pendingOpen) {
      event.preventDefault();
      this.pendingOpen = false;
      this.syncPendingHud();
      return;
    }
    if (event.key === "Escape" && this.hoverId) {
      event.preventDefault();
      this.closePopover();
    }
  };
  private readonly onDocumentClick = (event: Event): void => {
    if (!this.brainPauseArmed) return;
    if (event.target instanceof Node && this.brainButton.contains(event.target)) return;
    this.disarmBrainPause({ rewind: true });
  };
  private readonly onStarClick = (event: Event): void => this.onCanvasClick(event);
  private readonly onPendingClick = (event: Event): void => {
    void this.handlePendingClick(event);
  };
  private readonly onOnboardingClick = (event: Event): void => {
    void this.handleOnboardingClick(event);
  };
  private readonly onStarHoverIn = (event: Event): void => this.onHoverIn(event);
  private readonly onStarHoverOut = (event: Event): void => this.onHoverOut(event);
  private readonly onPopoverEnter = (): void => this.cancelClose();
  private readonly onPopoverLeave = (): void => this.scheduleClose();
  private readonly onCanvasBlankClick = (event: Event): void => this.onBlankClick(event);
  private readonly onCanvasKeyDown = (event: KeyboardEvent): void => {
    this.handleKey(event);
  };

  constructor(root: HTMLElement, options: MiniTopoOptions = {}) {
    this.root = root;
    this.adapter = options.adapter;
    this.onOpenFull = options.onOpenFull;
    this.compact = Boolean(options.compact);
    this.onReportPending = options.onReportPending;
    this.onDismissPending = options.onDismissPending;
    this.onHoldPending = options.onHoldPending;
    this.onOpenSettings = options.onOpenSettings;
    this.onNotify = options.onNotify;
    this.pendingCompletionsOption = options.pendingCompletions;
    root.classList.add("gi-star-map");
    if (this.compact) root.classList.add("is-compact");
    root.innerHTML = `
      <div class="gi-star" data-star>
        <div class="gi-star-canvas" data-star-canvas tabindex="0" role="group" aria-label="${esc(t("view.starMapShort"))}">
          <svg class="gi-star-svg" aria-hidden="true"></svg>
          <div class="gi-star-primary" data-star-primary></div>
          <div class="gi-star-settled" data-star-settled hidden>
            <button class="gi-star-settled-bar" type="button" data-star-settled-open aria-label="${esc(t("star.openGraph"))}">
              <span class="gi-star-settled-label" data-star-settled-label>${esc(t("star.settled"))}</span>
              <span class="gi-star-settled-hint" data-star-settled-hint>${esc(t("star.openGraph"))}</span>
            </button>
            <div class="gi-star-gems" data-star-gems></div>
          </div>
        </div>
        <div class="gi-star-onboarding-host" data-star-onboarding hidden></div>
        <div class="gi-star-pending-host" data-star-pending hidden></div>
        <div class="gi-star-popover" data-star-popover hidden role="dialog"></div>
      </div>`;

    this.canvasEl = root.querySelector<HTMLElement>("[data-star-canvas]")!;
    this.svg = root.querySelector<SVGSVGElement>(".gi-star-svg")!;
    this.primaryEl = root.querySelector<HTMLElement>("[data-star-primary]")!;
    this.settledEl = root.querySelector<HTMLElement>("[data-star-settled]")!;
    this.gemsEl = root.querySelector<HTMLElement>("[data-star-gems]")!;
    this.settledLabel = root.querySelector<HTMLElement>("[data-star-settled-label]")!;
    this.settledHint = root.querySelector<HTMLElement>("[data-star-settled-hint]")!;
    this.onboardingEl = root.querySelector<HTMLElement>("[data-star-onboarding]")!;
    this.pendingEl = root.querySelector<HTMLElement>("[data-star-pending]")!;
    this.popover = root.querySelector<HTMLElement>("[data-star-popover]")!;
    this.pendingCountdown = new PendingCountdownTicker(
      () => this.pendingEl,
      () => this.state?.pendingCompletions ?? [],
    );

    const brain = document.createElement("button");
    brain.type = "button";
    brain.className = "gi-star-brain";
    brain.dataset.starNode = "brain";
    brain.setAttribute("aria-label", t("context.arc"));
    brain.innerHTML = `
      <span class="gi-star-brain-ring" aria-hidden="true">
        <svg viewBox="0 0 68 68" class="gi-context-arc-svg">
          <circle class="gi-context-arc-track" cx="34" cy="34" r="31"></circle>
          <circle class="gi-context-arc" data-brain-arc cx="34" cy="34" r="31"></circle>
          <circle class="gi-brain-preheat-ring" cx="34" cy="34" r="31"></circle>
          <circle class="gi-brain-arm-ring" data-brain-arm-ring cx="34" cy="34" r="31"></circle>
        </svg>
        <span class="gi-star-brain-standby-overlay" data-brain-standby-overlay aria-hidden="true">${BRAIN_POWER_ICON_SVG}</span>
        <span class="gi-star-brain-arm-overlay" aria-hidden="true">${BRAIN_POWER_ICON_SVG}</span>
        <canvas class="gi-star-brain-canvas" width="58" height="58" data-orb data-brain-orb data-orb-state="queued" data-orb-vendor="agy" data-orb-brain-state="idle" data-orb-size="58"></canvas>
      </span>
      <span class="gi-context-badge mono" data-context-badge>0% · 0</span>
      <span class="gi-context-ttl" data-context-ttl hidden></span>`;
    this.primaryEl.appendChild(brain);
    this.brainButton = brain;
    this.brainCanvas = brain.querySelector<HTMLCanvasElement>("[data-brain-orb]")!;
    this.brainArc = brain.querySelector<SVGCircleElement>("[data-brain-arc]")!;
    this.brainArmRing = brain.querySelector<SVGCircleElement>("[data-brain-arm-ring]")!;
    this.brainBadge = brain.querySelector<HTMLElement>("[data-context-badge]")!;
    this.brainTtl = brain.querySelector<HTMLElement>("[data-context-ttl]")!;

    this.primaryEl.addEventListener("click", this.onStarClick);
    this.settledEl.addEventListener("click", this.onStarClick);
    this.primaryEl.addEventListener("mouseover", this.onStarHoverIn);
    this.settledEl.addEventListener("mouseover", this.onStarHoverIn);
    this.primaryEl.addEventListener("mouseout", this.onStarHoverOut);
    this.settledEl.addEventListener("mouseout", this.onStarHoverOut);
    this.primaryEl.addEventListener("focusin", this.onStarHoverIn);
    this.settledEl.addEventListener("focusin", this.onStarHoverIn);
    this.primaryEl.addEventListener("focusout", this.onStarHoverOut);
    this.settledEl.addEventListener("focusout", this.onStarHoverOut);
    this.popover.addEventListener("mouseenter", this.onPopoverEnter);
    this.popover.addEventListener("mouseleave", this.onPopoverLeave);
    this.canvasEl.addEventListener("click", this.onCanvasBlankClick);
    this.canvasEl.addEventListener("keydown", this.onCanvasKeyDown);
    this.root.addEventListener("keydown", this.onKey);
    document.addEventListener("keydown", this.onKey);
    document.addEventListener("click", this.onDocumentClick);
    this.onboardingEl.addEventListener("click", this.onOnboardingClick);
    this.root.addEventListener("click", this.onPendingClick);

    mountOrbs(brain);
    updateOrb(this.brainCanvas, { orbState: "queued", vendor: "agy", brainState: "idle" });

    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver((entries) => {
        const observed = entries[0]?.contentRect?.width;
        this.observeWidth(observed);
      });
      this.resizeObserver.observe(this.canvasEl);
    }
    window.addEventListener("resize", this.onWindowResize);
  }

  dispose(): void {
    this.disposed = true;
    if (this.hoverTimer !== undefined) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = undefined;
    }
    if (this.closeTimer !== undefined) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
    if (this.timerInterval !== undefined) {
      window.clearInterval(this.timerInterval);
      this.timerInterval = undefined;
    }
    this.stopPendingCountdown();
    this.disarmBrainPause();
    for (const timer of this.haloTimers.values()) window.clearTimeout(timer);
    this.haloTimers.clear();
    if (this.frame !== 0) {
      window.cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    if (this.layoutFrame !== 0) {
      window.cancelAnimationFrame(this.layoutFrame);
      this.layoutFrame = 0;
    }
    this.resizeObserver?.disconnect();
    window.removeEventListener("resize", this.onWindowResize);
    this.root.removeEventListener("keydown", this.onKey);
    document.removeEventListener("keydown", this.onKey);
    document.removeEventListener("click", this.onDocumentClick);
    this.primaryEl.removeEventListener("click", this.onStarClick);
    this.settledEl.removeEventListener("click", this.onStarClick);
    this.primaryEl.removeEventListener("mouseover", this.onStarHoverIn);
    this.settledEl.removeEventListener("mouseover", this.onStarHoverIn);
    this.primaryEl.removeEventListener("mouseout", this.onStarHoverOut);
    this.settledEl.removeEventListener("mouseout", this.onStarHoverOut);
    this.primaryEl.removeEventListener("focusin", this.onStarHoverIn);
    this.settledEl.removeEventListener("focusin", this.onStarHoverIn);
    this.primaryEl.removeEventListener("focusout", this.onStarHoverOut);
    this.settledEl.removeEventListener("focusout", this.onStarHoverOut);
    this.popover.removeEventListener("mouseenter", this.onPopoverEnter);
    this.popover.removeEventListener("mouseleave", this.onPopoverLeave);
    this.canvasEl.removeEventListener("click", this.onCanvasBlankClick);
    this.canvasEl.removeEventListener("keydown", this.onCanvasKeyDown);
    this.onboardingEl.removeEventListener("click", this.onOnboardingClick);
    this.root.removeEventListener("click", this.onPendingClick);
  }

  /* ---------------------------- update ---------------------------- */

  update(state: CockpitState): void {
    if (this.disposed) return;
    // The cockpit passes the full polled state; standalone embedders may pass
    // an inbox snapshot via options instead.
    this.state =
      state.pendingCompletions.length === 0 && this.pendingCompletionsOption?.length
        ? { ...state, pendingCompletions: [...this.pendingCompletionsOption] }
        : state;
    const all = this.activeNodes(state.nodes);
    const brain = all.find((node) => node.id === "brain") ?? syntheticBrain();
    const partition = starMapPartition(all);
    const activeIds = new Set(partition.active.map((entry) => entry.id));
    const alertIds = new Set(partition.alerts.map((entry) => entry.id));
    const bridgeIds = new Set(partition.bridges.map((entry) => entry.id));
    const trayIds = new Set(partition.settled.map((entry) => entry.id));
    const active = all.filter((node) => activeIds.has(node.id));
    const alerts = all.filter((node) => alertIds.has(node.id));
    const bridged = all.filter((node) => bridgeIds.has(node.id));
    const settled = all
      .filter((node) => trayIds.has(node.id))
      .sort((left, right) => {
        const finish = (right.finishedAt ?? 0) - (left.finishedAt ?? 0);
        if (finish !== 0) return finish;
        return right.elapsedSec - left.elapsedSec;
      });

    this.stageTiers.clear();
    for (const id of bridgeIds) this.stageTiers.set(id, "bridge");
    this.syncBrain(brain, state.context, state.brain.state);
    // Mark tier transitions before painting so a chain that just settled gets
    // its completion halo on the very first tray frame.
    this.markTransitions([...active, ...alerts, ...bridged, ...settled]);
    this.syncPrimaryNodes([...active, ...alerts, ...bridged]);
    this.syncGems(settled);
    this.pendingJobIds = pendingJobIds(this.state.pendingCompletions);
    this.applyPendingHighlights();
    this.syncOnboarding();
    this.syncPendingHud();
    this.updateContextBadge(state.context);
    this.layoutCanvas(state, brain, active, alerts, partition.bridges, settled);
    const isIdleOnly =
      active.length === 0 &&
      alerts.length === 0 &&
      partition.bridges.length === 0 &&
      settled.length === 0;
    this.canvasEl.classList.toggle("is-idle", isIdleOnly);
    this.settledEl.hidden = settled.length === 0;
    this.settledLabel.textContent = settled.length > 0
      ? t("star.settledCount", { n: settled.length })
      : t("star.settled");
    this.settledHint.textContent = t("star.openGraph");
    this.syncTimers(active);
    if (this.hoverId) this.renderPopover(this.hoverId);
    this.timerAnchor = Date.now();
  }

  /**
   * Effective Star Map tier. The pure partition owns the active/alert/settled
   * decision; a settled upstream ancestor promoted to the primary stage is
   * reported as `bridge` so the view can render the compact micro-orb without
   * duplicating it in the bottom tray.
   */
  private tierOf(node: CockpitNode): StarTier {
    const override = this.stageTiers.get(node.id);
    if (override) return override;
    return starTierFor(node);
  }

  private activeNodes(nodes: readonly CockpitNode[]): readonly CockpitNode[] {
    if (nodes.some((node) => node.id === "brain")) return nodes;
    return [syntheticBrain(), ...nodes];
  }

  private nodeById(id: string | null): CockpitNode | null {
    if (!id || !this.state) return null;
    return this.activeNodes(this.state.nodes).find((node) => node.id === id) ?? null;
  }

  /* ------------------------ brain & context ----------------------- */

  private syncBrain(
    brain: CockpitNode,
    context: CockpitContext,
    brainState: CockpitState["brain"]["state"],
  ): void {
    const palette = brainOrbPalette(brainState);
    const orchestrationActive = this.state?.session.orchestrationEnabled !== false;
    const orbState: OrbState =
      brainState === "working"
        ? brain.tone === "run"
          ? "executing"
          : "thinking"
        : brainState === "warning"
          ? "slow_warn"
          : brainState === "error"
            ? "failed"
            : "queued";
    this.brainButton.dataset.brainState = palette.state;
    this.brainButton.dataset.orchestration = orchestrationActive ? "active" : "standby";
    this.canvasEl.dataset.brainOrchestration = orchestrationActive ? "active" : "standby";
    this.brainButton.style.setProperty("--brain-hue", palette.hue);
    this.brainButton.style.setProperty("--brain-accent", palette.accent);
    this.brainButton.style.setProperty("--brain-glow", palette.glow);
    this.brainButton.style.setProperty("--brain-arc", palette.arc);
    updateOrb(this.brainCanvas, {
      orbState,
      vendor: brain.vendor as OrbVendor,
      modelProvider: brain.model || brain.provider,
      brainState: palette.state,
      orchestrationActive,
    });
    const pct = Math.max(0, Math.min(100, context.usedPct));
    const circumference = 2 * Math.PI * 31;
    this.brainArc.style.strokeDasharray = `${(circumference * pct) / 100} ${circumference}`;
    const tone =
      pct >= context.criticalPct ? "critical" : pct >= context.warnPct ? "warn" : "calm";
    this.brainButton.dataset.contextTone = tone;
    const modeHint = orchestrationActive
      ? t("session.mode.activeHint")
      : t("session.mode.standbyHint");
    const brainHint = this.brainPauseArmed
      ? t("session.mode.pauseArmedHint")
      : modeHint;
    this.brainButton.title = `${t("context.arc")} · ${Math.round(pct)}% · ${brainHint}`;
    this.brainButton.setAttribute("aria-label", `${t("context.arc")} · ${brainHint}`);
    this.brainButton.dataset.starNode = "brain";
    if (!orchestrationActive) {
      this.disarmBrainPause();
      this.brainBadge.classList.add("is-standby");
    } else {
      this.brainBadge.classList.remove("is-standby");
    }
  }

  private updateContextBadge(
    context: CockpitContext,
    orchestrationOverride?: boolean,
  ): void {
    // Keep the armed pause prompt pinned while polling ticks roll in.
    if (this.brainPauseArmed) return;
    const orchestrationActive =
      orchestrationOverride ?? this.state?.session.orchestrationEnabled !== false;
    if (!orchestrationActive) {
      this.brainBadge.textContent = t("session.mode.standbyBadge");
      this.brainBadge.classList.add("is-standby");
      this.brainTtl.hidden = true;
      return;
    }
    this.brainBadge.classList.remove("is-standby");
    const pct = Math.max(0, Math.min(100, Math.round(context.usedPct)));
    this.brainBadge.textContent = t("context.badge", {
      pct,
      tokens: compactTokenText(context.totalUsedTokens || context.tokens),
    });
    const heavy = (context.totalUsedTokens || context.tokens) >= TTL_HEAVY_CONTEXT_TOKENS;
    const warningWindow = Math.min(
      TTL_WARNING_MAX_SEC,
      context.ttlWindowSec * TTL_WARNING_RATIO,
    );
    const ttlRisk =
      context.ttlRisk ||
      (context.ttlWarningEnabled && heavy && context.ttlRemainingSec <= warningWindow);
    this.brainTtl.hidden = !(context.ttlWarningEnabled && ttlRisk);
    if (!this.brainTtl.hidden) {
      const minutes = Math.max(0, Math.round(context.ttlRemainingSec / 60));
      this.brainTtl.textContent = t("context.ttlPill", { n: minutes });
    }
  }

  /* ----------------------------- nodes ---------------------------- */

  /** Inner markup for a primary-stage node; bridges swap in the micro-orb skin. */
  private primaryNodeMarkup(node: CockpitNode, tier: StarTier): string {
    const isBridge = tier === "bridge";
    const orbSize = isBridge ? STAR_BRIDGE_SIZE : tier === "alert" ? 42 : 58;
    const orb = renderOrb({
      state: (isBridge ? "completed" : (node.orbState ?? "queued")) as OrbState,
      vendor: node.vendor as OrbVendor,
      provider: node.provider,
      size: orbSize,
      key: `star:${node.id}`,
    });
    if (isBridge) {
      // No caption/badge: a compact glowing ring must not steal canvas area.
      return `${orb}<span class="gi-star-bridge-ring" aria-hidden="true"></span><span class="gi-star-bridge-glow" aria-hidden="true"></span>`;
    }
    return `${orb}<span class="gi-star-model" data-star-model hidden></span><span class="gi-star-caption"><span class="gi-star-title" data-star-title></span><span class="gi-star-timer mono" data-star-timer hidden></span></span>`;
  }

  private syncPrimaryNodes(nodes: readonly CockpitNode[]): void {
    const want = new Set(nodes.map((node) => node.id));
    for (const [id, refs] of this.nodeRefs) {
      if (want.has(id)) continue;
      refs.button.remove();
      this.nodeRefs.delete(id);
    }
    for (const node of nodes) {
      const tier = this.tierOf(node);
      const isBridge = tier === "bridge";
      const variant = isBridge ? "bridge" : tier;
      const signature = [
        node.tone,
        node.orbState,
        node.vendor,
        node.provider,
        node.model,
        node.title,
        node.attention.active ? "a" : "",
        node.attention.resolvedBy,
        String(node.attemptCount),
      ].join("|");
      let refs = this.nodeRefs.get(node.id);
      if (!refs) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "gi-star-node";
        button.dataset.starNode = node.id;
        this.primaryEl.appendChild(button);
        refs = {
          button,
          canvas: button as unknown as HTMLCanvasElement,
          badge: button,
          title: button,
          timer: button,
          signature: "",
        };
        this.nodeRefs.set(node.id, refs);
      }
      // A live orb can settle into a bridge while its descendant still runs, so
      // the markup variant (caption stack vs. micro-orb ring) must be rebuilt.
      if (refs.button.dataset.variant !== variant) {
        refs.button.dataset.variant = variant;
        refs.button.innerHTML = this.primaryNodeMarkup(node, tier);
        refs.canvas = refs.button.querySelector<HTMLCanvasElement>("canvas[data-orb]")!;
        refs.badge = refs.button.querySelector<HTMLElement>("[data-star-model]") ?? refs.button;
        refs.title = refs.button.querySelector<HTMLElement>("[data-star-title]") ?? refs.button;
        refs.timer = refs.button.querySelector<HTMLElement>("[data-star-timer]") ?? refs.button;
        refs.signature = "";
        mountOrbs(refs.button);
      }
      refs.button.dataset.tier = tier;
      refs.button.dataset.tone = toneFor(node.tone);
      refs.button.classList.toggle("is-alert", tier === "alert");
      refs.button.classList.toggle("is-active", tier === "active");
      refs.button.classList.toggle("is-bridge", isBridge);
      refs.button.classList.toggle("just-settled", this.justSettled.has(node.id));
      if (isBridge) {
        refs.button.title = `${node.title} · ${statusLabel(node)}`;
      } else {
        refs.button.removeAttribute("title");
        refs.title.textContent = shortNodeTitle(node.title);
        refs.title.title = node.title;
        refs.timer.hidden = !node.jobId;
        refs.timer.textContent = formatElapsed(node.elapsedSec);
        applyStarModelBadge(refs.badge, node.provider, node.model);
      }
      refs.button.setAttribute(
        "aria-label",
        isBridge
          ? `${node.title} · ${statusLabel(node)} · ${t("popover.dependsOn")}`
          : `${node.title} · ${statusLabel(node)} · ${node.subtitle || modelDisplayName(node.provider)}`,
      );
      if (refs.signature !== signature) {
        refs.signature = signature;
        updateOrb(refs.canvas, {
          orbState: isBridge ? "completed" : node.orbState,
          vendor: node.vendor,
          modelProvider: node.model || node.provider,
        });
      }
    }
  }

  private syncGems(settled: readonly CockpitNode[]): void {
    this.settledEl.hidden = settled.length === 0;
    const want = new Set(settled.map((node) => node.id));
    for (const [id, button] of this.gemRefs) {
      if (want.has(id)) continue;
      button.remove();
      this.gemRefs.delete(id);
    }
    for (const node of settled) {
      let button = this.gemRefs.get(node.id);
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.className = "gi-star-gem";
        button.dataset.starNode = node.id;
        button.innerHTML = `${renderOrb({
          state: "completed",
          vendor: node.vendor as OrbVendor,
          provider: node.provider,
          size: 14,
          key: `gem:${node.id}`,
        })}<span class="gi-star-gem-glow" aria-hidden="true"></span>`;
        this.gemsEl.appendChild(button);
        this.gemRefs.set(node.id, button);
        mountOrbs(button);
      }
      const isResolvedFailure =
        node.attention.resolved === true &&
        (node.attention.code === "failed" ||
          node.attention.resolvedBy === "superseded" ||
          node.tone === "fail" ||
          /fail|error|cancel/.test((node.status || "").toLowerCase()));
      button.dataset.provider = node.provider;
      button.dataset.resolvedBy = node.attention.resolvedBy || "";
      button.dataset.resolvedFailure = isResolvedFailure ? "1" : "0";
      button.classList.toggle("is-resolved-failure", isResolvedFailure);
      button.classList.toggle("just-settled", this.justSettled.has(node.id));
      button.style.setProperty("--gem-color", isResolvedFailure ? "#b45a5a" : gemColor(node.provider));
      button.title = `${node.title} · ${statusLabel(node)}`;
      button.setAttribute("aria-label", `${node.title} · ${statusLabel(node)}`);
    }
  }

  /* ------------------------- onboarding cards --------------------- */

  private syncOnboarding(force = false): void {
    const state = this.state;
    if (!state) {
      this.onboardingEl.hidden = true;
      if (this.onboardingEl.innerHTML !== "") this.onboardingEl.innerHTML = "";
      this.onboardingSignature = "";
      return;
    }

    const onboarding = state.onboarding ?? {
      needed: false,
      completedAt: null,
      legacyGeminironDetected: false,
    };
    const hasTasks = state.nodes.some((node) => node.id !== "brain");
    const noAgents =
      state.executors.length > 0 &&
      state.executors.every((executor) => !executor.available);
    const availableExecutors = state.executors.filter((executor) => executor.available);
    const hasAnyAvailable =
      state.executors.length > 0
        ? availableExecutors.length > 0
        : Boolean(
            state.capabilities.dsh ||
              state.capabilities.claude ||
              state.capabilities.codex ||
              state.capabilities.agy,
          );
    const showWelcome =
      !noAgents &&
      onboarding.needed === true &&
      !this.onboardingDismissedLocal &&
      !hasTasks &&
      hasAnyAvailable;
    const showLegacyBanner =
      onboarding.legacyGeminironDetected === true &&
      !this.legacyBannerDismissedLocal;

    const parts: string[] = [];

    if (showLegacyBanner) {
      parts.push(
        `<div class="gi-onboarding-banner" data-legacy-geminiron-banner role="status">
          <span class="gi-onboarding-banner-text">${esc(t("onboarding.legacyGeminiron"))}</span>
          <button class="gi-onboarding-banner-close" type="button" data-onboarding-act="dismiss-legacy" aria-label="${esc(t("onboarding.dismissNotice"))}" title="${esc(t("onboarding.dismissNotice"))}">×</button>
        </div>`,
      );
    }

    if (noAgents) {
      const cliChips = (["dsh", "claude", "codex", "agy"] as const)
        .map(
          (cli) =>
            `<span class="gi-onboarding-chip is-unavailable mono" data-onboarding-cli="${esc(cli)}">${esc(cli)}</span>`,
        )
        .join("");
      const busyAttr = this.onboardingRecheckBusy ? " disabled" : "";
      const recheckLabel = this.onboardingRecheckBusy
        ? t("onboarding.rechecking")
        : t("onboarding.recheck");
      parts.push(
        `<section class="gi-onboarding-card is-no-agents" data-onboarding-no-agents aria-label="${esc(t("onboarding.noAgentsTitle"))}">
          <div class="gi-onboarding-title">${esc(t("onboarding.noAgentsTitle"))}</div>
          <p class="gi-onboarding-guide">${esc(t("onboarding.noAgentsHint"))}</p>
          <div class="gi-onboarding-chips">${cliChips}</div>
          <div class="gi-onboarding-actions">
            <button class="gi-btn is-primary gi-onboarding-btn" type="button" data-onboarding-act="recheck"${busyAttr}>${esc(recheckLabel)}</button>
          </div>
        </section>`,
      );
    } else if (showWelcome) {
      const defaultName = state.settings.defaultExecutor || "dsh";
      const detectedList =
        availableExecutors.length > 0
          ? availableExecutors.map((executor) => ({
              name: executor.name,
              isDefault: executor.isDefault || executor.name === defaultName,
            }))
          : (["dsh", "claude", "codex", "agy"] as const)
              .filter((name) => state.capabilities[name] === true)
              .map((name) => ({ name, isDefault: name === defaultName }));
      const agentChips = detectedList
        .map((agent) => {
          const badge = agent.isDefault
            ? ` <em class="gi-onboarding-default">${esc(t("onboarding.defaultBadge"))}</em>`
            : "";
          return `<span class="gi-onboarding-chip${agent.isDefault ? " is-default" : ""} mono" data-onboarding-agent="${esc(agent.name)}"${agent.isDefault ? ' data-agent-default="true"' : ""}>${esc(agent.name)}${badge}</span>`;
        })
        .join("");
      parts.push(
        `<section class="gi-onboarding-card" data-onboarding-card aria-label="${esc(t("onboarding.welcomeTitle"))}">
          <p class="gi-onboarding-guide">${esc(t("onboarding.guide"))}</p>
          ${agentChips ? `<div class="gi-onboarding-chips">${agentChips}</div>` : ""}
          <div class="gi-onboarding-actions">
            <button class="gi-btn quiet gi-onboarding-btn" type="button" data-onboarding-act="copy-starter">${esc(t("onboarding.copyStarter"))}</button>
            <button class="gi-btn quiet gi-onboarding-btn" type="button" data-onboarding-act="open-settings">${esc(t("onboarding.manageAgents"))}</button>
            <button class="gi-btn is-primary gi-onboarding-btn" type="button" data-onboarding-act="dismiss-onboarding">${esc(t("onboarding.gotIt"))}</button>
          </div>
        </section>`,
      );
    }

    const html = parts.join("");
    if (!html) {
      this.onboardingEl.hidden = true;
      if (this.onboardingEl.innerHTML !== "") this.onboardingEl.innerHTML = "";
      this.onboardingSignature = "";
      return;
    }
    this.onboardingEl.hidden = false;
    if (force || html !== this.onboardingSignature) {
      this.onboardingSignature = html;
      this.onboardingEl.innerHTML = html;
    }
  }

  private async handleOnboardingClick(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const button = target.closest<HTMLElement>("[data-onboarding-act]");
    if (!button) return;
    const action = button.dataset.onboardingAct;
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();

    if (action === "recheck") {
      if (this.onboardingRecheckBusy || typeof this.adapter?.probeExecutors !== "function") {
        return;
      }
      this.onboardingRecheckBusy = true;
      this.syncOnboarding(true);
      try {
        const executors = await this.adapter.probeExecutors();
        if (this.state) {
          this.state = { ...this.state, executors };
        }
        this.onNotify?.(t("settings.probed"));
      } catch {
        this.onNotify?.(t("settings.failed"));
      } finally {
        this.onboardingRecheckBusy = false;
        this.syncOnboarding(true);
      }
      return;
    }

    if (action === "copy-starter") {
      const copied = await copyText(t("onboarding.starterPrompt"));
      this.onNotify?.(
        copied ? t("onboarding.starterCopied") : t("onboarding.starterCopyFailed"),
      );
      return;
    }

    if (action === "open-settings") {
      this.onOpenSettings?.();
      return;
    }

    if (action === "dismiss-onboarding") {
      this.onboardingDismissedLocal = true;
      if (this.state?.onboarding) {
        this.state = {
          ...this.state,
          onboarding: { ...this.state.onboarding, needed: false },
        };
      }
      this.syncOnboarding(true);
      try {
        await this.adapter?.dismissOnboarding?.("onboarding");
      } catch {
        // Optimistic hide stays in place if the daemon is momentarily unreachable.
      }
      return;
    }

    if (action === "dismiss-legacy") {
      this.legacyBannerDismissedLocal = true;
      if (this.state?.onboarding) {
        this.state = {
          ...this.state,
          onboarding: {
            ...this.state.onboarding,
            legacyGeminironDetected: false,
          },
        };
      }
      this.syncOnboarding(true);
      try {
        await this.adapter?.dismissOnboarding?.("legacy_geminiron");
      } catch {
        // Optimistic hide stays in place if the daemon is momentarily unreachable.
      }
    }
  }

  /* ------------------------- pending completions ------------------ */

  private nodeNeedsPending(node: CockpitNode): boolean {
    if (this.pendingJobIds.has(node.id) || this.pendingJobIds.has(node.jobId)) {
      return true;
    }
    return node.attempts.some((attempt) => this.pendingJobIds.has(attempt.jobId));
  }

  /**
   * Distinct pulsing amber halo/dot on every orb (primary stage, bridge, or
   * settled gem) whose job is waiting for Report/Dismiss.
   */
  private applyPendingHighlights(): void {
    for (const [id, refs] of this.nodeRefs) {
      const node = this.nodeById(id);
      refs.button.classList.toggle("has-pending", Boolean(node && this.nodeNeedsPending(node)));
    }
    for (const [id, button] of this.gemRefs) {
      const node = this.nodeById(id);
      button.classList.toggle("has-pending", Boolean(node && this.nodeNeedsPending(node)));
    }
  }

  private syncPendingHud(force = false): void {
    const items = this.state?.pendingCompletions ?? [];
    if (items.length === 0) {
      this.pendingOpen = false;
      this.pendingBusy.clear();
      this.pendingSignature = "";
      this.stopPendingCountdown();
      this.pendingEl.hidden = true;
      if (this.pendingEl.innerHTML !== "") this.pendingEl.innerHTML = "";
      return;
    }
    if (items.length <= 1) this.pendingOpen = false;
    const now = Date.now();
    const html = pendingCapsuleMarkup(items, {
      expanded: this.pendingOpen,
      busy: this.pendingBusy,
      now,
    });
    // Keep live seconds out of the identity: a poll that only changes the
    // countdown must not replace the buttons under the user's pointer.
    const signature = pendingCapsuleMarkup(items, {
      expanded: this.pendingOpen,
      busy: this.pendingBusy,
      now,
      countdownPlaceholder: true,
    });
    this.pendingEl.hidden = false;
    if (force || signature !== this.pendingSignature) {
      this.pendingSignature = signature;
      this.pendingEl.innerHTML = html;
    }
    const counting = items.some(
      (item) =>
        item.autoReturnStatus === "counting_down" &&
        typeof item.autoReturnAt === "number",
    );
    this.syncPendingCountdown(counting);
  }

  private syncPendingCountdown(active: boolean): void {
    if (this.disposed) {
      this.stopPendingCountdown();
      return;
    }
    this.pendingCountdown.sync(active);
  }

  private stopPendingCountdown(): void {
    this.pendingCountdown.stop();
  }


  private async handlePendingClick(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const toggle = target.closest<HTMLElement>("[data-pending-toggle]");
    if (toggle) {
      event.preventDefault();
      event.stopPropagation();
      this.pendingOpen = !this.pendingOpen;
      this.syncPendingHud(true);
      return;
    }
    const button = target.closest<HTMLElement>("[data-pending-act]");
    if (!button) return;
    const action = button.dataset.pendingAct;
    if (action !== "report" && action !== "dismiss" && action !== "hold") return;
    event.preventDefault();
    event.stopPropagation();
    if (this.pendingBusy.size > 0) return;
    const items = this.state?.pendingCompletions ?? [];
    const id = button.dataset.pendingId ?? "";
    const all = button.dataset.pendingAll === "1" || !id;
    const autoOnly = button.dataset.pendingAutoOnly === "1";
    const targetItems = autoOnly ? items.filter((item) => pendingIsAuto(item)) : items;
    const ids = all ? targetItems.map((item) => item.id) : [id];
    if (ids.length === 0) return;
    const handler =
      action === "report"
        ? this.onReportPending
        : action === "hold"
          ? this.onHoldPending
          : this.onDismissPending;
    if (!handler) {
      this.onNotify?.(
        t(
          action === "report"
            ? "pending.failedReport"
            : action === "hold"
              ? "pending.failedHold"
              : "pending.failedDismiss",
        ),
      );
      return;
    }
    const key = `${all ? "all" : id}:${action}`;
    this.pendingBusy.add(key);
    this.syncPendingHud(true);
    try {
      await handler(ids);
    } catch {
      // The capsule stays actionable; surface the shared pending-action failure toast.
      this.onNotify?.(
        t(
          action === "report"
            ? "pending.failedReport"
            : action === "hold"
              ? "pending.failedHold"
              : "pending.failedDismiss",
        ),
      );
    } finally {
      this.pendingBusy.delete(key);
      const remaining = this.state?.pendingCompletions.length ?? 0;
      if (all || remaining <= 1) {
        this.pendingOpen = false;
      }
      this.syncPendingHud(true);
    }
  }

  private markTransitions(nodes: readonly CockpitNode[]): void {
    const now = new Map<string, StarTier>();
    for (const node of nodes) {
      const tier = this.tierOf(node);
      now.set(node.id, tier);
      const previous = this.tiers.get(node.id);
      if (tier === "settled" && previous !== undefined && previous !== "settled") {
        this.justSettled.add(node.id);
        const existing = this.haloTimers.get(node.id);
        if (existing !== undefined) window.clearTimeout(existing);
        const timer = window.setTimeout(() => {
          this.justSettled.delete(node.id);
          this.haloTimers.delete(node.id);
          this.nodeRefs.get(node.id)?.button.classList.remove("just-settled");
          this.gemRefs.get(node.id)?.classList.remove("just-settled");
        }, COMPLETION_HALO_MS);
        this.haloTimers.set(node.id, timer);
      }
    }
    this.tiers.clear();
    for (const [id, tier] of now) this.tiers.set(id, tier);
  }

  /* ---------------------------- layout ---------------------------- */

  /**
   * Resolve the canvas width from live layout, never a baked fallback.
   *
   * Never use a baked width fallback: a fixed 440 puts `cx = 220px` inside a
   * ~360px aux pane and shifts every orb right while the SVG uses the real
   * rect. Height is real, width must be real too.
   */
  private measureWidth(observed?: number): number {
    const valid = (value: unknown): value is number =>
      typeof value === "number" && Number.isFinite(value) && value > 0;
    // 1. `ResizeObserver` contentRect: exactly the box absolutely-positioned
    //    orbs and the SVG are laid out in.
    if (valid(observed)) return observed;
    // 2. Live client width (content + padding, no border): matches contentRect.
    if (valid(this.canvasEl.clientWidth)) return this.canvasEl.clientWidth;
    // 3. getBoundingClientRect includes the 1px border, which is NOT part of the
    //    positioned children's coordinate space; subtract it to stay exact.
    const rect = this.canvasEl.getBoundingClientRect();
    if (valid(rect.width)) {
      const style = window.getComputedStyle(this.canvasEl);
      const border =
        (Number.parseFloat(style.borderLeftWidth) || 0) +
        (Number.parseFloat(style.borderRightWidth) || 0);
      return Math.max(0, rect.width - border);
    }
    // 4. Root fallback for a canvas that has not been laid out yet.
    const rootRect = this.root.getBoundingClientRect();
    if (valid(rootRect.width)) return rootRect.width;
    // Hidden first paint (0 width): keep the previous measurement if any, else
    // defer. Returning a fake 440 here is exactly the horizontal-shift bug.
    return this.measuredWidth > 0 ? this.measuredWidth : 0;
  }

  private observeWidth(observed?: number): void {
    if (this.disposed) return;
    const width = this.measureWidth(observed);
    if (width <= 0) {
      // Initial hidden render: schedule a frame so a later layout pass measures
      // for real instead of locking in a wrong width.
      this.scheduleRelayout();
      return;
    }
    this.measuredWidth = width;
    if (Math.abs(width - this.lastLayoutWidth) < 1 && this.layout !== null) return;
    this.scheduleRelayout();
  }

  private scheduleRelayout(): void {
    if (this.disposed || this.layoutFrame !== 0) return;
    this.layoutFrame = window.requestAnimationFrame(() => {
      this.layoutFrame = 0;
      // Re-measure inside the frame: the element may have gained width since
      // the schedule call.
      const width = this.measureWidth();
      if (width > 0) this.measuredWidth = width;
      this.relayout();
    });
  }

  private layoutCanvas(
    state: CockpitState,
    brain: CockpitNode,
    active: readonly CockpitNode[],
    alerts: readonly CockpitNode[],
    bridges: readonly { id: string; layer?: number; dependsOn?: readonly string[] }[],
    settled: readonly CockpitNode[],
  ): void {
    const measured = this.measureWidth();
    if (measured > 0) this.measuredWidth = measured;
    // One measured width feeds BOTH the layout and the SVG viewBox, so DOM orbs
    // and SVG tethers share an identical coordinate system.
    const width = this.measuredWidth;
    if (width <= 0) {
      // Still hidden. Do not compute (or cache) a guessed layout; retry next frame.
      this.scheduleRelayout();
      return;
    }
    this.lastLayoutWidth = width;
    const settledInput = settled.map((node) => ({ id: node.id, tier: "settled" as const }));
    this.layout = computeStarMapLayout({
      width,
      brain: { id: brain.id, tier: "brain" },
      active: active.map((node) => ({
        id: node.id,
        tier: "active" as const,
        dependsOn: node.dependsOn,
      })),
      alerts: alerts.map((node) => ({
        id: node.id,
        tier: "alert" as const,
        dependsOn: node.dependsOn,
      })),
      bridges: bridges.map((node) => ({
        id: node.id,
        tier: "bridge" as const,
        layer: node.layer,
        dependsOn: node.dependsOn,
      })),
      settled: settledInput,
    });
    const layout = this.layout;
    this.canvasEl.style.height = `${layout.height}px`;
    this.canvasEl.dataset.safeLeft = String(layout.safe.left);
    this.canvasEl.dataset.safeRight = String(layout.safe.right);
    this.canvasEl.dataset.safeTop = String(layout.safe.top);
    this.canvasEl.dataset.safeBottom = String(layout.safe.bottom);

    const brainPlaced = layout.nodes.find((node) => node.tier === "brain");
    if (brainPlaced) {
      this.brainButton.style.left = `${brainPlaced.x.toFixed(1)}px`;
      this.brainButton.style.top = `${brainPlaced.y.toFixed(1)}px`;
      this.brainButton.dataset.safeLeft = brainPlaced.bounds.left.toFixed(1);
      this.brainButton.dataset.safeRight = brainPlaced.bounds.right.toFixed(1);
      this.brainButton.dataset.safeTop = brainPlaced.bounds.top.toFixed(1);
      this.brainButton.dataset.safeBottom = brainPlaced.bounds.bottom.toFixed(1);
      this.brainButton.style.width = `${brainPlaced.size}px`;
      this.brainButton.style.height = `${brainPlaced.size}px`;
    }
    for (const placed of layout.nodes) {
      if (placed.tier === "brain") continue;
      const refs = this.nodeRefs.get(placed.id);
      const gem = this.gemRefs.get(placed.id);
      const button = refs?.button ?? gem;
      if (!button) continue;
      button.style.left = `${placed.x.toFixed(1)}px`;
      button.style.top = `${placed.y.toFixed(1)}px`;
      button.style.setProperty("--star-size", `${placed.size}px`);
      button.dataset.safeLeft = placed.bounds.left.toFixed(1);
      button.dataset.safeRight = placed.bounds.right.toFixed(1);
      button.dataset.safeTop = placed.bounds.top.toFixed(1);
      button.dataset.safeBottom = placed.bounds.bottom.toFixed(1);
    }
    this.settledEl.style.setProperty(
      "--settled-header-y",
      `${Math.max(0, layout.settledHeaderY - 10).toFixed(1)}px`,
    );
    void state;
    this.scheduleEdges();
  }

  private relayout(): void {
    if (this.disposed || !this.state) return;
    const all = this.activeNodes(this.state.nodes);
    const brain = all.find((node) => node.id === "brain") ?? syntheticBrain();
    const partition = starMapPartition(all);
    const activeIds = new Set(partition.active.map((entry) => entry.id));
    const alertIds = new Set(partition.alerts.map((entry) => entry.id));
    const trayIds = new Set(partition.settled.map((entry) => entry.id));
    const active = all.filter((node) => activeIds.has(node.id));
    const alerts = all.filter((node) => alertIds.has(node.id));
    const settled = all
      .filter((node) => trayIds.has(node.id))
      .sort((left, right) => (right.finishedAt ?? 0) - (left.finishedAt ?? 0));
    this.layoutCanvas(this.state, brain, active, alerts, partition.bridges, settled);
  }

  private scheduleEdges(): void {
    if (this.disposed || this.frame !== 0) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = 0;
      this.drawTethers();
    });
  }

  private drawTethers(): void {
    const layout = this.layout;
    if (!layout || !this.state) return;
    const hostRect = this.canvasEl.getBoundingClientRect();
    if (!hostRect.height) return;
    // Exactly the layout width — never a re-measured or rounded rect. The
    // layout is the single source of truth even below 220px, so DOM orbs and
    // SVG tethers always share one coordinate system.
    const width = layout.width;
    if (!width) return;
    const height = hostRect.height;
    this.svg.setAttribute("width", String(width));
    this.svg.setAttribute("height", String(Math.round(height)));
    this.svg.setAttribute("viewBox", `0 0 ${width} ${Math.round(height)}`);
    const brain = layout.nodes.find((node) => node.tier === "brain");
    if (!brain) {
      this.svg.innerHTML = "";
      return;
    }
    const placed = new Map(layout.nodes.map((node) => [node.id, node]));
    const nodes = this.activeNodes(this.state.nodes);
    const component = this.hoverRelated;
    const edgeClass = (base: string, from: string, to: string): string => {
      if (component.size === 0) return base;
      return component.has(from) && component.has(to)
        ? `${base} is-highlight`
        : `${base} is-dimmed`;
    };
    const parts: string[] = [];
    // The Brain's bounds already include the context/TTL badge below it.
    const brainBottom = starBrainTetherStart(brain);
    const stageNodes = layout.nodes.filter(
      (node) => node.tier === "active" || node.tier === "alert" || node.tier === "bridge",
    );
    const stageIds = new Set(stageNodes.map((node) => node.id));
    // One classification source for the pure layout and the renderer. Using
    // starDependencyEdges here guarantees the SVG can never draw an edge the
    // layout omitted (or draw it in the opposite direction).
    const incoming = new Map<string, ReturnType<typeof starDependencyEdges>>();
    for (const edge of starDependencyEdges(nodes, layout)) {
      if (!stageIds.has(edge.to)) continue;
      const list = incoming.get(edge.to) ?? [];
      list.push(edge);
      incoming.set(edge.to, list);
    }
    const drawn = new Set<string>();

    for (const target of stageNodes) {
      const edges = incoming.get(target.id) ?? [];
      if (edges.length > 0) {
        for (const edge of edges) {
          const source = placed.get(edge.from);
          if (!source || drawn.has(`${edge.from}->${target.id}`)) continue;
          drawn.add(`${edge.from}->${target.id}`);
          const base =
            edge.kind === "primary"
              ? "gi-star-tether is-dependency"
              : "gi-star-tether is-lineage";
          const cls = edgeClass(base, source.id, target.id);
          const tight = target.tier === "bridge" || source.tier === "bridge";
          // starTetherPath chooses up/down from the placed coordinates, so a
          // live node feeding a promoted bridge above it can never render as a
          // backwards/inverted primary curve.
          const d = starTetherPath(source, target, tight);
          parts.push(
            `<path class="${cls}" data-edge-from="${esc(source.id)}" data-edge-to="${esc(target.id)}" d="${d}"></path>`,
          );
        }
        // Dependency lineage draws the tether to its upstream node, not the Brain.
        continue;
      }
      // No in-stage upstream: a root bridge micro-orb still hangs off the Brain
      // so the promoted chain stays visually connected.
      const endY = target.y - target.size / 2 - 4;
      const midY = (brainBottom + endY) / 2;
      const d = `M${brain.x.toFixed(1)},${brainBottom.toFixed(1)} C${brain.x.toFixed(1)},${midY.toFixed(1)} ${target.x.toFixed(1)},${midY.toFixed(1)} ${target.x.toFixed(1)},${endY.toFixed(1)}`;
      const tight = target.tier === "bridge";
      const base = tight
        ? "gi-star-tether is-lineage is-brain-bridge"
        : target.tier === "alert"
          ? "gi-star-tether is-alert"
          : "gi-star-tether is-active";
      const cls = edgeClass(base, "brain", target.id);
      parts.push(
        `<path class="${cls}" data-edge-from="brain" data-edge-to="${esc(target.id)}" d="${d}"></path>`,
      );
    }
    this.svg.innerHTML = parts.join("");
  }

  /* --------------------------- interaction ------------------------ */

  private canvasTarget(target: EventTarget | null): { id: string; el: HTMLElement } | null {
    if (!(target instanceof Element)) return null;
    const node = target.closest<HTMLElement>("[data-star-node]");
    if (!node?.dataset.starNode) return null;
    return { id: node.dataset.starNode, el: node };
  }

  private onHoverIn(event: Event): void {
    const target = this.canvasTarget(event.target);
    if (!target) return;
    if (target.id === "brain" && this.brainPauseArmed) return;
    this.setHoverHighlight(target.id);
    this.cancelClose();
    if (this.hoverTimer !== undefined) window.clearTimeout(this.hoverTimer);
    this.hoverTimer = window.setTimeout(() => {
      this.hoverId = target.id;
      this.renderPopover(target.id);
      this.positionPopover(target.el);
    }, HOVER_INTENT_MS);
  }

  private onHoverOut(event: Event): void {
    const related = (event as MouseEvent | FocusEvent).relatedTarget;
    if (related instanceof HTMLElement && related.closest("[data-star-popover]")) return;
    if (this.hoverTimer !== undefined) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = undefined;
    }
    this.setHoverHighlight(null);
    this.scheduleClose();
  }

  private scheduleClose(): void {
    if (this.closeTimer !== undefined) window.clearTimeout(this.closeTimer);
    this.closeTimer = window.setTimeout(() => this.closePopover(), 180);
  }

  private cancelClose(): void {
    if (this.closeTimer !== undefined) {
      window.clearTimeout(this.closeTimer);
      this.closeTimer = undefined;
    }
  }

  private onCanvasClick(event: Event): void {
    const target = this.canvasTarget(event.target);
    if (!target) {
      if (
        event.target instanceof HTMLElement &&
        event.target.closest("[data-star-settled-open]")
      ) {
        event.preventDefault();
        event.stopPropagation();
        this.closePopover();
        // No node id: toggle the inline graph accordion.
        this.onOpenFull?.();
      }
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    this.closePopover();
    if (target.id === "brain") {
      void this.handleBrainClick();
      return;
    }
    this.disarmBrainPause({ rewind: true });
    // Subagent orbs and settled micro-gems open the inline graph and reveal
    // that exact task row; Brain Orb owns the session orchestration switch.
    this.onOpenFull?.(target.id);
  }

  private hasEnabledAvailableAgent(state: CockpitState): boolean {
    const disabled = new Set<string>(state.settings.disabledExecutors ?? []);
    if (state.executors.length > 0) {
      return state.executors.some(
        (executor) => executor.available && !disabled.has(executor.name),
      );
    }
    // When executor probe data hasn't arrived yet, only block locally if all 4
    // known executors are explicitly disabled; otherwise let the backend decide.
    return !(["dsh", "claude", "codex", "agy"] as const).every((name) =>
      disabled.has(name),
    );
  }

  private async handleBrainClick(): Promise<void> {
    const state = this.state;
    const conversationId = state?.session.conversationId?.trim() || "";
    if (
      this.orchestrationBusy ||
      !state ||
      state.session.unbound === true ||
      !conversationId ||
      typeof this.adapter?.setSessionOrchestrationMode !== "function"
    ) {
      return;
    }
    const active = state.session.orchestrationEnabled !== false;
    if (!active) {
      this.disarmBrainPause();
      if (!this.hasEnabledAvailableAgent(state)) {
        this.onNotify?.(t("session.mode.noEnabledAgentsToast"));
        return;
      }
      await this.applyOrchestrationMode(conversationId, true);
      return;
    }
    if (this.brainPauseArmed) {
      this.disarmBrainPause();
      await this.applyOrchestrationMode(conversationId, false);
      return;
    }
    this.armBrainPause();
  }

  private armBrainPause(): void {
    if (this.brainPauseArmTimer !== undefined) clearTimeout(this.brainPauseArmTimer);
    this.clearBrainPauseRewind();
    this.brainPauseArmed = true;
    this.brainPauseArmedAt = Date.now();
    this.brainButton.dataset.pauseArmed = "true";
    // Kill any open (or 150ms-delayed) hover popover before it can occlude us.
    this.closePopover();
    const runningCount = this.activeNodes(this.state?.nodes ?? []).filter(
      (node) => node.id !== "brain" && isLiveNode(node),
    ).length;
    this.brainBadge.textContent =
      runningCount > 0
        ? t("session.mode.pauseArmedBadgeRunning", { n: runningCount })
        : t("session.mode.pauseArmedBadge");
    this.brainBadge.classList.remove("is-standby");
    this.brainBadge.classList.add("is-pause-armed");
    this.brainButton.title = `${t("context.arc")} · ${t("session.mode.pauseArmedHint")}`;
    this.brainButton.setAttribute("aria-label", `${t("context.arc")} · ${t("session.mode.pauseArmedHint")}`);
    // Restart the drain animation cleanly even if the attribute was just set.
    this.brainArmRing.style.animation = "none";
    this.brainArmRing.getBoundingClientRect?.();
    this.brainArmRing.style.animation = "";
    this.brainPauseArmTimer = setTimeout(
      () => this.disarmBrainPause({ rewind: true, fromEmpty: true }),
      3500,
    );
  }

  private disarmBrainPause(options: { rewind?: boolean; fromEmpty?: boolean } = {}): void {
    if (this.brainPauseArmTimer !== undefined) {
      clearTimeout(this.brainPauseArmTimer);
      this.brainPauseArmTimer = undefined;
    }
    // A confirmed shutdown/reset must never replay a "still active" rewind.
    if (!options.rewind) this.clearBrainPauseRewind();
    if (!this.brainPauseArmed) return;
    // Sample the drain position while the armed attribute still drives it.
    const fromOffset = options.rewind
      ? options.fromEmpty
        ? 194.78
        : this.sampleBrainArmOffset()
      : 0;
    this.brainPauseArmed = false;
    delete this.brainButton.dataset.pauseArmed;
    this.brainArmRing.style.animation = "";
    this.restoreBrainBadgeAndLabel();
    if (options.rewind) this.startBrainPauseRewind(fromOffset);
  }

  /** Rewind ring position: computed style when available, else elapsed time. */
  private sampleBrainArmOffset(): number {
    const raw =
      typeof getComputedStyle === "function"
        ? getComputedStyle(this.brainArmRing).strokeDashoffset
        : "";
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed)) {
      return Math.min(194.78, Math.max(0, parsed));
    }
    const elapsed = Math.max(0, Date.now() - this.brainPauseArmedAt);
    return Math.min(194.78, (elapsed / 3500) * 194.78);
  }

  private startBrainPauseRewind(fromOffset: number): void {
    this.brainArmRing.style.setProperty("--arm-rewind-from", fromOffset.toFixed(2));
    this.brainButton.dataset.pauseRewinding = "true";
    this.brainArmRing.style.animation = "none";
    this.brainArmRing.getBoundingClientRect?.();
    this.brainArmRing.style.animation = "";
    this.brainPauseRewindTimer = setTimeout(() => this.clearBrainPauseRewind(), 380);
  }

  private clearBrainPauseRewind(): void {
    if (this.brainPauseRewindTimer !== undefined) {
      clearTimeout(this.brainPauseRewindTimer);
      this.brainPauseRewindTimer = undefined;
    }
    delete this.brainButton.dataset.pauseRewinding;
    this.brainArmRing.style.removeProperty("--arm-rewind-from");
  }

  private restoreBrainBadgeAndLabel(): void {
    this.brainBadge.classList.remove("is-pause-armed");
    if (!this.state) return;
    this.updateContextBadge(this.state.context);
    const pct = Math.max(0, Math.min(100, Math.round(this.state.context.usedPct)));
    const active = this.state.session.orchestrationEnabled !== false;
    const modeHint = active ? t("session.mode.activeHint") : t("session.mode.standbyHint");
    this.brainButton.title = `${t("context.arc")} · ${pct}% · ${modeHint}`;
    this.brainButton.setAttribute("aria-label", `${t("context.arc")} · ${modeHint}`);
  }

  private async applyOrchestrationMode(
    conversationId: string,
    nextEnabled: boolean,
  ): Promise<void> {
    if (
      this.orchestrationBusy ||
      typeof this.adapter?.setSessionOrchestrationMode !== "function"
    ) {
      return;
    }
    this.orchestrationBusy = true;
    this.brainButton.dataset.orchestration = nextEnabled ? "active" : "standby";
    this.canvasEl.dataset.brainOrchestration = nextEnabled ? "active" : "standby";
    updateOrb(this.brainCanvas, { orchestrationActive: nextEnabled });
    if (this.state) this.updateContextBadge(this.state.context, nextEnabled);
    try {
      await this.adapter.setSessionOrchestrationMode(conversationId, nextEnabled);
      if (this.state) {
        this.state = {
          ...this.state,
          session: { ...this.state.session, orchestrationEnabled: nextEnabled },
        };
        this.restoreBrainBadgeAndLabel();
      }
    } catch (error) {
      const rollback = !nextEnabled;
      this.brainButton.dataset.orchestration = rollback ? "active" : "standby";
      this.canvasEl.dataset.brainOrchestration = rollback ? "active" : "standby";
      updateOrb(this.brainCanvas, { orchestrationActive: rollback });
      if (this.state) this.updateContextBadge(this.state.context, rollback);
      const errObj = error as { notified?: boolean; code?: string; message?: string } | null;
      if (
        nextEnabled &&
        errObj?.notified !== true &&
        (errObj?.code === "no_enabled_agents" ||
          String(errObj?.message ?? error ?? "").includes("no_enabled_agents"))
      ) {
        this.onNotify?.(t("session.mode.noEnabledAgentsToast"));
      }
    } finally {
      this.orchestrationBusy = false;
    }
  }

  private onBlankClick(event: Event): void {
    if (this.canvasTarget(event.target)) return;
    if (event.target instanceof HTMLElement && event.target.closest("[data-star-popover]")) return;
    this.closePopover();
    this.disarmBrainPause({ rewind: true });
  }

  private closePopover(): void {
    // A queued 150ms hover-intent timer must never resurrect the tooltip after
    // a Brain click or an outside/interaction close.
    if (this.hoverTimer !== undefined) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = undefined;
    }
    this.cancelClose();
    this.hoverId = null;
    this.hoverHighlightId = null;
    this.hoverRelated = new Set<string>();
    this.popover.hidden = true;
    this.popover.innerHTML = "";
    for (const refs of this.nodeRefs.values()) {
      refs.button.classList.remove("is-hovered", "is-related");
    }
    for (const button of this.gemRefs.values()) {
      button.classList.remove("is-hovered", "is-related");
    }
    this.scheduleEdges();
  }

  /** Clear hover/popover and transient highlight state on session changes. */
  resetTransient(): void {
    if (this.hoverTimer !== undefined) {
      window.clearTimeout(this.hoverTimer);
      this.hoverTimer = undefined;
    }
    this.closePopover();
    this.disarmBrainPause();
    this.justSettled.clear();
  }

  /**
   * Symmetric, undirected connected-component highlight: hovering any node in
   * a causal chain rings the exact same group. Isolated nodes ring only
   * themselves.
   */
  private setHoverHighlight(id: string | null): void {
    for (const refs of this.nodeRefs.values()) {
      refs.button.classList.remove("is-hovered", "is-related");
    }
    for (const button of this.gemRefs.values()) {
      button.classList.remove("is-hovered", "is-related");
    }
    this.hoverHighlightId = id && id !== "brain" ? id : null;
    this.hoverRelated = new Set<string>();
    if (!this.hoverHighlightId || !this.state) {
      this.scheduleEdges();
      return;
    }
    const nodes = this.activeNodes(this.state.nodes);
    if (!nodes.some((node) => node.id === this.hoverHighlightId)) {
      this.hoverHighlightId = null;
      this.scheduleEdges();
      return;
    }
    const component = starConnectedComponent(nodes, this.hoverHighlightId);
    this.hoverRelated = component;
    for (const componentId of component) {
      if (componentId === this.hoverHighlightId) {
        this.nodeRefs.get(componentId)?.button.classList.add("is-hovered");
        this.gemRefs.get(componentId)?.classList.add("is-hovered");
      } else {
        this.nodeRefs.get(componentId)?.button.classList.add("is-related");
        this.gemRefs.get(componentId)?.classList.add("is-related");
      }
    }
    this.scheduleEdges();
  }

  /* ---------------------------- popover --------------------------- */

  private currentAttempt(node: CockpitNode): { node: CockpitNode; index: number } {
    const attempts = node.attempts;
    if (attempts.length <= 1) return { node, index: 0 };
    const index = attempts.length - 1;
    const attempt = attempts[index];
    if (!attempt) return { node, index };
    return {
      node: {
        ...node,
        jobId: attempt.jobId,
        status: attempt.status,
        tone: attempt.tone,
        pill: attempt.pill,
        orbState: attempt.orbState,
        provider: attempt.provider,
        model: attempt.model,
        elapsedSec: attempt.elapsedSec,
        activity: attempt.activity,
        review: attempt.review,
        files: attempt.files,
        diffStat: attempt.diffStat,
        summary: attempt.summary,
        finishedAt: attempt.finishedAt,
        failure_code: attempt.failure_code,
        failure_duration_sec: attempt.failure_duration_sec,
        failure_touched_files: attempt.failure_touched_files,
        failure_detail: attempt.failure_detail,
      },
      index,
    };
  }

  private renderPopover(id: string): void {
    const state = this.state;
    if (!state) return;
    if (id === "brain") {
      this.popover.innerHTML = this.contextPopoverHtml(state.context);
    } else {
      const base = this.nodeById(id);
      if (!base) {
        this.popover.hidden = true;
        return;
      }
      const view = this.currentAttempt(base);
      this.popover.innerHTML = this.nodePopoverHtml(base, view.node);
    }
    this.popover.hidden = false;
    this.popover.dataset.popId = id;
  }

  /** Read-only preview heading: no pin, close, or mutation controls. */
  private popoverHead(title: string): string {
    return `<div class="gi-pop-head"><strong>${esc(title)}</strong></div>`;
  }

  private relationshipHtml(node: CockpitNode): string {
    const nodes = this.state ? this.activeNodes(this.state.nodes) : [];
    const upstream = node.dependsOn
      .map((id) => nodes.find((candidate) => candidate.id === id))
      .filter((candidate): candidate is CockpitNode => Boolean(candidate));
    const downstream = nodes.filter(
      (candidate) => candidate.id !== node.id && candidate.dependsOn.includes(node.id),
    );
    if (upstream.length === 0 && downstream.length === 0) return "";
    const rows = (items: readonly CockpitNode[], key: string): string =>
      items.length === 0
        ? ""
        : `<div class="gi-pop-rel-group"><span class="gi-pop-section-title">${esc(t(key))}</span>${items
            .map(
              (item) =>
                `<span class="gi-pop-rel"><span>${esc(item.title)}</span><em>${esc(statusLabel(item))}</em></span>`,
            )
            .join("")}</div>`;
    return `<div class="gi-pop-relations">${rows(upstream, "popover.dependsOn")}${rows(downstream, "popover.blocks")}</div>`;
  }

  private contextPopoverHtml(context: CockpitContext): string {
    const used = context.totalUsedTokens || context.tokens;
    const pct = Math.max(0, Math.min(100, Math.round(context.usedPct)));
    const tone = pct >= context.criticalPct ? "critical" : pct >= context.warnPct ? "warn" : "calm";
    const buckets =
      context.buckets.length > 0
        ? context.buckets
            .map(
              (bucket) =>
                `<div class="gi-pop-bucket"><span>${esc(contextBucketLabel(bucket))}</span><span class="mono">${compactTokenText(bucket.tokens)}</span><span class="gi-pop-bucket-bar"><i style="width:${Math.min(100, bucket.pct).toFixed(1)}%"></i></span></div>`,
            )
            .join("")
        : `<div class="gi-pop-empty">${esc(t("context.noData"))}</div>`;
    const recommendation =
      pct >= context.warnPct
        ? `<div class="gi-pop-recommend is-${tone}">${esc(pct >= context.criticalPct ? t("context.compactCritical") : t("context.compact"))}</div>`
        : "";
    // TTL is a subtle row/pill only: it must never tint the Brain Orb yellow.
    const ttlValue =
      context.ttlRemainingSec <= 0
        ? esc(t("context.ttlExpired"))
        : context.ttlRemainingSec < 60
          ? `${Math.max(1, Math.round(context.ttlRemainingSec))}s`
          : `${Math.floor(context.ttlRemainingSec / 60)}m${String(Math.floor(context.ttlRemainingSec % 60)).padStart(2, "0")}s`;
    const ttl = context.ttlWarningEnabled
      ? `<div class="gi-pop-kv gi-pop-ttl${context.ttlRisk ? " is-alert" : ""}"><span>${esc(t("context.ttlRemaining"))}</span><strong class="mono">${ttlValue}</strong></div>`
      : "";
    return `${this.popoverHead(`${t("scorecard.brain")} · ${t("context.used")} ${pct}%`)}
      <div class="gi-pop-kv-grid">
        <div class="gi-pop-kv"><span>${esc(t("context.used"))}</span><strong class="mono">${compactTokenText(used)} / ${compactTokenText(context.windowLimit)}</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("context.warnThreshold"))}</span><strong class="mono">${Math.round(context.warnPct)}%</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("context.criticalThreshold"))}</span><strong class="mono">${Math.round(context.criticalPct)}%</strong></div>
        ${ttl}
      </div>
      <div class="gi-pop-section-title">${esc(t("context.buckets"))}</div>
      <div class="gi-pop-buckets">${buckets}</div>
      ${recommendation}`;
  }

  private nodePopoverHtml(base: CockpitNode, node: CockpitNode): string {
    const status = statusLabel(node);
    const pending = this.nodeNeedsPending(base) || this.nodeNeedsPending(node);
    const review = node.review
      ? `<span class="gi-pop-review is-${node.review.status}">${esc(status)}</span>`
      : "";
    const attempts =
      base.attempts.length > 1
        ? `<div class="gi-pop-attempts" title="${esc(t("graph.runsTitle", { n: base.attempts.length }))}"><em class="mono">${esc(t("graph.runs", { n: base.attempts.length }))}</em></div>`
        : "";
    const files = node.files;
    const add = files.reduce((total, file) => total + file.additions, 0);
    const del = files.reduce((total, file) => total + file.deletions, 0);
    const filesSummary = files.length
      ? t("popover.filesSummary", { add, del, n: files.length })
      : t("popover.noFiles");
    return `${this.popoverHead(base.title)}
      ${failureBannerMarkup(node, "popover")}
      <div class="gi-pop-tags">
        <span class="gi-pill is-${toneFor(node.tone)}">${esc(status)}</span>
        <span class="gi-pop-executor">${esc(node.subtitle || modelDisplayName(node.provider))}</span>
        ${review}
        ${base.attemptCount > 1 ? `<span class="gi-pop-attempt-count mono" title="${esc(t("graph.runsTitle", { n: base.attemptCount }))}">${esc(t("graph.runs", { n: base.attemptCount }))}</span>` : ""}
      </div>
      ${pending ? `<div class="gi-pop-pending"><span class="gi-pop-pending-dot" aria-hidden="true"></span>${esc(t("pending.awaitingShort"))}</div>` : ""}
      <div class="gi-pop-kv-grid">
        <div class="gi-pop-kv"><span>${esc(t("popover.elapsed"))}</span><strong class="mono">${formatElapsed(node.elapsedSec)}</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("popover.tokens"))}</span><strong class="mono">${compactTokenText(node.tokens)}</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("popover.cache"))}</span><strong class="mono">${cacheText(node.cacheHit)}</strong></div>
        <div class="gi-pop-kv"><span>${esc(t("popover.model"))}</span><strong class="mono">${esc(node.model || modelDisplayName(node.provider) || "—")}</strong></div>
      </div>
      ${attempts}
      ${this.relationshipHtml(base)}
      <div class="gi-pop-section-title">${esc(t("popover.summary"))}</div>
      <div class="gi-pop-summary">${esc(node.summary || node.activity || t("popover.noSummary"))}</div>
      <div class="gi-pop-files-summary"><span>${esc(t("popover.files"))}</span><span class="mono">${esc(filesSummary)}</span></div>`;
  }

  private positionPopover(anchor: HTMLElement): void {
    if (this.popover.hidden) return;
    const hostRect = this.root.getBoundingClientRect();
    if (!hostRect.width || !hostRect.height) return;
    const anchorRect = anchor.getBoundingClientRect();
    const popRect = this.popover.getBoundingClientRect();
    const width = popRect.width || 240;
    const height = popRect.height || 200;
    const margin = 8;
    // Clamp against the panel viewport, not just the canvas box: the popover may
    // safely overlay the inbox below the map, but never leave the visible panel.
    const viewportLeft = -hostRect.left + margin;
    const viewportRight = window.innerWidth - hostRect.left - margin;
    const viewportTop = -hostRect.top + margin;
    const viewportBottom = window.innerHeight - hostRect.top - margin;
    let left = anchorRect.left - hostRect.left + anchorRect.width / 2 - width / 2;
    let top = anchorRect.bottom - hostRect.top + 8;
    const maxLeft = Math.max(viewportLeft, viewportRight - width);
    left = Math.min(Math.max(left, viewportLeft), maxLeft);
    if (this.popover.dataset.popId === "brain") {
      // The Brain popover is read-only and pointer-transparent. Keep it below
      // the orb and let it extend over the graph rather than jumping above and
      // stealing the click target.
      const below = anchorRect.bottom - hostRect.top + margin;
      top = Math.max(viewportTop, below);
      this.popover.style.maxHeight = `${Math.max(80, viewportBottom - top)}px`;
      this.popover.style.left = `${left.toFixed(1)}px`;
      this.popover.style.top = `${top.toFixed(1)}px`;
      return;
    }
    const maxTop = Math.max(viewportTop, viewportBottom - height);
    if (top > maxTop) top = Math.max(viewportTop, anchorRect.top - hostRect.top - height - 8);
    top = Math.min(Math.max(top, viewportTop), maxTop);
    this.popover.style.maxHeight = "";
    this.popover.style.left = `${left.toFixed(1)}px`;
    this.popover.style.top = `${top.toFixed(1)}px`;
  }

  /* --------------------------- timers ----------------------------- */

  private syncTimers(active: readonly CockpitNode[]): void {
    if (this.disposed) return;
    const hasLive = active.some((node) => isLiveNode(node));
    if (hasLive && this.timerInterval === undefined) {
      this.timerInterval = window.setInterval(() => this.tickTimers(), 1000);
    } else if (!hasLive && this.timerInterval !== undefined) {
      window.clearInterval(this.timerInterval);
      this.timerInterval = undefined;
    }
    this.tickTimers();
  }

  private tickTimers(): void {
    if (this.disposed) return;
    const now = Date.now();
    const nodes = this.activeNodes(this.state?.nodes ?? []);
    for (const [id, refs] of this.nodeRefs) {
      const node = nodes.find((candidate) => candidate.id === id);
      // Bridge micro-orbs render no timer/caption; their refs alias the button.
      if (!node || this.tierOf(node) === "bridge" || refs.timer.hidden) continue;
      const elapsed = Math.max(0, node.elapsedSec + (isLiveNode(node) ? (now - this.timerAnchor) / 1000 : 0));
      const text = formatElapsed(elapsed);
      if (refs.timer.textContent !== text) refs.timer.textContent = text;
      refs.timer.classList.toggle("is-live", isLiveNode(node));
    }
  }

  /* --------------------------- keyboard --------------------------- */

  handleKey(event: KeyboardEvent): boolean {
    if (event.key === "Escape") {
      if (this.brainPauseArmed) {
        this.disarmBrainPause({ rewind: true });
        return true;
      }
      if (this.pendingOpen) {
        this.pendingOpen = false;
        this.syncPendingHud();
        return true;
      }
      if (this.hoverId) {
        this.closePopover();
        return true;
      }
      return false;
    }
    if (event.key !== "Enter" && event.key !== " ") return false;
    const focused =
      document.activeElement instanceof HTMLElement
        ? document.activeElement.closest<HTMLElement>("[data-star-node]")
        : null;
    const id = focused?.dataset.starNode ?? this.hoverId ?? [ "brain", ...this.nodeRefs.keys() ][0];
    if (!id) return false;
    event.preventDefault();
    this.closePopover();
    if (id === "brain") {
      void this.handleBrainClick();
      return true;
    }
    this.onOpenFull?.(id);
    return true;
  }

  focusCanvas(): void {
    this.canvasEl.focus({ preventScroll: true });
  }
}
