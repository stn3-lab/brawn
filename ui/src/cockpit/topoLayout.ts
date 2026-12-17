/**
 * Pure topology layout math for the cockpit orb canvas.
 *
 * The canvas must never crop the visual footprint of a node: the orb, its
 * ambient halo / running pulse, the model badge, and the timer/attempt labels
 * below it all count toward the node's bounding box. Keeping this calculation
 * DOM-free makes the safe-area guarantees unit-testable at both the narrow
 * side-panel width (~360-520px) and the wide Brawn width (~680-1000px).
 */

export interface TopoNodeMetrics {
  /** Orb canvas diameter in CSS pixels. */
  orbSize: number;
  /** Node button diameter (orb + 5px padding on each side). */
  buttonSize: number;
  /** Maximum horizontal distance from the node center to its visual edge. */
  halfWidth: number;
  /** Vertical distance from the node center to the orb/button edge. */
  halfHeight: number;
  /** Extra radius reserved for the canvas glow / running pulse. */
  halo: number;
  /** Short-title label block width (centered under the orb). */
  labelWidth: number;
  /** Short-title + timer label block height. */
  labelHeight: number;
  /** Timer / attempt badge / short title overhang below the button. */
  bottomOverhang: number;
  /** Minimum horizontal lane width that keeps siblings from touching. */
  laneWidth: number;
}

export interface TopoSafeArea {
  /** Outer breathing room from the rounded canvas border. */
  margin: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface TopoBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface TopoPlacedNode {
  id: string;
  /** 0-based dependency layer (as produced by layoutLayers). */
  layer: number;
  /** 0-based row inside the wrapped layer. */
  row: number;
  /** 0-based lane inside that row. */
  lane: number;
  x: number;
  y: number;
  /** Visual bounds including halo, timer and badges. */
  bounds: TopoBounds;
}

export interface TopoLayout {
  width: number;
  height: number;
  rows: number;
  metrics: TopoNodeMetrics;
  safe: TopoSafeArea;
  nodes: TopoPlacedNode[];
}

export const TOPO_OUTER_MARGIN = 14;
export const TOPO_MIN_LANE_WIDTH = 78;
export const TOPO_MAX_LANE_SPACING = 156;
export const TOPO_MIN_ROW_GAP = 32;
export const TOPO_MIN_HEIGHT = 224;
export const TOPO_MIN_HEIGHT_COMPACT = 204;
/** Timer text (8.5px font, 1.35 line-height) plus its 3px bottom offset. */
export const TOPO_LABEL_HEIGHT = 16;
/** Short task title line above the timer (10px font + spacing). */
export const TOPO_TITLE_HEIGHT = 12;
/** Keep sizing identical to the CSS node padding (`.gi-orb-node`). */
const NODE_PADDING = 5;
/** The model badge hangs 2px past the button and is 19px wide. */
const BADGE_OVERHANG = 3;
export const TOPO_DEFAULT_LABEL_WIDTH = 84;

export function topoNodeMetrics(
  orbSize: number,
  labelWidth = TOPO_DEFAULT_LABEL_WIDTH,
  labelHeight = TOPO_TITLE_HEIGHT + TOPO_LABEL_HEIGHT,
): TopoNodeMetrics {
  const safeOrb = Math.max(16, Math.round(orbSize));
  const buttonSize = safeOrb + NODE_PADDING * 2;
  const halo = Math.max(8, Math.round(safeOrb * 0.18));
  const safeLabelWidth = Math.max(48, Math.round(labelWidth));
  const safeLabelHeight = Math.max(TOPO_LABEL_HEIGHT, Math.round(labelHeight));
  // The short title can be wider than the orb; count it in the horizontal
  // footprint so a narrow sidebar never clips or overlaps sibling labels.
  const halfWidth = Math.max(buttonSize / 2 + BADGE_OVERHANG, safeLabelWidth / 2);
  const halfHeight = buttonSize / 2;
  const bottomOverhang = Math.max(halo, safeLabelHeight + BADGE_OVERHANG);
  return {
    orbSize: safeOrb,
    buttonSize,
    halfWidth,
    halfHeight,
    halo,
    labelWidth: safeLabelWidth,
    labelHeight: safeLabelHeight,
    bottomOverhang,
    laneWidth: Math.max(TOPO_MIN_LANE_WIDTH, halfWidth * 2 + halo * 2 + 8),
  };
}

export function topoSafeArea(width: number, height: number, metrics: TopoNodeMetrics): TopoSafeArea {
  const side = metrics.halfWidth + metrics.halo + TOPO_OUTER_MARGIN;
  return {
    margin: TOPO_OUTER_MARGIN,
    left: side,
    right: Math.max(side, width - side),
    top: TOPO_OUTER_MARGIN,
    bottom: Math.max(TOPO_OUTER_MARGIN, height - TOPO_OUTER_MARGIN),
  };
}

/**
 * Lay out dependency layers as centered rows. A layer wider than the canvas
 * wraps into additional rows instead of shrinking/overlapping the orbs, and
 * the whole stack is vertically centered inside the minimum canvas height.
 */
export function computeTopoLayout(input: {
  width: number;
  layers: ReadonlyArray<ReadonlyArray<string>>;
  orbSize: number;
  labelWidth?: number;
  labelHeight?: number;
  minHeight?: number;
}): TopoLayout {
  const width = Math.max(0, Math.round(input.width));
  const metrics = topoNodeMetrics(
    input.orbSize,
    input.labelWidth ?? TOPO_DEFAULT_LABEL_WIDTH,
    input.labelHeight ?? TOPO_TITLE_HEIGHT + TOPO_LABEL_HEIGHT,
  );
  const minHeight = Math.max(0, Math.round(input.minHeight ?? TOPO_MIN_HEIGHT));
  const side = metrics.halfWidth + metrics.halo + TOPO_OUTER_MARGIN;
  const available = Math.max(metrics.laneWidth, width - side * 2);
  const perRow = Math.max(1, Math.floor(available / metrics.laneWidth));
  const rowStride =
    metrics.buttonSize +
    Math.max(TOPO_MIN_ROW_GAP, metrics.halo * 2, metrics.bottomOverhang + metrics.halo + 4);

  const topInset = TOPO_OUTER_MARGIN + metrics.halo + metrics.halfHeight;
  const bottomInset =
    TOPO_OUTER_MARGIN + metrics.halo + metrics.halfHeight + metrics.bottomOverhang;

  const placements: Array<Omit<TopoPlacedNode, "x" | "y" | "bounds">> = [];
  let row = 0;
  input.layers.forEach((layer, layerIndex) => {
    if (layer.length === 0) return;
    for (let start = 0; start < layer.length; start += perRow) {
      const slice = layer.slice(start, start + perRow);
      slice.forEach((id, lane) => {
        placements.push({ id, layer: layerIndex, row, lane });
      });
      row += 1;
    }
  });

  const rows = row;
  const contentHeight = topInset + bottomInset + Math.max(0, rows - 1) * rowStride;
  const height = Math.max(minHeight, contentHeight);
  // Center short stacks vertically; already-tall stacks keep their natural height.
  const offsetY = Math.max(0, (height - contentHeight) / 2);

  const nodes: TopoPlacedNode[] = [];
  for (const info of placements) {
    // Reconstruct the wrapped row so each row is centered independently.
    const rowItems = placements.filter((entry) => entry.row === info.row);
    const sliceLength = rowItems.length;
    const spacing = Math.min(TOPO_MAX_LANE_SPACING, available / sliceLength);
    const groupWidth = spacing * sliceLength;
    const startX = (width - groupWidth) / 2;
    const x = startX + spacing * (info.lane + 0.5);
    const y = offsetY + topInset + info.row * rowStride;
    nodes.push({
      ...info,
      x,
      y,
      bounds: {
        left: x - metrics.halfWidth - metrics.halo,
        right: x + metrics.halfWidth + metrics.halo,
        top: y - metrics.halfHeight - metrics.halo,
        bottom: y + metrics.halfHeight + metrics.bottomOverhang,
      },
    });
  }

  return {
    width,
    height,
    rows,
    metrics,
    safe: topoSafeArea(width, height, metrics),
    nodes,
  };
}

/** True when every placed node's visual footprint stays inside the canvas. */
export function layoutStaysInside(layout: TopoLayout, inset = 0): boolean {
  const safe = layout.safe;
  return layout.nodes.every(
    (node) =>
      node.bounds.left >= safe.left - inset &&
      node.bounds.right <= safe.right + inset &&
      node.bounds.top >= safe.top - inset &&
      node.bounds.bottom <= safe.bottom + inset,
  );
}

/* ------------------------------------------------------------------ *
 * Two-tier constellation ("Star Map") layout
 * ------------------------------------------------------------------ */

/** Safe canvas edge margin; the Star Map must never come closer than this. */
export const STAR_MARGIN = 16;
export const STAR_BRAIN_SIZE = 68;
export const STAR_ACTIVE_SIZE = 58;
export const STAR_ALERT_SCALE = 0.72;
export const STAR_ALERT_SIZE = Math.round(STAR_ACTIVE_SIZE * STAR_ALERT_SCALE);
export const STAR_GEM_SIZE = 14;
/**
 * Settled ancestors of a live/attention task stay in the Primary Stage as a
 * compact bridge micro-orb so the causal chain from the Brain never breaks.
 * The footprint is deliberately far smaller than a full active orb.
 */
export const STAR_BRIDGE_SIZE = 16;
export const STAR_BRIDGE_HALO = 4;
/** Center-to-center clearance between sibling bridge micro-orbs. */
export const STAR_BRIDGE_CENTER_GAP = 26;
export const STAR_BRIDGE_PREFERRED_SPACING = 34;
/** Tight vertical hop between bridge layers (vs. 100px for active rows). */
export const STAR_BRIDGE_ROW_STRIDE = 30;
/** Air between the Brain badge and the first bridge row. */
export const STAR_BRIDGE_BRAIN_GAP = 8;
/** Air between the last bridge row and the active/alert stage. */
export const STAR_BRIDGE_ACTIVE_GAP = 12;
/**
 * Vertical distance from a full-size orb center to the bottom of its two-line
 * caption/timer. A downward tether starts below this so it never slices text.
 */
export const STAR_TETHER_LABEL_CLEARANCE =
  TOPO_TITLE_HEIGHT + TOPO_LABEL_HEIGHT + 6;
/** All settled tasks render; rows wrap at this tidy maximum. */
export const STAR_GEMS_PER_ROW = 12;
export const STAR_CLUSTER_WIDTH = 124;
export const STAR_CLUSTER_HEIGHT = 22;
export const STAR_SETTLED_STRIP_HEIGHT = 24;
export const STAR_GEM_ROW_GAP = 22;
/** Extra center-to-center clearance beyond the two orb radii. */
export const STAR_MIN_CENTER_GAP = 24;
/** Minimum vertical breathing room between the Brain and the Primary Stage. */
export const STAR_BRAIN_PRIMARY_GAP = 28;
/** Extra footprint reserved below the Brain for its 14px-baseline badge/TTL. */
export const STAR_BRAIN_BADGE_EXTRA = 38;
/** Air below the Brain's full badge footprint before a root tether starts. */
export const STAR_TETHER_BRAIN_GAP = 4;
/** Compact height when only the Brain Orb is present (idle session). */
export const STAR_IDLE_HEIGHT = 164;
/** Minimum canvas height once active/alert orbs appear (without settled tray). */
export const STAR_ACTIVE_MIN_HEIGHT = 280;
/** Star Map naturally fills the side panel once settled gems appear. */
export const STAR_MIN_HEIGHT = 380;
const STAR_HALO = 7;
const STAR_LABEL_WIDTH = 84;

export type StarTier = "brain" | "active" | "alert" | "settled" | "bridge";

export interface StarTierNode {
  id: string;
  status?: string;
  tone?: string;
  jobId?: string;
  attention?: { active?: boolean; resolved?: boolean } | null;
  dependsOn?: readonly string[];
}

export interface StarInputNode {
  id: string;
  tier: StarTier;
  /**
   * In-stage upstream dependencies. The Star Map derives one unified,
   * cycle-safe topological depth from these ids across bridges, alerts and
   * actives, so a child always sits strictly below every in-stage parent.
   */
  dependsOn?: readonly string[];
  /**
   * Upstream-first layer hint for `bridge` nodes, used when `dependsOn` is
   * absent; unified `dependsOn` layering wins when present.
   */
  layer?: number;
}

export interface StarPlacedNode {
  id: string;
  tier: StarTier;
  x: number;
  y: number;
  size: number;
  halo: number;
  bounds: TopoBounds;
}

export interface StarCluster {
  ids: string[];
  count: number;
  x: number;
  y: number;
  width: number;
  height: number;
  bounds: TopoBounds;
}

export interface StarSettledActionSlot {
  index: number;
  row: number;
  column: number;
  x: number;
  y: number;
  size: number;
  bounds: TopoBounds;
}

export interface StarMapLayout {
  width: number;
  height: number;
  margin: number;
  primaryBottom: number;
  /** Top of the settled strip (header baseline row). */
  settledHeaderY: number;
  /** Top of the first micro-gem row. */
  settledTop: number;
  /** Bottom edge of the last micro-gem row. */
  settledBottom: number;
  gemRows: number;
  gemColumns: number;
  nodes: StarPlacedNode[];
  /** Grid-aligned trailing slot for the `+N` overflow orb or collapse orb, if present. */
  settledTrailingOrb: StarSettledActionSlot | null;
  /** Always empty: the field remains for callers/tests that read it. */
  overflow: StarPlacedNode[];
  /** Always null: overflow is never collapsed into a pill. */
  cluster: StarCluster | null;
  maxGems: number;
  safe: { left: number; right: number; top: number; bottom: number };
}

const STAR_LIVE = /running|active|executing|working|in_progress|in-progress|started|dispatching|verifying|review/;

/** Primary Stage vs Settled Zone classification shared by layout + view. */
export function starTierFor(node: StarTierNode): StarTier {
  const id = (node.id || "").trim();
  if (id === "brain" || id === "agy") return "brain";
  if (!node.jobId) {
    const tone = (node.tone || "").trim().toLowerCase();
    if (tone === "pass") return "settled";
    if (tone === "fail" || tone === "warn") return "alert";
    return "active";
  }
  const attention = node.attention ?? {};
  if (attention.active === true) return "alert";
  if (attention.resolved === true) return "settled";
  const status = (node.status || "").trim().toLowerCase();
  const tone = (node.tone || "").trim().toLowerCase();
  if (/^(completed|succeeded|success|done|cancelled|canceled|skipped|archived)$/.test(status)) return "settled";
  if (tone === "pass" || tone === "fail") return "settled";
  if (tone === "warn") return "alert";
  if (tone === "run" || tone === "verify" || tone === "queued" || STAR_LIVE.test(status)) return "active";
  return status ? "settled" : "active";
}

function starSize(tier: StarTier): number {
  if (tier === "brain") return STAR_BRAIN_SIZE;
  if (tier === "alert") return STAR_ALERT_SIZE;
  if (tier === "bridge") return STAR_BRIDGE_SIZE;
  if (tier === "settled") return STAR_GEM_SIZE;
  return STAR_ACTIVE_SIZE;
}

export interface StarMapPartition {
  active: StarInputNode[];
  alerts: StarInputNode[];
  bridges: StarInputNode[];
  settled: StarInputNode[];
}

/**
 * Split the full task set into the four Star Map tiers.
 *
 * `active` / `alert` are the tasks that own the Primary Stage on their own
 * merit. Any `settled` task in their transitive `dependsOn` upstream closure is
 * promoted to a `bridge` micro-orb: it stays in the Primary Stage (so
 * `Brain → bridge → … → active` is never severed) and is excluded from the
 * bottom `settled` tray. Settled tasks with no live/attention descendant keep
 * their normal tray slot.
 */
export function starMapPartition(nodes: readonly StarTierNode[]): StarMapPartition {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const active: StarInputNode[] = [];
  const alerts: StarInputNode[] = [];
  const settled: StarInputNode[] = [];
  for (const node of nodes) {
    const id = (node.id || "").trim();
    if (id === "brain" || id === "agy") continue;
    const tier = starTierFor(node);
    if (tier === "settled") settled.push({ id: node.id, tier: "settled" });
    else if (tier === "alert") {
      alerts.push({ id: node.id, tier: "alert", dependsOn: node.dependsOn ?? [] });
    } else {
      active.push({ id: node.id, tier: "active", dependsOn: node.dependsOn ?? [] });
    }
  }

  // Cycle-safe transitive upstream closure over the stage nodes' dependsOn.
  const upstream = new Set<string>();
  const queue = [...active, ...alerts].map((node) => node.id);
  while (queue.length > 0) {
    const id = queue.shift() as string;
    const node = byId.get(id);
    for (const dependency of node?.dependsOn ?? []) {
      if (dependency === id || upstream.has(dependency)) continue;
      upstream.add(dependency);
      queue.push(dependency);
    }
  }

  const bridges: StarInputNode[] = settled
    .filter((node) => upstream.has(node.id))
    .map((node) => ({
      id: node.id,
      tier: "bridge" as const,
      dependsOn: byId.get(node.id)?.dependsOn ?? [],
    }));
  const tray = settled.filter((node) => !upstream.has(node.id));
  // Upstream-first layers keep multi-hop micro-chains reading top→bottom.
  const bridgeIds = new Set(bridges.map((node) => node.id));
  const layerCache = new Map<string, number>();
  const layerOf = (id: string, trail: Set<string>): number => {
    const cached = layerCache.get(id);
    if (cached !== undefined) return cached;
    // A cycle contributes no upstream depth, so each hop stays finite.
    if (trail.has(id)) return 0;
    trail.add(id);
    let layer = 0;
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      if (!bridgeIds.has(dependency)) continue;
      layer = Math.max(layer, layerOf(dependency, trail) + 1);
    }
    trail.delete(id);
    layerCache.set(id, layer);
    return layer;
  };
  for (const bridge of bridges) bridge.layer = layerOf(bridge.id, new Set<string>());
  // Stable: shallower layers first, then declaration/insertion order.
  bridges.sort((left, right) => (left.layer ?? 0) - (right.layer ?? 0));
  return { active, alerts, bridges, settled: tray };
}

function starBounds(
  x: number,
  y: number,
  size: number,
  halo: number,
  bottomExtra = 0,
  halfWidth = size / 2,
): TopoBounds {
  const half = Math.max(size / 2, halfWidth);
  return {
    left: x - half - halo,
    right: x + half + halo,
    top: y - size / 2 - halo,
    bottom: y + size / 2 + halo + bottomExtra,
  };
}

/**
 * Normalize the measured canvas width without imposing a divergent minimum.
 *
 * The renderer paints orbs with the layout coordinates and the SVG with the
 * layout width, so any clamp here would silently desynchronize tethers from
 * orbs in very narrow panes (<220px). Honor every positive finite measurement;
 * only a genuinely unusable value (hidden first paint) falls back.
 */
function clampLayoutWidth(width: number): number {
  return Number.isFinite(width) && width > 0 ? width : 360;
}

/**
 * Number of settled micro-gem columns that fit inside the Star Map canvas at
 * `width`. Shared by both `computeStarMapLayout` and the settled overflow
 * slice so the `+N` orb always lands flush at the end of a full row.
 */
export function starSettledGemColumns(width: number): number {
  const safeWidth = clampLayoutWidth(width);
  const available = Math.max(0, safeWidth - STAR_MARGIN * 2 - 8);
  return Math.max(
    1,
    Math.min(
      STAR_GEMS_PER_ROW,
      Math.floor(available / (STAR_GEM_SIZE + 8)),
    ),
  );
}

/** Tier priority used to break cycles: a bridge is placed above live nodes. */
function stageCyclePriority(node: StarInputNode): number {
  if (node.tier === "bridge") return 0;
  if (node.tier === "active") return 1;
  return 2;
}

/**
 * Deterministic topological depth for the unified in-stage graph.
 *
 * Kahn's algorithm consumes dependency edges upstream→downstream. When a
 * mutual cycle leaves no zero-indegree node, the node with the highest tier
 * priority (bridge before active/alert, then declaration order) is promoted as
 * the cycle root and its unprocessed back-edges are ignored. That guarantees a
 * settled bridge never lands below the live node it mutually depends on, so
 * `starTetherPath` keeps clean downward geometry across repeated layouts.
 */
export function computeStageDepths(
  nodes: readonly StarInputNode[],
): Map<string, number> {
  const byId = new Map<string, StarInputNode>();
  const order: string[] = [];
  for (const node of nodes) {
    if (byId.has(node.id)) continue;
    byId.set(node.id, node);
    order.push(node.id);
  }
  const indexById = new Map(order.map((id, index) => [id, index]));
  const children = new Map<string, string[]>(
    order.map((id) => [id, [] as string[]]),
  );
  const indegree = new Map<string, number>(order.map((id) => [id, 0]));
  const depth = new Map<string, number>(order.map((id) => [id, 0]));
  for (const id of order) {
    const seen = new Set<string>();
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      if (dependency === id || !byId.has(dependency) || seen.has(dependency)) {
        continue;
      }
      seen.add(dependency);
      children.get(dependency)?.push(id);
      indegree.set(id, (indegree.get(id) ?? 0) + 1);
    }
  }

  const better = (candidate: string, current: string | null): boolean => {
    if (current === null) return true;
    const candidatePriority = stageCyclePriority(
      byId.get(candidate) as StarInputNode,
    );
    const currentPriority = stageCyclePriority(byId.get(current) as StarInputNode);
    if (candidatePriority !== currentPriority) {
      return candidatePriority < currentPriority;
    }
    return (indexById.get(candidate) ?? 0) < (indexById.get(current) ?? 0);
  };

  const remaining = new Set(order);
  while (remaining.size > 0) {
    let pick: string | null = null;
    for (const id of order) {
      if (!remaining.has(id) || (indegree.get(id) ?? 0) !== 0) continue;
      if (better(id, pick)) pick = id;
    }
    if (pick === null) {
      // Every remaining node is in a cycle: promote the most upstream tier
      // (bridge first) and ignore its not-yet-processed back-edges.
      for (const id of order) {
        if (!remaining.has(id)) continue;
        if (better(id, pick)) pick = id;
      }
    }
    if (pick === null) break;
    remaining.delete(pick);
    const base = depth.get(pick) ?? 0;
    for (const child of children.get(pick) ?? []) {
      if (!remaining.has(child)) continue;
      depth.set(child, Math.max(depth.get(child) ?? 0, base + 1));
      indegree.set(child, (indegree.get(child) ?? 0) - 1);
    }
  }
  return depth;
}

/**
 * Lay out up to 50 tasks without clipping in a clean three-tier hierarchy:
 *  - Tier 0: the Brain is horizontally centered in the upper stage, with its
 *    Context Arc + inline badge counted as part of its footprint.
 *  - Tier 1: active and unresolved-attention orbs sit on dedicated rows well
 *    below the Brain, wrapping into a second row only when they do not fit.
 *  - Tier 2: every settled task renders as a micro-gem in tidy wrapped rows;
 *    the canvas height grows to accommodate any number of rows.
 */
export function computeStarMapLayout(input: {
  width: number;
  brain: StarInputNode | null;
  active?: readonly StarInputNode[];
  alerts?: readonly StarInputNode[];
  /** Settled ancestors promoted from the tray to compact in-stage micro-orbs. */
  bridges?: readonly StarInputNode[];
  settled?: readonly StarInputNode[];
  /** Reserve one grid-aligned trailing slot after `settled` for `+N` or collapse orb. */
  settledTrailingSlot?: boolean;
  maxGems?: number;
}): StarMapLayout {
  const width = clampLayoutWidth(input.width);
  const margin = STAR_MARGIN;
  const nodes: StarPlacedNode[] = [];
  const placed: StarPlacedNode[] = [];

  let primaryTop = margin;
  if (input.brain) {
    const size = STAR_BRAIN_SIZE;
    const halo = STAR_HALO;
    // Tier 0 is always centered; the badge hangs below, away from every child.
    const x = width / 2;
    const y = margin + halo + size / 2;
    placed.push({
      id: input.brain.id,
      tier: "brain",
      x,
      y,
      size,
      halo,
      bounds: starBounds(x, y, size, halo, STAR_BRAIN_BADGE_EXTRA),
    });
    primaryTop = y + size / 2 + halo + STAR_BRAIN_BADGE_EXTRA;
  }

  const active = input.active ?? [];
  const alerts = input.alerts ?? [];
  const bridges = input.bridges ?? [];
  const halo = STAR_HALO;
  // Every main-stage tier participates in one unified dependency graph. A
  // promoted settled ancestor is not special-cased into its own band: if it
  // depends on an in-stage node it sits below that parent, exactly like an
  // active/alert child, which is what prevents inverted crossing tethers.
  const stageNodes = [...bridges, ...active, ...alerts];
  let primaryBottom = primaryTop;

  if (stageNodes.length > 0) {
    const stageById = new Map(stageNodes.map((node) => [node.id, node]));
    const depthById = computeStageDepths(stageNodes);
    const byDepth = new Map<number, StarInputNode[]>();
    for (const node of stageNodes) {
      const depth = depthById.get(node.id) ?? 0;
      const list = byDepth.get(depth) ?? [];
      list.push(node);
      byDepth.set(depth, list);
    }
    const layerDepths = [...byDepth.keys()].sort((left, right) => left - right);

    interface StageLayer {
      depth: number;
      items: StarInputNode[];
      /** Center → orb top including halo. */
      topOffset: number;
      /** Center → caption/timer bottom including halo. */
      bottomOffset: number;
      /** Center → visual left/right edge (caption width wins for full orbs). */
      halfWidth: number;
      minSpacing: number;
      capacity: number;
    }

    const layers: StageLayer[] = layerDepths.map((depth) => {
      const items = byDepth.get(depth) ?? [];
      let topOffset = 0;
      let bottomOffset = 0;
      let halfWidth = 0;
      for (const item of items) {
        const size = starSize(item.tier);
        const itemHalo = item.tier === "bridge" ? STAR_BRIDGE_HALO : halo;
        const bottomExtra = item.tier === "bridge" ? 0 : item.tier === "alert" ? 30 : 32;
        topOffset = Math.max(topOffset, size / 2 + itemHalo);
        bottomOffset = Math.max(bottomOffset, size / 2 + itemHalo + bottomExtra);
        halfWidth = Math.max(
          halfWidth,
          item.tier === "bridge" ? size / 2 + itemHalo : STAR_LABEL_WIDTH / 2 + halo,
        );
      }
      const hasFull = items.some((item) => item.tier !== "bridge");
      const minSpacing = hasFull
        ? Math.max(STAR_LABEL_WIDTH + 8, STAR_ACTIVE_SIZE + STAR_MIN_CENTER_GAP)
        : Math.max(
            STAR_BRIDGE_CENTER_GAP,
            STAR_BRIDGE_SIZE + STAR_BRIDGE_HALO * 2 + 4,
          );
      const span = Math.max(0, width - 2 * (margin + halfWidth));
      return {
        depth,
        items,
        topOffset,
        bottomOffset,
        halfWidth,
        minSpacing,
        capacity: Math.max(1, Math.floor(span / minSpacing) + 1),
      };
    });

    const firstLayer = layers[0] as StageLayer;
    const firstHasFull = firstLayer.items.some((item) => item.tier !== "bridge");
    let layerStartY =
      primaryTop +
      (firstHasFull ? STAR_BRAIN_PRIMARY_GAP : STAR_BRIDGE_BRAIN_GAP) +
      firstLayer.topOffset;
    const placedX = new Map<string, number>();

    layers.forEach((layer, layerIndex) => {
      const decorated = layer.items.map((item, order) => {
        const parentXs = (item.dependsOn ?? [])
          .filter((dependency) => dependency !== item.id && stageById.has(dependency))
          .map((dependency) => placedX.get(dependency))
          .filter((x): x is number => x !== undefined);
        return {
          item,
          order,
          barycenter:
            parentXs.length > 0
              ? parentXs.reduce((total, x) => total + x, 0) / parentXs.length
              : null,
        };
      });
      // Children follow the average cx of their in-stage parents. Stable order
      // breaks exact ties so the layout never flickers between frames.
      decorated.sort((left, right) => {
        const leftX = left.barycenter ?? width / 2;
        const rightX = right.barycenter ?? width / 2;
        if (leftX !== rightX) return leftX - rightX;
        return left.order - right.order;
      });

      const rows: Array<typeof decorated> = [];
      for (let start = 0; start < decorated.length; start += layer.capacity) {
        rows.push(decorated.slice(start, start + layer.capacity));
      }
      const hasFull = layer.items.some((item) => item.tier !== "bridge");
      // Full-size layers reserve the complete orb + two-line caption footprint
      // under every row; bridge-only rows keep their compact 30px hop.
      const rowStride = hasFull
        ? layer.bottomOffset + layer.topOffset + STAR_BRIDGE_ACTIVE_GAP
        : STAR_BRIDGE_ROW_STRIDE;

      const minCenter = margin + layer.halfWidth;
      const maxCenter = width - margin - layer.halfWidth;
      const span = Math.max(0, maxCenter - minCenter);

      rows.forEach((row, subRow) => {
        const y = layerStartY + subRow * rowStride;
        const positions: number[] = [];
        const rootRow = row.every((entry) => entry.barycenter === null);
        if (rootRow) {
          const preferred = hasFull ? STAR_LABEL_WIDTH + 16 : STAR_BRIDGE_PREFERRED_SPACING;
          const spacing =
            row.length > 1
              ? Math.min(preferred, span / (row.length - 1))
              : 0;
          const groupWidth = spacing * (row.length - 1);
          const startX = Math.max(
            minCenter,
            Math.min(maxCenter - groupWidth, (width - groupWidth) / 2),
          );
          row.forEach((_, column) => positions.push(startX + column * spacing));
        } else {
          const desired = row.map((entry) =>
            Math.max(minCenter, Math.min(maxCenter, entry.barycenter ?? width / 2)),
          );
          // Keep the sorted order, push overlaps right, then shift the run back
          // inside the canvas. A single child therefore lands exactly under its
          // parent whenever the parent is within the safe horizontal bounds.
          for (let column = 1; column < desired.length; column += 1) {
            desired[column] = Math.max(
              desired[column] as number,
              (desired[column - 1] as number) + layer.minSpacing,
            );
          }
          if ((desired[desired.length - 1] as number) > maxCenter) {
            desired[desired.length - 1] = maxCenter;
            for (let column = desired.length - 2; column >= 0; column -= 1) {
              desired[column] = Math.min(
                desired[column] as number,
                (desired[column + 1] as number) - layer.minSpacing,
              );
            }
          }
          if ((desired[0] as number) < minCenter - 1e-9) {
            const groupWidth = (desired.length - 1) * layer.minSpacing;
            const startX = Math.max(
              minCenter,
              Math.min(maxCenter - groupWidth, (width - groupWidth) / 2),
            );
            for (let column = 0; column < desired.length; column += 1) {
              desired[column] = startX + column * layer.minSpacing;
            }
          }
          positions.push(...desired);
        }

        row.forEach((entry, column) => {
          const item = entry.item;
          const size = starSize(item.tier);
          const itemHalo = item.tier === "bridge" ? STAR_BRIDGE_HALO : halo;
          const bottomExtra = item.tier === "bridge" ? 0 : item.tier === "alert" ? 30 : 32;
          const halfWidth = item.tier === "bridge" ? size / 2 : STAR_LABEL_WIDTH / 2;
          const x = positions[column] as number;
          placedX.set(item.id, x);
          const node: StarPlacedNode = {
            id: item.id,
            tier: item.tier,
            x,
            y,
            size,
            halo: itemHalo,
            bounds: starBounds(x, y, size, itemHalo, bottomExtra, halfWidth),
          };
          placed.push(node);
          primaryBottom = Math.max(primaryBottom, node.bounds.bottom);
        });
      });

      const next = layers[layerIndex + 1];
      if (next) {
        const nextHasFull = next.items.some((item) => item.tier !== "bridge");
        // Pure bridge→bridge hops stay micro; anything touching a full-size orb
        // reserves space for the orb and its caption before the next layer.
        const gap =
          !hasFull && !nextHasFull
            ? STAR_BRIDGE_ROW_STRIDE
            : layer.bottomOffset + next.topOffset + STAR_BRIDGE_ACTIVE_GAP;
        layerStartY += (rows.length - 1) * rowStride + gap;
      }
    });
  }

  const settled = input.settled ?? [];
  const hasSettled = settled.length > 0;
  let settledHeaderY = primaryBottom + (hasSettled ? 15 : 0);
  let settledTop = hasSettled ? settledHeaderY + STAR_SETTLED_STRIP_HEIGHT : primaryBottom;
  const available = Math.max(0, width - margin * 2 - 8);
  const gemColumns = starSettledGemColumns(width);
  const gemCell = Math.min(30, available / gemColumns);
  const gridWidth = gemCell * gemColumns;
  const gridLeft = (width - gridWidth) / 2;
  let settledBottom = settledTop;
  const gemHalo = 4;
  const gemSlotPosition = (index: number) => {
    const row = Math.floor(index / gemColumns);
    const column = index % gemColumns;
    const x = gridLeft + gemCell * (column + 0.5);
    const y = settledTop + STAR_GEM_SIZE / 2 + row * STAR_GEM_ROW_GAP;
    return { index, row, column, x, y };
  };
  const placeGem = (item: StarInputNode, index: number): void => {
    const { x, y } = gemSlotPosition(index);
    const placedNode: StarPlacedNode = {
      id: item.id,
      tier: "settled",
      x,
      y,
      size: STAR_GEM_SIZE,
      halo: gemHalo,
      bounds: starBounds(x, y, STAR_GEM_SIZE, gemHalo),
    };
    placed.push(placedNode);
    nodes.push(placedNode);
    settledBottom = Math.max(settledBottom, y + STAR_GEM_SIZE / 2 + gemHalo);
  };
  settled.forEach(placeGem);
  let settledTrailingOrb: StarSettledActionSlot | null = null;
  if (hasSettled && input.settledTrailingSlot) {
    const slot = gemSlotPosition(settled.length);
    settledTrailingOrb = {
      ...slot,
      size: STAR_GEM_SIZE,
      bounds: starBounds(slot.x, slot.y, STAR_GEM_SIZE, gemHalo),
    };
    settledBottom = Math.max(settledBottom, slot.y + STAR_GEM_SIZE / 2 + gemHalo);
  }
  const totalSettledSlots = settled.length + (settledTrailingOrb ? 1 : 0);
  const gemRows = Math.ceil(totalSettledSlots / gemColumns);
  const overflowNodes: StarPlacedNode[] = [];
  const cluster: StarCluster | null = null;

  // Adaptive height: shrink cleanly around the centered Brain Orb when idle
  // (only the brain node), expand smoothly to 280px+ when active orbs appear,
  // and 380px+ with bottom-anchored settled gems.
  const isIdleOnly = stageNodes.length === 0 && !hasSettled;
  let height: number;
  if (isIdleOnly) {
    height = Math.max(STAR_IDLE_HEIGHT, Math.ceil(primaryBottom + margin));
    const brainPlaced = placed.find((node) => node.tier === "brain");
    if (brainPlaced) {
      const extra = Math.max(0, height - (primaryBottom + margin));
      const shift = extra / 2;
      if (shift > 0) {
        brainPlaced.y += shift;
        brainPlaced.bounds = {
          ...brainPlaced.bounds,
          top: brainPlaced.bounds.top + shift,
          bottom: brainPlaced.bounds.bottom + shift,
        };
        primaryBottom += shift;
        settledHeaderY = primaryBottom;
        settledTop = primaryBottom;
        settledBottom = primaryBottom;
      }
    }
  } else {
    const minStageHeight = hasSettled ? STAR_MIN_HEIGHT : STAR_ACTIVE_MIN_HEIGHT;
    height = Math.max(
      minStageHeight,
      Math.ceil((hasSettled ? settledBottom : primaryBottom) + margin),
    );
  }
  if (hasSettled) {
    const shift = Math.max(0, height - margin - settledBottom);
    if (shift > 0) {
      settledHeaderY += shift;
      settledTop += shift;
      settledBottom += shift;
      for (const node of placed) {
        if (node.tier !== "settled") continue;
        node.y += shift;
        node.bounds = {
          ...node.bounds,
          top: node.bounds.top + shift,
          bottom: node.bounds.bottom + shift,
        };
      }
      if (settledTrailingOrb) {
        settledTrailingOrb.y += shift;
        settledTrailingOrb.bounds = {
          ...settledTrailingOrb.bounds,
          top: settledTrailingOrb.bounds.top + shift,
          bottom: settledTrailingOrb.bounds.bottom + shift,
        };
      }
    }
  }
  return {
    width,
    height,
    margin,
    primaryBottom,
    settledHeaderY,
    settledTop,
    settledBottom,
    gemRows,
    gemColumns,
    nodes: placed,
    settledTrailingOrb,
    overflow: overflowNodes,
    cluster,
    maxGems: settled.length,
    safe: { left: margin, right: width - margin, top: margin, bottom: height - margin },
  };
}

/** True when every orb and gem stays inside the 14px safe area. */
export function starLayoutStaysInside(layout: StarMapLayout, inset = 0): boolean {
  const inside = (bounds: TopoBounds): boolean =>
    bounds.left >= layout.safe.left - inset &&
    bounds.right <= layout.safe.right + inset &&
    bounds.top >= layout.safe.top - inset &&
    bounds.bottom <= layout.safe.bottom + inset;
  return (
    layout.nodes.every((node) => inside(node.bounds)) &&
    (!layout.cluster || inside(layout.cluster.bounds)) &&
    (!layout.settledTrailingOrb || inside(layout.settledTrailingOrb.bounds))
  );
}

/* ------------------------------------------------------------------ *
 * Dependency lineage
 * ------------------------------------------------------------------ */

export interface StarDependencyEdge {
  from: string;
  to: string;
  /**
   * `primary` = live/interactive stage hop; `lineage` = settled gem or bridge
   * micro-orb feeding a stage node (or another bridge).
   */
  kind: "primary" | "lineage";
}

function isStarStage(tier: StarTier): boolean {
  return tier === "active" || tier === "alert" || tier === "bridge";
}

/**
 * Single source of truth for dependency-edge classification, shared by the
 * pure layout (`starDependencyEdges`) and the SVG renderer (`drawTethers`).
 *
 * A promoted bridge sits above the active stage, so a live/alert node feeding a
 * bridge is a lineage hop (drawn upward), never a "primary" orb→orb edge that
 * would render as an inverted/backwards curve. Settled gems in the bottom tray
 * only feed active/alert nodes; settled→bridge is not a visible stage edge.
 */
export function starDependencyEdgeKind(
  sourceTier: StarTier,
  targetTier: StarTier,
): "primary" | "lineage" | null {
  if (!isStarStage(targetTier)) return null;
  if (sourceTier === "active" || sourceTier === "alert") {
    return targetTier === "bridge" ? "lineage" : "primary";
  }
  if (sourceTier === "bridge") return "lineage";
  if (sourceTier === "settled") {
    return targetTier === "bridge" ? null : "lineage";
  }
  return null;
}

/**
 * Preserve `depends_on` in the Star Map instead of silently replacing every
 * upstream with the Brain. Only edges whose two endpoints are actually placed
 * are returned; a bridge micro-orb participates exactly like its settled
 * counterpart so the promoted chain keeps every lineage hop.
 */
export function starDependencyEdges(
  nodes: readonly { id: string; dependsOn?: readonly string[] }[],
  layout: StarMapLayout,
): StarDependencyEdge[] {
  const placed = new Map(layout.nodes.map((node) => [node.id, node]));
  const out: StarDependencyEdge[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    const target = placed.get(node.id);
    if (!target) continue;
    for (const upstreamId of node.dependsOn ?? []) {
      const source = placed.get(upstreamId);
      if (!source || source.id === target.id) continue;
      const kind = starDependencyEdgeKind(source.tier, target.tier);
      if (!kind) continue;
      const key = `${source.id}\u0000${target.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ from: source.id, to: target.id, kind });
    }
  }
  return out;
}

/**
 * Start Y for a Brain→root-stage tether. The Brain's visual bounds already
 * include the halo and the context/TTL badge below it, so deriving from the
 * actual bottom guarantees the curve never begins inside that badge text.
 */
export function starBrainTetherStart(
  brain: Pick<StarPlacedNode, "bounds">,
  gap = STAR_TETHER_BRAIN_GAP,
): number {
  return brain.bounds.bottom + Math.max(0, gap);
}

/** Direction of a tether from its source to its target's actual placement. */
export function starTetherDirection(
  sourceY: number,
  targetY: number,
): "down" | "up" {
  return sourceY < targetY ? "down" : "up";
}

/**
 * Renderer geometry shared by every dependency tether. Direction comes from
 * the actual y positions, so a live node feeding a bridge above it draws an
 * upward lineage arc instead of an inverted downward curve.
 *
 * Downward tethers leave below the parent's full caption/timer footprint and
 * enter above the child's rim. Both control points share the midpoint, which
 * produces a strictly monotonic vertical-tangent S-curve with no horizontal
 * hook or inverted back-curve.
 */
export function starTetherPath(
  from: { x: number; y: number; size: number; tier?: StarTier },
  to: { x: number; y: number; size: number; tier?: StarTier },
  _tight = false,
): string {
  const direction = starTetherDirection(from.y, to.y);
  if (direction === "down") {
    const startY = from.y + from.size / 2 +
      (from.tier === "bridge" ? 4 : STAR_TETHER_LABEL_CLEARANCE);
    let endY = to.y - to.size / 2 - 4;
    let top = startY;
    // Degenerate/cyclic placements must still produce a forward S-curve.
    if (endY <= top) {
      const middle = (top + endY) / 2;
      top = middle - 0.5;
      endY = middle + 0.5;
    }
    const midY = (top + endY) / 2;
    return `M${from.x.toFixed(1)},${top.toFixed(1)} C${from.x.toFixed(1)},${midY.toFixed(1)} ${to.x.toFixed(1)},${midY.toFixed(1)} ${to.x.toFixed(1)},${endY.toFixed(1)}`;
  }
  const startY = from.y - from.size / 2 - 3;
  let endY = to.y + to.size / 2 + 4;
  let bottom = startY;
  if (endY >= bottom) {
    const middle = (bottom + endY) / 2;
    bottom = middle + 0.5;
    endY = middle - 0.5;
  }
  const midY = (bottom + endY) / 2;
  return `M${from.x.toFixed(1)},${bottom.toFixed(1)} C${from.x.toFixed(1)},${midY.toFixed(1)} ${to.x.toFixed(1)},${midY.toFixed(1)} ${to.x.toFixed(1)},${endY.toFixed(1)}`;
}

/**
 * Undirected connected component over `dependsOn` edges.
 *
 * Hover highlighting must be symmetric: hovering any node in a causal chain
 * highlights the exact same group, regardless of which endpoint the pointer
 * entered through. Isolated nodes hash to a component containing only
 * themselves.
 */
export function starConnectedComponent(
  nodes: readonly { id: string; dependsOn?: readonly string[] }[],
  startId: string,
): Set<string> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (!byId.has(startId)) return new Set<string>();
  const adjacency = new Map<string, Set<string>>();
  const link = (left: string, right: string): void => {
    if (left === right || !byId.has(left) || !byId.has(right)) return;
    const leftSet = adjacency.get(left) ?? new Set<string>();
    leftSet.add(right);
    adjacency.set(left, leftSet);
    const rightSet = adjacency.get(right) ?? new Set<string>();
    rightSet.add(left);
    adjacency.set(right, rightSet);
  };
  for (const node of nodes) {
    for (const dependency of node.dependsOn ?? []) link(node.id, dependency);
  }
  const seen = new Set<string>([startId]);
  const queue = [startId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const next of adjacency.get(current) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}
