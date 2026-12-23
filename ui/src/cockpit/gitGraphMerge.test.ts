import { test } from "vitest";
import assert from "node:assert/strict";
import {
  GRAPH_COMPACT_HEADER_HEIGHT,
  GRAPH_FORK_ELBOW_HEIGHT,
  GRAPH_FORK_RAIL_THRESHOLD,
  GRAPH_TRUNK_FORK_BOTTOM_INSET,
  bezierPath,
  buildEdgePaths,
  crossLaneDependencyPath,
  forkCurve,
  forkPath,
  graphRowAnchorY,
  graphRowCenterY,
  graphSvgHeight,
  laneSegments,
  laneX,
  mergeTargetY,
  rootForkFromY,
  type GraphLaneAssignment,
  type GraphLaneNode,
  type GraphRowMetrics,
} from "./gitGraph";

(() => {
// Expanded-row merge-back geometry:
// an accordion body must never move the commit dot or the purple trunk's top.



function laneNode(id: string, row: number, lane: number): GraphLaneNode {
  return {
    id,
    row,
    lane,
    parentIds: [],
    settled: false,
    active: false,
    alert: false,
    resolvedFailure: false,
    attemptCount: 1,
    colorIndex: 0,
    origin: "trunk",
  };
}

function numbers(d: string): number[] {
  return (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
}

function mergeAssignment(fromId: string, lane: number, row: number): Pick<
  GraphLaneAssignment,
  "nodes" | "links"
> {
  return {
    nodes: [
      { id: "top", lane: 1, parentIds: [], colorIndex: 0, fanIn: false },
      { id: fromId, lane, parentIds: [], colorIndex: 1, fanIn: false },
      { id: "brain", lane: 0, parentIds: [], colorIndex: 0, fanIn: false },
    ],
    links: [
      {
        from: fromId,
        to: fromId,
        fromRow: row,
        toRow: Math.max(0, row - 0.55),
        fromLane: lane,
        toLane: 0,
        kind: "merge" as const,
      },
    ],
  } as unknown as Pick<GraphLaneAssignment, "nodes" | "links">;
}

test("mergeTargetY stays header-anchored when a row expands 46 → 240", () => {
  for (const top of [0, 8, 46, 120, 260]) {
    const compact: GraphRowMetrics = { id: "task", top, height: 46 };
    const expanded: GraphRowMetrics = { id: "task", top, height: 240 };
    const compactCenter = graphRowCenterY(compact);
    const expandedCenter = graphRowCenterY(expanded);
    assert.equal(
      compactCenter - top,
      expandedCenter - top,
      "the task dot is anchored to the fixed header, not the accordion body",
    );

    const compactTarget = mergeTargetY(compact);
    const expandedTarget = mergeTargetY(expanded);
    assert.equal(
      compactTarget - top,
      expandedTarget - top,
      "the merge landing offset is invariant under expansion",
    );
    for (const [row, target, source] of [
      [compact, compactTarget, compactCenter],
      [expanded, expandedTarget, expandedCenter],
    ] as const) {
      assert.ok(target >= row.top + 2, `merge ${target} never crosses above row.top`);
      assert.ok(target <= source - 2, "merge stays strictly above its dot");
      assert.ok(target > row.top, "merge lands inside its own row");
    }
  }
});

test("an explicit headerHeight measurement anchors the dot and merge landing", () => {
  // Measured header band 52px on a 240px expanded row: anchor is capped at 30.
  const expanded: GraphRowMetrics = {
    id: "task",
    top: 40,
    height: 240,
    headerHeight: 52,
  };
  assert.equal(graphRowAnchorY(expanded), 26, "headerHeight / 2, capped at 30");
  assert.equal(graphRowCenterY(expanded), 66);
  const target = mergeTargetY(expanded);
  assert.ok(target >= 42 && target <= 64, `merge ${target} stays inside the header band`);

  // A taller measured header hits the 30px cap rather than drifting downward.
  const tallHeader: GraphRowMetrics = {
    id: "task",
    top: 40,
    height: 300,
    headerHeight: 80,
  };
  assert.equal(graphRowAnchorY(tallHeader), 30);
  assert.equal(graphRowCenterY(tallHeader), 70);
  // The rise grows with the header band up to its own 24px cap, but the landing
  // still stays inside the header band and strictly above the dot.
  const tallTarget = mergeTargetY(tallHeader);
  assert.ok(tallTarget >= tallHeader.top + 2, "never above the row");
  assert.ok(tallTarget <= graphRowCenterY(tallHeader) - 2, "strictly above the dot");
  assert.ok(tallTarget < tallHeader.top + 30, "still inside the capped header band");
  assert.ok(
    tallTarget - tallHeader.top > target - expanded.top,
    "a taller measured header may rise slightly further, but stays bounded",
  );
  assert.ok(tallTarget - tallHeader.top < 24, "the rise never exceeds the 24px cap");

  // Compact and expanded rows with the same measured header are identical.
  const compact: GraphRowMetrics = {
    id: "task",
    top: 40,
    height: 46,
    headerHeight: 52,
  };
  assert.equal(graphRowCenterY(compact), graphRowCenterY(expanded));
  assert.equal(mergeTargetY(compact), mergeTargetY(expanded));
});

test("headerHeight: 0 and a missing header fall back to the compact header band", () => {
  for (const height of [46, 120, 240]) {
    const zero: GraphRowMetrics = { id: "task", top: 10, height, headerHeight: 0 };
    const missing: GraphRowMetrics = { id: "task", top: 10, height };
    const negative: GraphRowMetrics = { id: "task", top: 10, height, headerHeight: -12 };
    const expected = Math.min(30, Math.min(height, GRAPH_COMPACT_HEADER_HEIGHT) / 2);
    for (const row of [zero, missing, negative]) {
      assert.equal(graphRowAnchorY(row), expected, `height ${height} falls back cleanly`);
      assert.ok(Number.isFinite(mergeTargetY(row)));
    }
    assert.equal(
      mergeTargetY(zero) - zero.top,
      mergeTargetY(missing) - missing.top,
      "headerHeight: 0 and a missing header are the same geometry",
    );
  }
});

test("Row 0 expanded keeps its merge landing and trunk top invariant", () => {
  const assignment = mergeAssignment("row0", 2, 0);
  const compact: GraphRowMetrics[] = [
    { id: "row0", top: 0, height: 46, headerHeight: 46 },
    { id: "brain", top: 46, height: 46 },
  ];
  const expanded: GraphRowMetrics[] = [
    { id: "row0", top: 0, height: 240, headerHeight: 46 },
    { id: "brain", top: 240, height: 46 },
  ];

  const rowCompact = compact[0] as GraphRowMetrics;
  const rowExpanded = expanded[0] as GraphRowMetrics;
  const center = graphRowCenterY(rowExpanded);
  const target = mergeTargetY(rowExpanded);
  assert.equal(graphRowCenterY(rowExpanded), graphRowCenterY(rowCompact));
  assert.equal(target, mergeTargetY(rowCompact));
  assert.ok(target >= rowExpanded.top + 2, "never crosses above row.top");
  assert.ok(target <= center - 2, "strictly above the dot");
  assert.ok(target >= 5, "Row 0 merge is not clipped at the SVG top");
  assert.ok(target < 24, "Row 0 merges inside the compact header, not at the first body row");

  const compactTrunk = laneSegments(compact, assignment).find((segment) => segment.kind === "trunk");
  const expandedTrunk = laneSegments(expanded, assignment).find(
    (segment) => segment.kind === "trunk",
  );
  assert.ok(compactTrunk && expandedTrunk);
  assert.equal(
    expandedTrunk.top,
    compactTrunk.top,
    "expanding Row 0 does not move the spine top",
  );
});

test("expanding a lower task row leaves the purple trunk top unchanged", () => {
  const assignment = mergeAssignment("lower", 2, 1);

  const compact: GraphRowMetrics[] = [
    { id: "top", top: 0, height: 46 },
    { id: "lower", top: 46, height: 46 },
    { id: "brain", top: 92, height: 46 },
  ];
  const expandedLower: GraphRowMetrics[] = [
    { id: "top", top: 0, height: 46 },
    { id: "lower", top: 46, height: 240 },
    { id: "brain", top: 286, height: 46 },
  ];

  const compactTrunk = laneSegments(compact, assignment).find((segment) => segment.kind === "trunk");
  const expandedTrunk = laneSegments(expandedLower, assignment).find(
    (segment) => segment.kind === "trunk",
  );
  assert.ok(compactTrunk && expandedTrunk);
  assert.equal(
    expandedTrunk.top,
    compactTrunk.top,
    "a lower-row accordion never drags the main spine to the SVG top",
  );
  // `row.height * 0.55` would clamp this landing to y=6, so the anchor must
  // keep it inside the header band.
  const lowerCompact = compact[1] as GraphRowMetrics;
  const lowerExpanded = expandedLower[1] as GraphRowMetrics;
  assert.equal(
    mergeTargetY(lowerExpanded) - lowerExpanded.top,
    mergeTargetY(lowerCompact) - lowerCompact.top,
    "the landing stays pinned inside the header band on expansion",
  );
  assert.ok(mergeTargetY(lowerExpanded) > lowerExpanded.top + 2);
  assert.ok(expandedTrunk.top > 6, "purple trunk does not start at the SVG top");
});

test("bottom-most task row directly above Main session expands safely", () => {
  // Newest-at-top: `oldest` is the bottom-most task, directly above `brain`.
  const assignment = mergeAssignment("oldest", 2, 1);
  const compact: GraphRowMetrics[] = [
    { id: "newest", top: 0, height: 46 },
    { id: "oldest", top: 46, height: 46 },
    { id: "brain", top: 92, height: 46 },
  ];
  const expanded: GraphRowMetrics[] = [
    { id: "newest", top: 0, height: 46 },
    { id: "oldest", top: 46, height: 320 },
    { id: "brain", top: 366, height: 46 },
  ];

  const row = expanded[1] as GraphRowMetrics;
  const center = graphRowCenterY(row);
  const target = mergeTargetY(row);
  assert.equal(center, 46 + 23, "the dot stays in the fixed header band");
  assert.equal(target, 50, "merge landing sits just above the dot inside the row");
  assert.ok(target >= row.top + 2, "never crosses above the row");
  assert.ok(target <= center - 2, "strictly above the dot");
  assert.ok(target < row.top + GRAPH_COMPACT_HEADER_HEIGHT, "stays inside the header band");
  assert.equal(
    mergeTargetY(row) - row.top,
    mergeTargetY(compact[1] as GraphRowMetrics) - (compact[1] as GraphRowMetrics).top,
  );

  const compactTrunk = laneSegments(compact, assignment).find((segment) => segment.kind === "trunk");
  const expandedTrunk = laneSegments(expanded, assignment).find(
    (segment) => segment.kind === "trunk",
  );
  assert.ok(compactTrunk && expandedTrunk);
  assert.equal(
    expandedTrunk.top,
    compactTrunk.top,
    "expanding the last task above Main session never stretches the trunk upward",
  );
  assert.equal(
    expandedTrunk.top,
    graphRowCenterY(expanded[0] as GraphRowMetrics),
    "the spine still starts at Row 0's center, not at the merge landing above the brain",
  );
  assert.ok(expandedTrunk.top > 6, "purple trunk does not start at the SVG top");
});

test("expanded root fork-out follows the row bottom while the merge landing stays header-pinned", () => {
  const top = 40;
  const compact: GraphRowMetrics[] = [
    { id: "root", top, height: 60, headerHeight: 46 },
    { id: "brain", top: top + 60, height: 46, headerHeight: 46 },
  ];
  const expanded: GraphRowMetrics[] = [
    { id: "root", top, height: 360, headerHeight: 46 },
    { id: "brain", top: top + 360, height: 46, headerHeight: 46 },
  ];
  const compactById = new Map(compact.map((row) => [row.id, row]));
  const expandedById = new Map(expanded.map((row) => [row.id, row]));
  const compactRoot = compact[0] as GraphRowMetrics;
  const expandedRoot = expanded[0] as GraphRowMetrics;
  const expandedBrain = expanded[1] as GraphRowMetrics;

  // Header-anchored dot and merge landing are invariant under expansion.
  assert.equal(
    graphRowCenterY(expandedRoot) - top,
    graphRowCenterY(compactRoot) - top,
    "the node dot stays in the fixed header band",
  );
  assert.equal(
    mergeTargetY(expandedRoot) - top,
    mergeTargetY(compactRoot) - top,
    "the top merge-back anchor stays pinned to the header",
  );

  const compactFork = rootForkFromY(compactRoot, compactById);
  const expandedFork = rootForkFromY(expandedRoot, expandedById);
  assert.equal(
    compactFork,
    graphRowCenterY(compactRoot) + 22,
    "a collapsed row keeps the classic center + 22 bow",
  );
  assert.equal(
    expandedFork,
    top + 360 - GRAPH_TRUNK_FORK_BOTTOM_INSET,
    "an expanded fork-out rides the bottom of the row",
  );
  assert.equal(expandedFork - compactFork, 300, "the fork-out moves down with the 300px body");
  assert.ok(expandedFork > compactFork, "expansion pushes the bottom anchor downward");
  assert.ok(
    expandedFork <= graphRowCenterY(expandedBrain),
    "the fork-out is hard-clamped at or above brainY",
  );

  const node = laneNode("root", 0, 1);
  const curve = forkCurve(node, expandedById);
  assert.ok(curve);
  assert.equal(curve.fromY, expandedFork);
  assert.equal(curve.toY, graphRowCenterY(expandedRoot));
  assert.match(curve.d, /^M18\.0,385\.0 C/, "the fork leaves the trunk at the expanded bottom");
  assert.ok(
    curve.d.endsWith(`L${curve.toX.toFixed(1)},${curve.toY.toFixed(1)}`),
    "the tall fork terminates in a vertical rail into the header dot",
  );
  const parsed = numbers(curve.d);
  assert.equal(parsed[6], curve.toX, "the compact elbow lands on the node lane");
  assert.equal(parsed[7], expandedFork - GRAPH_FORK_ELBOW_HEIGHT, "the elbow is only ~26px tall");
  assert.equal(parsed[8], curve.toX, "the rail stays on the node lane");
  assert.equal(parsed[9], curve.toY, "the rail reaches the header dot");
  assert.ok(expandedFork - parsed[7] >= 24 && expandedFork - parsed[7] <= 28);
});

test("tall spans use an elbow plus vertical rail; compact spans keep the symmetric S-curve", () => {
  assert.equal(GRAPH_FORK_RAIL_THRESHOLD, 40);
  assert.ok(
    GRAPH_FORK_ELBOW_HEIGHT >= 24 && GRAPH_FORK_ELBOW_HEIGHT <= 28,
    "the elbow stays in the compact 24–28px band",
  );

  const tall = forkPath(18, 385, 31, 63);
  assert.match(
    tall,
    /^M18\.0,385\.0 C18\.0,372\.0 31\.0,372\.0 31\.0,359\.0 L31\.0,63\.0$/,
    "one compact cubic then one straight rail",
  );
  const numbersInTallPath = numbers(tall);
  assert.equal(numbersInTallPath.length, 10, "M C L never emits a stretched multi-row bezier");
  assert.equal(numbersInTallPath[3], (385 + 359) / 2, "elbow control points stay inside the compact span");
  assert.equal(numbersInTallPath[5], (385 + 359) / 2);

  const compact = forkPath(18, 85, 31, 63); // 22px span
  assert.equal(compact, bezierPath(18, 85, 31, 63));
  assert.doesNotMatch(compact, / L/, "collapsed rows keep the original bow");
  assert.equal(
    forkPath(18, 63 + GRAPH_FORK_RAIL_THRESHOLD, 31, 63),
    bezierPath(18, 63 + GRAPH_FORK_RAIL_THRESHOLD, 31, 63),
    "the threshold itself still uses the compact curve",
  );
  assert.match(
    forkPath(18, 63 + GRAPH_FORK_RAIL_THRESHOLD + 1, 31, 63),
    / L31\.0,63\.0$/,
    "one pixel over the threshold switches to the rail route",
  );
});

test("a lower parent's depends_on link into an expanded header rails beside the body", () => {
  const fromX = laneX(0);
  const toX = laneX(1);
  const fromY = 400;
  const toY = 23;
  // Adjacent display rows, but a tall expanded upper row makes dy ~377.
  const tall = crossLaneDependencyPath(fromX, fromY, toX, toY, 1, 0);
  const match = /^M([\d.]+),([\d.]+) L([\d.]+),([\d.]+) C([\d.]+),([\d.]+) ([\d.]+),([\d.]+) ([\d.]+),([\d.]+)$/.exec(
    tall,
  );
  assert.ok(match, `expected rail-and-elbow route, got ${tall}`);
  assert.equal(Number(match[1]), fromX);
  assert.equal(Number(match[2]), fromY);
  assert.equal(Number(match[3]), fromX, "the rail stays on the parent's own lane");
  const elbowY = Number(match[4]);
  assert.ok(elbowY > toY && elbowY <= toY + 34, "only a short elbow bends into the header dot");
  assert.ok(fromY - elbowY > 300, "the vertical rail wraps the expanded body, not a diagonal");
  assert.equal(Number(match[5]), fromX, "vertical tangent leaves the rail");
  assert.equal(Number(match[7]), toX, "vertical tangent lands on the child dot");
  assert.equal(Number(match[9]), toX);
  assert.equal(Number(match[10]), toY);

  // Compact adjacent rows keep the symmetric S-curve with no rail splice.
  assert.equal(
    crossLaneDependencyPath(fromX, 30, toX, toY, 1, 0),
    bezierPath(fromX, 30, toX, toY),
  );
});

test("collapsed forks stay compact; bottom forks, junction dot and SVG stay in bounds", () => {
  const compact: GraphRowMetrics[] = [
    { id: "root", top: 0, height: 60, headerHeight: 46 },
    { id: "brain", top: 60, height: 46, headerHeight: 46 },
  ];
  const expanded: GraphRowMetrics[] = [
    { id: "root", top: 0, height: 360, headerHeight: 46 },
    { id: "brain", top: 360, height: 46, headerHeight: 46 },
  ];
  const compactById = new Map(compact.map((row) => [row.id, row]));
  const expandedById = new Map(expanded.map((row) => [row.id, row]));
  const compactRoot = compact[0] as GraphRowMetrics;
  const expandedRoot = expanded[0] as GraphRowMetrics;
  const node = laneNode("root", 0, 1);

  const compactCurve = forkCurve(node, compactById)!;
  assert.equal(compactCurve.fromY, 45, "collapsed row keeps the historical departure");
  assert.equal(compactCurve.fromY - compactCurve.toY, 22);
  assert.equal(compactCurve.d, bezierPath(compactCurve.fromX, compactCurve.fromY, compactCurve.toX, compactCurve.toY));
  assert.doesNotMatch(compactCurve.d, / L/);
  assert.ok(compactCurve.fromY <= graphRowCenterY(compact[1] as GraphRowMetrics));

  const expandedFork = rootForkFromY(expandedRoot, expandedById);
  const brainY = graphRowCenterY(expanded[1] as GraphRowMetrics);
  assert.equal(expandedFork, 345);
  assert.ok(expandedFork <= brainY, "bottom task fork-out never dangles below Main session");
  assert.equal(graphSvgHeight(expanded), 406, "SVG covers the expanded row + Main session");
  assert.ok(expandedFork <= graphSvgHeight(expanded), "the fork-out stays inside the canvas");

  // A malformed overlapping layout still hard-clamps at brainY.
  const overlapped = new Map<string, GraphRowMetrics>([
    ["root", { id: "root", top: 0, height: 360 }],
    ["brain", { id: "brain", top: 200, height: 46 }],
  ]);
  assert.equal(
    rootForkFromY(overlapped.get("root") as GraphRowMetrics, overlapped),
    graphRowCenterY(overlapped.get("brain") as GraphRowMetrics),
    "the clamp wins even when the row bottom passes brainY",
  );

  const brainNode = laneNode("brain", 1, 0);
  const assignment: GraphLaneAssignment = {
    nodes: [node, brainNode],
    links: [],
    laneCount: 2,
    rowCount: 2,
    byId: new Map([
      ["root", node],
      ["brain", brainNode],
    ]),
  };
  const svg = buildEdgePaths(assignment, expanded, () => "#60a5fa").join("");
  assert.match(
    svg,
    new RegExp(`<circle class="gi-lane-fork-dot" cx="18" cy="${expandedFork.toFixed(1)}"`),
    "the fork-out junction dot uses the same bottom-anchored y as the curve",
  );
});
})();
