/**
 * Pure Star Map helpers, constants, orb/node markup builders, and SVG tether
 * path generation.
 */

import { escapeHtml as _escape } from "../../format";
import { renderOrb } from "../../orbs";
import type { OrbState, OrbVendor } from "../../orbs";
import { modelBadgeSvg, modelDisplayName, type OrbModel } from "../../orbFamily";
import { t } from "../../i18n";
import {
  starBrainTetherStart,
  starDependencyEdges,
  starTetherPath,
  STAR_BRIDGE_SIZE,
  STAR_GEMS_PER_ROW,
  type StarMapLayout,
  type StarTier,
} from "../topoLayout";
import type {
  CockpitAdapter,
  CockpitNode,
  CockpitPendingCompletion,
} from "../cockpitContract";
export { statusLabel } from "../statusLabel";

export const HOVER_INTENT_MS = 150;
export const COMPLETION_HALO_MS = 2000;
/** Number of full gem rows shown when the settled tray is collapsed. */
export const STAR_SETTLED_COLLAPSED_ROWS = 2;
/** Default collapsed slot capacity at full 12-column width (2 full rows). */
export const STAR_SETTLED_VISIBLE_DEFAULT =
  STAR_GEMS_PER_ROW * STAR_SETTLED_COLLAPSED_ROWS;

export interface VisibleSettledOptions {
  expanded?: boolean;
  /** Column count from `starSettledGemColumns(width)` so `+N` lands flush on a full row. */
  columns?: number;
  /** Number of collapsed rows (defaults to `STAR_SETTLED_COLLAPSED_ROWS = 2`). */
  rows?: number;
  pendingJobIds?: ReadonlySet<string>;
}

export interface VisibleSettledResult {
  visible: CockpitNode[];
  hiddenCount: number;
  totalCount: number;
  collapsedCapacity: number;
  collapsible: boolean;
}

function settledRecency(node: CockpitNode): number {
  return node.finishedAt ?? node.endedAt ?? node.startedAt ?? node.createdAt ?? 0;
}

/** Sort settled Star Map gems newest-first with deterministic tie-breaking. */
export function sortSettledNodes(nodes: readonly CockpitNode[]): CockpitNode[] {
  return [...nodes].sort((left, right) => {
    const finish = settledRecency(right) - settledRecency(left);
    if (finish !== 0) return finish;
    return right.elapsedSec - left.elapsedSec;
  });
}

function isPinnedSettledGem(
  node: CockpitNode,
  pendingIds: ReadonlySet<string> | undefined,
): boolean {
  if (node.attention?.active === true) return true;
  if (node.attention?.code && node.attention.resolved !== true) return true;
  if (pendingIds && pendingIds.size > 0) {
    if (pendingIds.has(node.id) || (node.jobId && pendingIds.has(node.jobId))) return true;
    if (node.attempts.some((attempt) => pendingIds.has(attempt.jobId))) return true;
  }
  return false;
}

/**
 * Partition settled Star Map gems into a row-aligned visible slice and hidden count.
 *
 * - Default collapsed capacity = 2 full rows (`columns * rows`, e.g. 24 on 12 cols).
 * - When `settled.length <= collapsedCapacity`, renders all gems with no overflow orb.
 * - When overflowing and collapsed, reserves the exact final slot of the last row
 *   for the `+N` orb (`slots - 1` gems) while preserving unresolved-attention /
 *   pending gems. If pinned count exceeds `slots - 1`, rounds up to the next full
 *   row boundary `Math.ceil((pinned + 1) / columns) * columns - 1` so the row
 *   before `+N` is always 100% full.
 */
export function selectVisibleSettledGems(
  settled: readonly CockpitNode[],
  options: VisibleSettledOptions = {},
): VisibleSettledResult {
  const ordered = sortSettledNodes(settled);
  const totalCount = ordered.length;
  const columns = Math.max(1, Math.trunc(options.columns ?? STAR_GEMS_PER_ROW));
  const rows = Math.max(1, Math.trunc(options.rows ?? STAR_SETTLED_COLLAPSED_ROWS));
  const collapsedCapacity = columns * rows;

  if (totalCount <= collapsedCapacity) {
    return {
      visible: ordered,
      hiddenCount: 0,
      totalCount,
      collapsedCapacity,
      collapsible: false,
    };
  }

  const pinned: CockpitNode[] = [];
  const unpinned: CockpitNode[] = [];
  for (const node of ordered) {
    if (isPinnedSettledGem(node, options.pendingJobIds)) {
      pinned.push(node);
    } else {
      unpinned.push(node);
    }
  }

  const baseVisibleLimit = Math.max(0, collapsedCapacity - 1);
  const visibleLimit =
    pinned.length > baseVisibleLimit
      ? Math.ceil((pinned.length + 1) / columns) * columns - 1
      : baseVisibleLimit;
  const effectiveCapacity = visibleLimit + 1;

  if (totalCount <= effectiveCapacity) {
    return {
      visible: ordered,
      hiddenCount: 0,
      totalCount,
      collapsedCapacity,
      collapsible: false,
    };
  }

  if (options.expanded === true) {
    return {
      visible: ordered,
      hiddenCount: 0,
      totalCount,
      collapsedCapacity,
      collapsible: true,
    };
  }

  const unpinnedSlots = Math.max(0, visibleLimit - pinned.length);
  const visibleIds = new Set<string>();
  for (const node of pinned) visibleIds.add(node.id);
  for (const node of unpinned.slice(0, unpinnedSlots)) visibleIds.add(node.id);
  const visible = ordered.filter((node) => visibleIds.has(node.id));
  return {
    visible,
    hiddenCount: Math.max(0, totalCount - visible.length),
    totalCount,
    collapsedCapacity,
    collapsible: true,
  };
}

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
  /** Activate session orchestration from Standby when the Brain Orb is clicked. */
  onActivateOrchestration?: () => void;
}

export function esc(value: string): string {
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

export function toneFor(state: string): string {
  if (state === "fail") return "fail";
  if (state === "warn") return "warn";
  if (state === "pass") return "pass";
  if (state === "queued") return "queued";
  if (state === "verify") return "verify";
  return "run";
}

export function syntheticBrain(): CockpitNode {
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

export function starMapShellMarkup(): string {
  return `
      <div class="gi-star" data-star>
        <div class="gi-star-canvas" data-star-canvas tabindex="0" role="group" aria-label="${esc(t("view.starMapShort"))}">
          <svg class="gi-star-svg" aria-hidden="true"></svg>
          <div class="gi-star-primary" data-star-primary></div>
          <div class="gi-star-settled" data-star-settled hidden>
            <div class="gi-star-settled-bar">
              <span class="gi-star-settled-label" data-star-settled-label>${esc(t("star.settled"))}</span>
            </div>
            <div class="gi-star-gems" data-star-gems></div>
          </div>
        </div>
        <div class="gi-star-onboarding-host" data-star-onboarding hidden></div>
        <div class="gi-star-pending-host" data-star-pending hidden></div>
        <div class="gi-star-popover" data-star-popover hidden role="dialog"></div>
      </div>`;
}

export function brainButtonMarkup(): string {
  return `
      <span class="gi-star-brain-ring" aria-hidden="true">
        <svg viewBox="0 0 68 68" class="gi-context-arc-svg">
          <circle class="gi-context-arc-track" cx="34" cy="34" r="31"></circle>
          <circle class="gi-context-arc" data-brain-arc cx="34" cy="34" r="31"></circle>
        </svg>
        <canvas class="gi-star-brain-canvas" width="58" height="58" data-orb data-brain-orb data-orb-state="queued" data-orb-vendor="agy" data-orb-brain-state="idle" data-orb-size="58"></canvas>
        <span class="gi-star-brain-power" data-brain-power aria-hidden="true" hidden>
          <svg class="gi-star-brain-power-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
            <path d="M12 3v8"/>
            <path d="M6.34 6.64a8 8 0 1 0 11.32 0"/>
          </svg>
        </span>
      </span>
      <span class="gi-context-badge mono" data-context-badge>0% · 0</span>`;
}

/** Inner markup for a primary-stage node; bridges swap in the micro-orb skin. */
export function primaryNodeMarkup(node: CockpitNode, tier: StarTier): string {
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

export function gemButtonMarkup(node: CockpitNode): string {
  return `${renderOrb({
    state: "completed",
    vendor: node.vendor as OrbVendor,
    provider: node.provider,
    size: 14,
    key: `gem:${node.id}`,
  })}<span class="gi-star-gem-glow" aria-hidden="true"></span>`;
}

export function settledCollapseIconMarkup(): string {
  return `<svg class="gi-star-settled-orb-icon" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.75 7.5 6 4.25 9.25 7.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

export function buildTetherPathsMarkup(
  layout: StarMapLayout,
  nodes: readonly CockpitNode[],
  hoverRelated: ReadonlySet<string>,
): string {
  const brain = layout.nodes.find((node) => node.tier === "brain");
  if (!brain) return "";
  const placed = new Map(layout.nodes.map((node) => [node.id, node]));
  const component = hoverRelated;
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
  return parts.join("");
}
