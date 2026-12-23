/**
 * Pure Star Map helpers, constants, model-badge metadata, settled-gem sorting,
 * pending-item predicates, and declarative SVG tether path generation.
 */

import { modelBadgeSvg, modelDisplayName, type OrbModel } from "../orbFamily";
import { brainNodeTitle, resolveBrainVisuals } from "./contract/topology";
import { t } from "../i18n";
import {
  starBrainTetherStart,
  starDependencyEdges,
  starTetherPath,
  STAR_GEMS_PER_ROW,
  type StarMapLayout,
} from "./topoLayout";
import type {
  CockpitNode,
  CockpitPendingCompletion,
} from "./cockpitContract";
export { statusLabel } from "./statusLabel";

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
 * Bottom-right model badge metadata. An unknown provider renders nothing at all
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

export function toneFor(state: string): string {
  if (state === "fail") return "fail";
  if (state === "warn") return "warn";
  if (state === "pass") return "pass";
  if (state === "queued") return "queued";
  if (state === "verify") return "verify";
  return "run";
}

export function syntheticBrain(hostOrProvider?: string): CockpitNode {
  const visuals = resolveBrainVisuals(hostOrProvider);
  return {
    id: "brain",
    title: brainNodeTitle(hostOrProvider),
    subtitle: visuals.subtitle,
    vendor: visuals.vendor,
    provider: (visuals.modelProvider || "") as OrbModel | "",
    model: visuals.model,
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

export function currentAttempt(node: CockpitNode): { node: CockpitNode; index: number } {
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

export function pendingIsAuto(item: CockpitPendingCompletion): boolean {
  const status = item.autoReturnStatus ?? "manual_held";
  return status === "counting_down" || status === "waiting_idle";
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

export interface StarTetherPath {
  key: string;
  className: string;
  from: string;
  to: string;
  d: string;
}

export function buildTetherPaths(
  layout: StarMapLayout,
  nodes: readonly CockpitNode[],
  hoverRelated: ReadonlySet<string>,
): StarTetherPath[] {
  const brain = layout.nodes.find((node) => node.tier === "brain");
  if (!brain) return [];
  const placed = new Map(layout.nodes.map((node) => [node.id, node]));
  const component = hoverRelated;
  const edgeClass = (base: string, from: string, to: string): string => {
    if (component.size === 0) return base;
    return component.has(from) && component.has(to)
      ? `${base} is-highlight`
      : `${base} is-dimmed`;
  };
  const paths: StarTetherPath[] = [];
  const brainBottom = starBrainTetherStart(brain);
  const stageNodes = layout.nodes.filter(
    (node) => node.tier === "active" || node.tier === "alert" || node.tier === "bridge",
  );
  const stageIds = new Set(stageNodes.map((node) => node.id));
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
        const key = `${edge.from}->${target.id}`;
        if (!source || drawn.has(key)) continue;
        drawn.add(key);
        const base =
          edge.kind === "primary"
            ? "gi-star-tether is-dependency"
            : "gi-star-tether is-lineage";
        const className = edgeClass(base, source.id, target.id);
        const tight = target.tier === "bridge" || source.tier === "bridge";
        const d = starTetherPath(source, target, tight);
        paths.push({ key, className, from: source.id, to: target.id, d });
      }
      continue;
    }
    const endY = target.y - target.size / 2 - 4;
    const midY = (brainBottom + endY) / 2;
    const d = `M${brain.x.toFixed(1)},${brainBottom.toFixed(1)} C${brain.x.toFixed(1)},${midY.toFixed(1)} ${target.x.toFixed(1)},${midY.toFixed(1)} ${target.x.toFixed(1)},${endY.toFixed(1)}`;
    const tight = target.tier === "bridge";
    const base = tight
      ? "gi-star-tether is-lineage is-brain-bridge"
      : target.tier === "alert"
        ? "gi-star-tether is-alert"
        : "gi-star-tether is-active";
    const className = edgeClass(base, "brain", target.id);
    paths.push({
      key: `brain->${target.id}`,
      className,
      from: "brain",
      to: target.id,
      d,
    });
  }
  return paths;
}
