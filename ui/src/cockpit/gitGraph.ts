/**
 * Pure lane assignment for the Execution Graph (Git Graph) view.
 *
 * Lane 0 is the vertical Main Session Trunk. Concurrent nodes branch into the
 * smallest free color-coded lane; once a branch settles, later rows may reuse
 * that lane so the track stays compact even at 440px. The DOM layer draws the
 * trunk continuously but each child lane only for its own live span, measured
 * from row tops/bottoms so an accordion expansion never breaks alignment.
 */

import type { CockpitEdge, CockpitNode } from "./cockpitContract";

export type GraphLinkKind = "spawn" | "depends" | "cross" | "merge";

export interface GraphLaneNode {
  id: string;
  /**
   * Display row: tasks are newest-at-top (0 .. taskCount-1) and the Main
   * session/brain sits at the very bottom (`taskCount`).
   */
  row: number;
  lane: number;
  parentIds: string[];
  settled: boolean;
  active: boolean;
  alert: boolean;
  resolvedFailure: boolean;
  /** Resume/retry chain length; rendered as a localized row-header badge. */
  attemptCount: number;
  /** Branch lineage palette index. */
  colorIndex: number;
  /**
   * Explicit deterministic join color for a fan-in whose parents already
   * occupy the whole base palette; overrides `colorIndex` when present.
   */
  color?: string;
  /** A root task forks from Lane 0 right above its own row. */
  origin?: "trunk" | "parent";
  latestParentId?: string | null;
  /** A depends_on child continues straight down this same lane. */
  handoff?: boolean;
  /** Terminal leaf: draw a solid merge-back curve into the trunk. */
  merge?: boolean;
  /** True multi-parent fan-in: dedicated lane + symmetric converging curves. */
  fanIn?: boolean;
  startAt?: number;
  endAt?: number;
}

export interface GraphLink {
  from: string;
  to: string;
  fromRow: number;
  toRow: number;
  fromLane: number;
  toLane: number;
  kind: GraphLinkKind;
}

export interface GraphLaneAssignment {
  nodes: GraphLaneNode[];
  links: GraphLink[];
  laneCount: number;
  rowCount: number;
  byId: Map<string, GraphLaneNode>;
}

export interface GraphRowMetrics {
  id: string;
  top: number;
  height: number;
  /**
   * Measured header height (the clickable row head), when available. The dot
   * and merge landing anchor to this fixed band so expanding an accordion body
   * never moves graph geometry.
   */
  headerHeight?: number;
}

/** Fixed collapsed header height used when only the whole row is measured. */
export const GRAPH_COMPACT_HEADER_HEIGHT = 46;

/** Stable vertical anchor from a row's top to its dot (header band, max 30). */
export function graphRowAnchorY(row: GraphRowMetrics): number {
  const measured = Number(row.headerHeight);
  const headerHeight = Number.isFinite(measured) && measured > 0
    ? measured
    : Math.min(row.height, GRAPH_COMPACT_HEADER_HEIGHT);
  return Math.min(30, headerHeight / 2);
}

/**
 * SVG height implied by measured rows. Exported so the 440px contract can be
 * tested without a browser: expanding a row or its file list grows the track,
 * collapsing it shrinks the track, and the SVG always covers every row.
 */
export function graphSvgHeight(
  rows: readonly GraphRowMetrics[],
  minimum = 1,
): number {
  let height = minimum;
  for (const row of rows) {
    if (!Number.isFinite(row.top) || !Number.isFinite(row.height)) continue;
    height = Math.max(height, row.top + row.height);
  }
  return Math.max(1, height);
}

export interface LaneSegment {
  lane: number;
  top: number;
  bottom: number;
  kind: "trunk" | "branch";
  colorIndex: number;
  /** Explicit join color override, when the palette is exhausted. */
  color?: string;
}

function isSettled(node: CockpitNode): boolean {
  if (node.attention?.resolved === true) return true;
  const status = (node.status || "").toLowerCase();
  if (/^(completed|succeeded|success|done|cancelled|canceled|archived)$/.test(status)) return true;
  return node.tone === "pass" && !node.attention?.active;
}

function isActive(node: CockpitNode): boolean {
  if (node.id === "brain") return node.tone === "run" || node.tone === "verify";
  if (node.attention?.active === true) return false;
  return node.tone === "run" || node.tone === "verify" || node.tone === "queued";
}

function isResolvedFailure(node: CockpitNode): boolean {
  return (
    node.attention?.resolved === true &&
    (node.attention.code === "failed" ||
      node.tone === "fail" ||
      /fail|error|cancel/.test((node.status || "").toLowerCase()))
  );
}

/** Treat millisecond timestamps as seconds so mixed sources stay comparable. */
function seconds(value: number): number {
  return value > 1e11 ? value / 1000 : value;
}

function nodeStart(node: CockpitNode): number {
  return seconds(node.startedAt ?? node.createdAt ?? 0);
}

function nodeEnd(node: CockpitNode): number {
  // Unresolved attention is still a live branch even when its orb is an alert.
  if (isActive(node) || node.attention?.active === true) return Number.POSITIVE_INFINITY;
  return seconds(node.finishedAt ?? node.endedAt ?? nodeStart(node) + Math.max(0, node.elapsedSec));
}

function isTerminal(node: CockpitNode): boolean {
  if (!isSettled(node)) return false;
  const status = (node.status || "").toLowerCase();
  return /^(completed|succeeded|success|done|cancelled|canceled|failed|error)$/.test(status) || node.tone === "pass" || node.tone === "fail";
}

/**
 * Cycle-safe transitive reduction of `depends_on` edges.
 *
 * If C lists both A and B while A already reaches B transitively, the direct
 * A → C shortcut is redundant and is pruned from the displayed DAG. Mutual
 * cycles are never pruned, so malformed payloads still render stably.
 */
export function reduceTransitiveDependencies(
  dependencies: ReadonlyMap<string, readonly string[]>,
): Map<string, string[]> {
  const unique = new Map<string, string[]>();
  for (const [child, parents] of dependencies) {
    unique.set(child, [...new Set(parents)]);
  }
  // Reachability closure: converges even when the input contains cycles.
  const reachable = new Map<string, Set<string>>();
  for (const [child, parents] of unique) {
    reachable.set(child, new Set(parents));
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [child, parents] of unique) {
      const target = reachable.get(child)!;
      for (const parent of parents) {
        const inherited = reachable.get(parent);
        if (!inherited) continue;
        for (const ancestor of inherited) {
          if (target.has(ancestor)) continue;
          target.add(ancestor);
          changed = true;
        }
      }
    }
  }
  const reduced = new Map<string, string[]>();
  for (const [child, parents] of unique) {
    const pruned = parents.filter((parent) => {
      for (const other of parents) {
        if (other === parent) continue;
        if (!reachable.get(other)?.has(parent)) continue;
        // In a mutual cycle neither edge is a strict shortcut; keep both.
        if (reachable.get(parent)?.has(other)) continue;
        return false;
      }
      return true;
    });
    reduced.set(child, pruned);
  }
  return reduced;
}

/**
 * Chronological topological layout order (oldest → newest) used for lane
 * assignment. A separate reverse-topological pass picks display rows so the
 * newest task sits at the top while a child always stays above every dependency
 * parent. Lanes are assigned oldest-first because a parent's lane/color must
 * exist before its child inherits it.
 */
function orderNodes(
  nodes: readonly CockpitNode[],
  edges: readonly CockpitEdge[],
): {
  ordered: CockpitNode[];
  dependencies: Map<string, string[]>;
  brainChildren: Set<string>;
} {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const rawDependencies = new Map<string, string[]>(
    nodes.map((node) => [node.id, []]),
  );
  const brainChildren = new Set<string>();
  const addDep = (child: string, parent: string): void => {
    if (child === parent || !byId.has(child) || !byId.has(parent)) return;
    if (parent === "brain") {
      brainChildren.add(child);
      return;
    }
    const list = rawDependencies.get(child);
    if (list && !list.includes(parent)) list.push(parent);
  };
  for (const edge of edges) addDep(edge.to, edge.from);
  for (const node of nodes) {
    for (const parent of node.dependsOn ?? []) addDep(node.id, parent);
  }
  // Drop redundant shortcuts before ordering and before drawing parent edges.
  const dependencies = reduceTransitiveDependencies(rawDependencies);

  const brain = byId.get("brain");
  const remaining = new Set(nodes.map((node) => node.id));
  const placed = new Set<string>();
  const ordered: CockpitNode[] = [];
  if (brain) {
    ordered.push(brain);
    placed.add("brain");
    remaining.delete("brain");
  }
  const startKey = (node: CockpitNode): number => nodeStart(node);
  while (remaining.size > 0) {
    const available = [...remaining]
      .map((id) => byId.get(id))
      .filter((node): node is CockpitNode => Boolean(node))
      .filter((node) => (dependencies.get(node.id) ?? []).every((parent) => placed.has(parent)));
    // Cyclic/partial payloads still render deterministically: fall back to the
    // oldest remaining row rather than dropping nodes.
    const pool = available.length > 0
      ? available
      : [...remaining].map((id) => byId.get(id)).filter((node): node is CockpitNode => Boolean(node));
    pool.sort((left, right) => {
      const delta = startKey(left) - startKey(right);
      if (delta !== 0) return delta;
      return left.id.localeCompare(right.id);
    });
    const next = pool[0];
    if (!next) break;
    ordered.push(next);
    placed.add(next.id);
    remaining.delete(next.id);
  }
  return { ordered, dependencies, brainChildren };
}

function intervalEnd(node: CockpitNode): number {
  const end = nodeEnd(node);
  if (!Number.isFinite(end)) return end;
  // A merge point frees the lane slightly after the dot, never during the task.
  return end;
}

/** Six rotating branch colors; keyed by lineage, never solely by lane. */
export const GRAPH_BRANCH_COLORS = [
  "#38bdf8",
  "#34d399",
  "#f59e0b",
  "#a78bfa",
  "#fb7185",
  "#f97316",
] as const;

/**
 * Deterministic extra colors for a fan-in join whose immediate parents already
 * occupy the whole six-color branch palette. Generated hues never wrap back
 * onto a base palette color.
 */
export function joinBranchColor(joinIndex: number): string {
  const safeIndex = Math.max(0, Math.trunc(joinIndex));
  const hue = Math.round(((205 + safeIndex * 137.508) % 360) * 100) / 100;
  return `hsl(${hue}, 78%, 62%)`;
}

export function branchColor(colorIndex: number): string {
  const index = ((Math.trunc(colorIndex) % GRAPH_BRANCH_COLORS.length) + GRAPH_BRANCH_COLORS.length) % GRAPH_BRANCH_COLORS.length;
  return GRAPH_BRANCH_COLORS[index] as string;
}

/** Stagger independent roots across four branch lanes at 440px. */
export const GRAPH_INDEPENDENT_LANES = 4;

export function assignGraphLanes(
  nodes: readonly CockpitNode[],
  edges: readonly CockpitEdge[],
): GraphLaneAssignment {
  const { ordered, dependencies, brainChildren } = orderNodes(nodes, edges);
  const assigned = new Map<string, GraphLaneNode>();
  // Lane assignment runs oldest-first (parents before children) so a child can
  // inherit its parent's lane/color. Display rows are chosen independently by
  // a reverse-topological pass: newest first, but a node is only eligible once
  // every child has already been placed above it.
  const taskNodes = ordered.filter((node) => node.id !== "brain");
  const childrenByParent = new Map<string, string[]>();
  for (const [child, parents] of dependencies) {
    for (const parent of parents) {
      const list = childrenByParent.get(parent) ?? [];
      list.push(child);
      childrenByParent.set(parent, list);
    }
  }
  const displayRank = new Map<string, number>();
  const pending = new Set(taskNodes.map((node) => node.id));
  const placedForDisplay = new Set<string>();
  // Newest task is Row 0; the Main session becomes the final (bottom) row.
  let rank = 0;
  while (pending.size > 0) {
    const available = taskNodes.filter(
      (node) =>
        pending.has(node.id) &&
        (childrenByParent.get(node.id) ?? []).every((child) => placedForDisplay.has(child)),
    );
    // Cyclic/partial payloads still render deterministically: fall back to the
    // newest remaining node rather than dropping rows.
    const pool = available.length > 0
      ? available
      : taskNodes.filter((node) => pending.has(node.id));
    pool.sort((left, right) => {
      const delta = nodeStart(right) - nodeStart(left);
      if (delta !== 0) return delta;
      return left.id.localeCompare(right.id);
    });
    const next = pool[0];
    if (!next) break;
    displayRank.set(next.id, rank);
    rank += 1;
    placedForDisplay.add(next.id);
    pending.delete(next.id);
  }
  const displayRow = (id: string): number => displayRank.get(id) ?? 0;
  const occupancy = new Map<number, Array<{ id: string; start: number; end: number }>>();
  /** Last node that claimed each lane; a different parent cannot silently inherit it. */
  const laneOwner = new Map<number, string>();
  const laneChildren = new Set<string>();
  let laneCount = 0;
  let lineageCount = 0;
  let lastIndependentLane = 0;

  const laneFree = (lane: number, start: number, end: number, ignoreId?: string): boolean => {
    const intervals = occupancy.get(lane) ?? [];
    return intervals.every((entry) => {
      if (ignoreId && entry.id === ignoreId) return true;
      if (!Number.isFinite(entry.end) || !Number.isFinite(start)) return false;
      return end <= entry.start + 1e-6 || start >= entry.end - 1e-6;
    });
  };
  const claim = (lane: number, id: string, start: number, end: number): void => {
    const list = occupancy.get(lane) ?? [];
    list.push({ id, start, end });
    occupancy.set(lane, list);
    laneCount = Math.max(laneCount, lane + 1);
  };

  ordered.forEach((node) => {
    // Tasks occupy rows 0..N-1 (newest at the top); the brain is the very
    // bottom row N, so the graph visibly grows upward from the Main session.
    const row = node.id === "brain" ? taskNodes.length : displayRow(node.id);
    const start = nodeStart(node);
    const end = intervalEnd(node);
    if (node.id === "brain") {
      assigned.set("brain", {
        id: "brain",
        row: taskNodes.length,
        lane: 0,
        parentIds: [],
        settled: false,
        active: isActive(node),
        alert: false,
        resolvedFailure: false,
        attemptCount: 1,
        colorIndex: 0,
        origin: "trunk",
        latestParentId: null,
        startAt: start,
        endAt: end,
      });
      claim(0, "brain", Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY);
      laneOwner.set(0, "brain");
      return;
    }
    const parentIds = (dependencies.get(node.id) ?? []).filter((id) => assigned.has(id));
    const parentNodes = parentIds
      .map((id) => assigned.get(id))
      .filter((parent): parent is GraphLaneNode => parent !== undefined && parent.lane >= 1);
    const latestParent = parentNodes.reduce<GraphLaneNode | null>((best, candidate) => {
      if (!best) return candidate;
      return (candidate.startAt ?? 0) >= (best.startAt ?? 0) ? candidate : best;
    }, null);
    const hasParent = parentIds.length > 0 && latestParent !== null;
    // Two or more surviving parents are independent after transitive reduction:
    // this is a true fan-in join, never a continuation of one parent's lane.
    const fanIn = parentNodes.length >= 2;
    let lane = -1;
    const parentLane = hasParent && latestParent ? latestParent.lane : -1;
    if (!fanIn && hasParent && latestParent && parentLane >= 1) {
      // Straight relay: continue the upstream lane only when that upstream is
      // still the lane's owner and no sibling child has already claimed it.
      const siblingKey = `${latestParent.id}:${parentLane}`;
      if (
        laneOwner.get(parentLane) === latestParent.id &&
        !laneChildren.has(siblingKey) &&
        laneFree(parentLane, start, end, latestParent.id)
      ) {
        lane = parentLane;
        laneChildren.add(siblingKey);
      }
    }
    if (fanIn) {
      // Dedicated join lane, never one of the immediate parents' lanes. Prefer
      // 1..3, fall back to 4 or the next genuinely free branch lane.
      const parentLanes = new Set(parentNodes.map((parent) => parent.lane));
      for (const candidate of [1, 2, 3, 4]) {
        if (parentLanes.has(candidate)) continue;
        if (!laneFree(candidate, start, end)) continue;
        lane = candidate;
        break;
      }
      if (lane < 0) {
        lane = 1;
        while (parentLanes.has(lane) || !laneFree(lane, start, end)) lane += 1;
      }
      laneChildren.add(`${latestParent?.id ?? ""}:${lane}`);
    } else if (lane < 0) {
      // Independent roots rotate across four staggered lanes so consecutive
      // different tasks never reuse Lane 1 with the same color back-to-back.
      const rotateFrom =
        parentLane >= 1
          ? parentLane
          : lastIndependentLane > 0
            ? lastIndependentLane
            : 0;
      const preferredStart = rotateFrom >= 1
        ? ((rotateFrom % GRAPH_INDEPENDENT_LANES) + 1)
        : 1;
      for (let offset = 0; offset < GRAPH_INDEPENDENT_LANES; offset += 1) {
        const candidate =
          ((preferredStart - 1 + offset) % GRAPH_INDEPENDENT_LANES) + 1;
        if (parentLane >= 1 && candidate === parentLane) continue;
        if (!laneFree(candidate, start, end)) continue;
        lane = candidate;
        break;
      }
      if (lane < 0) {
        lane = 1;
        while (lane === parentLane || !laneFree(lane, start, end)) lane += 1;
      }
      if (parentLane < 1) lastIndependentLane = lane;
      if (parentLane >= 1) laneChildren.add(`${latestParent?.id ?? ""}:${lane}`);
    }
    // A continuation inherits its lineage color; a new root gets the next
    // rotating palette slot, independent of any lane-number wraparound. A
    // fan-in join gets a fresh lineage slot that none of its parents use.
    let colorIndex: number;
    let joinColorOverride: string | undefined;
    if (fanIn) {
      const forbidden = new Set(
        parentNodes.map((parent) => parent.color ?? branchColor(parent.colorIndex)),
      );
      let candidate = lineageCount % GRAPH_BRANCH_COLORS.length;
      let found = false;
      for (let step = 0; step < GRAPH_BRANCH_COLORS.length; step += 1) {
        if (!forbidden.has(branchColor(candidate))) {
          found = true;
          break;
        }
        candidate = (candidate + 1) % GRAPH_BRANCH_COLORS.length;
      }
      if (!found) {
        // All six base colors belong to immediate parents (a >6-parent
        // fan-in). Generate deterministic hues until the join is distinct from
        // every parent color instead of reusing one of them.
        for (let extra = 0; extra < 4096; extra += 1) {
          const generated = joinBranchColor(extra);
          if (!forbidden.has(generated)) {
            joinColorOverride = generated;
            found = true;
            break;
          }
        }
      }
      colorIndex = candidate;
      lineageCount += 1;
    } else if (latestParent) {
      colorIndex = latestParent.colorIndex;
    } else {
      lineageCount += 1;
      colorIndex = (lineageCount - 1) % GRAPH_BRANCH_COLORS.length;
    }
    claim(lane, node.id, start, end);
    laneOwner.set(lane, node.id);
    assigned.set(node.id, {
      id: node.id,
      row,
      lane,
      parentIds,
      settled: isSettled(node),
      active: isActive(node),
      alert: node.attention?.active === true,
      resolvedFailure: isResolvedFailure(node),
      attemptCount: Math.max(1, node.attemptCount, node.attempts.length),
      colorIndex,
      ...(joinColorOverride ? { color: joinColorOverride } : {}),
      origin: hasParent ? "parent" : "trunk",
      latestParentId: latestParent?.id ?? null,
      handoff: false,
      merge: false,
      fanIn,
      startAt: start,
      endAt: end,
    });
  });

  // A depends_on child on the same lane means the terminal parent hands the
  // lane straight down; otherwise a terminal leaf must visibly merge back.
  const sourceById = new Map(nodes.map((node) => [node.id, node]));
  for (const node of assigned.values()) {
    const source = sourceById.get(node.id);
    if (node.id === "brain" || !source || !isTerminal(source)) continue;
    const children = [...assigned.values()].filter(
      (candidate) => candidate.id !== node.id && candidate.parentIds.includes(node.id),
    );
    // A fan-in child gets a full converging curve from every parent, so the
    // parent's lane hands off instead of dangling a merge-back stub.
    const continues = children.some(
      (child) => child.lane === node.lane || child.fanIn === true,
    );
    node.handoff = continues;
    node.merge = !continues;
    for (const child of children) {
      if (child.lane === node.lane || child.fanIn === true) child.handoff = true;
    }
  }

  const links: GraphLink[] = [];
  const seen = new Set<string>();
  const addLink = (fromId: string, toId: string): void => {
    const from = assigned.get(fromId);
    const to = assigned.get(toId);
    if (!from || !to || from.id === to.id) return;
    const key = `${from.id}\u0000${to.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    const kind: GraphLinkKind =
      from.id === "brain"
        ? "spawn"
        : from.lane !== to.lane
          ? from.id === "review" || to.id === "review"
            ? "cross"
            : "depends"
          : "depends";
    links.push({
      from: from.id,
      to: to.id,
      fromRow: from.row,
      toRow: to.row,
      fromLane: from.lane,
      toLane: to.lane,
      kind,
    });
  };
  // Parent edges come from the reduced DAG, not the raw payload: the redundant
  // A → C shortcut is gone because B → C already carries A's lineage.
  for (const [child, parents] of dependencies) {
    for (const parent of parents) addLink(parent, child);
  }
  for (const child of brainChildren) addLink("brain", child);

  // Solid merge-back: every settled terminal leaf curves upward into the trunk
  // above its dot, freeing the lane for the next non-overlapping wave.
  for (const node of assigned.values()) {
    if (!node.merge || node.lane === 0) continue;
    links.push({
      from: node.id,
      to: node.id,
      fromRow: node.row,
      toRow: Math.max(0, node.row - 0.55),
      fromLane: node.lane,
      toLane: 0,
      kind: "merge",
    });
  }

  return {
    nodes: [...assigned.values()].sort((left, right) => left.row - right.row),
    links,
    laneCount: Math.max(1, laneCount),
    rowCount: ordered.length,
    byId: assigned,
  };
}

/**
 * Lane x-offset inside the left track. Lane 0 is the trunk; every branch lane
 * is 13px apart so even six concurrent lanes stay compact at 440px.
 */
export const GRAPH_TRACK_PADDING = 18;
export const GRAPH_LANE_GAP = 13;
/** Short curved elbow that leaves the parent lane before the vertical branch. */
export const GRAPH_BRANCH_ELBOW = 12;
/** Root forks leave the trunk this far below the first node's center. */
export const GRAPH_TRUNK_FORK_GAP = 22;
/** A fork always rises at least this far, so it never looks like a bare dot. */
export const GRAPH_TRUNK_FORK_MIN_SPAN = 14;
/**
 * Gap between the measured row bottom and a root fork's trunk departure.
 *
 * Collapsed rows keep the compact look (a ~60px row departs 15px above its
 * bottom, i.e. exactly `center + 22`). The anchor is driven by the *row bottom*
 * so an expanded accordion carries the fork-out down with it instead of leaving
 * a squished bow beside the header.
 */
export const GRAPH_TRUNK_FORK_BOTTOM_INSET = 15;
/** Above this vertical span a fork switches from an S-curve to an elbow + rail. */
export const GRAPH_FORK_RAIL_THRESHOLD = 40;
/** Height of the compact elbow that leaves the trunk when a row is tall. */
export const GRAPH_FORK_ELBOW_HEIGHT = 26;

export function laneX(lane: number): number {
  return GRAPH_TRACK_PADDING + lane * GRAPH_LANE_GAP;
}

/** Vertical center of a row's commit dot (stable header anchor). */
export function graphRowCenterY(row: GraphRowMetrics): number {
  return row.top + graphRowAnchorY(row);
}

/**
 * Start of a root fork's cubic curve on the trunk.
 *
 * Newest-at-top ordering puts the Main session/brain at the very bottom, so a
 * root task forks *upward* from the purple trunk below it.
 *
 * The departure point is driven by the *measured row bottom*, not just the
 * fixed header: when an accordion expands from 60px to 360px the fork-out rides
 * down with the bottom of the card instead of leaving a squished bow floating
 * under the header. `GRAPH_TRUNK_FORK_GAP` keeps the compact-row look
 * (`center + 22`) so a collapsed row is pixel-identical, while the bottom
 * anchor takes over as soon as the row grows.
 *
 * The origin is clamped to `brainY`: it can sit on the Main-session dot (the
 * oldest task just above it) but never dangle below it.
 */
export function rootForkFromY(
  row: GraphRowMetrics,
  rowById: ReadonlyMap<string, GraphRowMetrics>,
): number {
  const toY = graphRowCenterY(row);
  const brainRow = rowById.get("brain");
  // Compact rows keep the classic `toY + 22` bow; taller rows depart from
  // `row.bottom - inset`, so the fork-out tracks the expanded card bottom.
  const desired = Math.max(
    toY + Math.max(GRAPH_TRUNK_FORK_MIN_SPAN, GRAPH_TRUNK_FORK_GAP),
    row.top + row.height - GRAPH_TRUNK_FORK_BOTTOM_INSET,
  );
  if (!brainRow) return desired;
  const brainY = graphRowCenterY(brainRow);
  // Hard clamp: the fork never starts below the Main-session dot. Normal rows
  // (brain last) keep the full upward span; a malformed payload degenerates to
  // a fork on the dot rather than dangling below it.
  return Math.min(brainY, desired);
}

/**
 * Route a root fork from the trunk (`fromX/fromY`) to its node dot.
 *
 * Compact spans (`<= GRAPH_FORK_RAIL_THRESHOLD`, i.e. a collapsed row) keep the
 * classic symmetric S-curve. A tall expanded row switches to a git-graph
 * elbow + vertical rail: a compact 26px cubic leaves the trunk, then a straight
 * `L nodeX,toY` rail hugs the node lane beside the expanded detail content all
 * the way up into the dot. That avoids a giant diagonal bow floating across
 * 300px of blank card.
 */
export function forkPath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): string {
  const span = fromY - toY;
  if (span <= GRAPH_FORK_RAIL_THRESHOLD) {
    return bezierPath(fromX, fromY, toX, toY);
  }
  // Leave a couple of pixels above the elbow so the rail is never degenerate.
  const elbowHeight = Math.min(GRAPH_FORK_ELBOW_HEIGHT, Math.max(2, span - 2));
  const elbowY = fromY - elbowHeight;
  const mid = (fromY + elbowY) / 2;
  return `M${fromX.toFixed(1)},${fromY.toFixed(1)} C${fromX.toFixed(1)},${mid.toFixed(1)} ${toX.toFixed(1)},${mid.toFixed(1)} ${toX.toFixed(1)},${elbowY.toFixed(1)} L${toX.toFixed(1)},${toY.toFixed(1)}`;
}

export interface ForkCurve {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  d: string;
}

/** Smooth, monotonically upward root fork used by the Git Graph SVG. */
export function forkCurve(
  node: GraphLaneNode,
  rowById: ReadonlyMap<string, GraphRowMetrics>,
): ForkCurve | null {
  if (node.lane <= 0 || node.origin !== "trunk") return null;
  const row = rowById.get(node.id);
  if (!row) return null;
  const fromX = laneX(0);
  const toX = laneX(node.lane);
  const fromY = rootForkFromY(row, rowById);
  const toY = graphRowCenterY(row);
  return {
    fromX,
    fromY,
    toX,
    toY,
    d: forkPath(fromX, fromY, toX, toY),
  };
}

/** Minimum rise of a terminal leaf's merge-back curve. */
export const GRAPH_MERGE_MIN_DROP = 18;

/** Smallest y a merge may land on so the curve never clips above the SVG top. */
export const GRAPH_MERGE_TOP_PADDING = 6;

/**
 * Landing point of a settled branch's merge-back curve.
 *
 * Upward flow: the branch's task curves upward-left into the purple trunk,
 * strictly above its own dot. The rise is measured from the *fixed header*
 * geometry (`graphRowCenterY`'s capped anchor), never from the whole row
 * height: expanding an accordion body must not lift the landing into earlier
 * rows (or all the way to `y = 6`), which would drag the purple main trunk
 * upward with it.
 *
 * The target is clamped to `[max(top padding, row.top + 2), sourceY - 2]` so
 * it always stays inside its own row and strictly above the dot, and a merge
 * on Row 0 is never clipped at `y < 0`.
 */
export function mergeTargetY(
  row: GraphRowMetrics,
  _brainRow?: GraphRowMetrics | null,
): number {
  const sourceY = graphRowCenterY(row);
  // `graphRowCenterY` anchors on the fixed header band (capped at 30px), so the
  // merge rise uses the same stable geometry instead of the expanded body.
  const headerHalf = graphRowAnchorY(row);
  const rise = Math.min(24, Math.max(GRAPH_MERGE_MIN_DROP, headerHalf - 4));
  const raw = sourceY - rise;
  const floor = Math.max(GRAPH_MERGE_TOP_PADDING, row.top + 2);
  return Math.max(floor, Math.min(sourceY - 2, raw));
}

export interface MergeCurve {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  d: string;
}

/** Merge-back S-curve; identical symmetric formula to the fork curve. */
export function mergeCurve(
  link: GraphLink,
  rowById: ReadonlyMap<string, GraphRowMetrics>,
): MergeCurve | null {
  const row = rowById.get(link.from);
  if (!row) return null;
  const fromX = laneX(link.fromLane);
  const toX = laneX(link.toLane);
  const fromY = graphRowCenterY(row);
  const toY = mergeTargetY(row, rowById.get("brain"));
  return {
    fromX,
    fromY,
    toX,
    toY,
    d: bezierPath(fromX, fromY, toX, toY),
  };
}

/** Shortest rail before the final elbow into a multi-row target dot. */
export const GRAPH_RAIL_MIN_SPAN = 30;
/** Longest rail: the elbow always stays inside the target row's neighbourhood. */
export const GRAPH_RAIL_MAX_SPAN = 34;

/**
 * Path for a cross-lane dependency that may span several display rows.
 *
 * A single full-height S-curve has its geometric midpoint exactly on the
 * intermediate row, so a two-row parent → join link would slice through the
 * middle node's dot (the diamond `audio → align` wire cutting `remotion`).
 * Multi-row links therefore travel vertically along the *parent's own lane*
 * first, then bend into the target dot within ~34px of its row:
 *
 *   M fromX,fromY L fromX,elbowY C fromX,midY toX,midY toX,toY
 *
 * The rail is on `fromX` at every intermediate row, so it can never cross an
 * intermediate dot on another lane. Adjacent links keep the compact bezier.
 */
export function crossLaneDependencyPath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
  fromRow: number,
  toRow: number,
): string {
  const dy = Math.abs(toY - fromY);
  // More than one display row apart means a plain S-curve's midpoint lands on
  // an intermediate row — exactly where that row's dot lives.
  const spansRows = Math.abs(toRow - fromRow) >= 2 || dy > 48;
  if (!spansRows) return bezierPath(fromX, fromY, toX, toY);
  const preferred = Math.min(GRAPH_RAIL_MAX_SPAN, Math.max(GRAPH_RAIL_MIN_SPAN, dy * 0.4));
  const curveSpan = Math.max(4, Math.min(preferred, dy - 4));
  const elbowY = toY + (fromY > toY ? curveSpan : -curveSpan);
  const midY = (elbowY + toY) / 2;
  return `M${fromX.toFixed(1)},${fromY.toFixed(1)} L${fromX.toFixed(1)},${elbowY.toFixed(1)} C${fromX.toFixed(1)},${midY.toFixed(1)} ${toX.toFixed(1)},${midY.toFixed(1)} ${toX.toFixed(1)},${toY.toFixed(1)}`;
}

export interface FanInCurve {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  d: string;
}

/**
 * Converging wire from an upstream parent dot into a fan-in join dot.
 *
 * Adjacent parents keep the symmetric S-curve; parents more than one display
 * row away use the rail-and-elbow route so the wire stays on its own lane until
 * the final approach and never slices through an intermediate dot.
 */
export function fanInCurve(
  link: GraphLink,
  rowById: ReadonlyMap<string, GraphRowMetrics>,
): FanInCurve | null {
  if (link.kind === "merge" || link.kind === "spawn" || link.from === link.to) {
    return null;
  }
  // A same-lane pair is already a vertical lane segment: a curve on top of it
  // would double-draw the same connection.
  if (link.fromLane === link.toLane) return null;
  const fromRow = rowById.get(link.from);
  const toRow = rowById.get(link.to);
  if (!fromRow || !toRow) return null;
  const fromX = laneX(link.fromLane);
  const fromY = graphRowCenterY(fromRow);
  const toX = laneX(link.toLane);
  const toY = graphRowCenterY(toRow);
  return {
    fromX,
    fromY,
    toX,
    toY,
    d: crossLaneDependencyPath(fromX, fromY, toX, toY, link.fromRow, link.toRow),
  };
}

/**
 * Exact SVG height for the row stack.
 *
 * With the Main session at the very bottom, every fork rises from a point at
 * or above `brainY` and every merge lands inside the top padding, so the
 * canvas is exactly the measured row stack: no wasted space below the final
 * (Main session) row and no clipped curve above Row 0.
 */
export function graphSvgHeightWithMerges(
  rows: readonly GraphRowMetrics[],
  minimum = 1,
): number {
  return graphSvgHeight(rows, minimum);
}

export function graphTrackWidth(laneCount: number): number {
  return Math.max(48, GRAPH_TRACK_PADDING * 2 + Math.max(0, laneCount - 1) * GRAPH_LANE_GAP);
}

/**
 * Where a child's branch lane becomes alive. A same-lane ancestor wins (the
 * lane simply continues); otherwise the nearest parent gets a short elbow from
 * its lane into the child lane.
 */
export interface BranchOrigin {
  parentId: string | null;
  parentY: number;
  elbow: number;
}

export function branchOrigin(
  node: GraphLaneNode,
  nodeById: ReadonlyMap<string, GraphLaneNode>,
  rowById: ReadonlyMap<string, GraphRowMetrics>,
): BranchOrigin | null {
  const row = rowById.get(node.id);
  if (!row) return null;
  const centerY = graphRowCenterY;
  if (node.origin === "trunk" || node.parentIds.length === 0) {
    // The fork curve itself reaches the node center; the branch lane therefore
    // starts exactly at the dot, with no vertical stub above it.
    return { parentId: null, parentY: centerY(row), elbow: 0 };
  }
  const parentRows = node.parentIds
    .map((parentId) => ({ id: parentId, row: rowById.get(parentId) }))
    .filter((entry): entry is { id: string; row: GraphRowMetrics } => entry.row !== undefined);
  if (parentRows.length === 0) return { parentId: null, parentY: row.top, elbow: 0 };
  // Always branch from the nearest older parent below the child; only skip the
  // elbow when that parent happens to share the child's lane (a clean relay).
  const chosen = parentRows.reduce((best, candidate) =>
    centerY(candidate.row) > centerY(best.row) ? candidate : best,
  );
  const parentY = centerY(chosen.row);
  const endY = centerY(row);
  const sameLane = nodeById.get(chosen.id)?.lane === node.lane;
  const elbow =
    sameLane
      ? 0
      : Math.min(GRAPH_BRANCH_ELBOW, Math.max(0, parentY - endY - 4));
  return { parentId: chosen.id, parentY, elbow };
}

/**
 * Lane 0 (Main Session Trunk) is one continuous spine. Every child lane is
 * drawn only for the lifetime of the node that owns it: from the parent elbow
 * down to its own node (or the start of its upward merge-back curve). Freed
 * lanes therefore leave no permanent "guitar string" behind.
 */
export function laneSegments(
  rows: readonly GraphRowMetrics[],
  assignment: Pick<GraphLaneAssignment, "nodes"> &
    Partial<Pick<GraphLaneAssignment, "links">>,
): LaneSegment[] {
  if (rows.length === 0) return [];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const nodeById = new Map(assignment.nodes.map((node) => [node.id, node]));
  const centerY = (row: GraphRowMetrics): number => graphRowCenterY(row);
  // The purple trunk starts exactly at the Main-session dot (never dangling
  // below it) and rises to whichever is higher: the topmost merge-back landing
  // or Row 0's center. Tasks grow upward from the trunk.
  const lastRow = rows[rows.length - 1] as GraphRowMetrics;
  const brainRow = rowById.get("brain");
  const brainY = brainRow ? centerY(brainRow) : centerY(lastRow);
  const topRow = rows[0] as GraphRowMetrics;
  let trunkTop = centerY(topRow);
  for (const link of assignment.links ?? []) {
    if (link.kind !== "merge" || link.toLane !== 0) continue;
    const sourceRow = rowById.get(link.from);
    if (!sourceRow) continue;
    const target = mergeTargetY(sourceRow, brainRow);
    if (target < trunkTop) trunkTop = target;
  }
  // Never invert the spine on a malformed (brain-above-tasks) layout.
  const trunkBottom = Math.max(trunkTop, brainY);
  const segments: LaneSegment[] = [
    { lane: 0, top: trunkTop, bottom: trunkBottom, kind: "trunk", colorIndex: 0 },
  ];

  for (const node of assignment.nodes) {
    if (node.lane === 0) continue;
    // A fan-in join has no "owned" lane above it: every parent draws a full
    // converging curve into the dot, so a vertical stub would look asymmetric.
    if (node.fanIn) continue;
    const row = rowById.get(node.id);
    if (!row || row.height <= 0) continue;
    const origin = branchOrigin(node, nodeById, rowById);
    if (!origin) continue;
    // Upward flow: the segment runs from the child dot up to (but not past)
    // the parent lane elbow. Store it top-first for the SVG line renderer.
    const upperY = origin.parentY - origin.elbow;
    const lowerY = centerY(row);
    const top = Math.min(upperY, lowerY);
    const bottom = Math.max(upperY, lowerY);
    if (bottom - top <= 0.5) continue;
    segments.push({
      lane: node.lane,
      top,
      bottom,
      kind: "branch",
      colorIndex: node.colorIndex,
      ...(node.color ? { color: node.color } : {}),
    });
  }
  return segments;
}

/** Cubic bezier from one lane/row point to another. */
export function bezierPath(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): string {
  const mid = (fromY + toY) / 2;
  return `M${fromX.toFixed(1)},${fromY.toFixed(1)} C${fromX.toFixed(1)},${mid.toFixed(1)} ${toX.toFixed(1)},${mid.toFixed(1)} ${toX.toFixed(1)},${toY.toFixed(1)}`;
}

export function toggleAccordion(open: Set<string>, id: string): Set<string> {
  const next = new Set(open);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/**
 * Build every SVG edge for a lane assignment.
 *
 * Fan-in joins never receive a fork curve; every drawn `(from, to)` pair is
 * deduplicated across passes so no two wires overlap.
 */
export function buildEdgePaths(
  assignment: GraphLaneAssignment,
  rows: readonly GraphRowMetrics[],
  laneColor: (lane: number, colorIndex?: number, colorOverride?: string) => string,
): string[] {
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const parts: string[] = [];
  const forkDots: string[] = [];
  const drawnEdgeKeys = new Set<string>();
  const edgeKey = (fromId: string, toId: string): string => `${fromId}\u0000${toId}`;
  const claimEdge = (fromId: string, toId: string): boolean => {
    const key = edgeKey(fromId, toId);
    if (drawnEdgeKeys.has(key)) return false;
    drawnEdgeKeys.add(key);
    return true;
  };

  for (const node of assignment.nodes) {
    const fromTrunk = node.origin === "trunk";
    if (node.lane <= 0 || !fromTrunk || node.fanIn) continue;
    const fork = forkCurve(node, rowById);
    if (!fork) continue;
    if (!claimEdge("brain", node.id)) continue;
    parts.push(
      `<path class="gi-lane-link is-fork" d="${fork.d}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></path>`,
    );
    forkDots.push(
      `<circle class="gi-lane-fork-dot" cx="${fork.fromX}" cy="${fork.fromY.toFixed(1)}" r="2.2" style="--lane-color:${laneColor(0)}"></circle>`,
    );
  }

  for (const segment of laneSegments(rows, assignment)) {
    const x = laneX(segment.lane);
    const isTrunk = segment.kind === "trunk";
    parts.push(
      `<line class="gi-lane-line${isTrunk ? " is-trunk" : " is-branch"}" x1="${x}" y1="${segment.top.toFixed(1)}" x2="${x}" y2="${segment.bottom.toFixed(1)}" style="--lane-color:${laneColor(segment.lane, segment.colorIndex, segment.color)}"></line>`,
    );
  }

  for (const link of assignment.links) {
    if (link.kind === "spawn") continue;
    const targetRow = rowById.get(link.to);
    if (!targetRow) continue;
    if (link.kind === "merge") {
      const curve = mergeCurve(link, rowById);
      if (!curve) continue;
      if (!claimEdge(link.from, link.from)) continue;
      parts.push(
        `<path class="gi-lane-link is-merge" d="${curve.d}" style="--lane-color:${laneColor(0)}"></path>`,
      );
      parts.push(
        `<circle class="gi-lane-merge-dot" cx="${curve.toX}" cy="${curve.toY.toFixed(1)}" r="2.4" style="--lane-color:${laneColor(0)}"></circle>`,
      );
      continue;
    }
    const sourceRow = rowById.get(link.from);
    if (!sourceRow) continue;
    const sourceY = graphRowCenterY(sourceRow);
    const childNode = assignment.byId.get(link.to);
    if (childNode?.fanIn) {
      const curve = fanInCurve(link, rowById);
      if (!curve) continue;
      if (!claimEdge(link.from, link.to)) continue;
      parts.push(
        `<path class="gi-lane-link is-${link.kind}" d="${curve.d}" style="--lane-color:${laneColor(link.toLane, childNode.colorIndex, childNode.color)}"></path>`,
      );
      continue;
    }
    if (link.fromLane === link.toLane) continue;
    if (!claimEdge(link.from, link.to)) continue;
    const fromX = laneX(link.fromLane);
    const toX = laneX(link.toLane);
    const targetY = graphRowCenterY(targetRow);
    const origin = childNode ? branchOrigin(childNode, assignment.byId, rowById) : null;
    if (origin?.parentId === link.from) {
      const elbowY = sourceY - origin.elbow;
      if (sourceY - elbowY <= 0.5) {
        drawnEdgeKeys.delete(edgeKey(link.from, link.to));
        continue;
      }
      const className = `gi-lane-link is-${link.kind}`;
      parts.push(
        `<path class="${className}" d="${bezierPath(fromX, sourceY, toX, elbowY)}" style="--lane-color:${laneColor(link.toLane, childNode?.colorIndex, childNode?.color)}"></path>`,
      );
      continue;
    }
    parts.push(
      `<path class="gi-lane-link is-${link.kind}" d="${crossLaneDependencyPath(fromX, sourceY, toX, targetY, link.fromRow, link.toRow)}" style="--lane-color:${laneColor(link.toLane, childNode?.colorIndex, childNode?.color)}"></path>`,
    );
  }

  parts.push(...forkDots);
  return parts;
}

export interface ResolvedGraphTarget {
  rowId: string;
  attemptIndex: number | null;
}

/**
 * Resolve any node id or folded attempt `job_id` to its rendered Execution
 * Graph row so jump-to-error never silently misses a folded retry chain.
 */
export function resolveGraphTarget(
  nodes: readonly CockpitNode[],
  targetId: string,
): ResolvedGraphTarget | null {
  const needle = targetId.trim();
  if (!needle) return null;

  const direct = nodes.find((node) => node.id === needle);
  if (direct) {
    const sourceJob = direct.attention?.sourceJobId;
    const attemptIdx =
      sourceJob && direct.attempts.length > 1
        ? direct.attempts.findIndex((attempt) => attempt.jobId === sourceJob)
        : -1;
    return {
      rowId: direct.id,
      attemptIndex: attemptIdx >= 0 ? attemptIdx : null,
    };
  }

  for (const node of nodes) {
    const attemptIdx = node.attempts.findIndex(
      (attempt) => attempt.jobId === needle,
    );
    if (attemptIdx >= 0) {
      return {
        rowId: node.id,
        attemptIndex: node.attempts.length > 1 ? attemptIdx : null,
      };
    }
    if (node.jobId === needle || node.attention?.sourceJobId === needle) {
      return { rowId: node.id, attemptIndex: null };
    }
  }

  return null;
}
