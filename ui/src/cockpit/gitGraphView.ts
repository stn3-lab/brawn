/**
 * Execution Graph (谱系): left SVG commit-graph / swimlane track, right compact
 * task rows with inline accordions.
 *
 * The SVG is redrawn from measured row tops/heights after every toggle, so an
 * expanded accordion stretches the lane segments instead of breaking them.
 */

import { escapeHtml } from "../format";
import { formatNativeLaunchTarget, getLanguage, t } from "../i18n";
import { modelDisplayName } from "../orbFamily";
import { failureBannerMarkup, resolutionNoteMarkup } from "./failureDiagnostics";
import type {
  CockpitAdapter,
  CockpitAttempt,
  CockpitBrainState,
  CockpitNode,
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
}

const BRAIN_GRAPH_KEYS: Record<CockpitBrainState, string> = {
  idle: "graph.brainIdle",
  working: "graph.brainWorking",
  warning: "graph.brainWarning",
  error: "graph.brainError",
};

const BRAIN_GRAPH_CLASSES: Record<CockpitBrainState, string> = {
  idle: "",
  working: " is-run",
  warning: " is-warn",
  error: " is-fail",
};

/**
 * Keep the trunk badge in lockstep with the Brain Orb's top-level state.
 *
 * Idle + running subagents is its own delegated state: it must not borrow
 * "工作中" (the Main Brain is explicitly not working).
 */
export function brainGraphStatus(
  stateOrBrain:
    | CockpitBrainState
    | {
        state: CockpitBrainState;
        active_subagents?: number;
        activeSubagents?: number;
      },
  activeSubagents = 0,
): { label: string; className: string } {
  const state =
    typeof stateOrBrain === "string" ? stateOrBrain : stateOrBrain.state;
  const delegatedCount =
    typeof stateOrBrain === "string"
      ? activeSubagents
      : (stateOrBrain.active_subagents ?? stateOrBrain.activeSubagents ?? activeSubagents);
  if (state === "idle" && Math.max(0, Number(delegatedCount) || 0) > 0) {
    return { label: t("graph.brainDelegated"), className: " is-delegated" };
  }
  return {
    label: t(BRAIN_GRAPH_KEYS[state] ?? "graph.brainIdle"),
    className: BRAIN_GRAPH_CLASSES[state] ?? "",
  };
}

function statusLabel(node: CockpitNode): string {
  if (node.attention.active) return t("status.attention");
  if (node.attention.resolved) {
    if (node.attention.resolvedBy === "resumed") return t("status.resumed");
    if (node.attention.resolvedBy === "retry") return t("status.retry");
    if (node.attention.resolvedBy === "downstream") return t("status.brainFixed");
    if (node.attention.resolvedBy === "superseded") return t("status.superseded");
    if (node.attention.resolvedBy === "dismissed") return t("status.archived");
    if (node.attention.resolvedBy === "brain") return t("status.brainResolved");
    if (node.attention.resolvedBy === "batch_progressed") {
      return t("status.batchProgressed");
    }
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
  return node.status || t("common.unknown");
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  if (total >= 3600) return `${Math.floor(total / 3600)}h${String(Math.floor((total % 3600) / 60)).padStart(2, "0")}m`;
  if (total >= 60) return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
  return `${total}s`;
}

/**
 * Compact local datetime used by the per-task timestamp tooltip.
 * `YYYY-MM-DD HH:mm:ss`, local time (never UTC-shifted).
 */
export function formatTaskTimestampTitle(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return "";
  const date = new Date(epochSec * 1000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Human relative time for a task row.
 *
 * `< 60s` → just now, `< 1h` → minutes, `< 24h` → hours, otherwise a compact
 * local date/time (year omitted when it matches `nowSec`). This is a pure
 * function of its inputs so both languages can be unit-tested without a DOM.
 */
export function formatTaskTimestamp(
  epochSec: number,
  nowSec: number,
  lang: string,
): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return "";
  const now = Number.isFinite(nowSec) && nowSec > 0 ? nowSec : Date.now() / 1000;
  const zh = String(lang).toLowerCase().startsWith("zh");
  const delta = Math.max(0, now - epochSec);
  if (delta < 60) return zh ? "刚刚" : "just now";
  if (delta < 3600) {
    const minutes = Math.floor(delta / 60);
    return zh ? `${minutes}分钟前` : `${minutes}m ago`;
  }
  if (delta < 86400) {
    const hours = Math.floor(delta / 3600);
    return zh ? `${hours}小时前` : `${hours}h ago`;
  }
  const date = new Date(epochSec * 1000);
  const nowDate = new Date(now * 1000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (date.getFullYear() === nowDate.getFullYear()) {
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
}

function isSettledNode(node: CockpitNode): boolean {
  if (node.attention?.resolved === true) return true;
  const status = (node.status || "").toLowerCase();
  if (/^(completed|succeeded|success|done|cancelled|canceled|archived)$/.test(status)) return true;
  return node.tone === "pass" && !node.attention?.active;
}

function isActiveNode(node: CockpitNode): boolean {
  if (node.attention?.active === true) return false;
  const status = (node.status || "").toLowerCase();
  if (/^(running|queued|pending|starting|in_progress|verifying)$/.test(status)) return true;
  return node.tone === "run" || node.tone === "verify" || node.tone === "queued";
}

/** Exact row timestamp: settled tasks end, live tasks start. */
export function taskTimestamp(node: Pick<CockpitNode, "endedAt" | "finishedAt" | "startedAt" | "createdAt" | "status" | "tone" | "attention">): number {
  if (isSettledNode(node as CockpitNode)) {
    return node.endedAt ?? node.finishedAt ?? node.startedAt ?? node.createdAt ?? 0;
  }
  if (isActiveNode(node as CockpitNode)) {
    return node.startedAt ?? node.createdAt ?? 0;
  }
  return node.endedAt ?? node.finishedAt ?? node.startedAt ?? node.createdAt ?? 0;
}

function diffTotals(files: readonly { additions: number; deletions: number }[]): { add: number; del: number } {
  return files.reduce(
    (total, file) => ({ add: total.add + file.additions, del: total.del + file.deletions }),
    { add: 0, del: 0 },
  );
}

function attemptView(node: CockpitNode, attempts: Map<string, number>): { node: CockpitNode; index: number } {
  if (node.attempts.length <= 1) return { node, index: 0 };
  const fallback = node.attempts.length - 1;
  const index = Math.min(Math.max(0, attempts.get(node.id) ?? fallback), fallback);
  const attempt = node.attempts[index];
  if (!attempt) return { node, index: fallback };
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
      sessionId: attempt.sessionId ?? node.sessionId,
      failure_code: attempt.failure_code,
      failure_duration_sec: attempt.failure_duration_sec,
      failure_touched_files: attempt.failure_touched_files,
      failure_detail: attempt.failure_detail,
    },
    index,
  };
}

function filesMarkup(node: CockpitNode): string {
  if (node.files.length === 0) return `<div class="gi-graph-muted">${escapeHtml(t("popover.noFiles"))}</div>`;
  return `<div class="gi-graph-files">${node.files
    .map(
      (file) =>
        `<button class="gi-graph-file" type="button" data-graph-file="${escapeHtml(file.path)}" title="${escapeHtml(t("popover.openFile"))}">
          <span class="gi-graph-fpath">${escapeHtml(file.path)}</span>
          <span class="diff-add">+${file.additions}</span>
          <span class="diff-del">-${file.deletions}</span>
        </button>`,
    )
    .join("")}</div>`;
}

function attemptsMarkup(node: CockpitNode, selected: number): string {
  if (node.attempts.length <= 1) return "";
  return `<div class="gi-graph-attempts"><span>${escapeHtml(t("popover.attempts"))}</span>${node.attempts
    .map(
      (attempt, index) =>
        `<button class="gi-graph-attempt${index === selected ? " is-active" : ""}" type="button" data-graph-attempt="${index}" data-graph-attempt-job="${escapeHtml(attempt.jobId)}" title="${escapeHtml(attempt.pill || attempt.status)}">${escapeHtml(t("graph.runLabel", { n: index + 1 }))}</button>`,
    )
    .join("")}</div>`;
}

function filesToggleMarkup(node: CockpitNode, open: boolean): string {
  if (node.files.length === 0) {
    return `<div class="gi-graph-muted">${escapeHtml(t("popover.noFiles"))}</div>`;
  }
  return `<button class="gi-graph-files-toggle" type="button" data-graph-files-toggle="${escapeHtml(node.id)}" aria-expanded="${open}">
      <span>${escapeHtml(t("graph.filesToggle", { n: node.files.length }))}</span>
      <span aria-hidden="true">${open ? "▾" : "▸"}</span>
    </button>`;
}

const COPY_ICON_SVG = `<svg class="gi-graph-copy-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 5.5V3.5A1.5 1.5 0 0 0 9 2H3.5A1.5 1.5 0 0 0 2 3.5V9a1.5 1.5 0 0 0 1.5 1.5h2"/></svg>`;

function nativeExecutorLabel(vendor: string, subtitle?: string): string {
  switch (vendor.trim().toLowerCase()) {
    case "dsh":
      return "DSH";
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "agy":
      return "AGY";
    default:
      return subtitle?.trim() || vendor || "CLI";
  }
}

export { formatNativeLaunchTarget };

function isNativeOpenSupported(
  node: CockpitNode,
  state: CockpitState | null,
): boolean {
  if (typeof node.nativeOpenSupported === "boolean") {
    return node.nativeOpenSupported;
  }
  if (node.vendor.trim().toLowerCase() === "dsh") {
    if (typeof state?.capabilities?.dshTuiAvailable === "boolean") {
      return state.capabilities.dshTuiAvailable;
    }
    const dshExecutor = state?.executors?.find(
      (entry) => entry.name.trim().toLowerCase() === "dsh",
    );
    if (typeof dshExecutor?.nativeOpenSupported === "boolean") {
      return dshExecutor.nativeOpenSupported;
    }
  }
  return true;
}

function accordionActionsMarkup(
  node: CockpitNode,
  armedCancelJobId: string | null,
  busyActions: ReadonlySet<string>,
  nativeOpenSupported = true,
): string {
  if (node.id === "brain" || !node.jobId) return "";
  const actions: string[] = [];
  const running = isActiveNode(node);

  if (running) {
    const isArmed = armedCancelJobId === node.jobId;
    const isBusy = busyActions.has(`cancel:${node.jobId}`);
    const label = isBusy
      ? t("side.detail.processing")
      : isArmed
        ? t("graph.cancelConfirm")
        : t("graph.cancelTask");
    actions.push(
      `<button class="gi-btn is-danger gi-graph-cancel-btn${isArmed ? " is-armed" : ""}" type="button" data-graph-cancel="${escapeHtml(node.jobId)}"${isBusy ? " disabled" : ""}>${escapeHtml(label)}</button>`,
    );
  } else if (nativeOpenSupported && (node.sessionId ?? "").trim()) {
    const execLabel = nativeExecutorLabel(node.vendor, node.subtitle);
    const openLabel = t("graph.openInExecutor", { executor: execLabel });
    const copyLabel = t("native.copyCommand");
    const isBusy = busyActions.has(`native:${node.jobId}`);
    actions.push(
      `<span class="gi-graph-split-btn" data-graph-native-group>` +
        `<button class="gi-btn gi-graph-native-open" type="button" data-graph-open-native="${escapeHtml(node.jobId)}" title="${escapeHtml(openLabel)}"${isBusy ? " disabled" : ""}>${escapeHtml(openLabel)}</button>` +
        `<button class="gi-btn gi-graph-native-copy" type="button" data-graph-copy-command="${escapeHtml(node.jobId)}" title="${escapeHtml(copyLabel)}" aria-label="${escapeHtml(copyLabel)}"${isBusy ? " disabled" : ""}>${COPY_ICON_SVG}</button>` +
        `</span>`,
    );
  }

  if (node.attention.active) {
    const isBusy = busyActions.has(`dismiss:${node.jobId}`);
    actions.push(
      `<button class="gi-btn quiet gi-graph-dismiss-btn" type="button" data-graph-dismiss="${escapeHtml(node.jobId)}"${isBusy ? " disabled" : ""}>${escapeHtml(t("graph.dismissAlert"))}</button>`,
    );
  } else if (node.attention.resolved) {
    actions.push(`<span class="gi-graph-resolved">${escapeHtml(statusLabel(node))}</span>`);
  }

  return actions.length > 0 ? `<div class="gi-graph-actions">${actions.join("")}</div>` : "";
}

function accordionMarkup(
  node: CockpitNode,
  selectedAttempt: number,
  open: boolean,
  filesOpen: boolean,
  armedCancelJobId: string | null = null,
  busyActions: ReadonlySet<string> = new Set(),
  nativeOpenSupported = true,
): string {
  const add = diffTotals(node.files);
  const failureMarkup = node.attention.resolved
    ? resolutionNoteMarkup(node)
    : failureBannerMarkup(node, "graph");
  return `<div class="gi-graph-accordion" data-graph-accordion ${open ? "" : "hidden"}>
    ${failureMarkup}
    <p class="gi-graph-summary">${escapeHtml(node.summary || node.activity || t("popover.noSummary"))}</p>
    ${attemptsMarkup(node, selectedAttempt)}
    <div class="gi-graph-section-title">${escapeHtml(t("graph.files"))} <span class="mono">+${add.add} -${add.del}</span></div>
    ${filesToggleMarkup(node, filesOpen)}
    ${filesOpen ? filesMarkup(node) : ""}
    ${accordionActionsMarkup(node, armedCancelJobId, busyActions, nativeOpenSupported)}
  </div>`;
}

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
  private readonly body: HTMLElement;
  private readonly svg: SVGSVGElement;
  private readonly rowsHost: HTMLElement;
  private readonly empty: HTMLElement;
  private readonly open = new Set<string>();
  private readonly filesOpen = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly busyActions = new Set<string>();
  private armedCancelJobId: string | null = null;
  private armedCancelNodeId: string | null = null;
  private armedCancelTimer: ReturnType<typeof setTimeout> | undefined;
  private state: CockpitState | null = null;
  private lang = "zh";
  private assignment: GraphLaneAssignment | null = null;
  private frame = 0;
  private disposed = false;
  private resizeObserver: ResizeObserver | null = null;
  private readonly onRowsClick = (event: Event): void => {
    void this.onClick(event);
  };
  private readonly onRootKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Escape") return;
    if (this.armedCancelJobId) {
      this.disarmCancel();
      return;
    }
    for (const row of this.rowsHost.querySelectorAll<HTMLElement>("[data-graph-row].is-open")) {
      if (row.dataset.graphRow) {
        this.open.delete(row.dataset.graphRow);
        this.syncOpenState(row.dataset.graphRow);
      }
    }
  };

  constructor(root: HTMLElement, options: GitGraphViewOptions = {}) {
    this.root = root;
    this.adapter = options.adapter;
    this.onNotify = options.onNotify;
    root.classList.add("gi-git-graph");
    root.innerHTML = `
      <div class="gi-graph-body" data-graph-body>
        <svg class="gi-graph-svg" data-graph-svg aria-hidden="true"></svg>
        <div class="gi-graph-rows" data-graph-rows></div>
      </div>
      <div class="gi-graph-empty" data-graph-empty hidden>${escapeHtml(t("graph.empty"))}</div>`;
    this.body = root.querySelector<HTMLElement>("[data-graph-body]")!;
    this.svg = root.querySelector<SVGSVGElement>("[data-graph-svg]")!;
    this.rowsHost = root.querySelector<HTMLElement>("[data-graph-rows]")!;
    this.empty = root.querySelector<HTMLElement>("[data-graph-empty]")!;
    this.rowsHost.addEventListener("click", this.onRowsClick);
    this.root.addEventListener("keydown", this.onRootKeyDown);
    if (typeof ResizeObserver === "function") {
      this.resizeObserver = new ResizeObserver(() => this.scheduleDraw());
      this.resizeObserver.observe(this.rowsHost);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearCancelTimer();
    if (this.frame !== 0) {
      window.cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.rowsHost.removeEventListener("click", this.onRowsClick);
    this.root.removeEventListener("keydown", this.onRootKeyDown);
  }

  /** Drop row/attempt selections when the displayed session changes. */
  resetTransient(): void {
    this.open.clear();
    this.filesOpen.clear();
    this.attempts.clear();
    this.busyActions.clear();
    this.clearCancelTimer();
    this.armedCancelJobId = null;
    this.armedCancelNodeId = null;
  }

  private clearCancelTimer(): void {
    if (this.armedCancelTimer !== undefined) {
      clearTimeout(this.armedCancelTimer);
      this.armedCancelTimer = undefined;
    }
  }

  private disarmCancel(rerender = true): void {
    const prevNode = this.armedCancelNodeId;
    this.clearCancelTimer();
    this.armedCancelJobId = null;
    this.armedCancelNodeId = null;
    if (rerender && prevNode) this.rerenderRow(prevNode);
  }

  update(state: CockpitState): void {
    if (this.disposed) return;
    this.state = state;
    this.lang = getLanguage();
    const nodes = state.nodes;
    this.assignment = assignGraphLanes(nodes, state.edges);
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const ordered = (this.assignment?.nodes ?? [])
      .map((node) => byId.get(node.id))
      .filter((node): node is CockpitNode => Boolean(node));
    const orderedNodes = ordered.length > 0 ? ordered : nodes;
    this.empty.hidden = nodes.length > 0;
    this.empty.textContent = t("graph.empty");
    this.body.hidden = nodes.length === 0;
    this.rowsHost.innerHTML = orderedNodes
      .map((node) =>
        this.renderRow(
          node,
          this.assignment?.byId.get(node.id)?.lane ?? 0,
          state.brain.state,
          state.brain.active_subagents,
        ),
      )
      .join("");
    // Re-apply open accordions after every poll.
    for (const id of this.open) this.syncOpenState(id);
    this.scheduleDraw();
  }

  private renderRow(
    node: CockpitNode,
    lane: number,
    brainState: CockpitBrainState,
    activeSubagents = 0,
  ): string {
    const isOpen = this.open.has(node.id);
    const view = attemptView(node, this.attempts);
    const shown = view.node;
    const add = diffTotals(shown.files);
    const marker = this.assignment?.byId.get(node.id);
    const isBrain = node.id === "brain";
    const timestamp = taskTimestamp(shown);
    const timestampLabel = timestamp > 0
      ? formatTaskTimestamp(timestamp, Date.now() / 1000, this.lang)
      : "";
    const timestampTitle = timestamp > 0 ? formatTaskTimestampTitle(timestamp) : "";
    // The trunk is the Brain, not a task: never surface a red/amber attention
    // badge there. Mirror the same top-level brain state that drives the Orb.
    const brainStatus = isBrain ? brainGraphStatus(brainState, activeSubagents) : null;
    const status = brainStatus?.label ?? statusLabel(shown);
    const statusClasses = brainStatus
      ? `gi-graph-status is-brain${brainStatus.className}`
      : `gi-graph-status ${node.attention.resolved ? "is-resolved" : `is-${shown.tone}`}${node.attention.active ? " is-alert" : ""}`;
    const rowClasses = [
      "gi-graph-row",
      isOpen ? "is-open" : "",
      isBrain ? "is-brain" : "",
      marker?.active ? "is-active" : "",
      marker?.alert && !isBrain ? "is-alert" : "",
      marker?.resolvedFailure ? "is-resolved-failure" : "",
      marker?.settled ? "is-settled" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const execLabel = isBrain
      ? node.subtitle || modelDisplayName(shown.provider)
      : node.subtitle || nativeExecutorLabel(shown.vendor, node.subtitle) || modelDisplayName(shown.provider);
    const resolvedModel = !isBrain ? (shown.model || "").trim() : "";
    const engineTitle = resolvedModel
      ? `${execLabel} · ${resolvedModel}`
      : modelDisplayName(shown.provider) || execLabel;
    const engineContent = resolvedModel
      ? `<span class="gi-graph-engine-exec">${escapeHtml(execLabel)}</span><span class="gi-graph-engine-sep" aria-hidden="true"> · </span><span class="gi-graph-engine-model mono" data-graph-model>${escapeHtml(resolvedModel)}</span>`
      : escapeHtml(execLabel);
    return `<div class="${rowClasses}" data-graph-row="${escapeHtml(node.id)}" data-graph-lane="${lane}" style="--graph-lane:${lane}">
      <button class="gi-graph-row-head" type="button" data-graph-row-head data-graph-toggle="${escapeHtml(node.id)}" aria-expanded="${isOpen}">
        <span class="gi-graph-title" title="${escapeHtml(node.title)}">${escapeHtml(isBrain ? t("graph.trunk") : node.title)}</span>
        <span class="gi-graph-chevron" aria-hidden="true">${isOpen ? "▴" : "▾"}</span>
        <span class="gi-graph-meta">
          <span class="gi-graph-engine" data-provider="${escapeHtml(shown.provider)}" title="${escapeHtml(engineTitle)}">${engineContent}</span>
          <span class="${statusClasses}">${escapeHtml(status)}</span>
          <span class="gi-graph-elapsed mono">${formatDuration(shown.elapsedSec)}</span>
          ${timestampLabel ? `<span class="gi-graph-time mono" title="${escapeHtml(timestampTitle)}">${escapeHtml(timestampLabel)}</span>` : ""}
          <span class="gi-graph-diff mono">+${add.add} <em>-${add.del}</em></span>
          ${node.attemptCount > 1 ? `<span class="gi-graph-retry mono" title="${escapeHtml(t("graph.runsTitle", { n: node.attemptCount }))}">${escapeHtml(t("graph.runs", { n: node.attemptCount }))}</span>` : ""}
        </span>
      </button>
      ${accordionMarkup(shown, view.index, isOpen, this.filesOpen.has(node.id), this.armedCancelJobId, this.busyActions, isNativeOpenSupported(shown, this.state))}
    </div>`;
  }

  /** Open one task row, highlight it briefly, and scroll it into view. */
  revealTask(id: string): void {
    if (this.disposed) return;
    this.open.add(id);
    this.syncOpenState(id);
    const row = this.rowsHost.querySelector<HTMLElement>(
      `[data-graph-row="${CSS.escape(id)}"]`,
    );
    if (!row) return;
    row.classList.add("is-revealed");
    window.setTimeout(() => row.classList.remove("is-revealed"), 1600);
    this.scheduleDraw();
    row.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  private syncOpenState(id: string): void {
    const row = this.rowsHost.querySelector<HTMLElement>(`[data-graph-row="${CSS.escape(id)}"]`);
    if (!row) return;
    const open = this.open.has(id);
    row.classList.toggle("is-open", open);
    const button = row.querySelector<HTMLElement>("[data-graph-toggle]");
    if (button) button.setAttribute("aria-expanded", String(open));
    const accordion = row.querySelector<HTMLElement>("[data-graph-accordion]");
    if (accordion) accordion.hidden = !open;
    const chevron = row.querySelector<HTMLElement>(".gi-graph-chevron");
    if (chevron) chevron.textContent = open ? "▴" : "▾";
    this.scheduleDraw();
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
      graphSvgHeightWithMerges(metrics, assignment),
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
        parts.push(`<circle class="gi-lane-pulse" cx="${x}" cy="${y.toFixed(1)}" r="${r + 3.5}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></circle>`);
      }
      if (node.alert) {
        parts.push(`<circle class="gi-lane-alert-ring" cx="${x}" cy="${y.toFixed(1)}" r="${r + 3}" style="--lane-color:${laneColor(node.lane, node.colorIndex, node.color)}"></circle>`);
      }
    }

    this.svg.innerHTML = parts.join("");
  }

  private async onClick(event: Event): Promise<void> {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const toggle = target.closest<HTMLElement>("[data-graph-toggle]");
    if (toggle?.dataset.graphToggle) {
      event.preventDefault();
      const id = toggle.dataset.graphToggle;
      const next = toggleAccordion(this.open, id);
      this.open.clear();
      for (const value of next) this.open.add(value);
      this.syncOpenState(id);
      return;
    }
    const filesToggle = target.closest<HTMLElement>("[data-graph-files-toggle]");
    if (filesToggle?.dataset.graphFilesToggle) {
      event.preventDefault();
      const id = filesToggle.dataset.graphFilesToggle;
      if (this.filesOpen.has(id)) this.filesOpen.delete(id);
      else this.filesOpen.add(id);
      this.open.add(id);
      this.rerenderRow(id);
      return;
    }
    const attempt = target.closest<HTMLElement>("[data-graph-attempt]");
    if (attempt?.dataset.graphAttempt !== undefined) {
      const row = attempt.closest<HTMLElement>("[data-graph-row]");
      const id = row?.dataset.graphRow;
      const index = Number(attempt.dataset.graphAttempt);
      if (id && Number.isFinite(index)) {
        this.attempts.set(id, index);
        this.open.add(id);
        this.rerenderRow(id);
      }
      return;
    }
    const file = target.closest<HTMLElement>("[data-graph-file]");
    if (file?.dataset.graphFile) {
      const row = file.closest<HTMLElement>("[data-graph-row]");
      const node = row?.dataset.graphRow
        ? this.state?.nodes.find((candidate) => candidate.id === row.dataset.graphRow)
        : null;
      const cwd =
        node?.effectiveCwd ||
        node?.projectRoot ||
        this.state?.context.activeProjectRoot ||
        this.state?.projectRoot ||
        null;
      try {
        if (this.adapter?.openFile) await this.adapter.openFile(file.dataset.graphFile, cwd);
        else if (this.adapter?.openFileDiff) await this.adapter.openFileDiff(file.dataset.graphFile);
      } catch {
        /* host may not expose an auxiliary pane */
      }
      return;
    }
    const reveal = target.closest<HTMLElement>("[data-graph-reveal]");
    if (reveal?.dataset.graphReveal) {
      event.preventDefault();
      this.revealTask(reveal.dataset.graphReveal);
      return;
    }
    const cancel = target.closest<HTMLElement>("[data-graph-cancel]");
    if (cancel?.dataset.graphCancel) {
      event.preventDefault();
      const jobId = cancel.dataset.graphCancel;
      const rowId = cancel.closest<HTMLElement>("[data-graph-row]")?.dataset.graphRow ?? null;
      const busyKey = `cancel:${jobId}`;
      if (this.busyActions.has(busyKey)) return;
      if (this.armedCancelJobId !== jobId) {
        this.disarmCancel(this.armedCancelNodeId !== rowId);
        this.armedCancelJobId = jobId;
        this.armedCancelNodeId = rowId;
        this.armedCancelTimer = setTimeout(() => {
          if (this.armedCancelJobId === jobId) this.disarmCancel();
        }, 4500);
        if (rowId) this.rerenderRow(rowId);
        return;
      }
      this.disarmCancel(false);
      if (!this.adapter?.cancelJob) {
        if (rowId) this.rerenderRow(rowId);
        return;
      }
      this.busyActions.add(busyKey);
      if (rowId) this.rerenderRow(rowId);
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
        if (rowId) this.rerenderRow(rowId);
      }
      return;
    }
    if (this.armedCancelJobId) {
      this.disarmCancel();
    }
    const openNative = target.closest<HTMLElement>("[data-graph-open-native]");
    if (openNative?.dataset.graphOpenNative && this.adapter?.openTaskNative) {
      event.preventDefault();
      const jobId = openNative.dataset.graphOpenNative;
      const rowId = openNative.closest<HTMLElement>("[data-graph-row]")?.dataset.graphRow ?? null;
      const busyKey = `native:${jobId}`;
      if (this.busyActions.has(busyKey)) return;
      this.busyActions.add(busyKey);
      if (rowId) this.rerenderRow(rowId);
      try {
        await this.adapter.openTaskNative(jobId, "open");
      } catch {
        this.onNotify?.(t("toast.nativeOpenFailed"));
      } finally {
        this.busyActions.delete(busyKey);
        if (rowId) this.rerenderRow(rowId);
      }
      return;
    }
    const copyCmd = target.closest<HTMLElement>("[data-graph-copy-command]");
    if (copyCmd?.dataset.graphCopyCommand && this.adapter?.openTaskNative) {
      event.preventDefault();
      const jobId = copyCmd.dataset.graphCopyCommand;
      const rowId = copyCmd.closest<HTMLElement>("[data-graph-row]")?.dataset.graphRow ?? null;
      const busyKey = `native:${jobId}`;
      if (this.busyActions.has(busyKey)) return;
      this.busyActions.add(busyKey);
      if (rowId) this.rerenderRow(rowId);
      try {
        await this.adapter.openTaskNative(jobId, "command");
      } catch {
        this.onNotify?.(t("toast.nativeOpenFailed"));
      } finally {
        this.busyActions.delete(busyKey);
        if (rowId) this.rerenderRow(rowId);
      }
      return;
    }
    const dismiss = target.closest<HTMLElement>("[data-graph-dismiss]");
    if (dismiss?.dataset.graphDismiss && this.adapter?.dismissAttention) {
      const jobId = dismiss.dataset.graphDismiss;
      const rowId = dismiss.closest<HTMLElement>("[data-graph-row]")?.dataset.graphRow ?? null;
      const busyKey = `dismiss:${jobId}`;
      if (this.busyActions.has(busyKey)) return;
      this.busyActions.add(busyKey);
      dismiss.setAttribute("disabled", "");
      try {
        await this.adapter.dismissAttention(jobId);
        this.onNotify?.(t("popover.attentionResolved"));
      } catch {
        dismiss.removeAttribute("disabled");
      } finally {
        this.busyActions.delete(busyKey);
        if (rowId) this.rerenderRow(rowId);
      }
    }
  }

  private rerenderRow(id: string): void {
    this.lang = getLanguage();
    const node = this.state?.nodes.find((candidate) => candidate.id === id);
    const row = this.rowsHost.querySelector<HTMLElement>(`[data-graph-row="${CSS.escape(id)}"]`);
    if (!node || !row) return;
    const lane = this.assignment?.byId.get(id)?.lane ?? 0;
    const wrapper = document.createElement("div");
    wrapper.innerHTML = this.renderRow(
      node,
      lane,
      this.state?.brain.state ?? "idle",
      this.state?.brain.active_subagents ?? 0,
    );
    const next = wrapper.firstElementChild;
    if (next) {
      row.replaceWith(next);
      this.syncOpenState(id);
    }
  }
}

export type { CockpitAttempt };
