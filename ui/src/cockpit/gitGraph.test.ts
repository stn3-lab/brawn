import { test } from "vitest";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  CockpitEdge,
  CockpitNode,
} from "./cockpitContract";
import {
  assignGraphLanes,
  crossLaneDependencyPath,
  fanInCurve,
  forkCurve,
  graphRowCenterY,
  graphSvgHeightWithMerges,
  laneSegments,
  mergeCurve,
  mergeTargetY,
  rootForkFromY,
  type GraphRowMetrics,
  bezierPath,
  branchColor,
  GRAPH_BRANCH_COLORS,
  laneX,
  reduceTransitiveDependencies,
  graphSvgHeight,
} from "./gitGraph";
import {
  buildEdgePaths,
  formatTaskTimestamp,
  formatTaskTimestampTitle,
  taskTimestamp,
} from "./gitGraphView";
import * as os from "node:os";
import { buildCockpitState } from "../../../src/cockpit/cockpit_bridge";
import { ContextMonitor } from "../../../src/cockpit/context_monitor";
import * as jobs from "../../../src/jobs/jobs";
import { normalizeConversationId } from "../../../src/shared/conversation_id";
import {
  EN,
  ZH,
} from "../i18n";
import {
  applySessionResponse,
  conversationRequestId,
  hostConversationIdFromContext,
  shouldHydrateCachedSession,
} from "./sessionState";
import { CockpitController, emptyState } from "./cockpitView";
import { installMiniDom } from "../../../tests/helpers/miniDom";

type Dict = Record<string, any>;

(() => {
// Execution Graph flow contract:
// - Tasks are newest-at-top (Row 0); Main session is the very bottom row and
//   children always sit above every dependency parent.
// - Fork/merge/fan-in S-curves all flow upward (bottom → top), monotonic and
//   with vertical tangents.
// - The inline graph is expanded by default.
// - Per-task relative/absolute timestamps are pure and bilingual.



function node(
  id: string,
  start: number,
  overrides: Partial<CockpitNode> = {},
): CockpitNode {
  return {
    id,
    title: id,
    subtitle: "",
    vendor: "dsh",
    provider: "deepseek",
    model: "",
    orbState: "completed",
    tone: "pass",
    pill: "done",
    col: 1,
    row: 0,
    jobId: id,
    status: "completed",
    diffStat: "",
    elapsedSec: 5,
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
    attention: { active: false, resolved: false } as CockpitNode["attention"],
    dependsOn: [],
    createdAt: start,
    startedAt: start,
    finishedAt: start + 5,
    endedAt: start + 5,
    batchId: "batch",
    ...overrides,
  } as CockpitNode;
}

function edge(from: string, to: string): CockpitEdge {
  return { from, to, tone: "pass" };
}

function curveNumbers(d: string): number[] {
  return (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
}

function sampleMonotonic(
  fromY: number,
  c1y: number,
  c2y: number,
  toY: number,
  upward: boolean,
): void {
  let previous = fromY;
  for (let step = 0; step <= 24; step += 1) {
    const t = step / 24;
    const one = 1 - t;
    const y =
      one ** 3 * fromY +
      3 * one ** 2 * t * c1y +
      3 * one * t ** 2 * c2y +
      t ** 3 * toY;
    if (upward) {
      assert.ok(y <= previous + 1e-9, "curve never hooks back downward");
    } else {
      assert.ok(y + 1e-9 >= previous, "curve never hooks back upward");
    }
    previous = y;
  }
}

test("Execution Graph stays expanded across session switches", () => {
  const dom = installMiniDom();
  const originalAppendChild = Object.getOwnPropertyDescriptor(
    dom.document.documentElement.constructor.prototype,
    "appendChild",
  );
  Object.defineProperty(
    dom.document.documentElement.constructor.prototype,
    "appendChild",
    {
      configurable: true,
      value(this: { append: (child: unknown) => void }, child: unknown): void {
        this.append(child);
      },
    },
  );
  const documentWithListeners = dom.document as unknown as {
    addEventListener?: (type: string, listener: unknown) => void;
    removeEventListener?: (type: string, listener: unknown) => void;
  };
  documentWithListeners.addEventListener = () => undefined;
  documentWithListeners.removeEventListener = () => undefined;
  const canvasProto = dom.document.createElement("canvas").constructor
    .prototype as { getContext?: (id: string) => null };
  canvasProto.getContext = () => null;
  const windowWithListeners = globalThis.window as unknown as {
    addEventListener?: (type: string, listener: unknown) => void;
    removeEventListener?: (type: string, listener: unknown) => void;
    getComputedStyle?: () => { borderWidth: string };
    innerWidth?: number;
    requestAnimationFrame?: (callback: () => void) => number;
    cancelAnimationFrame?: (id: number) => void;
  };
  windowWithListeners.addEventListener = () => undefined;
  windowWithListeners.removeEventListener = () => undefined;
  windowWithListeners.getComputedStyle = () => ({ borderWidth: "0px" });
  windowWithListeners.innerWidth = 440;
  windowWithListeners.requestAnimationFrame = () => 1;
  windowWithListeners.cancelAnimationFrame = () => undefined;
  const elementProto = dom.document.documentElement.constructor.prototype as {
    getBoundingClientRect?: () => {
      top: number;
      left: number;
      right: number;
      bottom: number;
      width: number;
      height: number;
    };
    style?: {
      setProperty(name: string, value: string): void;
      getPropertyValue(name: string): string;
      removeProperty(name: string): string;
    };
  };
  elementProto.getBoundingClientRect = () => ({
    top: 0,
    left: 0,
    right: 440,
    bottom: 40,
    width: 440,
    height: 40,
  });
  const styleValues = new Map<string, string>();
  elementProto.style = {
    setProperty(name, value) {
      styleValues.set(name, value);
    },
    getPropertyValue(name) {
      return styleValues.get(name) ?? "";
    },
    removeProperty(name) {
      const previous = styleValues.get(name) ?? "";
      styleValues.delete(name);
      return previous;
    },
  };
  try {
    const root = dom.document.createElement("div");
    dom.document.body.append(root);
    const view = new CockpitController(root as unknown as HTMLElement, {
      mode: "embedded",
      manualPolling: true,
      adapter: {
        fetchState: async () => emptyState(),
      } as never,
    });
    try {
      const toggle = root.querySelector(
        "[data-graph-accordion-toggle]",
      ) as unknown as { getAttribute(name: string): string | null };
      const graphHost = root.querySelector(
        "[data-page-graph]",
      ) as unknown as { hidden: boolean };
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.equal(graphHost.hidden, false);
      assert.equal(view.getView(), "graph");

      view.setGraphOpen(false);
      assert.equal(toggle.getAttribute("aria-expanded"), "false");
      assert.equal(graphHost.hidden, true);
      assert.equal(view.getView(), "star");

      view.update({
        ...emptyState(),
        session: { ...emptyState().session, conversationId: "session-a" },
      });
      view.setGraphOpen(false);
      assert.equal(view.getView(), "star");

      view.update({
        ...emptyState(),
        session: { ...emptyState().session, conversationId: "session-b" },
      });
      assert.equal(view.getView(), "graph");
      assert.equal(toggle.getAttribute("aria-expanded"), "true");
      assert.equal(graphHost.hidden, false);
    } finally {
      view.dispose();
    }
  } finally {
    delete windowWithListeners.requestAnimationFrame;
    delete windowWithListeners.cancelAnimationFrame;
    delete windowWithListeners.getComputedStyle;
    delete windowWithListeners.innerWidth;
    styleValues.clear();
    delete elementProto.style;
    delete elementProto.getBoundingClientRect;
    delete windowWithListeners.addEventListener;
    delete windowWithListeners.removeEventListener;
    delete canvasProto.getContext;
    delete documentWithListeners.addEventListener;
    delete documentWithListeners.removeEventListener;
    if (originalAppendChild) {
      Object.defineProperty(
        dom.document.documentElement.constructor.prototype,
        "appendChild",
        originalAppendChild,
      );
    } else {
      delete (dom.document.documentElement.constructor.prototype as {
        appendChild?: unknown;
      }).appendChild;
    }
    dom.restore();
  }
});

test("Main session is the very bottom row and task rows are newest-at-top", () => {
  const brain = node("brain", 0, {
    status: "idle",
    tone: "queued",
    orbState: "queued",
  });
  const old = node("old", 10);
  const middle = node("middle", 50);
  const newest = node("newest", 100);
  const assignment = assignGraphLanes([brain, old, middle, newest], []);
  assert.deepEqual(
    assignment.nodes.map((entry) => entry.id),
    ["newest", "middle", "old", "brain"],
    "rows render newest → oldest → Main session",
  );
  assert.equal(assignment.byId.get("newest")?.row, 0);
  assert.equal(assignment.byId.get("brain")?.row, 3, "brain is the final row");
  assert.equal(
    assignment.byId.get("brain")?.row,
    assignment.nodes.length - 1,
    "Main session is at rows.length - 1",
  );
});

test("a child always renders above its dependency parent", () => {
  const brain = node("brain", 0, {
    status: "idle",
    tone: "queued",
    orbState: "queued",
  });
  const parent = node("parent", 10);
  const child = node("child", 20, { dependsOn: ["parent"] });
  const independent = node("independent", 30);
  const assignment = assignGraphLanes(
    [brain, parent, child, independent],
    [edge("parent", "child")],
  );
  const rows = assignment.nodes.map((entry) => entry.id);
  assert.equal(rows[rows.length - 1], "brain", "Main session sits at the bottom");
  assert.ok(rows.indexOf("child") < rows.indexOf("parent"));
  // Newest independent work still sits above older rows.
  assert.ok(rows.indexOf("independent") < rows.indexOf("child"));
});

test("fork curves rise bottom→top with vertical tangents and zero U-sag", () => {
  const brain = node("brain", 0, {
    status: "idle",
    tone: "queued",
    orbState: "queued",
  });
  const root = node("root", 100);
  const assignment = assignGraphLanes([brain, root], []);
  // Brain is the bottom row; the single task is Row 0 above it.
  const rows: GraphRowMetrics[] = [
    { id: "root", top: 0, height: 40 },
    { id: "brain", top: 40, height: 40 },
  ];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const curve = forkCurve(assignment.byId.get("root")!, rowById)!;
  assert.ok(curve);
  assert.ok(curve.fromY > curve.toY, "fork leaves the trunk below the node");
  assert.equal(curve.toY, graphRowCenterY(rows[0]!));
  // The oldest task forks from the Main-session dot or just above it.
  const brainY = graphRowCenterY(rows[1]!);
  assert.equal(curve.fromY, Math.min(brainY, curve.toY + 22));
  assert.ok(curve.fromY <= brainY, "fork never dangles below Main session");
  assert.ok(curve.fromY > curve.toY, "fork still curves strictly upward");
  const [fx, fy, c1x, c1y, c2x, c2y, tx, ty] = curveNumbers(curve.d);
  assert.equal(fx, curve.fromX);
  assert.equal(fy, curve.fromY);
  assert.equal(c1x, curve.fromX, "vertical tangent at the trunk");
  assert.equal(c2x, curve.toX, "vertical tangent at the node");
  assert.equal(tx, curve.toX);
  assert.equal(ty, curve.toY);
  const mid = (curve.fromY + curve.toY) / 2;
  assert.equal(c1y, mid);
  assert.equal(c2y, mid);
  for (const y of [c1y, c2y]) {
    assert.ok(y >= curve.toY && y <= curve.fromY, "control points stay inside [toY, fromY]");
  }
  sampleMonotonic(curve.fromY, c1y, c2y, curve.toY, true);
});

test("settled merge curves rise from the newest task into the trunk", () => {
  const brain = node("brain", 0, {
    status: "idle",
    tone: "queued",
    orbState: "queued",
  });
  const leaf = node("leaf", 100);
  const assignment = assignGraphLanes([brain, leaf], []);
  const rows: GraphRowMetrics[] = [
    { id: "leaf", top: 0, height: 40 },
    { id: "brain", top: 40, height: 40 },
  ];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const merge = assignment.links.find((link) => link.kind === "merge");
  assert.ok(merge);
  const curve = mergeCurve(merge!, rowById)!;
  assert.ok(curve.fromY > curve.toY, "merge is strictly upward");
  assert.ok(curve.toY >= 0, "never clipped above the SVG top");
  assert.ok(curve.toY < curve.fromY, "target is above the source dot");
  assert.equal(curve.toY, Math.max(6, curve.fromY - 22));
  const numbers = curveNumbers(curve.d);
  assert.equal(numbers[3], (curve.fromY + curve.toY) / 2);
  assert.equal(numbers[5], (curve.fromY + curve.toY) / 2);
  sampleMonotonic(curve.fromY, numbers[3]!, numbers[5]!, curve.toY, true);
});

test("multi-parent fan-in curves rise into the newer child with distinct lanes/colors", () => {
  const brain = node("brain", 0, {
    status: "idle",
    tone: "queued",
    orbState: "queued",
  });
  const a = node("a", 10);
  const b = node("b", 20);
  const join = node("join", 30, { dependsOn: ["a", "b"] });
  const tail = node("tail", 40, { dependsOn: ["join"] });
  const assignment = assignGraphLanes(
    [brain, a, b, join, tail],
    [edge("a", "join"), edge("b", "join"), edge("join", "tail")],
  );
  const joinNode = assignment.byId.get("join")!;
  assert.equal(joinNode.fanIn, true);
  assert.ok(![assignment.byId.get("a")!.lane, assignment.byId.get("b")!.lane].includes(joinNode.lane));
  const rows: GraphRowMetrics[] = assignment.nodes.map((entry, index) => ({
    id: entry.id,
    top: index * 40,
    height: 40,
  }));
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const incoming = assignment.links.filter(
    (link) => link.to === "join" && link.kind !== "merge",
  );
  assert.equal(incoming.length, 2);
  for (const link of incoming) {
    const curve = fanInCurve(link, rowById)!;
    assert.ok(curve, `missing fan-in curve from ${link.from}`);
    assert.ok(curve.fromY > curve.toY, "fan-in flows upward into the newer child");
    assert.equal(curve.toY, graphRowCenterY(rowById.get("join")!));
    assert.equal(
      curve.d,
      crossLaneDependencyPath(
        curve.fromX,
        curve.fromY,
        curve.toX,
        curve.toY,
        link.fromRow,
        link.toRow,
      ),
      "the view and the pure curve helper share one route formula",
    );
    if (Math.abs(link.toRow - link.fromRow) >= 2) {
      // Multi-row: vertical rail on the parent lane, then a short elbow. The
      // final bezier is the last 6 numbers and stays strictly monotonic.
      const rail = /^M[\d.]+,([\d.]+) L[\d.]+,([\d.]+) C/.exec(curve.d);
      assert.ok(rail, "multi-row fan-in uses rail-and-elbow routing");
      const railEnd = Number(rail![2]);
      assert.equal(Number(rail![1]), curve.fromY);
      assert.ok(railEnd > curve.toY && railEnd < curve.fromY);
      const numbers = curveNumbers(curve.d);
      const [c1x, c1y, c2x, c2y, tx, ty] = numbers.slice(-6);
      assert.equal(c1x, curve.fromX, "vertical tangent leaves the rail");
      assert.equal(c2x, curve.toX, "vertical tangent lands on the join dot");
      assert.equal(tx, curve.toX);
      assert.equal(ty, curve.toY);
      sampleMonotonic(railEnd, c1y!, c2y!, curve.toY, true);
    } else {
      const numbers = curveNumbers(curve.d);
      assert.equal(numbers[3], (curve.fromY + curve.toY) / 2);
      assert.equal(numbers[5], (curve.fromY + curve.toY) / 2);
      sampleMonotonic(curve.fromY, numbers[3]!, numbers[5]!, curve.toY, true);
    }
  }
});

test("edge rendering never emits a duplicate line and covers bottom fork overshoot", () => {
  const brain = node("brain", 0, {
    status: "idle",
    tone: "queued",
    orbState: "queued",
  });
  const a = node("a", 10);
  const b = node("b", 20);
  const join = node("join", 30, { dependsOn: ["a", "b"] });
  const tail = node("tail", 40, { dependsOn: ["join"] });
  const assignment = assignGraphLanes(
    [brain, a, b, join, tail],
    [edge("a", "join"), edge("b", "join"), edge("join", "tail")],
  );
  const rows: GraphRowMetrics[] = assignment.nodes.map((entry, index) => ({
    id: entry.id,
    top: index * 40,
    height: 40,
  }));
  const laneColor = (lane: number): string => (lane === 0 ? "#60a5fa" : "#38bdf8");
  const parts = buildEdgePaths(assignment, rows, laneColor);
  const paths = parts
    .filter((part) => part.startsWith("<path"))
    .map((part) => /d="([^"]+)"/.exec(part)?.[1] ?? "");
  assert.equal(new Set(paths).size, paths.length, "no duplicate path geometry");

  // Logical dependency edges are deduped as well (merge stubs are anchored on
  // their own node, so they are intentionally `from === to`).
  const logical = assignment.links
    .filter((link) => link.kind !== "merge")
    .map((link) => `${link.from}\u0000${link.to}`);
  assert.equal(new Set(logical).size, logical.length);

  const rowById = new Map(rows.map((row) => [row.id, row]));
  const height = graphSvgHeightWithMerges(rows, assignment);
  const lastRow = rows[rows.length - 1]!;
  assert.equal(
    height,
    lastRow.top + lastRow.height,
    "exact row stack height: no wasted space below the Main session",
  );
  for (const entry of assignment.nodes) {
    const curve = forkCurve(entry, rowById);
    if (curve) {
      assert.ok(curve.fromY <= height, "forks stay inside the canvas");
    }
  }
  for (const link of assignment.links) {
    if (link.kind !== "merge") continue;
    const curve = mergeCurve(link, rowById);
    if (curve) {
      assert.ok(curve.toY >= 0, "merge landings are never clipped");
      assert.ok(curve.toY < curve.fromY);
    }
  }
});

test("formatTaskTimestamp is bilingual and switches to a compact local date", () => {
  const now = 1_700_000_000;
  assert.equal(formatTaskTimestamp(now - 30, now, "zh"), "刚刚");
  assert.equal(formatTaskTimestamp(now - 30, now, "en"), "just now");
  assert.equal(formatTaskTimestamp(now - 5 * 60, now, "zh"), "5分钟前");
  assert.equal(formatTaskTimestamp(now - 5 * 60, now, "en"), "5m ago");
  assert.equal(formatTaskTimestamp(now - 59 * 60, now, "en"), "59m ago");
  assert.equal(formatTaskTimestamp(now - 3 * 3600, now, "zh"), "3小时前");
  assert.equal(formatTaskTimestamp(now - 3 * 3600, now, "en"), "3h ago");

  const sameYear = new Date(2024, 0, 15, 9, 5, 0);
  const sameYearNow = new Date(2024, 5, 1, 12, 0, 0);
  assert.equal(
    formatTaskTimestamp(sameYear.getTime() / 1000, sameYearNow.getTime() / 1000, "zh"),
    "01-15 09:05",
  );
  assert.equal(
    formatTaskTimestamp(sameYear.getTime() / 1000, sameYearNow.getTime() / 1000, "en"),
    "01-15 09:05",
  );
  assert.equal(formatTaskTimestampTitle(sameYear.getTime() / 1000), "2024-01-15 09:05:00");

  const previousYear = new Date(2023, 11, 31, 23, 59, 0);
  const newYear = new Date(2024, 0, 2, 0, 1, 0);
  assert.equal(
    formatTaskTimestamp(previousYear.getTime() / 1000, newYear.getTime() / 1000, "en"),
    "2023-12-31 23:59",
  );
  assert.equal(formatTaskTimestamp(0, now, "en"), "");
});

test("taskTimestamp prefers ended_at for settled work and started_at while live", () => {
  const settled = node("settled", 100, {
    startedAt: 110,
    endedAt: 140,
    finishedAt: 130,
  });
  assert.equal(taskTimestamp(settled), 140);
  const live = node("live", 100, {
    status: "running",
    tone: "run",
    startedAt: 120,
    endedAt: 999,
    finishedAt: 999,
  });
  assert.equal(taskTimestamp(live), 120);
});

/* ------------------------------------------------------------------ *
 * Main session at the VERY BOTTOM (oldest origin root)
 *
 * Newest-at-top flow means the trunk dot is the final row and every task
 * grows upward from it. These regressions pin the exact row indices and the
 * clamp rules that keep the graph from dangling/clipping.
 * ------------------------------------------------------------------ */

test("Main session is the bottom row (rowIndex === taskCount) and tasks grow upward", () => {
  const brain = node("brain", 0, {
    status: "idle",
    tone: "queued",
    orbState: "queued",
  });
  // root → a → b, plus a newer independent task; all completed.
  const root = node("root", 10);
  const a = node("a", 20, { dependsOn: ["root"] });
  const b = node("b", 30, { dependsOn: ["a"] });
  const newest = node("newest", 40);
  const assignment = assignGraphLanes(
    [brain, root, a, b, newest],
    [edge("root", "a"), edge("a", "b")],
  );
  const taskCount = assignment.nodes.length - 1;
  const brainNode = assignment.byId.get("brain")!;
  assert.equal(taskCount, 4);
  assert.equal(brainNode.row, taskCount, "Main session rowIndex === taskCount");
  assert.equal(
    assignment.nodes[assignment.nodes.length - 1]?.id,
    "brain",
    "DOM row order ends with the Main session",
  );
  assert.equal(assignment.byId.get("newest")?.row, 0, "newest task is Row 0");
  // Children always sit above (smaller row index than) their parents.
  assert.ok(assignment.byId.get("a")!.row < assignment.byId.get("root")!.row);
  assert.ok(assignment.byId.get("b")!.row < assignment.byId.get("a")!.row);
  // Every task row is strictly above the brain row.
  for (const entry of assignment.nodes) {
    if (entry.id === "brain") continue;
    assert.ok(entry.row < brainNode.row);
  }

  // Rendered metrics: Main session is the last measured row.
  const rows: GraphRowMetrics[] = assignment.nodes.map((entry, index) => ({
    id: entry.id,
    top: index * 40,
    height: 40,
  }));
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const brainRow = rowById.get("brain")!;
  const brainY = graphRowCenterY(brainRow);
  assert.equal(rows[rows.length - 1]?.id, "brain");

  // Root forks originate at or above brainY and curve upward.
  for (const entry of assignment.nodes) {
    const curve = forkCurve(entry, rowById);
    if (!curve) continue;
    assert.ok(curve.fromY <= brainY, `fork for ${entry.id} never dangles below brainY`);
    assert.ok(curve.fromY > curve.toY, `fork for ${entry.id} curves upward`);
  }

  // Completed merges curve upward-left and never clip above the canvas.
  const merges = assignment.links.filter((link) => link.kind === "merge");
  assert.ok(merges.length >= 1);
  for (const link of merges) {
    const curve = mergeCurve(link, rowById)!;
    assert.ok(curve.toY < curve.fromY, "merge target is above the source dot");
    assert.ok(curve.toY >= 0, "merge target never clips at y < 0");
    assert.equal(curve.toX, 18, "merge lands on the purple trunk");
  }

  // Trunk starts exactly at brainY and rises upward only.
  const trunk = laneSegments(rows, assignment).filter((seg) => seg.kind === "trunk");
  assert.equal(trunk.length, 1);
  assert.equal(trunk[0]?.bottom, brainY, "purple trunk stops at the Main-session dot");
  assert.ok((trunk[0]?.top ?? 0) <= brainY);

  // Exact SVG height: the row stack, with zero wasted space below the brain.
  const height = graphSvgHeightWithMerges(rows, assignment);
  assert.equal(height, brainRow.top + brainRow.height);
});

test("the oldest task just above Main session forks from brainY (never below)", () => {
  const brain = node("brain", 0, { status: "idle", tone: "queued", orbState: "queued" });
  const oldest = node("oldest", 10);
  const assignment = assignGraphLanes([brain, oldest], []);
  // Brain is at the bottom; `oldest` is directly above it.
  const rows: GraphRowMetrics[] = [
    { id: "oldest", top: 0, height: 40 },
    { id: "brain", top: 40, height: 40 },
  ];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const brainY = graphRowCenterY(rowById.get("brain")!);
  const curve = forkCurve(assignment.byId.get("oldest")!, rowById)!;
  assert.ok(curve.fromY <= brainY, "fork originates at or just above brainY");
  assert.equal(curve.fromY, rootForkFromY(rowById.get("oldest")!, rowById));
  assert.ok(curve.fromY > curve.toY, "and still curves upward-right");
  assert.ok(brainY - curve.fromY <= 22, "never dangles below the Main-session dot");
  assert.ok(curve.fromY > curve.toY, "and still curves upward-right");
});

test("a Row 0 merge is clamped to the top padding instead of clipping", () => {
  // The newest task is a settled leaf at Row 0 with a compact row height.
  const row: GraphRowMetrics = { id: "leaf", top: 0, height: 24 };
  const brain: GraphRowMetrics = { id: "brain", top: 240, height: 24 };
  const target = mergeTargetY(row, brain);
  assert.ok(target >= 6, "merge lands below the SVG top edge");
  assert.ok(target < graphRowCenterY(row), "merge still rises above the dot");
  const curve = mergeCurve(
    {
      from: "leaf",
      to: "leaf",
      fromRow: 0,
      toRow: 0,
      fromLane: 2,
      toLane: 0,
      kind: "merge",
    },
    new Map([
      ["leaf", row],
      ["brain", brain],
    ]),
  )!;
  assert.equal(curve.toY, target);
  assert.ok(curve.toY >= 0);

  // The purple trunk reaches up to that topmost merge landing (not just Row 0's
  // center), so the merge visibly reconnects with the spine.
  const brainNode = node("brain", 0, {
    status: "idle",
    tone: "queued",
    orbState: "queued",
  });
  const leaf = node("leaf", 100);
  const assignment = assignGraphLanes([brainNode, leaf], []);
  const rows: GraphRowMetrics[] = [
    { id: "leaf", top: 0, height: 40 },
    { id: "brain", top: 40, height: 40 },
  ];
  const trunk = laneSegments(rows, assignment).filter((seg) => seg.kind === "trunk");
  assert.equal(trunk.length, 1);
  const leafMerge = assignment.links.find(
    (link) => link.kind === "merge" && link.from === "leaf",
  );
  assert.ok(leafMerge, "the Row 0 leaf must merge back");
  const landing = mergeTargetY(rows[0]!, rows[1]!);
  assert.equal(landing, 6);
  assert.equal(trunk[0]?.top, landing, "trunk reaches the merge landing on lane 0");
  assert.equal(trunk[0]?.bottom, graphRowCenterY(rows[1]!), "trunk stops at brainY");
});

test("only Main session: row 0, finite height, in-bounds trunk and no negative coords", () => {
  const brain = node("brain", 0, {
    status: "idle",
    tone: "queued",
    orbState: "queued",
  });
  const assignment = assignGraphLanes([brain], []);
  assert.equal(assignment.nodes.length, 1);
  assert.equal(assignment.byId.get("brain")?.row, 0, "solo Main session is row 0");
  const rows: GraphRowMetrics[] = [{ id: "brain", top: 0, height: 40 }];
  const height = graphSvgHeightWithMerges(rows, assignment);
  assert.ok(Number.isFinite(height), "SVG height is finite");
  assert.ok(height > 0, "SVG height is positive");

  const trunk = laneSegments(rows, assignment).find((seg) => seg.kind === "trunk");
  assert.ok(trunk, "the purple trunk still exists");
  assert.ok(Number.isFinite(trunk!.top) && Number.isFinite(trunk!.bottom));
  assert.ok(trunk!.top >= 0 && trunk!.bottom >= 0, "trunk stays non-negative");
  assert.ok(trunk!.top <= trunk!.bottom);
  assert.ok(trunk!.bottom <= height, "trunk is inside the SVG bounds");

  const svg = buildEdgePaths(assignment, rows, () => "#60a5fa").join("");
  assert.equal(/NaN|undefined/.test(svg), false, "no non-finite coordinates");
  const coords = [...svg.matchAll(/(?:x1|y1|x2|y2|cx|cy)="([^"]+)"/g)]
    .map((match) => Number(match[1]))
    .filter((value) => Number.isFinite(value));
  for (const value of coords) {
    assert.ok(value >= 0, `coordinate ${value} must not be negative`);
  }
  for (const match of svg.matchAll(/d="([^"]+)"/g)) {
    for (const number of (match[1] ?? "").match(/-?\d+(?:\.\d+)?/g) ?? []) {
      assert.ok(Number(number) >= 0, `path coordinate ${number} must not be negative`);
    }
  }
});
})();

(() => {
// Git Graph DAG hygiene:
// 1. Transitive reduction drops a redundant A → C shortcut when A → B → C.
// 2. Two independent parents fan into a dedicated lane + fresh lineage color,
//    with identical symmetric descending S-curves from both parents.



function node(id: string, start: number, dependsOn: string[] = []): CockpitNode {
  return {
    id,
    title: id,
    subtitle: "",
    vendor: "dsh",
    provider: "deepseek",
    model: "",
    orbState: "completed",
    tone: "pass",
    pill: "done",
    col: 1,
    row: 0,
    jobId: id,
    status: "completed",
    diffStat: "",
    elapsedSec: 5,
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
    attention: { active: false, resolved: false },
    dependsOn,
    createdAt: start,
    startedAt: start,
    finishedAt: start + 5,
    endedAt: start + 5,
    batchId: "batch",
  } as unknown as CockpitNode;
}

function edge(from: string, to: string): CockpitEdge {
  return { from, to, tone: "pass" };
}

function linkIds(
  assignment: ReturnType<typeof assignGraphLanes>,
): Set<string> {
  return new Set(assignment.links.map((link) => `${link.from}->${link.to}`));
}

test("transitive reduction removes the redundant A → C shortcut in A → B → C", () => {
  const nodes = [
    node("A", 0),
    node("B", 10, ["A"]),
    node("C", 20, ["A", "B"]),
  ];
  const edges = [edge("A", "B"), edge("B", "C"), edge("A", "C")];
  const assignment = assignGraphLanes(nodes, edges);
  const links = linkIds(assignment);
  assert.ok(links.has("A->B"));
  assert.ok(links.has("B->C"));
  assert.equal(links.has("A->C"), false, "A → C is redundant while A → B → C exists");
  const incoming = assignment.links.filter(
    (link) => link.to === "C" && link.kind !== "merge",
  );
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0]?.from, "B");
});

test("transitive reduction is cycle-safe and keeps mutual edges", () => {
  const reduced = reduceTransitiveDependencies(
    new Map([
      ["A", ["B"]],
      ["B", ["A"]],
      ["C", ["A", "B"]],
    ]),
  );
  assert.deepEqual(reduced.get("A"), ["B"]);
  assert.deepEqual(reduced.get("B"), ["A"]);
  assert.equal(reduced.get("C")?.length, 2, "a mutual cycle is never pruned away");

  const assignment = assignGraphLanes(
    [node("A", 0, ["B"]), node("B", 10, ["A"]), node("C", 20, ["A", "B"])],
    [edge("B", "A"), edge("A", "B"), edge("A", "C"), edge("B", "C")],
  );
  assert.ok(assignment.nodes.length >= 3, "cyclic payloads still render deterministically");
});

test("true fan-in gets a dedicated lane and fresh color, with adjacent and multi-row routing", () => {
  // A and B are independent roots; C joins both, D continues C.
  const nodes = [
    node("A", 0),
    node("B", 10),
    node("C", 20, ["A", "B"]),
    node("D", 30, ["C"]),
  ];
  const edges = [edge("A", "C"), edge("B", "C"), edge("C", "D")];
  const assignment = assignGraphLanes(nodes, edges);
  const a = assignment.byId.get("A")!;
  const b = assignment.byId.get("B")!;
  const c = assignment.byId.get("C")!;

  assert.notEqual(a.lane, b.lane, "independent roots must start on separate lanes");
  assert.equal(c.fanIn, true);
  assert.ok(c.lane >= 1, "join node must stay on a branch lane, not the trunk");
  assert.notEqual(c.lane, a.lane, "join must not inherit A's lane");
  assert.notEqual(c.lane, b.lane, "join must not inherit B's lane");
  assert.ok(c.lane <= 4, "join prefers lanes 1..4");

  assert.notEqual(c.colorIndex, a.colorIndex, "join must not inherit A's color");
  assert.notEqual(c.colorIndex, b.colorIndex, "join must not inherit B's color");
  assert.equal(new Set([a.colorIndex, b.colorIndex, c.colorIndex]).size, 3);

  const links = linkIds(assignment);
  assert.ok(links.has("A->C"));
  assert.ok(links.has("B->C"));
  // Parents whose only visible child is the join must not also draw a
  // merge-back stub; their lane converges through the join curve instead.
  assert.equal(links.has("A->A"), false);
  assert.equal(links.has("B->B"), false);

  const rows: GraphRowMetrics[] = [
    { id: "A", top: 0, height: 40 },
    { id: "B", top: 40, height: 40 },
    { id: "C", top: 80, height: 40 },
    { id: "D", top: 120, height: 40 },
  ];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const aLink = assignment.links.find(
    (link) => link.from === "A" && link.to === "C",
  )!;
  const bLink = assignment.links.find(
    (link) => link.from === "B" && link.to === "C",
  )!;
  const aCurve = fanInCurve(aLink, rowById)!;
  const bCurve = fanInCurve(bLink, rowById)!;
  const targetY = graphRowCenterY(rowById.get("C")!);
  const targetX = laneX(c.lane);

  for (const curve of [aCurve, bCurve]) {
    assert.equal(curve.toX, targetX, "both wires land on the join lane");
    assert.equal(curve.toY, targetY, "both wires land on the join dot");
    assert.ok(curve.toY > curve.fromY, "the curve descends monotonically");
  }
  // B → C is adjacent: the compact symmetric bezier is still exact.
  assert.equal(
    bCurve.d,
    bezierPath(bCurve.fromX, bCurve.fromY, bCurve.toX, bCurve.toY),
  );
  const adjacentMid = (bCurve.fromY + bCurve.toY) / 2;
  assert.match(bCurve.d, new RegExp(`C[0-9.]+,${adjacentMid.toFixed(1)}`));

  // A → C spans two rows: it rides A's own lane first, then elbows into C.
  assert.equal(
    aCurve.d,
    crossLaneDependencyPath(
      aCurve.fromX,
      aCurve.fromY,
      aCurve.toX,
      aCurve.toY,
      aLink.fromRow,
      aLink.toRow,
    ),
  );
  const rail = /^M([\d.]+),([\d.]+) L([\d.]+),([\d.]+) C/.exec(aCurve.d);
  assert.ok(rail, `multi-row wire must start with a vertical rail: ${aCurve.d}`);
  assert.equal(Number(rail![1]), aCurve.fromX, "rail starts on A's lane");
  assert.equal(Number(rail![2]), aCurve.fromY, "rail starts at A's dot");
  assert.equal(Number(rail![3]), aCurve.fromX, "rail stays on A's lane");
  const elbowY = Number(rail![4]);
  // Downward flow: the rail stops short of C, then elbows across into its dot.
  assert.ok(elbowY > aCurve.fromY && elbowY < aCurve.toY, "elbow sits just above C");
  assert.ok(aCurve.toY - elbowY <= 34, "the final elbow stays inside one row");
  assert.ok(elbowY > graphRowCenterY(rowById.get("B")!), "the rail is past B's row");
  assert.notEqual(aCurve.fromX, bCurve.fromX);
  assert.notEqual(aCurve.fromY, bCurve.fromY);
});

test("a >6-parent fan-in join is deterministic and distinct from every parent color", () => {
  const parentIds = ["A", "B", "C", "D", "E", "F", "G"];
  const nodes = parentIds.map((id, index) => node(id, index * 10));
  nodes.push(node("J", 100, parentIds));
  const edges = parentIds.map((id) => edge(id, "J"));

  const assignment = assignGraphLanes(nodes, edges);
  const join = assignment.byId.get("J")!;
  assert.equal(join.fanIn, true);
  assert.equal(join.parentIds.length, 7);

  const parentColors = new Set(
    join.parentIds.map((id) => branchColor(assignment.byId.get(id)!.colorIndex)),
  );
  assert.equal(
    parentColors.size,
    GRAPH_BRANCH_COLORS.length,
    "the seven roots must collectively occupy all six base colors",
  );
  assert.ok(
    typeof join.color === "string" && join.color.length > 0,
    "an exhausted base palette must yield an explicit generated join color",
  );
  assert.equal(
    parentColors.has(join.color as string),
    false,
    "the join color must differ from ALL immediate parent colors",
  );

  // Deterministic: identical input yields an identical join color/lane.
  const second = assignGraphLanes(nodes, edges);
  assert.equal(second.byId.get("J")!.colorIndex, join.colorIndex);
  assert.equal(second.byId.get("J")!.lane, join.lane);
  assert.equal(second.byId.get("J")!.color, join.color);
});

/* ------------------------------------------------------------------ *
 * Diamond fan-in (root → [audio, remotion] → align): exactly ONE path
 * per parent. A fork curve and a fan-in curve must never overlap.
 * ------------------------------------------------------------------ */

test("diamond fan-in draws exactly one converging edge per parent (no duplicates)", () => {
  // The exact reported topology. `brain` is the synthetic trunk row.
  const nodes = [
    { ...node("brain", -1), status: "idle", tone: "queued" as const },
    node("root", 0),
    node("audio", 10),
    node("remotion", 20),
    node("align", 30, ["audio", "remotion"]),
  ];
  const edges = [
    edge("brain", "root"),
    edge("root", "audio"),
    edge("root", "remotion"),
    edge("audio", "align"),
    edge("remotion", "align"),
  ];
  const assignment = assignGraphLanes(nodes, edges);
  const align = assignment.byId.get("align")!;
  const audio = assignment.byId.get("audio")!;
  const remotion = assignment.byId.get("remotion")!;

  assert.equal(align.fanIn, true, "align is a true fan-in join");
  assert.notEqual(align.lane, audio.lane, "the join lane differs from audio");
  assert.notEqual(align.lane, remotion.lane, "the join lane differs from remotion");
  assert.notEqual(align.colorIndex, audio.colorIndex, "the join color differs from audio");
  assert.notEqual(align.colorIndex, remotion.colorIndex, "the join color differs from remotion");

  const rows: GraphRowMetrics[] = nodes.map((entry, index) => ({
    id: entry.id,
    top: index * 40,
    height: 40,
  }));
  const rowById = new Map(rows.map((row) => [row.id, row]));

  // Every parent → align link must produce exactly one curve, and no fork may
  // be drawn into the join node at all.
  const linksIntoAlign = assignment.links.filter(
    (link) => link.to === "align" && link.kind !== "merge",
  );
  assert.deepEqual(
    linksIntoAlign.map((link) => link.from).sort(),
    ["audio", "remotion"],
    "one logical edge per independent parent",
  );
  const curves = linksIntoAlign.map((link) => fanInCurve(link, rowById));
  assert.ok(curves.every((curve) => curve !== null));
  assert.equal(new Set(curves.map((curve) => curve!.d)).size, 1 + 1, "each curve is a distinct path");

  const svg = buildEdgePaths(assignment, rows, (_lane, colorIndex) =>
    branchColor(colorIndex ?? 0),
  ).join("");
  // Count the geometry drawn into the align dot: exactly two converging curves.
  const alignPaths = [...svg.matchAll(/<path class="gi-lane-link is-[a-z]+" d="([^"]+)"/g)]
    .map((match) => match[1] as string)
    .filter((d) => d.endsWith(`,${(graphRowCenterY(rowById.get("align")!)).toFixed(1)}`));
  assert.equal(
    alignPaths.length,
    2,
    `expected exactly 2 converging curves into align, got ${alignPaths.length}`,
  );
  assert.equal(new Set(alignPaths).size, 2, "the two curves are distinct (no overlap)");

  // The dedupe key is enforced across ALL passes: no two rendered paths may
  // share both endpoints when traced from the assignment.
  const drawnPairs = new Set<string>();
  for (const link of assignment.links) {
    if (link.kind === "merge" || link.kind === "spawn") continue;
    if (link.fromLane === link.toLane) continue;
    if (!assignment.byId.get(link.to)?.fanIn) continue;
    const key = `${link.from}\u0000${link.to}`;
    assert.equal(drawnPairs.has(key), false, `duplicate ${key}`);
    drawnPairs.add(key);
  }

  // No fork curve is produced for the fan-in node itself.
  assert.equal(forkCurve(align, rowById), null, "a fan-in node never forks");
});

test("diamond fan-in audio → align rides lane 1 past remotion and never crosses its dot", () => {
  // The exact live diamond: root → [audio (row 3), remotion (row 2)] → align.
  const nodes = [
    { ...node("brain", -1), status: "idle", tone: "queued" as const },
    node("root", 0),
    node("audio", 10),
    node("remotion", 20),
    node("align", 30, ["audio", "remotion"]),
  ];
  const edges = [
    edge("brain", "root"),
    edge("root", "audio"),
    edge("root", "remotion"),
    edge("audio", "align"),
    edge("remotion", "align"),
  ];
  const assignment = assignGraphLanes(nodes, edges);
  const audio = assignment.byId.get("audio")!;
  const remotion = assignment.byId.get("remotion")!;
  const align = assignment.byId.get("align")!;

  const rows: GraphRowMetrics[] = [
    { id: "brain", top: 0, height: 40 },
    { id: "align", top: 40, height: 40 },
    { id: "remotion", top: 80, height: 40 },
    { id: "audio", top: 120, height: 40 },
  ];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const audioY = graphRowCenterY(rowById.get("audio")!);
  const remotionY = graphRowCenterY(rowById.get("remotion")!);
  const alignY = graphRowCenterY(rowById.get("align")!);
  const audioX = laneX(audio.lane);
  const remotionX = laneX(remotion.lane);

  const link = assignment.links.find(
    (candidate) => candidate.from === "audio" && candidate.to === "align",
  )!;
  assert.ok(link, "audio → align must be present");
  const curve = fanInCurve(link, rowById)!;
  assert.ok(curve, "multi-row fan-in must still render");
  assert.equal(curve.fromX, audioX);
  assert.equal(curve.fromY, audioY);
  assert.equal(curve.toX, laneX(align.lane));
  assert.equal(curve.toY, alignY);

  // Vertical rail on audio's own lane, ending BELOW remotion's row.
  const rail = /^M([\d.]+),([\d.]+) L([\d.]+),([\d.]+) C/.exec(curve.d);
  assert.ok(rail, `expected rail-and-elbow path, got ${curve.d}`);
  const mx = Number(rail![1]);
  const my = Number(rail![2]);
  const lx = Number(rail![3]);
  const ly = Number(rail![4]);
  assert.equal(mx, audioX, "the wire leaves audio on its own lane");
  assert.equal(my, audioY);
  assert.equal(lx, audioX, "the rail stays on audio's lane (lane 1)");
  const elbowY = ly;
  assert.ok(elbowY < remotionY, "the elbow lands above/below remotion's row");
  assert.ok(elbowY > alignY, "the elbow stays below align's dot");

  // At remotion's row the wire is still exactly on audio's lane, i.e. it can
  // never pass through remotion's dot.
  assert.notEqual(audioX, remotionX, "audio and remotion occupy different lanes");
  assert.equal(audioX, laneX(1));
  assert.equal(remotionX, laneX(2));
  const atRemotionRow = `${audioX.toFixed(1)},${remotionY.toFixed(1)}`;
  assert.ok(
    curve.d.includes(`L${audioX.toFixed(1)},${elbowY.toFixed(1)}`),
    "path contains the vertical rail along audioX",
  );
  assert.equal(
    curve.d.includes(`${remotionX.toFixed(1)},${remotionY.toFixed(1)}`),
    false,
    "the audio → align path must never touch (remotionX, remotionY)",
  );
  assert.notEqual(
    atRemotionRow,
    `${remotionX.toFixed(1)},${remotionY.toFixed(1)}`,
    "sanity: lane 1 at remotion's row is not remotion's dot",
  );

  // The rendered SVG keeps exactly two converging wires into align, and the
  // audio one owns the rail (the adjacent remotion one stays a compact bezier).
  const svg = buildEdgePaths(assignment, rows, (_lane, colorIndex) =>
    branchColor(colorIndex ?? 0),
  ).join("");
  const alignPaths = [...svg.matchAll(/<path class="gi-lane-link is-[a-z]+" d="([^"]+)"/g)]
    .map((match) => match[1] as string)
    .filter((d) => d.endsWith(`,${alignY.toFixed(1)}`));
  assert.equal(alignPaths.length, 2, "exactly two converging wires into align");
  assert.ok(
    alignPaths.some((d) => d.startsWith(`M${audioX.toFixed(1)},${audioY.toFixed(1)} L`)),
    "the audio wire is rendered with the lane-1 rail",
  );
  assert.equal(
    alignPaths.some(
      (d) =>
        d.startsWith(`M${audioX.toFixed(1)},${audioY.toFixed(1)}`) &&
        d.includes(`${remotionX.toFixed(1)},${remotionY.toFixed(1)}`),
    ),
    false,
    "the audio wire never slices through remotion's dot",
  );
});

test("fanInCurve refuses a same-lane pair (vertical segment already connects)", () => {
  const rows: GraphRowMetrics[] = [
    { id: "a", top: 0, height: 40 },
    { id: "b", top: 40, height: 40 },
  ];
  const sameLane = fanInCurve(
    {
      from: "a",
      to: "b",
      fromRow: 0,
      toRow: 1,
      fromLane: 2,
      toLane: 2,
      kind: "depends",
    },
    new Map(rows.map((row) => [row.id, row])),
  );
  assert.equal(sameLane, null);
});
})();

(() => {
type Dict = Record<string, any>;

const NOW_MS = new Date(2026, 4, 1, 12, 0, 0).getTime();
const NOW_SEC = NOW_MS / 1000;
const OLD_CONVERSATION = "11111111-1111-4111-8111-111111111111";
const NEW_CONVERSATION = "22222222-2222-4222-8222-222222222222";

function tmp(prefix = "brawn-session-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

interface Fixture {
  base: string;
  antigravity: string;
  plugins: string;
  state: string;
  project: string;
  manager: jobs.JobManager;
  monitor: ContextMonitor;
}

function setup(): Fixture {
  const base = tmp();
  const antigravity = path.join(base, "antigravity");
  const plugins = path.join(base, "plugins");
  const state = path.join(base, "state");
  const project = path.join(base, "project");
  for (const dir of [
    path.join(antigravity, "brain"),
    path.join(antigravity, "annotations"),
    path.join(antigravity, "mcp"),
    path.join(antigravity, "builtin", "skills"),
    plugins,
    path.join(state, "jobs"),
    project,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const manager = new jobs.JobManager(state, {
    pluginRoot: plugins,
    now: () => NOW_SEC,
    env: {},
  });
  const monitor = new ContextMonitor({
    antigravityDir: antigravity,
    pluginsDir: plugins,
    stateDir: state,
    clock: () => new Date(NOW_MS),
  });
  return { base, antigravity, plugins, state, project, manager, monitor };
}

function plannerStep(index: number, createdMs: number, input: number, cached: number): Dict {
  return {
    step_index: index,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: new Date(createdMs).toISOString(),
    model: "gemini-3-pro",
    input_tokens: input,
    cache_read_tokens: cached,
    output_tokens: 100,
    content: "Worked on the task.",
  };
}

function writeTranscript(
  fixture: Fixture,
  conversationId: string,
  steps: Dict[],
): string {
  const target = path.join(
    fixture.antigravity,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(
    target,
    steps.length ? `${steps.map((step) => JSON.stringify(step)).join("\n")}\n` : "",
    "utf8",
  );
  return target;
}

function seedJob(fixture: Fixture, meta: Dict): void {
  const jobId = String(meta.job_id);
  const jobDir = path.join(fixture.manager.jobsDir, jobId);
  fs.mkdirSync(jobDir, { recursive: true });
  const full: Dict = {
    executor: "codex",
    role: "implementer",
    mode: "workspace_write",
    status: "completed",
    created_at: NOW_SEC - 60,
    updated_at: NOW_SEC - 30,
    finished_at: NOW_SEC - 20,
    exit_code: 0,
    effective_cwd: fixture.project,
    project_root: fixture.project,
    project_name: path.basename(fixture.project),
    batch_id: "batch-session",
    root_job_id: jobId,
    stdout_path: path.join(jobDir, "stdout.log"),
    stderr_path: path.join(jobDir, "stderr.log"),
    last_msg_path: path.join(jobDir, "last_message.md"),
    ...meta,
  };
  fs.writeFileSync(full.stdout_path, "", "utf8");
  fs.writeFileSync(full.stderr_path, "", "utf8");
  fs.writeFileSync(full.last_msg_path, "", "utf8");
  fixture.manager._save_meta(full);
}

function bindConversation(fixture: Fixture, conversationId: string, at = NOW_SEC - 600): void {
  fs.writeFileSync(
    fixture.manager.conversationBindingPath,
    JSON.stringify({ conversation_id: conversationId, at }),
    "utf8",
  );
}

function cockpit(fixture: Fixture, options: Dict = {}): Dict {
  return buildCockpitState(fixture.manager, fixture.monitor, {
    projectRoot: fixture.project,
    scope: "session",
    limit: 40,
    ...options,
  }) as Dict;
}

/* ------------------------------------------------------------------ *
 * Backend session precedence
 * ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ *
 * Git Graph curve geometry
 * ------------------------------------------------------------------ */

function graphNode(id: string, startedAt: number, extra: Partial<CockpitNode> = {}): CockpitNode {
  return {
    id,
    title: id,
    subtitle: "codex",
    vendor: "codex",
    provider: "openai",
    model: "gpt-5",
    orbState: "queued",
    tone: "queued",
    pill: "queued",
    col: 1,
    row: 0,
    jobId: id,
    status: "running",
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
    createdAt: startedAt,
    startedAt,
    finishedAt: null,
    endedAt: null,
    batchId: "",
    failure_code: null,
    failure_duration_sec: null,
    failure_touched_files: false,
    failure_detail: null,
    ...extra,
  };
}

function curveNumbers(d: string): number[] {
  return (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
}

test("fork curves rise monotonically and never sag below the node", () => {
  const brain = graphNode("brain", 0, { status: "idle", tone: "queued" });
  const first = graphNode("first", 100);
  const second = graphNode("second", 200);
  const assignment = assignGraphLanes([brain, first, second], []);
  // Rendered newest-at-top: newer tasks → older tasks, Main session last.
  const rows: GraphRowMetrics[] = assignment.nodes.map((node, index) => ({
    id: node.id,
    top: index * 40,
    height: 40,
  }));
  const rowById = new Map(rows.map((row) => [row.id, row]));

  for (const node of assignment.nodes) {
    const curve = forkCurve(node, rowById);
    if (node.lane === 0 || node.origin !== "trunk") {
      assert.equal(curve, null, "only root forks draw the trunk S-curve");
      continue;
    }
    assert.ok(curve);
    assert.ok(curve!.fromY > curve!.toY, "fork rises from the trunk below the node");
    const row = rows.find((entry) => entry.id === node.id)!;
    assert.equal(curve!.toY, graphRowCenterY(row), "fork ends at the node center");
    assert.ok(curve!.fromY >= curve!.toY + 14, "fork rises a visible span");
    // `M fx,fy C fx,mid tx,mid tx,ty`: both control points sit strictly inside.
    const [fx, fy, c1x, c1y, c2x, c2y, tx, ty] = curveNumbers(curve!.d);
    assert.equal(fx, curve!.fromX);
    assert.equal(fy, curve!.fromY);
    assert.equal(c1x, curve!.fromX, "first control point leaves the trunk vertically");
    assert.equal(c2x, curve!.toX, "second control point enters the node vertically");
    assert.equal(tx, curve!.toX);
    assert.equal(ty, curve!.toY);
    const mid = (curve!.fromY + curve!.toY) / 2;
    assert.equal(c1y, mid);
    assert.equal(c2y, mid);
    for (const y of [c1y, c2y]) {
      assert.ok(y >= curve!.toY, "control point never dips below the node");
      assert.ok(y <= curve!.fromY, "control point never rises above the fork start");
    }
    // Monotonic: sample the cubic and require non-increasing y (bottom → top).
    let previous = curve!.fromY;
    for (let step = 0; step <= 20; step += 1) {
      const t = step / 20;
      const one = 1 - t;
      const y =
        one ** 3 * curve!.fromY +
        3 * one ** 2 * t * c1y +
        3 * one * t ** 2 * c2y +
        t ** 3 * curve!.toY;
      assert.ok(y <= previous + 1e-9, "the fork curve never hooks downward");
      previous = y;
    }
  }
});

test("branch laneSegments run from the parent down to the lane's first node center", () => {
  const brain = graphNode("brain", 0, { status: "idle", tone: "queued" });
  const first = graphNode("first", 100);
  const second = graphNode("second", 200, { dependsOn: ["first"] });
  const assignment = assignGraphLanes([brain, first, second], []);
  const rows: GraphRowMetrics[] = assignment.nodes.map((node, index) => ({
    id: node.id,
    top: index * 40,
    height: 40,
  }));
  const segments = laneSegments(rows, assignment);
  const branches = segments.filter((entry) => entry.kind === "branch");
  assert.equal(branches.length, 1, "the relay lane must expose exactly one branch segment");

  const firstRow = rows.find((entry) => entry.id === "first")!;
  const secondRow = rows.find((entry) => entry.id === "second")!;
  const firstNode = assignment.nodes.find((node) => node.id === "first")!;
  const secondNode = assignment.nodes.find((node) => node.id === "second")!;
  const segment = branches.find((entry) => entry.lane === secondNode.lane);
  assert.ok(segment, `missing branch segment for lane ${secondNode.lane}`);
  assert.equal(firstNode.lane, secondNode.lane, "depends_on relay keeps the same lane");
  // Upward flow: the segment starts at the newer child dot and reaches down to
  // the older parent dot.
  assert.equal(
    segment!.top,
    graphRowCenterY(secondRow),
    "branch start is the child center",
  );
  assert.equal(
    segment!.bottom,
    graphRowCenterY(firstRow),
    "branch bottom is the first/parent node center",
  );
  assert.equal(segment!.colorIndex, secondNode.colorIndex);
});

test("M1 expanded rows keep upward fork/merge geometry inside their bounds", () => {
  const brain = graphNode("brain", 0, { status: "idle", tone: "queued" });
  const first = graphNode("first", 100);
  const second = graphNode("second", 200, { dependsOn: ["first"] });
  const tail = graphNode("tail", 300, {
    status: "completed",
    tone: "pass",
    finishedAt: 330,
  });
  const assignment = assignGraphLanes([brain, first, second, tail], []);
  // Deliberately expanded rows in rendered newest-at-top order.
  const heights: Record<string, number> = {
    brain: 56,
    tail: 92,
    second: 120,
    first: 76,
  };
  const rows: GraphRowMetrics[] = [];
  let cursor = 0;
  for (const node of assignment.nodes) {
    const height = heights[node.id] ?? 40;
    rows.push({ id: node.id, top: cursor, height });
    cursor += height;
  }
  for (const row of rows) assert.ok(row.height > 40, `${row.id} must be expanded`);
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const center = (row: GraphRowMetrics): number => graphRowCenterY(row);

  let forks = 0;
  for (const node of assignment.nodes) {
    const curve = forkCurve(node, rowById);
    if (!curve) continue;
    forks += 1;
    const row = rowById.get(node.id)!;
    assert.ok(curve.fromY > curve.toY, "fork rises");
    assert.equal(curve.toY, center(row));
    assert.ok(curve.fromY > center(row));
    const numbers = curveNumbers(curve.d);
    const span = curve.fromY - curve.toY;
    if (span > 40) {
      // Tall expanded row: a compact elbow leaves the trunk, then a straight
      // vertical rail (`L nodeX,toY`) hugs the lane beside the expanded body.
      assert.match(
        curve.d,
        new RegExp(`L${curve.toX.toFixed(1)},${curve.toY.toFixed(1)}$`),
        "tall forks end with a vertical rail into the node dot",
      );
      const elbowY = numbers[7]!;
      assert.equal(numbers[6], curve.toX, "elbow lands on the node lane");
      assert.equal(numbers[8], curve.toX, "rail stays on the node lane");
      assert.equal(numbers[9], curve.toY, "rail reaches the node dot");
      assert.ok(
        curve.fromY - elbowY >= 24 && curve.fromY - elbowY <= 28,
        "the elbow is a compact 24–28px S-curve",
      );
      assert.ok(elbowY > curve.toY, "the rail has real vertical extent");
      const mid = (curve.fromY + elbowY) / 2;
      assert.equal(numbers[3], mid, "elbow control points stay inside the compact span");
      assert.equal(numbers[5], mid);
      for (const y of [numbers[3], numbers[5]]) {
        assert.ok(y >= curve.toY && y <= curve.fromY, "control points stay inside the span");
      }
    } else {
      const mid = (curve.fromY + curve.toY) / 2;
      assert.equal(numbers[3], mid);
      assert.equal(numbers[5], mid);
      for (const y of [numbers[3], numbers[5]]) {
        assert.ok(y >= curve.toY && y <= curve.fromY, "control points stay inside the span");
      }
    }
  }
  assert.ok(forks >= 1, "expanded layout must still draw at least one fork");

  const branches = laneSegments(rows, assignment).filter((entry) => entry.kind === "branch");
  assert.ok(branches.length >= 1);
  for (const segment of branches) {
    assert.ok(segment.bottom > segment.top, "expanded branch has real height");
    // The lane's oldest/bottom-most node anchors the segment's bottom edge.
    const laneBottom = assignment.nodes
      .filter((node) => node.lane === segment.lane)
      .sort((left, right) => right.row - left.row)[0];
    if (!laneBottom) continue;
    assert.equal(segment.bottom, center(rowById.get(laneBottom.id)!), "branch ends at the bottom node");
  }
  // Same-lane branch segments must not overlap vertically.
  const byLane = new Map<number, typeof branches>();
  for (const segment of branches) {
    const list = byLane.get(segment.lane) ?? [];
    list.push(segment);
    byLane.set(segment.lane, list);
  }
  for (const list of byLane.values()) {
    list.sort((left, right) => left.top - right.top);
    for (let index = 1; index < list.length; index += 1) {
      assert.ok(list[index].top >= list[index - 1].bottom - 1e-6, "branch segments do not overlap");
    }
  }

  const brainY = center(rowById.get("brain")!);
  const merges = assignment.links.filter((link) => link.kind === "merge");
  assert.ok(merges.length >= 1, "a terminal leaf must merge back");
  for (const merge of merges) {
    const curve = mergeCurve(merge, rowById)!;
    assert.ok(curve);
    const row = rowById.get(merge.from)!;
    assert.ok(curve.fromY > curve.toY, "merge rises into the trunk");
    assert.ok(curve.toY >= 0, "merge lands inside the SVG, never clipped above y=0");
    assert.equal(curve.toY, mergeTargetY(row));
  }

  // With the Main session at the very bottom, upward forks never overshoot the
  // row stack: the SVG height is exactly the measured stack.
  const svgHeight = graphSvgHeightWithMerges(rows, assignment);
  assert.equal(svgHeight, rows[rows.length - 1].top + rows[rows.length - 1].height);
  for (const node of assignment.nodes) {
    const fork = forkCurve(node, rowById);
    if (fork) assert.ok(fork.fromY <= svgHeight, "forks stay inside the canvas");
  }
  for (const merge of merges) {
    assert.ok(svgHeight >= mergeCurve(merge, rowById)!.fromY);
  }
});

test("merge curves use the mirrored symmetric S-curve and stay below the top padding", () => {
  const brain = graphNode("brain", 0, { status: "idle", tone: "queued" });
  const leaf = graphNode("leaf", 100, {
    status: "completed",
    tone: "pass",
    finishedAt: 110,
  });
  const assignment = assignGraphLanes([brain, leaf], []);
  const rows: GraphRowMetrics[] = [
    { id: "leaf", top: 0, height: 40 },
    { id: "brain", top: 40, height: 40 },
  ];
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const merge = assignment.links.find((link) => link.kind === "merge");
  assert.ok(merge, "a terminal leaf must merge back");
  const curve = mergeCurve(merge!, rowById);
  assert.ok(curve);
  assert.ok(curve!.fromY > curve!.toY, "merge rises above the leaf");
  assert.equal(curve!.fromY, 20);
  assert.ok(curve!.toY < curve!.fromY, "the curve visibly rises");
  assert.ok(curve!.toY >= 6, "never clipped at the SVG top");
  const [fx, fy, c1x, c1y, c2x, c2y, tx, ty] = curveNumbers(curve!.d);
  assert.equal(fx, curve!.fromX);
  assert.equal(fy, curve!.fromY);
  assert.equal(c1x, fx);
  assert.equal(c2x, tx);
  const mid = (curve!.fromY + curve!.toY) / 2;
  assert.equal(c1y, mid);
  assert.equal(c2y, mid);
  assert.equal(ty, curve!.toY);
  // The merge uses the exact same cubic as the fork helper.
  assert.equal(curve!.d, bezierPath(curve!.fromX, curve!.fromY, curve!.toX, curve!.toY));

  const withMerges = graphSvgHeightWithMerges(rows, assignment);
  assert.equal(withMerges, graphSvgHeight(rows), "exact row stack height");
  assert.ok(withMerges >= curve!.toY);
  // The oldest task's root fork starts at the Main-session dot, inside the rows.
  const fork = forkCurve(assignment.byId.get("leaf")!, rowById)!;
  assert.ok(fork.fromY <= withMerges);
});

test("merge curves rise monotonically with older rows below", () => {
  const brain = graphNode("brain", 0, { status: "idle", tone: "queued" });
  const leaf = graphNode("leaf", 100, { status: "completed", tone: "pass", finishedAt: 110 });
  const tail = graphNode("tail", 300);
  const assignment = assignGraphLanes([brain, leaf, tail], []);
  // Rendered order: newer tail, older leaf, Main session at the bottom.
  const rows: GraphRowMetrics[] = assignment.nodes.map((node, index) => ({
    id: node.id,
    top: index * 40,
    height: 40,
  }));
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const merge = assignment.links.find((link) => link.kind === "merge");
  assert.ok(merge);
  const curve = mergeCurve(merge!, rowById);
  assert.ok(curve);
  assert.equal(rows[rows.length - 1]?.id, "brain", "Main session is the bottom row");
  const sourceY = graphRowCenterY(rowById.get("leaf")!);
  assert.equal(curve!.fromY, sourceY);
  assert.equal(curve!.toY, mergeTargetY(rowById.get("leaf")!));
  assert.ok(curve!.toY < curve!.fromY, "merge is strictly upward");
});

/* ------------------------------------------------------------------ *
 * Frontend session follow rules
 * ------------------------------------------------------------------ */
})();
