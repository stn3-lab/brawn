/**
 * Execution Graph (谱系): left SVG commit-graph / swimlane track, right compact
 * task rows with inline accordions mounted live via Preact (`GitGraphPanel`).
 *
 * The SVG is redrawn from measured row tops/heights after every toggle, so an
 * expanded accordion stretches the lane segments instead of breaking them.
 */

import { formatNativeLaunchTarget, getLanguage, t } from "../i18n";
import {
  brainGraphStatus,
  formatTaskTimestamp,
  formatTaskTimestampTitle,
  GitGraphPanel,
  taskTimestamp,
} from "../components/GitGraphPanel";
import { h, mountComponent } from "../components/vnodeHtml";
import type {
  CockpitAdapter,
  CockpitAttempt,
  CockpitState,
} from "./cockpitContract";
import {
  assignGraphLanes,
  bezierPath,
  branchColor,
  branchOrigin,
  crossLaneDependencyPath,
  fanInCurve,
  forkCurve,
  graphRowCenterY,
  graphSvgHeight,
  graphSvgHeightWithMerges,
  graphTrackWidth,
  laneSegments,
  laneX,
  mergeCurve,
  toggleAccordion,
  type GraphLaneAssignment,
  type GraphRowMetrics,
} from "./gitGraph";

export interface GitGraphViewOptions {
  adapter?: CockpitAdapter;
  onNotify?: (message: string) => void;
  onSelectNode?: (nodeId: string | null) => void;
}

export const CANCEL_ARM_TIMEOUT_MS = 5000;

export {
  brainGraphStatus,
  formatNativeLaunchTarget,
  formatTaskTimestamp,
  formatTaskTimestampTitle,
  taskTimestamp,
};

/**
 * Build every SVG edge for a lane assignment.
 *
 * Fan-in joins are the subtle case: a diamond (`root → [audio, remotion] →
 * align`) would otherwise draw a fork/lane-transition curve *and* one
 * `fanInCurve` per parent, so two identical wires would overlap. Rules:
 *  - a fan-in node never receives a fork curve; only `fanInCurve` draws into it,
 *  - every drawn `(from, to)` pair is recorded in `drawnEdgeKeys` across the
 *    fork, lane-transition, and `assignment.links` passes, so no pair is ever
 *    rendered twice,
 *  - `fanInCurve` refuses a same-lane pair (a vertical lane segment already
 *    connects them).
 *
 * Exported (pure) so the diamond regression can assert exactly one converging
 * path per parent without a browser.
 */
export function buildEdgePaths(
  assignment: GraphLaneAssignment,
  rows: readonly GraphRowMetrics[],
  laneColor: (lane: number, colorIndex?: number, colorOverride?: string) => string,
): string[] {
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const parts: string[] = [];
  // Junction dots are appended after lines/links so the continuous trunk never
  // paints over a fork-out marker.
  const forkDots: string[] = [];
  const drawnEdgeKeys = new Set<string>();
  const edgeKey = (fromId: string, toId: string): string => `${fromId}\u0000${toId}`;
  const claimEdge = (fromId: string, toId: string): boolean => {
    const key = edgeKey(fromId, toId);
    if (drawnEdgeKeys.has(key)) return false;
    drawnEdgeKeys.add(key);
    return true;
  };

  // Pass 1: trunk forks. A fan-in join owns no fork — its converging parent
  // curves are the only wires into it. Upward flow means each fork leaves the
  // trunk below the branch's earliest/bottom-most task.
  for (const node of assignment.nodes) {
    const fromTrunk = node.origin === "trunk";
    if (node.lane <= 0 || !fromTrunk || node.fanIn) continue;
    const fork = forkCurve(node, rowById);
    if (!fork) continue;
    // The logical parent of a trunk fork is the Brain/trunk, not another lane.
    if (!claimEdge("brain", node.id)) continue;
    parts.push(
      `<path class="gi-lane-link is-fork" d="${fork.d}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></path>`,
    );
    // Junction dot at the fork-out on the trunk. It uses the trunk color and is
    // anchored to `fork.fromY`, so it rides down with an expanded row bottom
    // exactly like the curve itself.
    forkDots.push(
      `<circle class="gi-lane-fork-dot" cx="${fork.fromX}" cy="${fork.fromY.toFixed(1)}" r="2.2" style="--lane-color:${laneColor(0)}"></circle>`,
    );
  }

  // Pass 2: vertical branch segments (never a `(parent → child)` edge).
  for (const segment of laneSegments(rows, assignment)) {
    const x = laneX(segment.lane);
    const isTrunk = segment.kind === "trunk";
    parts.push(
      `<line class="gi-lane-line${isTrunk ? " is-trunk" : " is-branch"}" x1="${x}" y1="${segment.top.toFixed(1)}" x2="${x}" y2="${segment.bottom.toFixed(1)}" style="--lane-color:${laneColor(segment.lane, segment.colorIndex, segment.color)}"></line>`,
    );
  }

  // Pass 3: dependency / cross / merge links.
  for (const link of assignment.links) {
    // Root forks are drawn as a short upward trunk elbow near their own row;
    // the logical brain edge must never become a full-height vertical.
    if (link.kind === "spawn") continue;
    const targetRow = rowById.get(link.to);
    if (!targetRow) continue;
    if (link.kind === "merge") {
      // Settled leaves curve upward back into the trunk above the dot. Merge
      // stubs are anchored on their own node, so they never collide with a
      // `(parent → child)` dedupe key.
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
    // True fan-in: every upstream parent gets the same full symmetric S-curve
    // into the join dot, and ONLY this pass may draw it.
    if (childNode?.fanIn) {
      const curve = fanInCurve(link, rowById);
      if (!curve) continue;
      if (!claimEdge(link.from, link.to)) continue;
      parts.push(
        `<path class="gi-lane-link is-${link.kind}" d="${curve.d}" style="--lane-color:${laneColor(link.toLane, childNode.colorIndex, childNode.color)}"></path>`,
      );
      continue;
    }
    // Same-lane lineage is already covered by the vertical branch segment.
    if (link.fromLane === link.toLane) continue;
    if (!claimEdge(link.from, link.to)) continue;
    const fromX = laneX(link.fromLane);
    const toX = laneX(link.toLane);
    const targetY = graphRowCenterY(targetRow);
    const origin = childNode ? branchOrigin(childNode, assignment.byId, rowById) : null;
    if (origin?.parentId === link.from) {
      const elbowY = sourceY - origin.elbow;
      if (sourceY - elbowY <= 0.5) {
        // Nothing drawn for this pair: release the claim so a later pass could
        // still draw it, and keep the key set honest.
        drawnEdgeKeys.delete(edgeKey(link.from, link.to));
        continue;
      }
      // A short elbow leaves the parent lane and meets the top of the child
      // lane's vertical segment, so no floating "guitar string" is left behind.
      const className = `gi-lane-link is-${link.kind}`;
      parts.push(
        `<path class="${className}" d="${bezierPath(fromX, sourceY, toX, elbowY)}" style="--lane-color:${laneColor(link.toLane, childNode?.colorIndex, childNode?.color)}"></path>`,
      );
      continue;
    }
    // Secondary parents (cross-review / extra dependencies) keep a full curve
    // to the child node; they do not own the child lane's lifetime. Multi-row
    // links use the same rail-and-elbow route as fan-in wires.
    parts.push(
      `<path class="gi-lane-link is-${link.kind}" d="${crossLaneDependencyPath(fromX, sourceY, toX, targetY, link.fromRow, link.toRow)}" style="--lane-color:${laneColor(link.toLane, childNode?.colorIndex, childNode?.color)}"></path>`,
    );
  }

  parts.push(...forkDots);
  return parts;
}

export class GitGraphView {
  private readonly root: HTMLElement;
  private readonly adapter: CockpitAdapter | undefined;
  private readonly onNotify: ((message: string) => void) | undefined;
  private readonly onSelectNode: ((nodeId: string | null) => void) | undefined;
  private readonly body: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly rowsHost: HTMLElement;
  private readonly open = new Set<string>();
  private readonly filesOpen = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly busyActions = new Set<string>();
  private armedCancelJobId: string | null = null;
  private armedCancelTimer: ReturnType<typeof setTimeout> | undefined;
  private revealedNodeId: string | null = null;
  private revealTimer: ReturnType<typeof setTimeout> | undefined;
  private state: CockpitState | null = null;
  private lang = "zh";
  private assignment: GraphLaneAssignment | null = null;
  private frame = 0;
  private disposed = false;
  private resizeObserver: ResizeObserver | null = null;
  private unmountPanel: (() => void) | null = null;

  private readonly onDocumentKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape" || !this.armedCancelJobId) return;
    event.preventDefault();
    this.disarmCancel();
  };

  private readonly onRootKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    if (this.armedCancelJobId) {
      event.preventDefault();
      this.disarmCancel();
      return;
    }
    if (this.open.size > 0) {
      this.open.clear();
      this.renderPanel();
      this.scheduleDraw();
    }
  };

  constructor(root: HTMLElement, options: GitGraphViewOptions = {}) {
    this.root = root;
    this.adapter = options.adapter;
    this.onNotify = options.onNotify;
    this.onSelectNode = options.onSelectNode;
    root.classList.add("gi-git-graph");
    this.renderPanel();
    this.body = root.querySelector<HTMLElement>("[data-graph-body]")!;
    this.svg = root.querySelector<SVGSVGElement>("[data-graph-svg]")!;
    this.rowsHost = root.querySelector<HTMLElement>("[data-graph-rows]")!;
    this.root.addEventListener("keydown", this.onRootKeyDown);
    document.addEventListener("keydown", this.onDocumentKeyDown);
    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(() => this.scheduleDraw());
      this.resizeObserver.observe(this.rowsHost);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearCancelTimer();
    this.clearRevealTimer();
    if (this.frame !== 0) {
      window.cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.root.removeEventListener("keydown", this.onRootKeyDown);
    document.removeEventListener("keydown", this.onDocumentKeyDown);
    this.unmountPanel?.();
    this.unmountPanel = null;
  }

  /** Drop row/attempt selections when the displayed session changes. */
  resetTransient(): void {
    this.open.clear();
    this.filesOpen.clear();
    this.attempts.clear();
    this.busyActions.clear();
    this.clearCancelTimer();
    this.armedCancelJobId = null;
    this.clearRevealTimer();
    this.revealedNodeId = null;
  }

  private clearCancelTimer(): void {
    if (this.armedCancelTimer !== undefined) {
      clearTimeout(this.armedCancelTimer);
      this.armedCancelTimer = undefined;
    }
  }

  private clearRevealTimer(): void {
    if (this.revealTimer !== undefined) {
      clearTimeout(this.revealTimer);
      this.revealTimer = undefined;
    }
  }

  private disarmCancel(rerender = true): void {
    const hadArmed = this.armedCancelJobId !== null;
    this.clearCancelTimer();
    this.armedCancelJobId = null;
    if (rerender && hadArmed && !this.disposed) {
      this.renderPanel();
      this.scheduleDraw();
    }
  }

  update(state: CockpitState): void {
    if (this.disposed) return;
    this.state = state;
    this.lang = getLanguage();
    this.assignment = assignGraphLanes(state.nodes, state.edges);
    this.renderPanel();
    this.scheduleDraw();
  }

  private renderPanel(): void {
    if (this.disposed) return;
    this.lang = getLanguage();
    this.unmountPanel = mountComponent(
      h(GitGraphPanel, {
        nodes: this.state?.nodes ?? [],
        assignment: this.assignment,
        brainState: this.state?.brain.state ?? "idle",
        activeSubagents: this.state?.brain.active_subagents ?? 0,
        state: this.state,
        lang: this.lang,
        openIds: this.open,
        filesOpenIds: this.filesOpen,
        selectedAttempts: this.attempts,
        armedCancelJobId: this.armedCancelJobId,
        busyActions: this.busyActions,
        revealedNodeId: this.revealedNodeId,
        onToggleRow: (id) => this.handleToggleRow(id),
        onToggleFiles: (id) => this.handleToggleFiles(id),
        onSelectAttempt: (id, index) => this.handleSelectAttempt(id, index),
        onOpenFile: (id, filePath) => void this.handleOpenFile(id, filePath),
        onRevealTask: (taskId) => this.revealTask(taskId),
        onCancelTask: (_rowId, jobId) => void this.handleCancelTask(jobId),
        onOpenNative: (_rowId, jobId) => void this.handleOpenNative(jobId, "open"),
        onCopyCommand: (_rowId, jobId) => void this.handleOpenNative(jobId, "command"),
        onDismissAttention: (_rowId, jobId) => void this.handleDismissAttention(jobId),
        onDisarmCancel: () => {
          if (this.armedCancelJobId) this.disarmCancel();
        },
      }),
      this.root,
    );
  }

  private handleToggleRow(id: string): void {
    const next = toggleAccordion(this.open, id);
    this.open.clear();
    for (const value of next) this.open.add(value);
    this.onSelectNode?.(this.open.has(id) ? id : null);
    this.renderPanel();
    this.scheduleDraw();
  }

  private handleToggleFiles(id: string): void {
    if (this.filesOpen.has(id)) this.filesOpen.delete(id);
    else this.filesOpen.add(id);
    this.open.add(id);
    this.renderPanel();
    this.scheduleDraw();
  }

  private handleSelectAttempt(id: string, index: number): void {
    if (!Number.isFinite(index)) return;
    this.attempts.set(id, index);
    this.open.add(id);
    this.renderPanel();
    this.scheduleDraw();
  }

  private async handleOpenFile(rowId: string, filePath: string): Promise<void> {
    const node = this.state?.nodes.find((candidate) => candidate.id === rowId);
    const cwd =
      node?.effectiveCwd ||
      node?.projectRoot ||
      this.state?.context.activeProjectRoot ||
      this.state?.projectRoot ||
      null;
    try {
      if (this.adapter?.openFile) await this.adapter.openFile(filePath, cwd);
      else if (this.adapter?.openFileDiff) await this.adapter.openFileDiff(filePath);
    } catch {
      /* host may not expose an auxiliary pane */
    }
  }

  private async handleCancelTask(jobId: string): Promise<void> {
    const busyKey = `cancel:${jobId}`;
    if (this.busyActions.has(busyKey)) return;
    if (this.armedCancelJobId !== jobId) {
      this.disarmCancel(false);
      this.armedCancelJobId = jobId;
      this.armedCancelTimer = setTimeout(() => {
        if (this.armedCancelJobId === jobId) this.disarmCancel();
      }, CANCEL_ARM_TIMEOUT_MS);
      this.renderPanel();
      this.scheduleDraw();
      return;
    }
    this.disarmCancel(false);
    if (!this.adapter?.cancelJob) {
      this.renderPanel();
      this.scheduleDraw();
      return;
    }
    this.busyActions.add(busyKey);
    this.renderPanel();
    try {
      await this.adapter.cancelJob(jobId);
    } catch (error) {
      this.onNotify?.(
        t("main.actionFailed", {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      this.busyActions.delete(busyKey);
      if (!this.disposed) {
        this.renderPanel();
        this.scheduleDraw();
      }
    }
  }

  private async handleOpenNative(
    jobId: string,
    mode: "open" | "command",
  ): Promise<void> {
    if (!this.adapter?.openTaskNative) return;
    const busyKey = `native:${jobId}`;
    if (this.busyActions.has(busyKey)) return;
    this.busyActions.add(busyKey);
    this.renderPanel();
    try {
      await this.adapter.openTaskNative(jobId, mode);
    } catch {
      this.onNotify?.(t("toast.nativeOpenFailed"));
    } finally {
      this.busyActions.delete(busyKey);
      if (!this.disposed) {
        this.renderPanel();
        this.scheduleDraw();
      }
    }
  }

  private async handleDismissAttention(jobId: string): Promise<void> {
    if (!this.adapter?.dismissAttention) return;
    const busyKey = `dismiss:${jobId}`;
    if (this.busyActions.has(busyKey)) return;
    this.busyActions.add(busyKey);
    this.renderPanel();
    try {
      await this.adapter.dismissAttention(jobId);
      this.onNotify?.(t("popover.attentionResolved"));
    } catch {
      /* button re-enables in finally */
    } finally {
      this.busyActions.delete(busyKey);
      if (!this.disposed) {
        this.renderPanel();
        this.scheduleDraw();
      }
    }
  }

  /** Open one task row, highlight it briefly, and scroll it into view. */
  revealTask(id: string): void {
    if (this.disposed) return;
    this.open.add(id);
    this.revealedNodeId = id;
    this.onSelectNode?.(id);
    this.clearRevealTimer();
    this.renderPanel();
    const row = this.rowsHost.querySelector<HTMLElement>(
      `[data-graph-row="${CSS.escape(id)}"]`,
    );
    if (!row) return;
    this.revealTimer = setTimeout(() => {
      this.revealTimer = undefined;
      if (this.revealedNodeId === id) {
        this.revealedNodeId = null;
        if (!this.disposed) this.renderPanel();
      }
    }, 1600);
    this.scheduleDraw();
    row.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  private scheduleDraw(): void {
    if (this.disposed || this.frame !== 0) return;
    this.frame = window.requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  private rowMetrics(): GraphRowMetrics[] {
    const bodyTop = this.rowsHost.getBoundingClientRect().top;
    return [...this.rowsHost.querySelectorAll<HTMLElement>("[data-graph-row]")].map((row) => {
      const rect = row.getBoundingClientRect();
      const head = row.querySelector<HTMLElement>("[data-graph-row-head]");
      const headRect = head?.getBoundingClientRect();
      return {
        id: row.dataset.graphRow ?? "",
        top: rect.top - bodyTop,
        height: rect.height,
        headerHeight: headRect && headRect.height > 0 ? headRect.height : undefined,
      };
    });
  }

  private draw(): void {
    if (this.disposed) return;
    const assignment = this.assignment;
    if (!assignment) return;
    const metrics = this.rowMetrics();
    const rowById = new Map(metrics.map((row) => [row.id, row]));
    const height = Math.max(
      1,
      this.rowsHost.scrollHeight || this.rowsHost.clientHeight,
      graphSvgHeight(metrics),
      graphSvgHeightWithMerges(metrics),
    );
    const trackWidth = graphTrackWidth(assignment.laneCount);
    this.body.style.setProperty("--graph-track-width", `${trackWidth}px`);
    this.svg.setAttribute("width", String(trackWidth));
    this.svg.setAttribute("height", String(height));
    this.svg.setAttribute("viewBox", `0 0 ${trackWidth} ${height}`);

    // Color follows the branch lineage (and rotates across six slots), not the
    // reusable lane number. Wrapping lanes therefore still look distinct.
    const laneColor = (
      lane: number,
      colorIndex?: number,
      colorOverride?: string,
    ): string => {
      if (lane === 0) return "var(--gi-accent, #60a5fa)";
      if (colorOverride) return colorOverride;
      return branchColor(colorIndex ?? lane - 1);
    };

    const parts: string[] = buildEdgePaths(assignment, metrics, laneColor);

    const nodeY = new Map<string, number>();
    for (const node of assignment.nodes) {
      const row = rowById.get(node.id);
      if (!row) continue;
      const y = graphRowCenterY(row);
      nodeY.set(node.id, y);
      const x = laneX(node.lane);
      const r = node.id === "brain" ? 5.5 : node.alert ? 4.5 : node.settled ? 3.4 : 4;
      const classes = [
        "gi-lane-node",
        node.id === "brain" ? "is-brain" : "",
        node.active ? "is-active" : "",
        node.alert ? "is-alert" : "",
        node.settled ? "is-settled" : "",
        node.resolvedFailure ? "is-resolved-failure" : "",
      ]
        .filter(Boolean)
        .join(" ");
      parts.push(
        `<circle class="${classes}" cx="${x}" cy="${y.toFixed(1)}" r="${r}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></circle>`,
      );
      if (node.active) {
        parts.push(
          `<circle class="gi-lane-pulse" cx="${x}" cy="${y.toFixed(1)}" r="${r + 3.5}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></circle>`,
        );
      }
      if (node.alert) {
        parts.push(
          `<circle class="gi-lane-alert-ring" cx="${x}" cy="${y.toFixed(1)}" r="${r + 3}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></circle>`,
        );
      }
    }

    this.svg.innerHTML = parts.join("");
  }
}

export type { CockpitAttempt };
