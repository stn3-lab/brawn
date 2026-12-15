import { test } from "vitest";
import assert from "node:assert/strict";
import { normalizeCockpitState } from "./cockpitContract";
import {
  computeTopoLayout,
  layoutStaysInside,
  TOPO_MIN_HEIGHT,
  TOPO_MIN_HEIGHT_COMPACT,
  topoNodeMetrics,
  type TopoPlacedNode,
  computeStarMapLayout,
  computeStageDepths,
  starDependencyEdgeKind,
  starDependencyEdges,
  starLayoutStaysInside,
  starBrainTetherStart,
  starMapPartition,
  STAR_TETHER_BRAIN_GAP,
  starTetherDirection,
  starTetherPath,
  starTierFor,
  STAR_ACTIVE_SIZE,
  STAR_ALERT_SIZE,
  STAR_BRAIN_BADGE_EXTRA,
  STAR_BRAIN_SIZE,
  STAR_BRIDGE_CENTER_GAP,
  STAR_BRIDGE_SIZE,
  STAR_BRIDGE_ROW_STRIDE,
  STAR_GEM_SIZE,
  STAR_MARGIN,
  STAR_TETHER_LABEL_CLEARANCE,
  type StarMapLayout,
  type StarTierNode,
} from "./topoLayout";
import fs from "node:fs";
import path from "node:path";
import {
  resolveOrbFamily,
  modelBadgeSvg,
  modelDisplayName,
  DSH_MARK_STYLE,
} from "../orbFamily";
import {
  EXECUTORS,
  availableDispatchExecutors,
  executorBadge,
  isCrossEngineReview,
  normalizeExecutor,
} from "../executorRegistry";
import { providerFor } from "./contract/lifecycle";
import { starModelBadge } from "./miniTopo";

(() => {
// Cockpit topology: resume-chain folding + safe-area layout invariants.
/// <reference lib="dom" />



function overlaps(left: TopoPlacedNode, right: TopoPlacedNode): boolean {
  return !(
    left.bounds.right <= right.bounds.left ||
    right.bounds.right <= left.bounds.left ||
    left.bounds.bottom <= right.bounds.top ||
    right.bounds.bottom <= left.bounds.top
  );
}

/* ------------------------------------------------------------------ *
 * Resume-chain folding in the UI contract
 * ------------------------------------------------------------------ */

test("contract folds dashboard-only resume chains and remaps dependencies", () => {
  const state = normalizeCockpitState({
    priority_state: "running",
    dashboard: {
      jobs: [
        {
          job_id: "chain-root",
          task_title: "续跑任务",
          executor: "codex",
          status: "failed",
          created_at: 100,
          finished_at: 110,
        },
        {
          job_id: "chain-retry",
          task_title: "续跑任务",
          executor: "claude",
          resolved_model: "claude-sonnet-4-5",
          model_provider: "anthropic",
          status: "running",
          parent_job_id: "chain-root",
          created_at: 120,
          finished_at: null,
        },
        {
          job_id: "chain-next",
          task_title: "下游任务",
          executor: "dsh",
          status: "completed",
          depends_on: ["chain-retry"],
          created_at: 140,
          finished_at: 150,
        },
      ],
    },
  });

  const chain = state.nodes.filter((node) => node.id === "chain-root" || node.id === "chain-retry");
  assert.equal(chain.length, 1, "both attempts must collapse into one node");
  const node = chain[0];
  assert.equal(node?.id, "chain-root");
  assert.equal(node?.jobId, "chain-retry");
  assert.equal(node?.attemptCount, 2);
  assert.deepEqual(
    node?.attempts.map((attempt) => attempt.jobId),
    ["chain-root", "chain-retry"],
  );
  assert.deepEqual(
    node?.attempts.map((attempt) => attempt.attemptIndex),
    [0, 1],
  );
  assert.equal(node?.attempts[1]?.provider, "anthropic");
  assert.equal(node?.attempts[0]?.startedAt, 100);
  assert.equal(node?.attempts[0]?.finishedAt, 110);
  assert.equal(node?.attempts[1]?.finishedAt, null);

  const ids = new Set(state.nodes.map((candidate) => candidate.id));
  for (const edge of state.edges) {
    assert.notEqual(edge.from, edge.to);
    assert.ok(ids.has(edge.from));
    assert.ok(ids.has(edge.to));
  }
  assert.ok(state.edges.some((edge) => edge.from === "chain-root" && edge.to === "chain-next"));
  assert.ok(!state.edges.some((edge) => edge.from === "chain-retry"));
});

test("contract absorbs legacy per-attempt topology nodes and de-duplicates edges", () => {
  const state = normalizeCockpitState({
    priority_state: "running",
    dashboard: {
      jobs: [
        {
          job_id: "legacy-root",
          task_title: "旧续跑",
          executor: "codex",
          status: "failed",
          created_at: 10,
          finished_at: 20,
        },
        {
          job_id: "legacy-retry",
          task_title: "旧续跑",
          executor: "claude",
          status: "running",
          parent_job_id: "legacy-root",
          created_at: 30,
          finished_at: null,
        },
      ],
    },
    topology: {
      nodes: [
        {
          id: "legacy-root",
          kind: "worker",
          job_id: "legacy-root",
          title: "旧续跑",
          status: "failed",
          orb_state: "failed",
        },
        {
          id: "legacy-retry",
          kind: "worker",
          job_id: "legacy-retry",
          title: "旧续跑",
          status: "running",
          orb_state: "executing",
        },
      ],
      edges: [
        { from: "brain", to: "legacy-root" },
        { from: "brain", to: "legacy-retry" },
        { from: "legacy-root", to: "legacy-retry" },
      ],
    },
  });

  const chain = state.nodes.filter((node) => node.id === "legacy-root" || node.id === "legacy-retry");
  assert.equal(chain.length, 1, "legacy duplicate nodes must fold by chain root");
  assert.equal(chain[0]?.jobId, "legacy-retry");
  assert.equal(chain[0]?.attemptCount, 2);
  assert.deepEqual(
    chain[0]?.attempts.map((attempt) => attempt.jobId),
    ["legacy-root", "legacy-retry"],
  );
  assert.deepEqual(state.edges, [{ from: "brain", to: "legacy-root", tone: chain[0]?.tone }]);
});

/* ------------------------------------------------------------------ *
 * Safe-area layout invariants
 * ------------------------------------------------------------------ */

const WIDTHS = [360, 420, 520, 760, 1000];
const LAYER_CASES: ReadonlyArray<ReadonlyArray<ReadonlyArray<string>>> = [
  [["brain"], ["worker-1"]],
  [["brain"], ["worker-1", "worker-2"]],
  [["brain"], ["worker-1", "worker-2", "worker-3"]],
  [["brain"], ["worker-1", "worker-2", "worker-3", "worker-4", "worker-5", "worker-6"]],
  [["brain"], ["worker-1", "worker-2"], ["review"], ["merge"]],
];

test("topology layout keeps every visual box inside the canvas safe area", () => {
  assert.ok(TOPO_MIN_HEIGHT >= 220, "active canvas default height must grow beyond the old 148px");
  assert.ok(TOPO_MIN_HEIGHT_COMPACT >= 200);

  for (const width of WIDTHS) {
    for (const orbSize of [52, 58]) {
      const metrics = topoNodeMetrics(orbSize);
      for (const layers of LAYER_CASES) {
        const layout = computeTopoLayout({ width, layers, orbSize });
        assert.equal(layout.width, width);
        assert.equal(layoutStaysInside(layout), true, `bounds escaped at ${width}px / orb ${orbSize}`);
        assert.equal(
          layout.nodes.length,
          layers.reduce((total, layer) => total + layer.length, 0),
        );
        for (const node of layout.nodes) {
          assert.ok(node.bounds.left >= layout.safe.left);
          assert.ok(node.bounds.right <= layout.safe.right);
          assert.ok(node.bounds.top >= layout.safe.top);
          assert.ok(node.bounds.bottom <= layout.safe.bottom);
          assert.ok(node.x - metrics.halfWidth >= 0);
          assert.ok(node.x + metrics.halfWidth <= width);
        }
        for (let left = 0; left < layout.nodes.length; left += 1) {
          for (let right = left + 1; right < layout.nodes.length; right += 1) {
            assert.equal(
              overlaps(layout.nodes[left] as TopoPlacedNode, layout.nodes[right] as TopoPlacedNode),
              false,
              `nodes overlap at ${width}px / orb ${orbSize}`,
            );
          }
        }
      }
    }
  }
});

test("topology layout wraps wide sibling layers instead of compressing orbs", () => {
  const narrow = computeTopoLayout({
    width: 360,
    layers: [["brain"], ["a", "b", "c", "d", "e", "f"]],
    orbSize: 52,
  });
  assert.ok(narrow.rows > 2, "six siblings must wrap on a 360px canvas");
  assert.equal(layoutStaysInside(narrow), true);

  const wide = computeTopoLayout({
    width: 760,
    layers: [["brain"], ["a", "b", "c", "d", "e", "f"]],
    orbSize: 52,
  });
  assert.ok(wide.rows < narrow.rows, "a wide canvas should keep more siblings on one row");
  assert.equal(layoutStaysInside(wide), true);
});

test("orb labels are counted in bounds and never overlap at 420px / 760px", () => {
  for (const width of [420, 760]) {
    const metrics = topoNodeMetrics(52, 84, 25);
    assert.ok(metrics.halfWidth >= 84 / 2, "label width must widen the node footprint");
    assert.ok(metrics.bottomOverhang >= 25, "label height must extend the bottom footprint");
    const layout = computeTopoLayout({
      width,
      layers: [["brain"], ["worker-1", "worker-2", "worker-3"], ["review"]],
      orbSize: 52,
      labelWidth: 84,
      labelHeight: 25,
    });
    assert.equal(layoutStaysInside(layout), true, `label bounds escaped at ${width}px`);
    for (const node of layout.nodes) {
      assert.ok(node.bounds.right - node.bounds.left >= metrics.labelWidth, "bounds must fit the label");
      assert.ok(node.bounds.bottom - node.y >= metrics.labelHeight, "bounds must fit title + timer");
    }
    for (let left = 0; left < layout.nodes.length; left += 1) {
      for (let right = left + 1; right < layout.nodes.length; right += 1) {
        assert.equal(
          overlaps(layout.nodes[left] as TopoPlacedNode, layout.nodes[right] as TopoPlacedNode),
          false,
          `label-aware nodes overlap at ${width}px`,
        );
      }
    }
  }
});
})();

(() => {
// Star Map “active-chain settled ancestor bridge”: settled upstream ancestors of
// a live/attention task stay in the Primary Stage as compact micro-orbs (never
// duplicated into the bottom Settled tray), preserving the full causal chain
// from the Brain through every hop into the active orb.
/// <reference lib="dom" />



function read(relative: string): string {
  const full = path.join(process.cwd(), relative);
  const content = fs.readFileSync(full, "utf8");
  if (relative.endsWith(".css")) {
    return content.replace(/@import\s+["']([^"']+)["'];/g, (_, spec: string) =>
      fs.readFileSync(path.resolve(path.dirname(full), spec), "utf8"),
    );
  }
  const subDir =
    relative === "ui/src/cockpit/miniTopo.ts"
      ? "ui/src/cockpit/starmap"
      : relative === "ui/src/cockpit/settingsView.ts"
        ? "ui/src/cockpit/settings"
        : null;
  if (!subDir) return content;
  const dirPath = path.join(process.cwd(), subDir);
  const parts = fs
    .readdirSync(dirPath)
    .filter((entry) => entry.endsWith(".ts"))
    .sort()
    .map((entry) => fs.readFileSync(path.join(dirPath, entry), "utf8"));
  return [content, ...parts].join("\n");
}

/** Minimal CockpitNode-like task: settled unless a live/attention status wins. */
function task(
  id: string,
  dependsOn: string[] = [],
  overrides: Partial<StarTierNode> = {},
): StarTierNode {
  return {
    id,
    status: "completed",
    tone: "pass",
    jobId: `job-${id}`,
    attention: { active: false, resolved: false },
    dependsOn,
    ...overrides,
  };
}

function running(id: string, dependsOn: string[] = []): StarTierNode {
  return task(id, dependsOn, {
    status: "running",
    tone: "run",
    attention: { active: false, resolved: false },
  });
}

function attention(id: string, dependsOn: string[] = []): StarTierNode {
  return task(id, dependsOn, {
    status: "failed",
    tone: "fail",
    attention: { active: true, resolved: false },
  });
}

function layoutFor(nodes: readonly StarTierNode[], width = 440): StarMapLayout {
  const partition = starMapPartition(nodes);
  return computeStarMapLayout({
    width,
    brain: { id: "brain", tier: "brain" },
    active: partition.active,
    alerts: partition.alerts,
    bridges: partition.bridges,
    settled: partition.settled,
  });
}

function placed(layout: StarMapLayout, id: string) {
  return layout.nodes.find((node) => node.id === id);
}

function overlaps(
  left: { bounds: { left: number; right: number; top: number; bottom: number } },
  right: { bounds: { left: number; right: number; top: number; bottom: number } },
): boolean {
  return !(
    left.bounds.right <= right.bounds.left ||
    right.bounds.right <= left.bounds.left ||
    left.bounds.bottom <= right.bounds.top ||
    right.bounds.bottom <= left.bounds.top
  );
}

function curveNumbers(d: string): number[] {
  return (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
}

/* ------------------------------------------------------------------ *
 * 1. Transitive promotion: single hop, multi hop, unrelated tray node
 * ------------------------------------------------------------------ */

test("single-hop chain keeps settled ancestor A bridged in the main stage", () => {
  const nodes = [
    task("brain"),
    task("a"),
    running("b", ["a"]),
  ];
  assert.equal(starTierFor(nodes[1]), "settled", "A settles on its own merit");
  const partition = starMapPartition(nodes);
  assert.deepEqual(partition.bridges.map((entry) => entry.id), ["a"]);
  assert.deepEqual(partition.settled, [], "A must never be duplicated into the tray");
  assert.deepEqual(partition.active.map((entry) => entry.id), ["b"]);

  const layout = layoutFor(nodes);
  const brain = placed(layout, "brain");
  const bridge = placed(layout, "a");
  const active = placed(layout, "b");
  assert.ok(brain && bridge && active);
  assert.equal(bridge.tier, "bridge");
  assert.equal(bridge.size, STAR_BRIDGE_SIZE);
  assert.equal(active.tier, "active");
  // Brain → bridge → active reads top to bottom.
  assert.ok(bridge.y > brain.y);
  assert.ok(active.y > bridge.y);
  assert.equal(starLayoutStaysInside(layout), true);
  assert.equal(
    layout.nodes.some((node) => node.id === "a" && node.tier === "settled"),
    false,
    "no duplicate settled orb for A",
  );

  const edges = starDependencyEdges(nodes, layout);
  assert.deepEqual(edges, [{ from: "a", to: "b", kind: "lineage" }]);
});

test("multi-hop chain bridges A and B and keeps every lineage hop", () => {
  const nodes = [
    task("brain"),
    task("a"),
    task("b", ["a"]),
    running("c", ["b"]),
    task("unrelated"),
  ];
  const partition = starMapPartition(nodes);
  assert.deepEqual(partition.bridges.map((entry) => entry.id).sort(), ["a", "b"]);
  assert.deepEqual(partition.settled.map((entry) => entry.id), ["unrelated"]);

  const layout = layoutFor(nodes);
  const brain = placed(layout, "brain");
  const a = placed(layout, "a");
  const b = placed(layout, "b");
  const c = placed(layout, "c");
  const d = placed(layout, "unrelated");
  assert.ok(brain && a && b && c && d);
  assert.equal(a.tier, "bridge");
  assert.equal(b.tier, "bridge");
  assert.equal(c.tier, "active");
  assert.equal(d.tier, "settled");
  // a (root ancestor) is closer to the Brain than b, b closer than c.
  assert.ok(brain.y < a.y && a.y < b.y && b.y < c.y);
  const hop = b.y - a.y;
  assert.ok(
    hop <= STAR_BRIDGE_ROW_STRIDE + 0.01,
    `multi-hop spacing must stay tight, got ${hop}px`,
  );
  assert.equal(starLayoutStaysInside(layout), true);

  const edges = starDependencyEdges(nodes, layout);
  assert.deepEqual(edges, [
    { from: "a", to: "b", kind: "lineage" },
    { from: "b", to: "c", kind: "lineage" },
  ]);
  // The unrelated settled task stays in the tray and is not bridged.
  assert.ok(d.y > c.y, "tray truth lives below the primary stage");
});

test("root settled ancestor connects directly to Main Brain via a brain bridge edge", () => {
  const nodes = [task("brain"), task("a"), running("b", ["a"])];
  const layout = layoutFor(nodes);
  const source = read("ui/src/cockpit/miniTopo.ts");
  assert.match(source, /is-brain-bridge/);
  assert.match(source, /data-edge-from="brain"/);
  assert.match(source, /target\.tier === "bridge"/);
  // A placement keeps a visible gap under the Brain badge.
  const brain = placed(layout, "brain")!;
  const a = placed(layout, "a")!;
  assert.ok(
    a.bounds.top >= brain.bounds.bottom,
    "the bridge micro-orb must not overlap the Brain badge",
  );
});

/* ------------------------------------------------------------------ *
 * 2. Unrelated settled mes stays in the tray
 * ------------------------------------------------------------------ */

test("root bridge tether starts below the Brain badge footprint", () => {
  const nodes = [task("brain"), task("a"), running("b", ["a"])];
  const layout = layoutFor(nodes);
  const brain = placed(layout, "brain")!;
  const start = starBrainTetherStart(brain);
  const badgeBottom = brain.y + STAR_BRAIN_SIZE / 2 + STAR_BRAIN_BADGE_EXTRA;
  assert.ok(
    start >= badgeBottom,
    "the tether must start at/below the badge text, not inside it",
  );
  assert.equal(start, brain.bounds.bottom + STAR_TETHER_BRAIN_GAP);
  const firstBridge = placed(layout, "a")!;
  assert.ok(start < firstBridge.bounds.top, "the curve stays in the clear gap");

  const star = read("ui/src/cockpit/miniTopo.ts");
  assert.match(star, /starBrainTetherStart\(brain\)/);
  assert.doesNotMatch(
    star,
    /brain\.y \+ brain\.size \/ 2 \+ STAR_BRAIN_BADGE_EXTRA/,
    "the renderer must not guess the badge bottom from constants",
  );
});

test("unrelated settled node D stays in the bottom Settled tray", () => {
  const nodes = [task("brain"), task("a"), task("d"), running("b", ["a"])];
  const partition = starMapPartition(nodes);
  assert.deepEqual(partition.settled.map((entry) => entry.id), ["d"]);
  const layout = layoutFor(nodes);
  assert.equal(placed(layout, "d")?.tier, "settled");
  assert.equal(placed(layout, "d")?.size, STAR_GEM_SIZE);
  assert.ok(layout.nodes.find((node) => node.id === "d")!.y >= layout.settledTop);
});

/* ------------------------------------------------------------------ *
 * 3. Attention/failed descendant also bridges its settled ancestor
 * ------------------------------------------------------------------ */

test("attention node with a settled ancestor keeps that ancestor bridged", () => {
  const nodes = [task("brain"), task("a"), attention("x", ["a"])];
  const partition = starMapPartition(nodes);
  assert.deepEqual(partition.alerts.map((entry) => entry.id), ["x"]);
  assert.deepEqual(partition.bridges.map((entry) => entry.id), ["a"]);
  assert.deepEqual(partition.settled, []);
  const layout = layoutFor(nodes);
  const a = placed(layout, "a")!;
  const x = placed(layout, "x")!;
  assert.equal(a.tier, "bridge");
  assert.equal(a.size, STAR_BRIDGE_SIZE);
  assert.equal(x.tier, "alert");
  assert.equal(x.size, STAR_ALERT_SIZE);
  assert.ok(a.y < x.y);
  assert.deepEqual(starDependencyEdges(nodes, layout), [
    { from: "a", to: "x", kind: "lineage" },
  ]);
});

/* ------------------------------------------------------------------ *
 * 4. Chains settle together once every descendant finishes
 * ------------------------------------------------------------------ */

test("when the active descendant settles the whole chain drops to the tray", () => {
  const live = [task("brain"), task("a"), task("b", ["a"]), running("c", ["b"])];
  assert.equal(starMapPartition(live).settled.length, 0);

  // C finishes: no active/attention node remains, so the closure is empty.
  const settled = live.map((node) => (node.id === "c" ? task("c", ["b"]) : node));
  const partition = starMapPartition(settled);
  assert.deepEqual(partition.bridges, []);
  assert.deepEqual(
    partition.settled.map((entry) => entry.id),
    ["a", "b", "c"],
  );
  const layout = layoutFor(settled);
  for (const id of ["a", "b", "c"]) {
    const node = placed(layout, id)!;
    assert.equal(node.tier, "settled", `${id} must return to the tray`);
    assert.equal(node.size, STAR_GEM_SIZE);
    assert.ok(node.y >= layout.settledTop);
  }
  assert.equal(layout.nodes.some((node) => node.tier === "bridge"), false);
});

/* ------------------------------------------------------------------ *
 * 5. Compact micro-orb form: strictly smaller size, tighter spacing
 * ------------------------------------------------------------------ */

test("bridge micro-orbs are strictly smaller and tighter than active orbs", () => {
  assert.ok(
    STAR_BRIDGE_SIZE < STAR_ACTIVE_SIZE,
    "bridge micro-orb must be smaller than a full active orb",
  );
  assert.ok(STAR_BRIDGE_SIZE < STAR_ALERT_SIZE, "and smaller than an alert orb");
  assert.ok(STAR_BRIDGE_SIZE >= 14 && STAR_BRIDGE_SIZE <= 18, "micro-gem sized (14–18px)");
  assert.ok(
    STAR_BRIDGE_CENTER_GAP < STAR_ACTIVE_SIZE + 8,
    "bridge hop spacing must undercut the active lane spacing",
  );
  assert.ok(STAR_BRIDGE_ROW_STRIDE < 100, "bridge row stride is much tighter");

  // Measured on a multi-hop layout at side-panel width.
  const nodes = [
    task("brain"),
    task("a"),
    task("b", ["a"]),
    running("c", ["b"]),
    task("d"),
  ];
  const layout = layoutFor(nodes, 440);
  const bridgeA = placed(layout, "a")!;
  const bridgeB = placed(layout, "b")!;
  const activeC = placed(layout, "c")!;
  const activeGap = activeC.y - bridgeB.y;
  const bridgeGap = bridgeB.y - bridgeA.y;
  assert.ok(bridgeGap < activeGap, "bridge→bridge hop is tighter than bridge→active");
  const brain = placed(layout, "brain")!;
  assert.ok(bridgeA.size < activeC.size);
  // No Brain/node overlap.
  assert.equal(overlaps(brain, bridgeA), false);
  assert.equal(overlaps(brain, bridgeB), false);
  assert.equal(overlaps(bridgeA, bridgeB), false);
  // Safe area respected at both panel widths.
  for (const width of [360, 440, 760]) {
    const wide = layoutFor(nodes, width);
    assert.equal(starLayoutStaysInside(wide), true, `bridge clipping at ${width}px`);
  }
});

test("bridge micro-orbs avoid bulky labels and use the compact CSS language", () => {
  const css = read("ui/src/cockpit/cockpit.css");
  assert.match(css, /\.gi-star-node\.is-bridge \{/);
  assert.match(css, /\.gi-star-node\.is-bridge \.gi-star-bridge-ring/);
  assert.match(css, /\.gi-star-node\.is-bridge \.gi-star-bridge-glow/);
  assert.match(css, /\.gi-star-tether\.is-brain-bridge/);
  const star = read("ui/src/cockpit/miniTopo.ts");
  assert.match(star, /gi-star-bridge-ring/);
  assert.match(star, /isBridge/);
  assert.doesNotMatch(star, /gi-star-bridge-glyph/);
  // Compact bridges never render a caption stack or model badge.
  assert.match(star, /if \(isBridge\) \{\s*\/\/ No caption\/badge/);
  assert.match(star, /gi-star-caption/);
});

/* ------------------------------------------------------------------ *
 * 6. Interaction parity & settled strip count
 * ------------------------------------------------------------------ */

test("bridges share hover, popover, connected-component and click parity", () => {
  const star = read("ui/src/cockpit/miniTopo.ts");
  // Bridge refs live in the same nodeRefs map as active orbs...
  assert.match(star, /this\.syncPrimaryNodes\(\[\.\.\.active, \.\.\.alerts, \.\.\.bridged\]\)/);
  // ...so hover, popover, component highlight, and open-full all apply as-is.
  assert.match(star, /starConnectedComponent\(nodes, this\.hoverHighlightId\)/);
  assert.match(star, /this\.onOpenFull\?\.\(target\.id\)/);
  assert.match(star, /this\.renderPopover\(target\.id\)/);
  // Hover highlight reaches bridge buttons through the shared nodeRefs loop.
  assert.match(star, /for \(const componentId of component\) \{[\s\S]*?this\.nodeRefs\.get\(componentId\)/);

  // Settled strip header counts only the gems actually in the tray.
  assert.match(star, /settledLabel\.textContent = settled\.length > 0/);
  assert.match(star, /t\("star\.settledCount", \{ n: settled\.length \}\)/);
  const nodes = [task("brain"), task("a"), task("d"), running("b", ["a"])];
  const partition = starMapPartition(nodes);
  assert.equal(partition.settled.length, 1, "header count matches the 1 tray gem");
  assert.equal(partition.bridges.length, 1);
});

test("cycle-safe closure never loops and still bridges reachable ancestors", () => {
  const nodes = [
    task("brain"),
    task("a", ["c"]),
    task("b", ["a"]),
    task("c", ["b"]),
    running("live", ["c"]),
  ];
  const partition = starMapPartition(nodes);
  assert.deepEqual(partition.bridges.map((entry) => entry.id).sort(), ["a", "b", "c"]);
  assert.equal(partition.settled.length, 0);
  const layout = layoutFor(nodes);
  assert.equal(starLayoutStaysInside(layout), true);
  for (const bridge of layout.nodes.filter((node) => node.tier === "bridge")) {
    assert.ok(bridge.y > STAR_MARGIN);
  }
});

test("mutual active↔bridge cycle breaks deterministically with bridge above active", () => {
  // a is live and depends on settled b; b reciprocally depends on a.
  const nodes = [task("brain"), running("a", ["b"]), task("b", ["a"])];
  const partition = starMapPartition(nodes);
  assert.deepEqual(partition.active.map((entry) => entry.id), ["a"]);
  assert.deepEqual(partition.bridges.map((entry) => entry.id), ["b"]);

  const depths = computeStageDepths([...partition.bridges, ...partition.active]);
  assert.ok(
    (depths.get("b") ?? 0) < (depths.get("a") ?? 0),
    "the bridge must be shallower than the active node it mutually depends on",
  );

  const layout = layoutFor(nodes);
  const b = placed(layout, "b")!;
  const a = placed(layout, "a")!;
  assert.equal(b.tier, "bridge");
  assert.equal(a.tier, "active");
  assert.ok(
    b.y <= a.y,
    `bridge must sit at or above active (bridge.y=${b.y}, active.y=${a.y})`,
  );

  // Repeated layouts are byte-stable: no traversal-order drift.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const again = layoutFor(nodes);
    assert.equal(placed(again, "b")!.y, b.y);
    assert.equal(placed(again, "a")!.y, a.y);
  }

  const edge = starDependencyEdges(nodes, layout).find(
    (candidate) => candidate.from === "b" && candidate.to === "a",
  );
  assert.ok(edge, "bridge→active lineage edge is preserved");
  assert.equal(starTetherDirection(b.y, a.y), "down");
  const path = starTetherPath(b, a, true);
  const values = curveNumbers(path);
  const startY = values[1];
  const firstControlY = values[3];
  const secondControlY = values[5];
  const endY = values[7];
  assert.ok(startY >= b.bounds.bottom, "tether starts below the bridge footprint");
  assert.ok(startY < endY, "mutual cycle must not invert the downward tether");
  assert.ok(
    startY <= firstControlY &&
      firstControlY <= endY &&
      firstControlY === secondControlY,
    "both control points stay on the monotonic downward midpoint",
  );
});

test("multiple independent active chains bridge their ancestors without crowding", () => {
  const nodes = [
    task("brain"),
    task("a1"),
    task("b1", ["a1"]),
    running("c1", ["b1"]),
    task("a2"),
    running("c2", ["a2"]),
  ];
  const partition = starMapPartition(nodes);
  assert.deepEqual(partition.bridges.map((entry) => entry.id).sort(), ["a1", "a2", "b1"]);
  const layout = layoutFor(nodes, 440);
  assert.equal(starLayoutStaysInside(layout), true);
  const bridges = layout.nodes.filter((node) => node.tier === "bridge");
  for (let left = 0; left < bridges.length; left += 1) {
    for (let right = left + 1; right < bridges.length; right += 1) {
      assert.equal(
        overlaps(bridges[left], bridges[right]),
        false,
        `${bridges[left].id} overlaps ${bridges[right].id}`,
      );
    }
  }
  // Label width is reserved only for full-size orbs.
  for (const bridge of bridges) {
    assert.ok(
      bridge.bounds.right - bridge.bounds.left <= 92,
      "bridge footprint stays compact",
    );
  }
});

test("brain badge clearance is unchanged while bridges sit above the live stage", () => {
  const nodes = [task("brain"), task("a"), task("b", ["a"]), running("c", ["b"])];
  const layout = layoutFor(nodes);
  const brain = placed(layout, "brain")!;
  const c = placed(layout, "c")!;
  assert.equal(brain.size, STAR_BRAIN_SIZE);
  const badgeBottom = brain.y + STAR_BRAIN_SIZE / 2 + STAR_BRAIN_BADGE_EXTRA;
  const firstBridge = placed(layout, "a")!;
  assert.ok(
    firstBridge.bounds.top >= badgeBottom,
    `bridge must start below the brain badge (${firstBridge.bounds.top} < ${badgeBottom})`,
  );
  assert.ok(c.y > firstBridge.y);
});

/* ------------------------------------------------------------------ *
 * 7. Active -> bridge convergence (M2)
 * ------------------------------------------------------------------ */

test("M2 A(running) → B(settled bridge) → C(running) layers top-down", () => {
  const nodes = [
    task("brain"),
    running("a"),
    task("b", ["a"]),
    running("c", ["b"]),
  ];
  const partition = starMapPartition(nodes);
  assert.deepEqual(partition.bridges.map((entry) => entry.id), ["b"]);
  assert.deepEqual(partition.active.map((entry) => entry.id), ["a", "c"]);

  const layout = layoutFor(nodes);
  const a = placed(layout, "a")!;
  const b = placed(layout, "b")!;
  const c = placed(layout, "c")!;
  assert.equal(b.tier, "bridge");
  // Unified DAG layering: a child never sits above (or on) its in-stage parent.
  assert.ok(b.y > a.y, "bridge child sits below its live parent");
  assert.ok(c.y > b.y, "live descendant sits below the bridge");
  assert.equal(starTetherDirection(a.y, b.y), "down");
  assert.equal(starTetherDirection(b.y, c.y), "down");

  const edges = starDependencyEdges(nodes, layout);
  assert.deepEqual(edges, [
    { from: "a", to: "b", kind: "lineage" },
    { from: "b", to: "c", kind: "lineage" },
  ]);
  // The pure layout and the renderer share the exact same classifier.
  for (const edge of edges) {
    const source = placed(layout, edge.from)!;
    const target = placed(layout, edge.to)!;
    assert.equal(starDependencyEdgeKind(source.tier, target.tier), edge.kind);
  }

  // A full-size parent exits BELOW its caption/timer, then the curve descends
  // monotonically into the bridge child's top rim.
  const downward = starTetherPath(a, b, true);
  const numbers = curveNumbers(downward);
  const expectedStart = a.y + a.size / 2 + STAR_TETHER_LABEL_CLEARANCE;
  const expectedEnd = b.y - b.size / 2 - 4;
  assert.equal(numbers[0], a.x);
  assert.equal(numbers[1], expectedStart, "curve leaves below the full caption");
  assert.equal(numbers[6], b.x);
  assert.equal(numbers[7], expectedEnd, "curve enters the child's top rim");
  assert.ok(numbers[1] < numbers[7], "A -> B descends into the lineage stage");
  const midY = (expectedStart + expectedEnd) / 2;
  assert.ok(Math.abs((numbers[3] as number) - midY) < 1e-6);
  assert.ok(Math.abs((numbers[5] as number) - midY) < 1e-6);
  for (const y of [numbers[3], numbers[5]]) {
    assert.ok(y >= numbers[1] - 1e-9 && y <= numbers[7] + 1e-9);
  }

  const downToActive = starTetherPath(b, c, true);
  const downNumbers = curveNumbers(downToActive);
  assert.ok(downNumbers[1] < downNumbers[7], "B -> C descends into the active stage");

  const star = read("ui/src/cockpit/miniTopo.ts");
  assert.match(star, /starDependencyEdges\(nodes, layout\)/);
  assert.match(star, /starTetherPath\(source, target, tight\)/);
  assert.doesNotMatch(star, /const primaryDeps = deps\.filter/);
});

/* ------------------------------------------------------------------ *
 * 8. Unified topological layering across alert/active/bridge
 * ------------------------------------------------------------------ */

test("live repro: running child sits below its failed parent, not across an unrelated alert", () => {
  const nodes = [
    task("brain"),
    attention("alert1"),
    attention("alert2"),
    running("active1", ["alert2"]),
  ];
  const layout = layoutFor(nodes, 440);
  const alert1 = placed(layout, "alert1")!;
  const alert2 = placed(layout, "alert2")!;
  const active1 = placed(layout, "active1")!;
  assert.equal(alert1.tier, "alert");
  assert.equal(alert2.tier, "alert");
  assert.equal(active1.tier, "active");

  // The child must move to the next layer down instead of sharing the parent row.
  assert.ok(
    active1.y > alert2.y,
    `active1 must sit strictly below alert2 (${active1.y} vs ${alert2.y})`,
  );
  // ...and stay cleanly under its parent rather than swapping across alert1.
  assert.ok(
    Math.abs(active1.x - alert2.x) < 1,
    `active1 should align under alert2 (${active1.x} vs ${alert2.x})`,
  );
  assert.ok(
    active1.x > alert1.x,
    `active1 must not jump to alert1's far side (${active1.x} vs ${alert1.x})`,
  );
  assert.equal(overlaps(alert1, active1), false);
  assert.equal(overlaps(alert2, active1), false);
  assert.equal(starLayoutStaysInside(layout), true);

  const d = starTetherPath(alert2, active1, false);
  const numbers = curveNumbers(d);
  const fromY = numbers[1] as number;
  const toY = numbers[7] as number;
  assert.ok(
    fromY > alert2.y + alert2.size / 2,
    "tether must start below the parent orb radius",
  );
  assert.ok(
    fromY >= alert2.y + alert2.size / 2 + STAR_TETHER_LABEL_CLEARANCE,
    "tether starts below the caption/timer, never over text",
  );
  assert.ok(
    toY < active1.y - active1.size / 2,
    "tether must enter above the child's top rim",
  );
  assert.ok(fromY < toY, "the tether descends, never inverts");
  const midY = (fromY + toY) / 2;
  assert.ok(Math.abs((numbers[3] as number) - midY) < 1e-6);
  assert.ok(Math.abs((numbers[5] as number) - midY) < 1e-6);
  for (const y of [numbers[3], numbers[5]]) {
    assert.ok(y >= fromY - 1e-9 && y <= toY + 1e-9);
  }
});

test("multi-layer bridge → active1 → active2 chain has strictly increasing cy and zero overlaps", () => {
  const nodes = [
    task("brain"),
    task("bridge"),
    running("active1", ["bridge"]),
    running("active2", ["active1"]),
  ];
  const partition = starMapPartition(nodes);
  assert.deepEqual(partition.bridges.map((entry) => entry.id), ["bridge"]);
  assert.deepEqual(partition.active.map((entry) => entry.id), ["active1", "active2"]);

  const layout = layoutFor(nodes, 440);
  const bridge = placed(layout, "bridge")!;
  const active1 = placed(layout, "active1")!;
  const active2 = placed(layout, "active2")!;
  assert.equal(bridge.tier, "bridge");
  assert.ok(
    bridge.y < active1.y && active1.y < active2.y,
    `expected strictly increasing cy, got ${bridge.y} / ${active1.y} / ${active2.y}`,
  );
  assert.equal(overlaps(bridge, active1), false);
  assert.equal(overlaps(active1, active2), false);
  assert.equal(starLayoutStaysInside(layout), true);

  const down1 = curveNumbers(starTetherPath(bridge, active1, true));
  const down2 = curveNumbers(starTetherPath(active1, active2, false));
  assert.ok(down1[1] < down1[7], "bridge → active1 descends");
  assert.ok(down2[1] < down2[7], "active1 → active2 descends");
  assert.ok(
    (down2[1] as number) >= active1.y + active1.size / 2 + STAR_TETHER_LABEL_CLEARANCE,
    "full-size parent clears its caption before the downward tether",
  );
});
})();

(() => {
// Fix 3: the Star Map must use ONE real measured width for both the layout and
// the SVG. A baked `|| 440` fallback shifted every orb right inside narrow aux
// panes (~320–400px) while the SVG kept the true element rect.
/// <reference lib="dom" />



const WIDTHS = [320, 360, 400, 440, 520] as const;
const EPSILON = 0.5;

function layoutAt(width: number): StarMapLayout {
  return computeStarMapLayout({
    width,
    brain: { id: "brain", tier: "brain" },
    active: [{ id: "child", tier: "active", dependsOn: ["brain"] }],
  });
}

function read(relative: string): string {
  const full = path.join(process.cwd(), relative);
  const content = fs.readFileSync(full, "utf8");
  if (relative.endsWith(".css")) {
    return content.replace(/@import\s+["']([^"']+)["'];/g, (_, spec: string) =>
      fs.readFileSync(path.resolve(path.dirname(full), spec), "utf8"),
    );
  }
  const subDir =
    relative === "ui/src/cockpit/miniTopo.ts"
      ? "ui/src/cockpit/starmap"
      : relative === "ui/src/cockpit/settingsView.ts"
        ? "ui/src/cockpit/settings"
        : null;
  if (!subDir) return content;
  const dirPath = path.join(process.cwd(), subDir);
  const parts = fs
    .readdirSync(dirPath)
    .filter((entry) => entry.endsWith(".ts"))
    .sort()
    .map((entry) => fs.readFileSync(path.join(dirPath, entry), "utf8"));
  return [content, ...parts].join("\n");
}

/**
 * On-screen centre of a placed orb.
 *
 * `.gi-star-brain`, `.gi-star-node` and `.gi-star-gem` all use
 * `transform: translate(-50%, -50%)`, so the layout `x` IS the rendered centre
 * (the DOM box spans `x - size/2 … x + size/2`). A layout width larger than the
 * real canvas would push that centre right of `width / 2`.
 */
function centerXOf(node: { x: number; size: number }): number {
  const left = node.x - node.size / 2; // translate(-50%) paints from here
  return left + node.size / 2;
}

test("the Brain orb is dead-centre at 320/360/400/440/520", () => {
  for (const width of WIDTHS) {
    const layout = layoutAt(width);
    const brain = layout.nodes.find((node) => node.tier === "brain");
    assert.ok(brain, `missing Brain at ${width}`);
    assert.equal(brain!.size, STAR_BRAIN_SIZE);
    const center = centerXOf(brain!);
    assert.ok(
      Math.abs(center - width / 2) <= EPSILON,
      `Brain centre at ${width}px must equal width/2 (got ${center})`,
    );
    // Its box is symmetric around the canvas midpoint.
    assert.ok(Math.abs(center - brain!.size / 2 - (width / 2 - brain!.size / 2)) <= EPSILON);
  }
});

test("a single-child column is dead-centre at every aux-pane width", () => {
  for (const width of WIDTHS) {
    const layout = layoutAt(width);
    const child = layout.nodes.find((node) => node.id === "child");
    assert.ok(child, `missing child at ${width}`);
    assert.equal(child!.size, STAR_ACTIVE_SIZE);
    const center = centerXOf(child!);
    assert.ok(
      Math.abs(center - width / 2) <= EPSILON,
      `child centre at ${width}px must equal width/2 (got ${center})`,
    );
    // A single child also lines up under its parent, not offset right.
    const brain = layout.nodes.find((node) => node.tier === "brain")!;
    assert.ok(
      Math.abs(center - centerXOf(brain)) <= EPSILON,
      `child must sit under the Brain at ${width}px`,
    );
  }
});

test("layout width is echo'd exactly, never rounded up to a 440 fallback", () => {
  for (const width of WIDTHS) {
    const layout = layoutAt(width);
    assert.equal(
      layout.width,
      width,
      "the layout must own the exact measured width so the viewBox can match",
    );
    assert.equal(layout.safe.left, layout.margin);
    assert.equal(layout.safe.right, width - layout.margin);
  }
});

test("miniTopo measures once and shares that width with computeStarMapLayout + the SVG", () => {
  const source = read("ui/src/cockpit/miniTopo.ts");

  // No baked width fallback may exist.
  assert.doesNotMatch(
    source,
    /clientWidth \|\| this\.root\.clientWidth \|\| 440/,
    "the 440px fallback caused the right shift and must not return",
  );

  // A tracked measurement, fed by ResizeObserver contentRect.
  assert.match(source, /private measuredWidth = 0/);
  assert.match(source, /private lastLayoutWidth = 0/);
  assert.match(source, /entry\.contentRect\.width|entries\[0\]\?\.contentRect\?\.width/);
  assert.match(source, /private measureWidth\(/);
  assert.match(source, /this\.canvasEl\.getBoundingClientRect\(\)/);
  assert.match(source, /const rootRect = this\.root\.getBoundingClientRect\(\)/);

  // A sub-pixel width change triggers a rAF relayout.
  assert.match(
    source,
    /Math\.abs\(width - this\.lastLayoutWidth\) < 1/,
  );
  assert.match(source, /private scheduleRelayout\(\)/);
  assert.match(source, /window\.requestAnimationFrame/);

  // One width feeds both the layout and the SVG.
  assert.match(source, /const width = this\.measuredWidth/);
  assert.match(source, /computeStarMapLayout\(\{\s*\n\s*width,/);
  // The SVG reads the layout width verbatim (never a re-measured/rounded rect,
  // which would diverge from the orbs below the 220px clamp).
  assert.match(source, /const width = layout\.width/);
  assert.match(source, /this\.svg\.setAttribute\("width", String\(width\)\)/);
  assert.match(source, /viewBox", `0 0 \$\{width\}/);

  // Hidden first paint must defer, never lock in a guessed width.
  assert.match(source, /if \(width <= 0\) \{[\s\S]*?scheduleRelayout\(\);/);
});

test("sub-220px widths keep layout and SVG viewBox identical", () => {
  // A `Math.max(220, …)` clamp makes `layout.width` (and every orb x) 220 while
  // the renderer's viewBox uses the real ~180px rect, so tethers and orbs
  // diverge. Below 220px the layout must echo the measured width.
  for (const width of [160, 180, 200, 219]) {
    const layout = layoutAt(width);
    assert.equal(
      layout.width,
      width,
      `the layout must echo the exact ${width}px measurement`,
    );
    const brain = layout.nodes.find((node) => node.tier === "brain")!;
    assert.ok(
      Math.abs(centerXOf(brain) - width / 2) <= EPSILON,
      `Brain centre at ${width}px must equal width/2`,
    );
    const child = layout.nodes.find((node) => node.id === "child")!;
    assert.ok(
      Math.abs(centerXOf(child) - width / 2) <= EPSILON,
      `child centre at ${width}px must equal width/2`,
    );
    assert.equal(starLayoutStaysInside(layout), true, `clipping at ${width}px`);
  }

  // Even at widths where the 84px caption cannot fit, the width contract must
  // hold: whatever the layout computes, the SVG renders at that same width.
  for (const width of [100, 120, 140]) {
    assert.equal(layoutAt(width).width, width);
  }

  // A hidden first paint (0) is the only case that may fall back; a real
  // measurement is never rounded or floored into a different coordinate space.
  assert.equal(layoutAt(0).width, 360);
});

test("star map containers declare no asymmetric padding/margin for positioned orbs", () => {
  const css = read("ui/src/cockpit/cockpit.css");
  const canvas = /\.gi-star-canvas \{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
  assert.ok(canvas.length > 0, ".gi-star-canvas rules must exist");
  assert.doesNotMatch(canvas, /padding-(?:left|right)\s*:/);
  assert.doesNotMatch(canvas, /margin-(?:left|right)\s*:/);
  assert.doesNotMatch(canvas, /\bpadding\s*:/);
  assert.doesNotMatch(canvas, /\bmargin\s*:/);
  assert.match(canvas, /width:\s*100%/);
  assert.match(canvas, /box-sizing:\s*border-box/);

  const map = /\.gi-star-map \{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
  assert.doesNotMatch(map, /margin-(?:left|right)\s*:/);

  const stage = /\.gi-star-stage \{([\s\S]*?)\}/.exec(css)?.[1] ?? "";
  if (stage) {
    assert.doesNotMatch(stage, /padding-(?:left|right)\s*:/);
  }
});
})();

(() => {
test("legacy orb states map onto lifecycle + health", () => {
  assert.deepEqual(resolveOrbFamily("queued", "agy"), {
    harness: "agy",
    model: "",
    lifecycle: "queued",
    health: "normal",
  });
  assert.deepEqual(resolveOrbFamily("thinking", "claude"), {
    harness: "claude",
    model: "",
    lifecycle: "thinking",
    health: "normal",
  });
  assert.deepEqual(resolveOrbFamily("slow_warn", "codex"), {
    harness: "codex",
    model: "",
    lifecycle: "thinking",
    health: "slow",
  });
  assert.deepEqual(resolveOrbFamily("stalled", "codex"), {
    harness: "codex",
    model: "",
    lifecycle: "thinking",
    health: "stalled",
  });
  assert.deepEqual(resolveOrbFamily("failed", "claude"), {
    harness: "claude",
    model: "",
    lifecycle: "executing",
    health: "failed",
  });
  assert.deepEqual(resolveOrbFamily("completed", "agy"), {
    harness: "agy",
    model: "",
    lifecycle: "completed",
    health: "normal",
  });
});

test("vendor aliases select the harness and default model", () => {
  assert.equal(resolveOrbFamily("queued", "antigravity").harness, "agy");
  assert.equal(resolveOrbFamily("queued", "gemini").harness, "agy");
  assert.equal(resolveOrbFamily("queued", "orchestrator").harness, "agy");
  assert.equal(resolveOrbFamily("queued", "anthropic").harness, "claude");
  // Unknown values resolve to the default executor, never a silent Codex fallback.
  assert.equal(resolveOrbFamily("queued", "unknown-cli").harness, "dsh");

  assert.equal(resolveOrbFamily("queued", "agy").model, "");
  assert.equal(resolveOrbFamily("queued", "claude").model, "");
  assert.equal(resolveOrbFamily("queued", "codex").model, "");
  assert.equal(resolveOrbFamily("queued", "deepseek").harness, "dsh");
  assert.equal(resolveOrbFamily("queued", "dsh").harness, "dsh");
  assert.equal(resolveOrbFamily("queued", "deepseek-harness").harness, "dsh");
});

test("dsh is a first-class harness whose core follows the real model", () => {
  assert.deepEqual(resolveOrbFamily("queued", "dsh"), {
    harness: "dsh",
    model: "",
    lifecycle: "queued",
    health: "normal",
  });
  assert.equal(resolveOrbFamily("executing", "dsh", "deepseek-v4.1-flash").model, "deepseek");
  // A non-DeepSeek model inside the DSH harness stays that provider.
  assert.equal(resolveOrbFamily("executing", "dsh", "claude-opus-4.5").model, "anthropic");
  assert.equal(EXECUTORS.dsh.hue, "#4D6BFE");
  assert.equal(modelDisplayName("deepseek"), "DeepSeek");
  assert.match(modelBadgeSvg("deepseek"), /^<svg[\s\S]*<path d="M/);
});

test("executor identity helpers keep DSH, Claude, and Codex distinct", () => {
  assert.equal(normalizeExecutor("DSH"), "dsh");
  assert.equal(normalizeExecutor("deepseek"), "dsh");
  assert.equal(normalizeExecutor("claude-code"), "claude");
  assert.equal(normalizeExecutor("openai"), "codex");
  assert.equal(normalizeExecutor("nonsense"), "dsh");
  assert.equal(executorBadge("dsh"), "DSH");
  assert.deepEqual(
    availableDispatchExecutors({ dsh: true, claude: true, codex: false }),
    ["dsh", "claude"],
  );
  assert.deepEqual(availableDispatchExecutors(null), []);
  assert.equal(isCrossEngineReview("dsh", "codex"), true);
  assert.equal(isCrossEngineReview("dsh", "claude"), true);
  assert.equal(isCrossEngineReview("dsh", "dsh"), false);
  assert.equal(isCrossEngineReview("dsh", ""), false);
});

test("explicit model provider overrides the harness default", () => {
  assert.equal(resolveOrbFamily("executing", "codex", "deepseek-v4.1-flash").model, "deepseek");
  assert.equal(resolveOrbFamily("executing", "codex", "claude-opus-4.5").model, "anthropic");
  assert.equal(resolveOrbFamily("executing", "claude", "gpt-5.1").model, "openai");
  assert.equal(resolveOrbFamily("executing", "agy", "gemini-3-pro").model, "google");
  assert.equal(resolveOrbFamily("executing", "agy", "o3-mini").model, "openai");
});

test("badge provider follows the actual model, never the harness vendor", () => {
  assert.equal(providerFor({ modelProvider: "", model: "" }), "");
  assert.equal(
    providerFor({ modelProvider: "", model: "auto/deepseek-v4.1-flash" }),
    "deepseek",
  );
  assert.equal(
    providerFor({ modelProvider: "deepseek", model: "auto/deepseek-v4.1-flash" }),
    "deepseek",
  );
  assert.equal(providerFor({ modelProvider: "", model: "gpt-5-codex" }), "openai");
  assert.equal(providerFor({ modelProvider: "", model: "codex-mini-latest" }), "openai");
  assert.equal(providerFor({ modelProvider: "", model: "auto/o3-mini" }), "openai");
  assert.equal(providerFor({ modelProvider: "", model: "no1thing" }), "");
});

test("the star-map model badge hides when the real model is unknown", () => {
  assert.deepEqual(starModelBadge("", ""), { hidden: true, svg: "", title: "" });
  assert.deepEqual(starModelBadge("", "mystery-model"), { hidden: true, svg: "", title: "" });

  const deepseek = starModelBadge("deepseek", "auto/deepseek-v4.1-flash");
  assert.equal(deepseek.hidden, false);
  assert.match(deepseek.svg, /M23\.748 4\.651/);
  assert.equal(deepseek.title, "DeepSeek · auto/deepseek-v4.1-flash");

  const openai = starModelBadge("openai", "gpt-5-codex");
  assert.equal(openai.hidden, false);
  assert.equal(openai.title, "OpenAI · gpt-5-codex");
});

test("unknown values degrade to the default DSH harness instead of throwing", () => {
  assert.deepEqual(resolveOrbFamily("nonsense", "nonsense"), {
    harness: "dsh",
    model: "",
    lifecycle: "queued",
    health: "normal",
  });
  assert.equal(resolveOrbFamily("SLOW WARN", "AGY").health, "slow");
});

test("DSH whale stays in the shared restrained particle family", () => {
  // The whale is a dot silhouette with a faint cobalt haze, not the earlier
  // oversized/opaque filled badge. Keep its tuning in Claude/Codex territory.
  assert.ok(DSH_MARK_STYLE.underlayAlpha <= 0.3);
  assert.ok(DSH_MARK_STYLE.underlayRadius <= 0.82);
  assert.ok(DSH_MARK_STYLE.edgeGain > DSH_MARK_STYLE.bodyGain);
  assert.ok(DSH_MARK_STYLE.edgeGain < 1.55, "Codex stays the strongest edge mark");

  // The compact model badge still uses the complete official DeepSeek mark.
  const badge = modelBadgeSvg("deepseek");
  assert.match(badge, /<path d="M23\.748 4\.651/);
  assert.match(badge, /M11\.58 18\.168/);
  assert.match(badge, /fill-rule="evenodd"/);
});
})();
